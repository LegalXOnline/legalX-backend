/** What comes back on a refund and what a lawyer is paid, over HTTP against a
 *  real database: add-ons, held orders, one payout per order, partial refunds. */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { dockerUp, opts, startApi, type Api } from '../testSupport/realApi'

let api: Api, admin: string
before(async () => { if (dockerUp) { api = await startApi('payouts'); admin = await api.account('admin') } }, { timeout: 300_000 })
after(async () => { await api?.stop() }, { timeout: 60_000 })

const pdf = () => { const f = new FormData(); f.append('file', new Blob([new Uint8Array(Buffer.from('%PDF-1.4 x'))], { type: 'application/pdf' }), 'deed.pdf'); return f }
type Order = Partial<Parameters<Api['order']>[0]>
/** A ₹1000 order. The wallet holds ₹1000 for add-ons. */
async function setup(o: Order = {}) {
  const client = await api.account('client', { wallet: 1000 }); const lawyer = await api.account('lawyer')
  await api.sql(`INSERT INTO lawyer_bank_details (lawyer_id) VALUES ('${lawyer}');`)
  if (o.gateway) api.gateway.orders.set(o.gateway, { id: o.gateway, amount: 100_000, currency: 'INR', status: 'paid', notes: {} })
  const id = await api.order({ client, lawyer, ...o }); const at = `/api/orders/${id}`
  const ok = async (r: Promise<{ status: number; body: any }>) => { const v = await r; assert.ok(v.status < 300, JSON.stringify(v.body)); return v.body }
  return {
    client, lawyer, id, at, state: () => api.row('service_orders', id),
    /** Quotes and pays an add-on. */
    addon: async (rupees: number, by: 'coins' | 'razorpay' = 'coins') => {
      const { addon } = await ok(api.call(lawyer, 'POST', `${at}/addons`, { amountPaise: rupees * 100, note: 'stamp duty' }))
      const paid = await ok(api.call(client, 'POST', `${at}/addons/${addon.id}/pay`, { payMethod: by, expectedAmountPaise: rupees * 100 }))
      if (by === 'razorpay') { api.pay(paid.razorpay.orderId); assert.equal((await api.captured(paid.razorpay.orderId)).status, 200) }
      return { id: addon.id as string, gateway: paid.razorpay?.orderId as string }
    },
    /** Delivered and accepted: what makes it payable. */
    deliver: async () => { await ok(api.call(lawyer, 'POST', `${at}/deliver`, pdf())); await ok(api.call(client, 'POST', `${at}/approve`)) },
    refund: (body: object = {}) => api.call(admin, 'POST', `/api/admin/orders/${id}/refund`, body),
    hold: () => api.sql(`UPDATE service_orders SET earning_hold=true WHERE id='${id}';`),
    release: () => api.call(admin, 'POST', `/api/admin/orders/${id}/release-earning`),
    payout: async (which = PERIOD): Promise<any> => {
      const r = await api.sql(`SELECT row_to_json(p) FROM payouts p WHERE lawyer_id='${lawyer}' AND period_start='${which[0]}' AND period_end='${which[1]}';`)
      return r[0] ? JSON.parse(r[0]) : null
    },
    /** Live listings of this order, over every payout. */
    listed: () => api.number(`SELECT count(*) FROM payout_items i JOIN payouts p ON p.id=i.payout_id WHERE i.order_id='${id}' AND i.released_at IS NULL AND p.status <> 'cancelled';`),
  }
}
const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10)
const PERIOD: [string, string] = [day(-3), day(1)]
const WIDER: [string, string] = [day(-10), day(2)]
const generate = (p = PERIOD) => api.call(admin, 'POST', '/api/admin/payouts/generate', { periodStart: p[0], periodEnd: p[1] })
const mark = (id: string, status = 'paid') => api.call(admin, 'PATCH', `/api/admin/payouts/${id}/status`, { status, bankRef: 'UTR1' })
/** The migration again, as after a deploy: its corrections must find old rows. */
const rerunMigration = () => api.withMutation('-- Whom to tell about an offer.', '-- Whom to tell about an offer:', () => {})
const cardRefunds = (gw: string) => api.gateway.refunds.filter(r => r.payment === `pay_${gw}`).map(r => r.amount)

// ── C1. Add-ons come back with a full refund ─────────────────────────────────

