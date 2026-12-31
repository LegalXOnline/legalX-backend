/** Every way money moves through the Order Room, over HTTP against a real
 *  database, with mutation checks: break the guard, and the test must notice. */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { dockerUp, opts, startApi, type Api } from '../testSupport/realApi'

let api: Api
before(async () => { if (dockerUp) api = await startApi('money') }, { timeout: 300_000 })
after(async () => { await api?.stop() }, { timeout: 60_000 })

const file = () => { const f = new FormData(); f.append('file', new Blob([new Uint8Array(Buffer.from('%PDF-1.4 x'))], { type: 'application/pdf' }), 'deed.pdf'); return f }
type Order = Parameters<Api['order']>[0]
async function setup(o: { wallet?: number; grant?: number } & Partial<Order> = {}) {
  const { wallet = 1000, grant, ...order } = o
  const client = await api.account('client', { wallet, grant }); const lawyer = await api.account('lawyer')
  const id = await api.order({ client, lawyer, ...order })
  const at = `/api/orders/${id}`
  const quote = async (amountPaise = 20_000): Promise<string> => {
    const r = await api.call(lawyer, 'POST', `${at}/addons`, { amountPaise, note: 'stamp duty' })
    assert.equal(r.status, 201, JSON.stringify(r.body)); return r.body.addon.id
  }
  const pay = (addon: string, payMethod = 'coins', expectedAmountPaise = 20_000, who = client) => api.call(who, 'POST', `${at}/addons/${addon}/pay`, { payMethod, expectedAmountPaise })
  const deliver = () => api.call(lawyer, 'POST', `${at}/deliver`, file())
  const state = () => api.row('service_orders', id)
  return { client, lawyer, id, at, quote, pay, deliver, state }
}
const debits = (addon: string) => api.number(`SELECT count(*) FROM wallet_transactions WHERE gateway_ref='order_addon:${addon}';`)

// ── Quoting ──────────────────────────────────────────────────────────────────

test('a quote: ₹1 minimum, whole paise, once per request id', opts, async () => {
  const s = await setup()
  const post = (body: object) => api.call(s.lawyer, 'POST', `${s.at}/addons`, { note: 'x', ...body })
  assert.equal((await post({ amountPaise: 99 })).body.code, 'BELOW_MINIMUM')
  for (const amountPaise of [0, -500, 100.5, 1e12, 'abc']) assert.equal((await post({ amountPaise })).status, 400, String(amountPaise))
  assert.equal((await post({ amountPaise: 100 })).status, 201)
  const clientRequestId = randomUUID()
  const twice = await Promise.all([1, 2].map(() => post({ amountPaise: 500, clientRequestId })))
  assert.deepEqual(twice.map(r => r.status).sort(), [200, 201])
  assert.equal(twice[0].body.addon.id, twice[1].body.addon.id)
  assert.equal((await api.notices(s.client, 'addon_quoted')).length, 2)
})

test('a quote is only for work under way', opts, async () => {
  for (const status of ['new', 'delivered', 'completed', 'cancelled']) {
    const s = await setup({ status })
    assert.equal((await api.call(s.lawyer, 'POST', `${s.at}/addons`, { amountPaise: 500, note: 'x' })).status, 409, status)
  }
})

// ── Coins ────────────────────────────────────────────────────────────────────

test('coins: five taps are one charge and one notification', opts, async () => {
  const s = await setup(); const a = await s.quote()
  const taps = await Promise.all(Array.from({ length: 5 }, () => s.pay(a)))
  assert.ok(taps.every(r => r.status === 200 && r.body.paid), JSON.stringify(taps))
  assert.equal(await api.balance(s.client), 800); assert.equal(await debits(a), 1)
  assert.equal((await api.notices(s.lawyer, 'addon_paid')).length, 1)
})

test('welcome credit pays first, and a refused payment leaves nothing behind', opts, async () => {
  const s = await setup({ wallet: 50, grant: 100 }); const a = await s.quote()
  const r = await s.pay(a)
  assert.equal(r.status, 402); assert.equal(r.body.code, 'INSUFFICIENT_FUNDS')
  assert.equal(await api.balance(s.client), 50); assert.equal((await api.row('order_addon_quotes', a)).status, 'quoted')
  assert.equal((await api.row('accounts', s.client)).free_credit_paise, 10_000)
  assert.equal((await s.pay(await s.quote(15_000), 'coins', 15_000)).status, 200)
  assert.equal(await api.balance(s.client), 0)
  assert.equal((await api.row('accounts', s.client)).free_credit_paise, 0)
})

