/** The dearer lawyer: asking the client for the difference, who wins when several
 *  want the order at once, and what happens to card money when nobody takes it.
 *  Over HTTP, against a real database. */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { dockerUp, opts, startApi, type Api } from '../testSupport/realApi'

let api: Api; let admin: string
before(async () => { if (dockerUp) { api = await startApi('p5offers'); admin = await api.account('admin') } }, { timeout: 300_000 })
after(async () => { await api?.stop() }, { timeout: 60_000 })

const TAKEN = 'This offer is no longer available — order has been accepted by another lawyer.'
const SLUG = 'rent-agreement-drafting'
const lawyerAt = async (price: number) => { const id = await api.account('lawyer'); await api.offering(id, price); return id }
const sweep = () => api.job('auto-cancel-orders')

/** A ₹500 order its lawyer declined, open to others. `wallet` is what the client has left. */
async function open(o: { wallet?: number; card?: boolean } = {}) {
  const client = await api.account('client', { wallet: o.wallet ?? 0 }); const first = await lawyerAt(500)
  let gateway: string | undefined
  if (o.card) { gateway = `order_${randomUUID().slice(0, 12)}`; api.gateway.orders.set(gateway, { id: gateway, amount: 50_700, currency: 'INR', status: 'paid', notes: {} }) }
  const id = await api.order({ client, lawyer: first, price: 500, status: 'new', consent: true, gateway })
  const at = `/api/orders/${id}`
  const r = await api.call(first, 'POST', `${at}/decline`, { reason: 'I am away this week' })
  assert.deepEqual([r.status, r.body.outcome], [200, 'offered'], JSON.stringify(r.body))
  return {
    client, first, id, at, gateway, state: () => api.row('service_orders', id),
    ask: (who: string) => api.call(who, 'POST', `${at}/offer-request`),
    take: (who: string) => api.call(who, 'POST', `${at}/accept-offer`),
    see: (rid: string, who = client) => api.call(who, 'GET', `${at}/offer-requests/${rid}`),
    pay: (rid: string, payMethod = 'coins', expectedAmountPaise = 10_000) => api.call(client, 'POST', `${at}/addons/${rid}/pay`, { payMethod, expectedAmountPaise }),
    verify: (rid: string, body: unknown) => api.call(client, 'POST', `${at}/addons/${rid}/pay/verify`, body),
    lapse: () => api.sql(`UPDATE service_orders SET accept_deadline = now() - interval '1 second', open_offer_expires_at = now() - interval '1 second' WHERE id='${id}';`),
  }
}
type Open = Awaited<ReturnType<typeof open>>
async function asked(o: Parameters<typeof open>[0] = {}, price = 600) {
  const s = await open(o); const dear = await lawyerAt(price); const r = await s.ask(dear)
  assert.equal(r.status, 201, JSON.stringify(r.body)); return { ...s, dear, rid: r.body.request.id as string }
}
const earning = async (s: Open, who: string) => (await api.call(who, 'GET', s.at)).body.order.earning

test('a dearer lawyer sees it apart, cannot accept, and asks for exactly the difference, once', opts, async () => {
  const s = await open(); const dear = await lawyerAt(600); const cheap = await lawyerAt(400)
  const list = (await api.call(dear, 'GET', '/api/orders/open-offers')).body
  assert.ok(!list.offers.some((o: any) => o.id === s.id), 'an older app would offer to accept it')
  const mine = list.aboveBudget.find((o: any) => o.id === s.id)
  assert.deepEqual([mine.amountPaise, mine.yourPricePaise, mine.extraPaise, mine.requestId], [50_000, 60_000, 10_000, null])
  assert.equal((await s.take(dear)).body.code, 'OFFER_CLOSED')
  const [a, b] = await Promise.all([s.ask(dear), s.ask(dear)])
  assert.deepEqual([a.status, b.status].sort(), [200, 201]); assert.equal(a.body.request.id, b.body.request.id)
  assert.equal((await s.ask(cheap)).body.code, 'ACCEPT_DIRECTLY')
  assert.equal((await s.ask(s.first)).body.code, 'OFFER_CLOSED', 'the lawyer who declined'); assert.equal((await s.ask(s.client)).status, 403)
  const [n, ...more] = await api.notices(s.client, 'offer_extra_requested'); assert.equal(more.length, 0)
  assert.equal(n.message, '₹600 lawyer wants to take your order. Pay ₹100 extra to assign it to them.'); assert.equal(n.link, `/orders/${s.id}/offers/${a.body.request.id}`)
  assert.equal((await api.call(dear, 'GET', '/api/orders/open-offers')).body.aboveBudget.find((o: any) => o.id === s.id).requestId, a.body.request.id)
  // Not an add-on: apps that list those must not show it as one.
  assert.deepEqual((await api.call(s.client, 'GET', `${s.at}/addons`)).body.addons, [])
})