test('a full refund returns the order and every paid add-on, once', opts, async () => {
  const s = await setup(); await s.addon(200); await s.addon(50, 'razorpay')
  await api.call(s.lawyer, 'POST', `${s.at}/addons`, { amountPaise: 9_900, note: 'never paid' })
  assert.equal(await api.balance(s.client), 800)
  const taps = await Promise.all([1, 2, 3].map(() => s.refund())); assert.ok(taps.some(r => r.status === 200))
  const again = await s.refund(); assert.equal(again.body.refund.duplicate, true, JSON.stringify(again.body))
  assert.equal(await api.balance(s.client), 1000 + 1000 + 50)
  assert.equal((await api.notices(s.client, 'addon_refunded')).length, 2)
  const shown = (await api.call(s.client, 'GET', `${s.at}/addons`)).body.addons
  assert.equal(shown.filter((a: any) => a.refundedAt).length, 2)
})

test('to the card when asked: each payment gets its own money back, coins stay coins', opts, async () => {
  const s = await setup({ gateway: 'order_card_all' }); await s.addon(200); const card = await s.addon(50, 'razorpay')
  assert.equal((await s.refund({ method: 'razorpay' })).status, 200); await s.refund({ method: 'razorpay' })
  assert.deepEqual([cardRefunds('order_card_all'), cardRefunds(card.gateway)], [[100_000], [5_000]])
  assert.equal(await api.balance(s.client), 1000)
})

test('an admin cancel returns add-ons too', opts, async () => {
  const s = await setup(); await s.addon(200)
  assert.equal((await api.call(admin, 'POST', `/api/admin/orders/${s.id}/cancel`)).status, 200)
  assert.equal(await api.balance(s.client), 2000)
})

test('a partial refund leaves add-ons alone', opts, async () => {
  const s = await setup(); await s.addon(200); await s.refund({ amountPaise: 30_000 })
  assert.equal(await api.balance(s.client), 800 + 300)
  await s.refund(); assert.equal(await api.balance(s.client), 2000)
})

test('the gateway down half way: the job finishes the add-on and the order, once', opts, async () => {
  const s = await setup({ gateway: 'order_card_down' }); const card = await s.addon(50, 'razorpay')
  await api.sql(`UPDATE order_addon_quotes SET refund_method='razorpay' WHERE id='${card.id}';`)
  api.gateway.down = true
  try { assert.equal((await api.call(admin, 'POST', `/api/admin/orders/${s.id}/cancel`)).body.refund.ok, false) } finally { api.gateway.down = false }
  assert.equal((await s.state()).refund_amount_paise, null)
  await api.sql(`UPDATE service_orders SET cancelled_at = now() - interval '1 hour' WHERE id='${s.id}';`)
  await api.job('auto-cancel-orders'); await api.job('auto-cancel-orders')
  assert.deepEqual(cardRefunds(card.gateway), [5_000], 'by card, as it was started')
  assert.equal(await api.balance(s.client), 1000 + 1000)
})

test('mutation: the add-on credit is once because the refund is marked with it', opts, async () => {
  const s = await setup(); const a = await s.addon(200)
  const call = () => api.sql(`SELECT order_addon_refund('${a.id}','${s.id}','coins','${admin}')->>'duplicate';`)
  assert.deepEqual([await call(), await call()], [['false'], ['true']]); assert.equal(await api.balance(s.client), 1000)
  await api.withMutation(`UPDATE order_addon_quotes SET refunded_at = now(), refund_method = p_method WHERE id = a.id`, `UPDATE order_addon_quotes SET refund_method = p_method WHERE id = a.id`, async () => {
    const t = await setup(); const b = await t.addon(200); await api.sql(`SELECT order_addon_refund('${b.id}','${t.id}','coins','${admin}');`)
    await assert.rejects(() => api.sql(`SELECT order_addon_refund('${b.id}','${t.id}','coins','${admin}');`), 'the ledger key is the second guard')
  })
})

test('a card add-on with no gateway order on record comes back as coins, and does not block the order', opts, async () => {
  const s = await setup({ gateway: 'order_card_legacy' }); const a = await s.addon(50, 'razorpay')
  await api.sql(`UPDATE order_addon_quotes SET gateway_order_id=NULL, gateway_settled_at=NULL WHERE id='${a.id}';`)
  await rerunMigration()
  // Its webhook, redelivered after the change.
  assert.equal((await api.captured(a.gateway)).status, 200); assert.equal(await api.balance(s.client), 1000, 'already paid: not returned as well')
  assert.equal((await s.refund({ method: 'razorpay' })).status, 200)
  assert.deepEqual(cardRefunds('order_card_legacy'), [100_000]); assert.equal(await api.balance(s.client), 1050)
})