test('the price shown is the price paid; nobody else, and no other order, can pay it', opts, async () => {
  const s = await setup(); const other = await setup(); const a = await s.quote()
  const r = await s.pay(a, 'coins', 19_999)
  assert.equal(r.status, 409); assert.equal(r.body.code, 'PRICE_CHANGED'); assert.equal(r.body.amountPaise, 20_000)
  assert.equal((await s.pay(a, 'coins', 20_000, other.client)).status, 403)
  assert.equal((await api.call(other.client, 'POST', `${other.at}/addons/${a}/pay`, { payMethod: 'coins', expectedAmountPaise: 20_000 })).body.code, 'ADDON_NOT_FOUND')
  assert.equal(await api.balance(s.client), 1000); assert.equal(await api.balance(other.client), 1000)
})

test('declined or withdrawn cannot be paid; paid cannot be declined', opts, async () => {
  const s = await setup()
  const [a, b] = [await s.quote(), await s.quote()]
  assert.equal((await api.call(s.client, 'POST', `${s.at}/addons/${a}/decline`, { reason: 'It is not needed' })).body.addon.status, 'declined')
  assert.equal((await api.call(s.lawyer, 'POST', `${s.at}/addons/${b}/withdraw`)).status, 200)
  assert.equal((await s.pay(a)).body.code, 'ADDON_NOT_PAYABLE'); assert.equal((await s.pay(b)).body.code, 'ADDON_NOT_PAYABLE')
  const c = (await api.call(s.lawyer, 'POST', `${s.at}/addons`, { amountPaise: 20_000, note: 'court fee' })).body.addon.id
  await s.pay(c)
  assert.equal((await api.call(s.client, 'POST', `${s.at}/addons/${c}/decline`, { reason: 'It is not needed' })).body.code, 'ADDON_NOT_PAYABLE')
  assert.equal((await api.call(s.lawyer, 'POST', `${s.at}/addons/${c}/withdraw`)).body.code, 'ADDON_NOT_PAYABLE')
  assert.equal(await api.balance(s.client), 800)
})

test('pay racing decline: charged exactly when it ends paid', opts, async () => {
  for (let i = 0; i < 6; i++) {
    const s = await setup(); const a = await s.quote()
    await Promise.all([s.pay(a), api.call(s.client, 'POST', `${s.at}/addons/${a}/decline`, { reason: 'It is not needed' })])
    const { status } = await api.row('order_addon_quotes', a)
    assert.equal(await api.balance(s.client), status === 'paid' ? 800 : 1000, status)
  }
})

// ── Card ─────────────────────────────────────────────────────────────────────

test('card: app, webhook and job all report one payment; it counts once', opts, async () => {
  const s = await setup(); const a = await s.quote()
  const opened = await Promise.all([1, 2, 3].map(() => s.pay(a, 'razorpay')))
  const orderIds = new Set(opened.map(r => r.body.razorpay.orderId))
  assert.equal(orderIds.size, 1, 'every tap gets the same checkout')
  const [gw] = orderIds
  assert.equal((await api.call(s.client, 'POST', `${s.at}/addons/${a}/pay/verify`, { ...api.pay(gw), razorpaySignature: 'f'.repeat(64) })).body.code, 'BAD_SIGNATURE')
  const proof = api.pay(gw)
  const all = await Promise.all([api.call(s.client, 'POST', `${s.at}/addons/${a}/pay/verify`, proof), api.captured(gw), api.captured(gw), s.pay(a, 'razorpay')])
  assert.deepEqual(all.map(r => r.status), [200, 200, 200, 200], JSON.stringify(all))
  const row = await api.row('order_addon_quotes', a)
  assert.equal(row.status, 'paid'); assert.equal(row.pay_method, 'razorpay'); assert.equal(row.returned_paise, null)
  assert.equal(await api.balance(s.client), 1000)
  assert.equal((await api.notices(s.lawyer, 'addon_paid')).length, 1)
})