test('the page: the client sees the lawyer and the extra; nobody else sees anything', opts, async () => {
  const s = await asked(); const r = await s.see(s.rid)
  assert.deepEqual([r.status, r.body.request.state, r.body.request.extraPaise, r.body.request.lawyer.pricePaise, r.body.request.message], [200, 'open', 10_000, 60_000, null])
  assert.equal(r.body.request.lawyer.slug, s.dear)
  for (const who of [s.dear, s.first, await api.account('client')]) assert.equal((await s.see(s.rid, who)).status, 403)
  assert.equal((await s.see(randomUUID())).status, 404); assert.equal((await s.see('x')).status, 404)
  assert.deepEqual((await api.call(s.client, 'GET', s.at)).body.order.offerRequests.map((x: any) => x.id), [s.rid])
})

test('paid from the wallet: assigned at once, no second fee, commission on ₹600', opts, async () => {
  const s = await asked({ wallet: 150 })
  assert.equal((await s.pay(s.rid, 'coins', 9_000)).body.code, 'PRICE_CHANGED')
  const taps = await Promise.all([1, 2, 3].map(() => s.pay(s.rid)))
  assert.ok(taps.every(r => r.status === 200 && r.body.paid), JSON.stringify(taps.map(t => t.body)))
  assert.equal(await api.balance(s.client), 50, '₹100 and nothing more')
  const o = await s.state(); assert.deepEqual([o.doc_status, o.assigned_lawyer_id, o.price_snapshot_paise, o.offer_extra_paise, Number(o.price)], ['accepted', s.dear, 50_000, 10_000, 600])
  const e = await earning(s, s.dear); assert.deepEqual([e.grossPaise, e.netPaise], [60_000, 48_000])
  const seen = (await api.call(s.client, 'GET', s.at)).body.order
  assert.deepEqual([seen.pricePaise, seen.paidPaise, seen.offerExtraPaise, seen.offerRequests], [60_000, 50_000, 10_000, []])
  assert.equal((await s.see(s.rid)).body.request.state, 'paid')
  assert.equal((await api.notices(s.dear, 'order_assigned')).length, 1); assert.equal((await api.notices(s.client, 'order_accepted')).length, 1)
  assert.equal((await api.call(s.dear, 'POST', `${s.at}/start`)).status, 200, 'paying was the acceptance')
  // Further work is capped by all that was paid: 75% of ₹600.
  const extra = (amountPaise: number) => api.call(s.dear, 'POST', `${s.at}/addons`, { amountPaise, title: 'Extra clause', note: 'Add a clause to it', turnaroundDays: 2 })
  assert.equal((await extra(45_100)).body.code, 'ABOVE_CAP'); assert.equal((await extra(45_000)).status, 201)
})

test('not enough coins: nothing moves and the offer stays open', opts, async () => {
  const s = await asked({ wallet: 99 })
  assert.equal((await s.pay(s.rid)).status, 402); assert.equal(await api.balance(s.client), 99)
  assert.deepEqual([(await s.state()).assigned_lawyer_id, (await s.see(s.rid)).body.request.state], [null, 'open'])
})

test('paid by card: whoever reports it first, it is applied once', opts, async () => {
  const s = await asked()
  const c = await s.pay(s.rid, 'razorpay'); assert.equal(c.body.razorpay.amount, 10_000, 'no second platform fee')
  const signed = api.pay(c.body.razorpay.orderId)
  const all = await Promise.all([s.verify(s.rid, signed), api.captured(c.body.razorpay.orderId), s.verify(s.rid, signed)])
  assert.ok(all.every(r => r.status === 200), JSON.stringify(all.map(r => r.body)))
  assert.equal((await s.state()).assigned_lawyer_id, s.dear); assert.equal(await api.balance(s.client), 0)
})