test('a card that will not take the add-on back: asking for coins is the way out, only if nothing was sent', opts, async () => {
  const s = await setup(); const a = await s.addon(50, 'razorpay')
  await api.sql(`UPDATE order_addon_quotes SET refund_method='razorpay' WHERE id='${a.id}';`)
  assert.equal((await s.refund({ method: 'coins' })).status, 200)
  assert.deepEqual(cardRefunds(a.gateway), []); assert.equal(await api.balance(s.client), 1000 + 1000 + 50)
  // The crash between sending it to the card and writing that down.
  const t = await setup(); const b = await t.addon(50, 'razorpay')
  await api.sql(`UPDATE order_addon_quotes SET refund_method='razorpay' WHERE id='${b.id}';`)
  api.gateway.refunds.push({ payment: `pay_${b.gateway}`, amount: 5_000, receipt: `ad_${b.id.replace(/-/g, '')}` })
  assert.equal((await t.refund({ method: 'coins' })).status, 200)
  assert.deepEqual(cardRefunds(b.gateway), [5_000]); assert.equal(await api.balance(t.client), 2000, 'not again as coins')
})

test('a partly refunded order that is then cancelled is finished by the job if the rest fails', opts, async () => {
  const s = await setup({ gateway: 'order_card_part' }); await s.refund({ method: 'razorpay', amountPaise: 30_000 })
  api.gateway.down = true
  try { await api.call(admin, 'POST', `/api/admin/orders/${s.id}/cancel`) } finally { api.gateway.down = false }
  assert.equal((await s.state()).full_refund_due, true)
  await api.sql(`UPDATE service_orders SET cancelled_at = now() - interval '1 hour' WHERE id='${s.id}';`)
  await api.job('auto-cancel-orders'); await api.job('auto-cancel-orders')
  assert.deepEqual(cardRefunds('order_card_part'), [30_000, 70_000]); assert.equal((await s.state()).full_refund_due, false)
})

test('a refund sent but never recorded: delivery does not pay the lawyer in full', opts, async () => {
  const s = await setup()
  await api.withMutation(`  UPDATE service_orders
     SET refund_amount_paise = p_total`, `  RAISE EXCEPTION 'crash'; UPDATE service_orders
     SET refund_amount_paise = p_total`, async () => assert.equal((await s.refund({ amountPaise: 40_000 })).status, 500))
  assert.equal(await api.balance(s.client), 1000 + 400)
  await s.deliver(); await generate(); assert.equal(await s.listed(), 0)
  await api.sql(`UPDATE service_orders SET refund_locked_at='1970-01-01' WHERE id='${s.id}';`)
  assert.equal((await s.release()).body.code, 'REFUND_UNFINISHED')
  assert.equal((await s.refund({ amountPaise: 40_000 })).status, 200)
  assert.equal(await api.balance(s.client), 1000 + 400, 'found, not paid again')
  assert.equal((await s.state()).earning_hold, true, 'delivered meanwhile: a release dates it')
  assert.equal((await s.state()).earning_paise, 60_000); assert.equal((await s.release()).status, 200)
})

test('a second refund sent but not recorded also blocks release', opts, async () => {
  const s = await setup({ status: 'completed' }); await s.refund({ amountPaise: 30_000 }); await s.release()
  await api.withMutation(`  UPDATE service_orders
     SET refund_amount_paise = p_total`, `  RAISE EXCEPTION 'crash'; UPDATE service_orders
     SET refund_amount_paise = p_total`, async () => assert.equal((await s.refund({ amountPaise: 20_000 })).status, 500))
  await api.sql(`UPDATE service_orders SET refund_locked_at='1970-01-01' WHERE id='${s.id}';`)
  assert.equal((await s.release()).body.code, 'REFUND_UNFINISHED')
  await s.refund({ amountPaise: 20_000 })
  assert.equal((await s.state()).earning_paise, 50_000); assert.equal(await api.balance(s.client), 1000 + 500)
})