test('card money for a quote that can no longer be paid comes back as coins, once', opts, async () => {
  const s = await setup()
  const declined = await s.quote(); const inCoins = await s.quote(30_000)
  const gw1 = (await s.pay(declined, 'razorpay')).body.razorpay.orderId
  const gw2 = (await s.pay(inCoins, 'razorpay', 30_000)).body.razorpay.orderId
  await api.call(s.client, 'POST', `${s.at}/addons/${declined}/decline`, { reason: 'It is not needed' })
  await s.pay(inCoins, 'coins', 30_000)
  const p1 = api.pay(gw1); api.pay(gw2)
  const verify = await api.call(s.client, 'POST', `${s.at}/addons/${declined}/pay/verify`, p1)
  assert.deepEqual([verify.body.paid, verify.body.returnedAsCoins], [false, true])
  await Promise.all([api.captured(gw1), api.captured(gw2), api.captured(gw2)])
  assert.equal(await api.balance(s.client), 1000 - 300 + 200 + 300)
  assert.equal((await api.row('order_addon_quotes', inCoins)).status, 'paid')
  assert.equal((await api.notices(s.client, 'addon_payment_returned')).length, 2)
})

test('a payment proof for one add-on cannot settle another', opts, async () => {
  const s = await setup(); const cheap = await s.quote(100); const dear = await s.quote(50_000)
  const proof = api.pay((await s.pay(cheap, 'razorpay', 100)).body.razorpay.orderId)
  await s.pay(dear, 'razorpay', 50_000)
  assert.equal((await api.call(s.client, 'POST', `${s.at}/addons/${dear}/pay/verify`, proof)).body.code, 'PAYMENT_MISMATCH')
  assert.equal((await api.row('order_addon_quotes', dear)).status, 'quoted')
})

test('a payment nobody reported is found by the job; a failed webhook asks to be sent again', opts, async () => {
  const s = await setup(); const a = await s.quote()
  const gw = (await s.pay(a, 'razorpay')).body.razorpay.orderId
  api.pay(gw)
  api.gateway.down = true
  try { assert.equal((await api.captured(gw)).status, 500) } finally { api.gateway.down = false }
  await api.sql(`UPDATE order_addon_quotes SET gateway_opened_at = now() - interval '10 minutes' WHERE id='${a}';`)
  const job = await api.job('auto-cancel-orders')
  assert.equal(job.status, 200, JSON.stringify(job.body)); assert.equal(job.body.addonPayments.settled, 1)
  assert.equal((await api.row('order_addon_quotes', a)).status, 'paid')
})

// ── The earning ──────────────────────────────────────────────────────────────

test('the earning at delivery is the price plus paid add-ons only', opts, async () => {
  const s = await setup(); const a = await s.quote(); await s.quote(50_000)
  await s.pay(a)
  const r = await s.deliver()
  assert.equal(r.status, 200, JSON.stringify(r.body))
  assert.equal((await s.state()).earning_paise, 120_000)
  assert.equal((await s.pay(a)).body.paid, true, 'already paid stays paid')
  const late = await api.sql(`SELECT id FROM order_addon_quotes WHERE order_id='${s.id}' AND status='quoted';`)
  assert.equal((await s.pay(late[0], 'coins', 50_000)).body.code, 'ORDER_NOT_ACTIVE')
  assert.equal(await api.balance(s.client), 800)
})

test('add-on paid as the document is delivered: in the earning, or not charged', opts, async () => {
  for (let i = 0; i < 6; i++) {
    const s = await setup(); const a = await s.quote()
    await Promise.all([s.pay(a), s.deliver()])
    const paid = (await api.row('order_addon_quotes', a)).status === 'paid'
    assert.equal((await s.state()).earning_paise, paid ? 120_000 : 100_000)
    assert.equal(await api.balance(s.client), paid ? 800 : 1000)
  }
})

const LOCKS_DELIVERY = `v_first uuid; v_count integer;
BEGIN
  SELECT * INTO o FROM service_orders WHERE id = p_order_id FOR UPDATE;`

/** Payment is holding the order; delivery arrives meanwhile. */
async function payThenDeliver() {
  const s = await setup(); const a = await s.quote()
  const paying = await api.hold(`SELECT order_addon_pay_coins('${a}','${s.id}','${s.client}',20000);`)
  assert.deepEqual(await api.sql(`SELECT order_deliver('${s.id}','${s.lawyer}','p','n','application/pdf',1)->>'ok';`), ['true'])
  assert.equal((await paying.done).status, 0)
  return (await s.state()).earning_paise
}
test('an add-on paid while the document is being delivered is in the earning', opts, async () => {
  assert.equal(await payThenDeliver(), 120_000)
})