test('a lawyer within the price accepts first: every request is off, in the exact words, and cannot be paid', opts, async () => {
  const s = await asked({ wallet: 500 }); const other = await lawyerAt(700); const second = (await s.ask(other)).body.request.id
  const quick = await lawyerAt(400); assert.equal((await s.take(quick)).status, 200)
  for (const [rid, paise] of [[s.rid, 10_000], [second, 20_000]] as const) {
    const page = (await s.see(rid)).body.request; assert.deepEqual([page.state, page.message], ['taken', TAKEN])
    for (const how of ['coins', 'razorpay']) { const r = await s.pay(rid, how, paise); assert.deepEqual([r.status, r.body.code, r.body.error], [409, 'OFFER_TAKEN', TAKEN]) }
  }
  assert.equal(await api.balance(s.client), 600, 'only the ₹100 difference came back')
  const e = await earning(s, quick); assert.deepEqual([e.grossPaise, e.netPaise], [40_000, 32_000])
})

test('several ask at once; the client pays one and the rest are off', opts, async () => {
  const s = await asked({ wallet: 500 }); const other = await lawyerAt(700); const second = (await s.ask(other)).body.request.id
  assert.equal((await s.pay(second, 'coins', 20_000)).status, 200)
  assert.equal((await s.state()).assigned_lawyer_id, other); assert.equal((await s.pay(s.rid)).body.error, TAKEN); assert.equal(await api.balance(s.client), 300)
})

test('accepting and paying at the same moment: one lawyer, and the client is never out for the other', opts, async () => {
  for (let i = 0; i < 6; i++) {
    const s = await asked({ wallet: 100 }); const quick = await lawyerAt(400)
    const [took, paid] = await Promise.all([s.take(quick), s.pay(s.rid)])
    assert.equal([took, paid].filter(r => r.status === 200).length, 1, JSON.stringify([took.body, paid.body]))
    const o = await s.state(); const won = took.status === 200
    assert.equal(o.assigned_lawyer_id, won ? quick : s.dear); assert.equal(await api.balance(s.client), won ? 200 : 0)
  }
})

test('card money that arrives after someone else got it goes to the wallet, whole, once', opts, async () => {
  const s = await asked(); const c = await s.pay(s.rid, 'razorpay')
  assert.equal((await s.take(await lawyerAt(500))).status, 200)
  const signed = api.pay(c.body.razorpay.orderId)
  const r = await s.verify(s.rid, signed); assert.deepEqual([r.status, r.body.paid, r.body.returnedAsCoins], [200, false, true])
  await api.captured(c.body.razorpay.orderId); await s.verify(s.rid, signed)
  assert.equal(await api.balance(s.client), 100); assert.equal((await api.notices(s.client, 'addon_payment_returned')).length, 1)
  assert.equal((await s.see(s.rid)).body.request.returnedPaise, 10_000)
  assert.equal((await s.pay(s.rid, 'razorpay')).body.error, TAKEN)
})

test('withdrawn, or the lawyer no longer offers it: it cannot be paid, and may be asked again', opts, async () => {
  const s = await asked({ wallet: 100 })
  assert.equal((await api.call(s.dear, 'POST', `${s.at}/offer-request/withdraw`)).body.withdrawn, true)
  assert.equal((await api.call(s.dear, 'POST', `${s.at}/offer-request/withdraw`)).body.withdrawn, false)
  assert.equal((await s.pay(s.rid)).body.code, 'OFFER_OVER'); assert.equal((await s.see(s.rid)).body.request.state, 'over')
  const again = (await s.ask(s.dear)).body.request.id; assert.notEqual(again, s.rid)
  await api.sql(`UPDATE lawyer_document_offerings SET enabled=false WHERE lawyer_id='${s.dear}';`)
  assert.equal((await s.pay(again)).body.code, 'OFFER_OVER'); assert.equal(await api.balance(s.client), 100)
})

test('an order cancelled after the extra was paid gives both payments back', opts, async () => {
  const s = await asked({ wallet: 100 }); await s.pay(s.rid)
  assert.equal((await api.call(admin, 'POST', `/api/admin/orders/${s.id}/cancel`, {})).status, 200)
  assert.equal(await api.balance(s.client), 600)
  await sweep(); assert.equal(await api.balance(s.client), 600)
})