test('the job finishes a refund that crashed after a part of it: the lawyer stays unpaid if the rest crashes too', opts, async () => {
  const s = await setup(); const crash = [`  UPDATE service_orders
     SET refund_amount_paise = p_total`, `  IF p_total > 30000 OR p_expected > 0 THEN RAISE EXCEPTION 'crash'; END IF; UPDATE service_orders
     SET refund_amount_paise = p_total`] as const
  await api.withMutation(crash[0], crash[1].replace('p_total > 30000 OR p_expected > 0', 'true'), async () => { await s.refund({ amountPaise: 30_000 }) })
  await api.sql(`UPDATE service_orders SET refund_locked_at='1970-01-01' WHERE id='${s.id}';`)
  await api.withMutation(crash[0], crash[1], async () => { await s.refund() })
  const o = await s.state(); assert.deepEqual([o.refund_amount_paise, o.refund_pending, o.earning_hold], [30_000, true, true])
  await api.sql(`UPDATE service_orders SET refund_locked_at='1970-01-01' WHERE id='${s.id}';`)
  assert.equal((await s.refund()).status, 200); assert.equal(await api.balance(s.client), 2000)
})

test('a refund the old code left unrecorded is marked by the migration', opts, async () => {
  const s = await setup({ status: 'completed' })
  await api.sql(`UPDATE service_orders SET refund_method='coins', earning_hold=true WHERE id='${s.id}'; ALTER TABLE service_orders DROP COLUMN refund_pending;`)
  await rerunMigration(); assert.equal((await s.release()).body.code, 'REFUND_UNFINISHED')
})

test('a card that refuses the refund: nothing is stuck, and coins pay it once', opts, async () => {
  const s = await setup({ gateway: 'order_card_dead', status: 'completed' })
  api.gateway.refuses = true
  try { assert.equal((await s.refund({ method: 'razorpay' })).status, 400) } finally { api.gateway.refuses = false }
  assert.equal((await s.release()).status, 200, 'the admin may decide the lawyer keeps it')
  assert.equal((await s.refund({ method: 'coins' })).status, 200); await s.refund({ method: 'coins' })
  assert.deepEqual(cardRefunds('order_card_dead'), []); assert.equal(await api.balance(s.client), 2000)
})

test('a partial refund before delivery needs no release, unless there is a dispute', opts, async () => {
  const s = await setup(); await s.refund({ amountPaise: 10_000 }); assert.equal((await s.state()).earning_hold, false)
  await s.deliver(); await generate(); assert.equal(Number((await s.payout()).gross_amount), 900)
  const t = await setup(); await api.call(t.client, 'POST', `${t.at}/report-problem`, { reason: 'no reply for days' })
  await t.refund({ amountPaise: 10_000 }); assert.equal((await t.state()).earning_hold, true)
})

test('an add-on cannot be paid while a refund is running', opts, async () => {
  const s = await setup()
  const { addon } = (await api.call(s.lawyer, 'POST', `${s.at}/addons`, { amountPaise: 20_000, note: 'x' })).body
  await api.sql(`UPDATE service_orders SET refund_locked_at = now() WHERE id='${s.id}';`)
  assert.equal((await api.call(s.client, 'POST', `${s.at}/addons/${addon.id}/pay`, { payMethod: 'coins', expectedAmountPaise: 20_000 })).body.code, 'ORDER_SETTLED')
  assert.equal(await api.balance(s.client), 1000)
})

// ── C4. A partial refund lowers the earning ──────────────────────────────────

test('refunding a quarter of what was paid lowers earning, fee and TDS by a quarter', opts, async () => {
  const s = await setup(); await s.addon(200); await s.deliver()
  assert.equal((await s.state()).earning_paise, 120_000)
  await s.refund({ amountPaise: 30_000 })
  const o = await s.state(); assert.deepEqual([o.earning_paise, o.earning_hold], [90_000, true])
  assert.equal((await s.release()).status, 200); await generate()
  const p = await s.payout()
  assert.deepEqual([p.gross_amount, p.platform_fee, p.tds_amount, p.net_amount].map(Number), [900, 180, 144, 576])
})

test('the same when the refund comes before delivery, and after a full refund nothing is owed', opts, async () => {
  const s = await setup(); await s.refund({ amountPaise: 25_000 }); await s.deliver()
  assert.equal((await s.state()).earning_paise, 75_000)
  await api.withMutation(`COALESCE(o.price_snapshot_paise, 0) - COALESCE(o.refund_amount_paise, 0)`, `COALESCE(o.price_snapshot_paise, 0)`, async () => {
    const m = await setup(); await m.refund({ amountPaise: 25_000 }); await m.deliver(); assert.equal((await m.state()).earning_paise, 100_000, 'only that term lowers it')
  })
  await s.refund(); assert.equal((await s.state()).earning_paise, 0)
  await s.release(); await generate(); assert.equal(await s.listed(), 0)
})