/** Two deliveries at the same moment, as [second one's answer, documents delivered]. */
async function deliverTwice(): Promise<unknown[]> {
  const s = await setup(); const deliver = (path: string) => `SELECT order_deliver('${s.id}','${s.lawyer}','${path}','n','application/pdf',1)->>'ok';`
  const first = await api.hold(deliver('a')); const second = await api.sql(deliver('b')); assert.equal((await first.done).status, 0)
  return [second[0], await api.number(`SELECT count(*) FROM order_deliverables WHERE order_id='${s.id}';`)]
}
test('MUTATION: the row lock at delivery is what stops two at once from both landing', opts, async () => {
  assert.deepEqual(await deliverTwice(), ['false', 1])
  await api.withMutation(LOCKS_DELIVERY, LOCKS_DELIVERY.replace(' FOR UPDATE', ''), async () => {
    assert.deepEqual(await deliverTwice(), ['true', 2])
  })
})

test('MUTATION: without the paid check, a second tap is charged a second time (the ledger key still stops it)', opts, async () => {
  const guard = `  IF a.status = 'paid' THEN RETURN jsonb_build_object('ok', true, 'paid', true, 'addon', to_jsonb(a)); END IF;
  v_refusal := CASE WHEN a.kind = 'offer' THEN order_offer_refusal(o, a) WHEN a.status <> 'quoted' THEN 'ADDON_NOT_PAYABLE'`
  await api.withMutation(guard, `  v_refusal := CASE WHEN a.kind = 'offer' THEN order_offer_refusal(o, a)`, async () => {
    const s = await setup(); const a = await s.quote()
    await api.call(s.client, 'POST', `${s.at}/addons/${a}/decline`, { reason: 'It is not needed' })
    assert.equal((await s.pay(a)).status, 200, 'a declined quote is charged: the guard is what stops it')
    await s.pay(a)
    assert.equal(await api.balance(s.client), 800, 'gateway_ref is the second line of defence')
  })
})

test('MUTATION: without the settled mark, one card payment is returned as coins on every report', opts, async () => {
  const dead = async () => {
    const s = await setup(); const a = await s.quote()
    const gw = (await s.pay(a, 'razorpay')).body.razorpay.orderId
    await api.call(s.client, 'POST', `${s.at}/addons/${a}/decline`, { reason: 'It is not needed' })
    api.pay(gw); await api.captured(gw)
    return { s, gw }
  }
  await api.withMutation(`'order_addon_return:' || p_gateway_order_id`, `'order_addon_return:' || gen_random_uuid()`, async () => {
    const { s, gw } = await dead(); await api.captured(gw)
    assert.equal(await api.balance(s.client), 1200, 'the settled mark alone holds')
  })
  await api.withMutation(`  IF a.gateway_settled_at IS NOT NULL THEN`, `  IF false THEN`, async () => {
    const { s, gw } = await dead(); await api.captured(gw)
    assert.equal(await api.balance(s.client), 1200, 'the ledger key alone holds')
  })
})

test('an earning already paid out is never rewritten, nor added to', opts, async () => {
  const s = await setup({ revisions: 1 }); const a = await s.quote()
  await api.sql(`UPDATE service_orders SET earning_settled=true, earning_paise=100000 WHERE id='${s.id}';`)
  assert.equal((await s.pay(a)).body.code, 'ORDER_SETTLED')
  assert.equal((await s.deliver()).status, 200)
  assert.equal((await s.state()).earning_paise, 100_000)
})

// ── Revisions, the admin review, refunds ─────────────────────────────────────