test('nobody takes a card order: cancelled, nothing is sent until the client says wallet or bank', opts, async () => {
  const s = await asked({ card: true }); await s.lapse(); await Promise.all([sweep(), sweep()]); await sweep()
  const o = await s.state(); assert.deepEqual([o.doc_status, o.refunded_at, o.refund_method], ['cancelled', null, null])
  assert.equal((await api.notices(s.client, 'refund_choice')).length, 1); assert.equal((await s.pay(s.rid)).body.code, 'OFFER_OVER')
  const hours = (Date.parse(o.refund_choice_until) - Date.now()) / 3_600_000; assert.ok(hours > 47.9 && hours <= 48)
  assert.equal((await api.call(s.client, 'GET', s.at)).body.order.refundChoice.amountPaise, 50_000)
  // Old enough for the job that finishes refunds, which must still wait.
  await api.sql(`UPDATE service_orders SET cancelled_at = now() - interval '1 hour' WHERE id='${s.id}';`); await sweep()
  assert.equal(await api.balance(s.client), 0)
  const choose = (refundMethod: unknown, who = s.client) => api.call(who, 'POST', `${s.at}/refund-choice`, { refundMethod })
  assert.equal((await choose('cash')).status, 400); assert.equal((await choose('razorpay', s.first)).status, 403)
  const was = api.gateway.refunds.length; const both = await Promise.all([choose('razorpay'), choose('coins')])
  assert.deepEqual(both.map(r => r.status).sort(), [200, 409]); await sweep()
  const done = await s.state(); assert.equal(done.refund_amount_paise, 50_000, '₹507 paid, less the ₹7 fee')
  const bank = done.refund_method === 'razorpay'
  assert.deepEqual([api.gateway.refunds.length - was, await api.balance(s.client)], bank ? [1, 0] : [0, 500])
  assert.equal((await api.call(s.client, 'GET', s.at)).body.order.refundChoice, null)
})

test('no answer in 48 hours: to the wallet, once', opts, async () => {
  const s = await open({ card: true }); await s.lapse(); await sweep()
  await api.sql(`UPDATE service_orders SET cancelled_at = now() - interval '49 hours', refund_choice_until = now() - interval '1 second' WHERE id='${s.id}';`)
  await Promise.all([sweep(), sweep()]); await sweep()
  assert.equal(await api.balance(s.client), 500); assert.equal((await s.state()).refund_amount_paise, 50_000)
})

test('the bank was chosen and is down: retried to the bank, never to the wallet', opts, async () => {
  const s = await open({ card: true }); await s.lapse(); await sweep(); api.gateway.down = true
  const r = await api.call(s.client, 'POST', `${s.at}/refund-choice`, { refundMethod: 'razorpay' })
  assert.deepEqual([r.status, r.body.refund.pending], [200, true])
  await api.sql(`UPDATE service_orders SET cancelled_at = now() - interval '1 hour' WHERE id='${s.id}';`); await sweep(); assert.equal(await api.balance(s.client), 0)
  api.gateway.down = false; const was = api.gateway.refunds.length; await sweep(); await sweep()
  assert.deepEqual([api.gateway.refunds.length - was, await api.balance(s.client)], [1, 0])
})

test('a wallet order nobody takes goes back at once, welcome credit as welcome credit', opts, async () => {
  const client = await api.account('client', { wallet: 407, grant: 100 }); const lawyer = await lawyerAt(500)
  const placed = await api.call(client, 'POST', '/api/orders', { serviceSlug: SLUG, lawyerId: lawyer, payMethod: 'coins', clientRequestId: randomUUID(), open_offer_consent: true })
  assert.equal(placed.status, 201, JSON.stringify(placed.body)); const id = placed.body.order.id
  const credit = async () => (await api.row('accounts', client)).free_credit_paise
  assert.deepEqual([await api.balance(client), await credit()], [0, 0])
  for (let i = 0; i < 2; i++) { await api.sql(`UPDATE service_orders SET accept_deadline = now() - interval '1 second' WHERE id='${id}';`); await sweep() }
  assert.equal((await api.row('service_orders', id)).doc_status, 'cancelled')
  assert.deepEqual([await api.balance(client), await credit()], [400, 10_000], 'the ₹7 came from purchased coins')
})

test('the lock is what keeps a late payment out', opts, async () => {
  await api.withMutation(`WHEN o.assigned_lawyer_id IS NOT NULL AND o.doc_status NOT IN ('cancelled', 'refunded') THEN 'OFFER_TAKEN'`, `WHEN false THEN 'OFFER_TAKEN'`, async () => {
    const s = await asked({ wallet: 100 }); await s.take(await lawyerAt(500))
    assert.notEqual((await s.pay(s.rid)).body.error, TAKEN)
  })
})