test('already paid out: the earning stands, and the correction covers order and add-on', opts, async () => {
  const s = await setup(); await s.addon(200); await s.deliver(); await generate()
  assert.equal((await mark((await s.payout()).id)).status, 200)
  await s.refund(); await s.refund()
  assert.equal((await s.state()).earning_paise, 120_000)
  assert.equal(await api.number(`SELECT sum(amount_paise) FROM order_earning_adjustments WHERE order_id='${s.id}';`), -120_000)
  assert.equal(await api.number(`SELECT count(*) FROM order_earning_adjustments WHERE order_id='${s.id}';`), 2)
})

test('the migration lowers earnings of orders partly refunded before it', opts, async () => {
  const s = await setup({ status: 'completed' })
  await api.sql(`UPDATE service_orders SET refund_amount_paise=40000, earning_hold=true WHERE id='${s.id}';`)
  await rerunMigration()
  assert.equal((await s.state()).earning_paise, 60_000)
})

// ── C2. A held order blocks its payout ───────────────────────────────────────

test('a payout holding a held order is neither sent nor paid; generating again leaves it out', opts, async () => {
  const s = await setup({ status: 'completed' }); const second = await api.order({ client: s.client, lawyer: s.lawyer, status: 'completed', price: 500 })
  await generate(); const p = await s.payout(); assert.equal(Number(p.gross_amount), 1500)
  await s.hold()
  for (const status of ['paid', 'processing']) {
    const r = await mark(p.id, status)
    assert.deepEqual([r.status, r.body.code, r.body.orders], [409, 'PAYOUT_ORDER_HELD', [(await s.state()).order_number]])
  }
  assert.equal((await s.payout()).status, 'pending'); assert.equal((await api.row('service_orders', second)).earning_settled, false)
  await generate(); assert.equal(Number((await s.payout()).gross_amount), 500); assert.equal(await s.listed(), 0)
  assert.equal((await mark(p.id)).status, 200)
  assert.deepEqual([(await api.row('service_orders', second)).earning_settled, (await s.state()).earning_settled], [true, false])
  // Released after its period was paid: due in a later one, not lost.
  await api.sql(`UPDATE service_orders SET payable_at = now() - interval '2 days' WHERE id='${s.id}';`)
  await s.release(); const later: [string, string] = [day(0), day(0)]
  await generate(later); assert.equal(Number((await s.payout(later)).gross_amount), 1000)
})

test('the only order is held: generating again empties the payout instead of leaving the old amount', opts, async () => {
  const s = await setup({ status: 'completed' }); await generate(); await s.hold(); await generate()
  const p = await s.payout(); assert.deepEqual([p.status, Number(p.net_amount), await s.listed()], ['cancelled', 0, 0])
  await s.release(); await generate()
  const back = await s.payout(); assert.deepEqual([back.status, Number(back.gross_amount)], ['pending', 1000])
})

test('a hold placed as the payout is being paid: one waits for the other', opts, async () => {
  const s = await setup({ status: 'completed' }); await generate(); const p = await s.payout()
  const holding = await api.hold(`UPDATE service_orders SET earning_hold=true WHERE id='${s.id}';`)
  assert.equal((await mark(p.id)).body.code, 'PAYOUT_ORDER_HELD'); await holding.done
  await api.withMutation(`IF v_held IS NOT NULL THEN`, `IF false THEN`, async () => assert.equal((await mark(p.id)).status, 200, 'the check is what refuses it'))
})

test('an amount that changed after generating cannot be paid until it is generated again', opts, async () => {
  const s = await setup({ status: 'completed' }); await generate(); const p = await s.payout()
  await s.refund({ amountPaise: 20_000 }); await s.release()
  assert.equal((await mark(p.id)).body.code, 'PAYOUT_OUT_OF_DATE')
  await generate(); assert.equal((await mark(p.id)).status, 200); assert.equal(Number((await s.payout()).gross_amount), 800)
})