const revise = (s: Awaited<ReturnType<typeof setup>>, note = 'wrong name') => api.call(s.client, 'POST', `${s.at}/request-revision`, { note })
const reply = (s: Awaited<ReturnType<typeof setup>>, documentCorrect = true) => api.call(s.lawyer, 'POST', `${s.at}/revision-reply`, { reply: 'It matches your ID', documentCorrect })
const review = (s: Awaited<ReturnType<typeof setup>>) => api.call(s.client, 'POST', `${s.at}/request-review`, { note: 'please look' })
async function underReview(o: Parameters<typeof setup>[0] = {}) {
  const s = await setup({ status: 'delivered', ...o })
  assert.equal((await revise(s)).status, 200); assert.equal((await reply(s)).status, 200)
  const r = await review(s); assert.equal(r.status, 200, JSON.stringify(r.body))
  const admin = await api.account('admin')
  const decide = (decision: string, more = {}) => api.call(admin, 'POST', `/api/admin/order-reviews/${r.body.revision.id}/decide`, { decision, ...more })
  return { ...s, admin, decide }
}

test('two revisions are free, even asked for at the same moment; the next one asks the lawyer', opts, async () => {
  const s = await setup({ status: 'delivered' })
  const both = await Promise.all([revise(s), revise(s)])
  assert.deepEqual(both.map(r => r.status).sort(), [200, 409])
  assert.equal((await s.state()).revision_count, 1)
  await s.deliver(); assert.equal((await revise(s)).status, 200); await s.deliver()
  const third = await revise(s)
  assert.deepEqual([third.status, third.body.awaitingLawyerChoice, third.body.order.docStatus ?? (await s.state()).doc_status], [200, true, 'delivered'])
  assert.equal((await s.state()).revision_count, 2)
})

test('review opens only after the lawyer answers, holds the earning, and stops everything else', opts, async () => {
  const s = await setup({ status: 'delivered' })
  assert.equal((await review(s)).body.code, 'REVIEW_NOT_AVAILABLE')
  assert.equal((await reply(s)).body.code, 'NO_OPEN_REVISION')
  await revise(s); assert.equal((await review(s)).body.code, 'REVIEW_NOT_AVAILABLE')
  assert.equal((await reply(s)).body.orderStatus, 'delivered')
  assert.equal((await api.call(s.client, 'GET', `${s.at}/room`)).body.room.actions.requestReview, true)
  const admin = await api.account('admin')
  assert.deepEqual((await Promise.all([review(s), review(s)])).map(r => r.status), [200, 200])
  assert.equal((await api.notices(admin, 'review_requested')).filter((n: any) => n.data.orderId === s.id).length, 1)
  const o = await s.state(); assert.equal(o.earning_hold, true); assert.equal(o.review_open, true)
  assert.equal((await api.call(s.client, 'POST', `${s.at}/approve`)).status, 409)
  assert.equal((await revise(s)).body.code, 'UNDER_REVIEW')
  assert.equal((await reply(s)).body.code, 'UNDER_REVIEW')
  assert.equal((await api.call(admin, 'POST', `/api/admin/orders/${s.id}/release-earning`, {})).status, 409)
})

test('admin approves: completed, hold lifted, one of two clicks wins', opts, async () => {
  const s = await underReview()
  const both = await Promise.all([s.decide('approve'), s.decide('approve')])
  assert.deepEqual(both.map(r => r.status).sort(), [200, 409], JSON.stringify(both))
  const o = await s.state()
  assert.deepEqual([o.doc_status, o.earning_hold, o.review_open, o.earning_paise], ['completed', false, false, 100_000])
  assert.equal(await api.balance(s.client), 1000)
})

test('admin orders a free revision: the count is untouched and the lawyer must redo the work', opts, async () => {
  const s = await underReview({ revisions: 1 })
  assert.equal((await s.decide('free_revision', { note: 'fix the name' })).status, 200)
  const o = await s.state()
  assert.deepEqual([o.doc_status, o.earning_hold, o.revision_count], ['in_progress', false, 2])
  assert.equal((await reply(s)).body.code, 'REVISION_ORDERED_BY_ADMIN')
  assert.equal((await s.deliver()).status, 200)
})

test('admin refunds in coins: exactly the price, once, and the earning never pays', opts, async () => {
  const s = await underReview()
  const both = await Promise.all([s.decide('refund'), s.decide('refund')])
  assert.equal(both.filter(r => r.status === 200).length, 1, JSON.stringify(both))
  assert.equal(await api.balance(s.client), 1000 + 1000)
  const o = await s.state()
  assert.equal(o.refund_amount_paise, 100_000); assert.equal(o.earning_hold, true)
  await api.job('auto-cancel-orders')
  assert.equal(await api.balance(s.client), 2000, 'the sweep adds nothing')
  assert.equal((await api.call(s.client, 'GET', `${s.at}/messages`)).body.readOnly, true)
})