test('money already being sent is money paid: a later problem or refund is a correction, not a recount', opts, async () => {
  const s = await setup({ status: 'completed' }); await generate(); const p = await s.payout()
  assert.equal((await mark(p.id, 'processing')).status, 200)
  await s.refund({ amountPaise: 30_000 })
  assert.equal((await s.state()).earning_paise, 100_000)
  assert.equal(await api.number(`SELECT sum(amount_paise) FROM order_earning_adjustments WHERE order_id='${s.id}';`), -30_000)
  await generate(); assert.equal(Number((await s.payout()).gross_amount), 1000)
  assert.equal((await mark(p.id)).status, 200)
  await s.release(); await generate(WIDER); assert.equal(await s.payout(WIDER), null)
  assert.equal((await api.call(admin, 'PATCH', `/api/admin/payouts/${p.id}/hold`, { reason: 'too late' })).status, 400)
  // Unless the bank returned it: then it is owed again.
  await api.sql(`UPDATE service_orders SET refund_locked_at=now() WHERE id='${s.id}';`)
  assert.equal((await mark(p.id, 'pending')).body.code, 'REFUND_RUNNING')
  await api.sql(`UPDATE service_orders SET refund_locked_at='1970-01-01' WHERE id='${s.id}';`)
  assert.equal((await mark(p.id, 'pending')).status, 200)
  assert.deepEqual([(await s.state()).earning_settled, (await s.state()).earning_paise], [false, 70_000])
})

test('a transfer that failed: the order is owed again, less what was refunded, with nothing left to recover', opts, async () => {
  const s = await setup({ status: 'completed' }); await generate(); const p = await s.payout(); await mark(p.id, 'processing')
  await s.refund({ amountPaise: 30_000 }); assert.equal((await mark(p.id, 'pending')).status, 200)
  const o = await s.state(); assert.deepEqual([o.earning_settled, o.earning_hold, o.earning_paise], [false, true, 70_000])
  assert.equal(await api.number(`SELECT sum(amount_paise) FROM order_earning_adjustments WHERE order_id='${s.id}';`), 0)
  assert.equal((await mark(p.id)).body.code, 'PAYOUT_ORDER_HELD')
  await s.release(); await generate(); assert.equal((await mark(p.id)).status, 200); assert.equal(Number((await s.payout()).gross_amount), 700)
  // The same by way of a hold, with a problem reported while it was being sent.
  const t = await setup({ status: 'completed' }); await generate(); const q = await t.payout(); await mark(q.id, 'processing')
  assert.equal((await api.call(t.client, 'POST', `${t.at}/report-problem`, { reason: 'the name is wrong' })).status, 200)
  assert.equal((await api.call(admin, 'PATCH', `/api/admin/payouts/${q.id}/hold`, { reason: 'bank bounced it' })).status, 200)
  assert.deepEqual([(await t.payout()).status, (await t.state()).earning_settled, (await t.state()).earning_hold], ['held', false, true])
})

test('old rows: paid while held, or made out without listing the order', opts, async () => {
  const s = await setup({ status: 'completed' }); await generate(); const p = await s.payout()
  await api.sql(`UPDATE payouts SET status='paid' WHERE id='${p.id}'; UPDATE service_orders SET earning_hold=true, refund_amount_paise=20000 WHERE id='${s.id}';`)
  await rerunMigration(); await rerunMigration()
  const o = await s.state(); assert.deepEqual([o.earning_settled, o.earning_paise], [true, 100_000])
  assert.deepEqual(await api.sql(`SELECT amount_paise FROM order_earning_adjustments WHERE order_id='${s.id}';`), ['-20000'])
  const t = await setup({ status: 'completed' }); await generate(); const q = await t.payout()
  await api.sql(`DELETE FROM payout_items WHERE payout_id='${q.id}';`)
  assert.equal((await mark(q.id)).body.code, 'PAYOUT_OUT_OF_DATE')
  await generate(); assert.equal((await mark(q.id)).status, 200); assert.equal((await t.state()).earning_settled, true)
})

test('more consultations than one page: nobody is dropped from the period', opts, async () => {
  const s = await setup({ status: 'new' }); const cols = await api.sql(`SELECT column_name FROM information_schema.columns WHERE table_name='consultations' AND column_name IN ('client_id','client_account_id','account_id');`)
  await api.sql(`INSERT INTO consultations (${cols[0]}, lawyer_id, type, fee_per_minute, status, lawyer_earnings) SELECT '${s.client}','${s.lawyer}','chat',1,'completed',1 FROM generate_series(1,2300);`)
  await generate(); const p = await s.payout()
  await api.sql(`DELETE FROM consultations WHERE lawyer_id='${s.lawyer}';`)
  assert.deepEqual([Number(p.gross_amount), p.transaction_count], [2300, 2300])
})