test('admin refunds to the card; if the gateway is down, the sweep finishes it once', opts, async () => {
  const gw = `order_${randomUUID().slice(0, 14)}`
  api.gateway.orders.set(gw, { id: gw, amount: 100_000, currency: 'INR', status: 'paid', notes: {} })
  const s = await underReview({ gateway: gw })
  api.gateway.down = true
  try { await s.decide('refund', { refundMethod: 'razorpay' }) } finally { api.gateway.down = false }
  assert.equal((await s.state()).doc_status, 'cancelled')
  await api.sql(`UPDATE service_orders SET refund_locked_at = 'epoch', cancelled_at = now() - interval '1 hour', updated_at = now() - interval '1 hour' WHERE id='${s.id}';`)
  await api.job('auto-cancel-orders'); await api.job('auto-cancel-orders')
  const mine = api.gateway.refunds.filter(r => r.payment === `pay_${gw}`)
  assert.equal(mine.length, 1); assert.equal(Number(mine[0].amount), 100_000)
  assert.equal(await api.balance(s.client), 1000)
})

test('MUTATION: an approval that ignores an open dispute would release the earning', opts, async () => {
  const held = async () => {
    const s = await underReview()
    await api.sql(`INSERT INTO disputes (service_order_id, client_id, reason) VALUES ('${s.id}','${s.client}','x');`)
    await s.decide('approve')
    return (await s.state()).earning_hold
  }
  assert.equal(await held(), true)
  await api.withMutation(`    OR EXISTS (SELECT 1 FROM disputes d WHERE d.service_order_id = o.id
                AND d.status IN ('open', 'investigating', 'escalated'));`, ';', async () => {
    assert.equal(await held(), false, 'the original bug')
  })
})

test('closing an order voids its open quotes and review', opts, async () => {
  const s = await setup({ status: 'accepted' }); const a = await s.quote()
  const admin = await api.account('admin')
  const r = await api.call(admin, 'POST', `/api/admin/orders/${s.id}/cancel`, { reason: 'test' })
  assert.ok(r.status === 200, JSON.stringify(r.body))
  assert.equal((await api.row('order_addon_quotes', a)).status, 'cancelled')
  assert.equal((await s.pay(a)).status, 409)
})

// ── Found in review ──────────────────────────────────────────────────────────

/** Whether the payout for the current month would pick this order up. */
const payableNow = (id: string) => api.number(`SELECT count(*) FROM service_orders WHERE id='${id}' AND payable_at > now() - interval '1 hour' AND NOT earning_hold AND NOT earning_settled;`)
const lastMonth = (id: string) => api.sql(`UPDATE service_orders SET delivered_at = now() - interval '40 days', payable_at = now() - interval '40 days' WHERE id='${id}';`)
async function inPayout(id: string, lawyer: string, status: string) {
  await api.sql(`WITH p AS (INSERT INTO payouts (lawyer_id, period_start, period_end, gross_amount, platform_fee, net_amount, status)
    VALUES ('${lawyer}', '2026-01-01', '2026-01-31', 1000, 200, 800, '${status}') RETURNING id)
    INSERT INTO payout_items (payout_id, order_id, amount_paise) SELECT id, '${id}', 100000 FROM p;`)
}

test('work confirmed after its month was paid out is payable in the current one', opts, async () => {
  const s = await setup({ status: 'delivered' })
  await lastMonth(s.id); await revise(s); await reply(s)
  assert.equal(await payableNow(s.id), 0, 'not before the client accepts')
  assert.equal((await api.call(s.client, 'POST', `${s.at}/approve`)).status, 200)
  assert.equal(await payableNow(s.id), 1)
  const r = await underReview(); await lastMonth(r.id); await r.decide('approve')
  assert.equal(await payableNow(r.id), 1)
  const listed = await setup({ status: 'delivered' })
  await lastMonth(listed.id); await inPayout(listed.id, listed.lawyer, 'pending'); await revise(listed); await reply(listed)
  assert.equal(await payableNow(listed.id), 0, 'already in a payout: not moved into a second one')
})