// ── C3. One payout per order ─────────────────────────────────────────────────

test('overlapping periods, even generated at once: each order is in one payout', opts, async () => {
  const s = await setup({ status: 'completed' })
  await Promise.all([generate(PERIOD), generate(WIDER), generate(PERIOD), generate(WIDER)])
  assert.equal(await s.listed(), 1)
  const gross = [await s.payout(PERIOD), await s.payout(WIDER)].filter(p => p && p.status !== 'cancelled').map(p => Number(p.gross_amount))
  assert.deepEqual(gross, [1000])
  await assert.rejects(() => api.sql(`WITH p AS (INSERT INTO payouts (lawyer_id, period_start, period_end) VALUES ('${s.lawyer}','2020-01-01','2020-01-02') RETURNING id)
    INSERT INTO payout_items (payout_id, order_id) SELECT id, '${s.id}' FROM p;`), 'the database itself refuses a second listing')
})

test('listed in a payout on delivery, before acceptance counted, then revised: still one payout, one payment', opts, async () => {
  const s = await setup({ status: 'delivered' })
  await api.sql(`UPDATE service_orders SET delivered_at = now() - interval '5 days', payable_at = now() - interval '5 days' WHERE id='${s.id}';`)
  const first: [string, string] = [day(-7), day(-4)]; const next: [string, string] = [day(-3), day(3)]
  await generate(first); const p = await s.payout(first)
  assert.equal((await api.call(s.client, 'POST', `${s.at}/request-revision`, { note: 'fix the name' })).status, 200)
  await s.deliver(); await generate(next)
  assert.equal(await s.payout(next), null); assert.equal(await s.listed(), 1)
  assert.equal((await mark(p.id)).status, 200); await generate(next)
  assert.equal(await s.payout(next), null, 'paid once')
})

test('a cancelled payout lets go of its orders; a paid one never does', opts, async () => {
  const s = await setup({ status: 'completed' }); await generate(PERIOD); const p = await s.payout()
  await mark(p.id, 'cancelled'); await generate(WIDER)
  assert.equal(Number((await s.payout(WIDER)).gross_amount), 1000)
  assert.equal((await mark(p.id)).body.code, 'PAYOUT_OUT_OF_DATE', 'the cancelled one cannot be revived with the order in it')
  assert.equal((await mark((await s.payout(WIDER)).id)).status, 200); await generate(PERIOD)
  assert.equal((await s.payout(PERIOD)).status, 'cancelled')
})

test('orders that changed while a payout was being worked out are not saved at the old amount', opts, async () => {
  const s = await setup({ status: 'completed' })
  const save = (paise: number) => api.sql(`SELECT payout_save('{"lawyer_id":"${s.lawyer}","period_start":"${PERIOD[0]}","period_end":"${PERIOD[1]}","gross_amount":1000,"platform_fee":200,"tds_amount":160,"net_amount":640,"transaction_count":1,"status":"pending"}','[{"order_id":"${s.id}","amount_paise":${paise}}]')->>'code';`)
  assert.deepEqual(await save(90_000), ['ORDERS_CHANGED']); assert.equal(await s.payout(), null)
  assert.deepEqual(await save(100_000), []); assert.equal(await s.listed(), 1)
})

test('orders already listed twice when the migration runs keep the payout that went furthest', opts, async () => {
  const s = await setup({ status: 'completed' })
  await api.sql(`DROP INDEX payout_items_one_payout_uidx;
    WITH p AS (INSERT INTO payouts (lawyer_id, period_start, period_end, status) VALUES ('${s.lawyer}','2021-01-01','2021-01-31','pending'), ('${s.lawyer}','2021-01-01','2021-02-28','paid') RETURNING id)
    INSERT INTO payout_items (payout_id, order_id, amount_paise) SELECT id, '${s.id}', 100000 FROM p;`)
  await rerunMigration()
  assert.deepEqual(await api.sql(`SELECT p.status FROM payout_items i JOIN payouts p ON p.id=i.payout_id WHERE i.order_id='${s.id}' AND i.released_at IS NULL;`), ['paid'])
  await generate(); assert.equal(await s.payout(), null)
})