test('paid out while under review: never paid twice, and a refund takes it back', opts, async () => {
  const a = await underReview(); await inPayout(a.id, a.lawyer, 'paid'); await a.decide('approve')
  assert.equal((await a.state()).earning_settled, true)
  const b = await underReview(); await inPayout(b.id, b.lawyer, 'paid'); await b.decide('refund')
  assert.equal(await api.number(`SELECT sum(amount_paise) FROM order_earning_adjustments WHERE order_id='${b.id}';`), -100_000)
})

test('a refund by the wrong method is refused before the review is closed; a stuck one alerts an admin', opts, async () => {
  const gw = `order_${randomUUID().slice(0, 14)}`
  api.gateway.orders.set(gw, { id: gw, amount: 100_000, currency: 'INR', status: 'paid', notes: {} })
  const s = await underReview({ gateway: gw })
  await api.sql(`UPDATE service_orders SET refund_method='coins', refund_amount_paise=30000 WHERE id='${s.id}';`)
  const r = await s.decide('refund', { refundMethod: 'razorpay' })
  assert.equal(r.body.code, 'REFUND_METHOD_FIXED'); assert.equal((await s.state()).review_open, true)
  assert.equal((await s.decide('refund')).body.refund.ok, true)
  assert.equal((await s.state()).refund_amount_paise, 100_000)
  const gw2 = `order_${randomUUID().slice(0, 14)}`
  api.gateway.orders.set(gw2, { ...api.gateway.orders.get(gw)!, id: gw2 })
  const t = await underReview({ gateway: gw2 })
  api.gateway.down = true
  try { await t.decide('refund', { refundMethod: 'razorpay' }) } finally { api.gateway.down = false }
  assert.equal((await api.notices(t.admin, 'review_refund_failed')).length, 1)
})

test('a checkout opened before this release still settles', opts, async () => {
  const s = await setup(); const a = await s.quote()
  const gw = (await s.pay(a, 'razorpay')).body.razorpay.orderId
  await api.sql(`UPDATE order_addon_quotes SET gateway_order_id=NULL, gateway_opened_at=NULL WHERE id='${a}';`)
  api.pay(gw); assert.equal((await api.captured(gw)).status, 200)
  const row = await api.row('order_addon_quotes', a)
  assert.deepEqual([row.status, row.gateway_order_id], ['paid', gw])
})

test('an order that was never charged is cancelled quietly', opts, async () => {
  const s = await setup({ status: 'new', unpaid: true })
  await api.sql(`UPDATE service_orders SET accept_deadline = now() - interval '1 minute' WHERE id='${s.id}';`)
  await api.job('auto-cancel-orders')
  assert.equal((await s.state()).doc_status, 'cancelled'); assert.equal(await api.balance(s.client), 1000)
  assert.equal((await api.notices(s.client)).length + (await api.notices(s.lawyer)).length, 0)
})

// ── Rules that were already there ────────────────────────────────────────────

test('not accepted in time: cancelled, refunded in full once, both sides told once', opts, async () => {
  const s = await setup({ status: 'new', wallet: 0 })
  await api.sql(`UPDATE service_orders SET accept_deadline = now() - interval '1 minute' WHERE id='${s.id}';`)
  await Promise.all([api.job('auto-cancel-orders'), api.job('auto-cancel-orders')]); await api.job('auto-cancel-orders')
  const o = await s.state()
  assert.equal(o.doc_status, 'cancelled'); assert.equal(o.refund_amount_paise, 100_000)
  assert.equal(await api.balance(s.client), 1000)
  assert.equal((await api.notices(s.lawyer, 'order_cancelled')).length, 1)
  assert.equal((await api.notices(s.client, 'order_cancelled')).length, 1)
})

test('only the server can call the money functions', opts, async () => {
  const open = await api.sql(`SELECT p.proname FROM pg_proc p WHERE p.pronamespace='public'::regnamespace AND p.proname LIKE 'order\\_%'
    AND (has_function_privilege('anon', p.oid, 'execute') OR has_function_privilege('authenticated', p.oid, 'execute'));`)
  assert.deepEqual(open, [])
  assert.deepEqual(await api.sql(`SELECT relname FROM pg_class WHERE relname IN ('order_room_files','order_room_reads','order_revisions','order_room_messages','order_addon_quotes','order_filing_details','order_calls','order_message_originals') AND NOT relrowsecurity;`), [])
})
