/** The P3b money rules over HTTP against a real database: 25% commission, the ₹7
 *  platform fee, whole-minute billing, and welcome credit on orders and add-ons. */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { dockerUp, opts, startApi, type Api } from '../testSupport/realApi'

let api: Api, admin: string
before(async () => { if (dockerUp) { api = await startApi('p3bmoney'); admin = await api.account('admin'); await api.setting('refund_coin_bonus_paise', 0) } }, { timeout: 300_000 })
after(async () => { await api?.stop() }, { timeout: 60_000 })

const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10)
const credit = async (id: string) => (await api.row('accounts', id)).free_credit_paise
const payout = async (lawyer: string) => {
  assert.equal((await api.call(admin, 'POST', '/api/admin/payouts/generate', { periodStart: day(-1), periodEnd: day(1) })).status, 200)
  return JSON.parse((await api.sql(`SELECT row_to_json(p) FROM payouts p WHERE lawyer_id='${lawyer}';`))[0]!)
}

/** A verified, online lawyer who charges ₹20 a minute for a chat. */
async function advocate() {
  const lawyer = await api.account('lawyer')
  await api.sql(`UPDATE lawyer_profiles SET is_online=true, last_seen_at=now(), consultation_fee_chat=20 WHERE account_id='${lawyer}';
    INSERT INTO lawyer_bank_details (lawyer_id) VALUES ('${lawyer}');`)
  return lawyer
}
/** Rung, answered, and running for this long. */
async function call(client: string, lawyer: string, seconds: number, maxMinutes = 10) {
  const r = await api.call(client, 'POST', '/api/consultations/initiate', { lawyerId: lawyer, type: 'chat', maxMinutes })
  assert.equal(r.status, 201, JSON.stringify(r.body))
  const id: string = r.body.consultationId
  await api.sql(`UPDATE consultations SET status='in_progress', lawyer_joined_at=now(), client_joined_at=now(), started_at=now() - interval '${seconds}.2 seconds' WHERE id='${id}';`)
  return id
}
const read = async (as: string, id: string) => (await api.call(as, 'GET', `/api/consultations/${id}`)).body
const MONEY = ['base_charge_paise', 'platform_fee_paise', 'total_charged_paise', 'grant_used_paise', 'charged_paise'] as const
const money = (b: any) => MONEY.map(k => b[k])

// ── Consultations ────────────────────────────────────────────────────────────

test('a paid two-minute chat: ₹40 and ₹7, shown the same while it runs, in the chat, and after', opts, async () => {
  const client = await api.account('client', { wallet: 500 }); const lawyer = await advocate()
  const id = await call(client, lawyer, 115)
  const expected = [4_000, 700, 4_700, 0, 4_700]
  assert.deepEqual(money(await read(client, id)), expected)
  const chat = (await api.call(client, 'GET', `/api/consultations/${id}/messages`)).body
  assert.deepEqual(money(chat), expected); assert.equal(chat.status, 'active')
  await api.call(client, 'POST', `/api/consultations/${id}/end`)
  assert.deepEqual(money(await read(client, id)), expected)
  assert.equal(await api.balance(client), 453)
  const row = await api.row('consultations', id)
  assert.equal(row.lawyer_earnings, 40); assert.equal(row.commission_percent, 25)

  const p = await payout(lawyer)
  assert.deepEqual([p.gross_amount, p.platform_fee, p.tds_amount, p.net_amount], [40, 10, 6, 24])
  assert.equal(await api.number(`SELECT commission_percent FROM payout_consultations WHERE consultation_id='${id}';`), 25)
  const stats = (await api.call(lawyer, 'GET', '/api/lawyers/me/stats')).body
  assert.deepEqual([stats.grossThisMonth, stats.platformFeeThisMonth, stats.netThisMonth], [40, 10, 24])
})

test('wholly on welcome credit: the time is counted, nothing is charged', opts, async () => {
  const client = await api.account('client', { grant: 100 }); const lawyer = await advocate()
  const id = await call(client, lawyer, 175)
  assert.deepEqual(money(await read(client, id)), [6_000, 0, 6_000, 6_000, 0])
  await api.call(client, 'POST', `/api/consultations/${id}/end`)
  assert.deepEqual(money(await read(client, id)), [6_000, 0, 6_000, 6_000, 0])
  assert.equal(await credit(client), 4_000)
})

test('the client is told of the fee in their receipt, the advocate of the time only', opts, async () => {
  const client = await api.account('client', { wallet: 500 }); const lawyer = await advocate()
  const id = await call(client, lawyer, 60)
  await api.call(client, 'POST', `/api/consultations/${id}/end`)
  const receipt = async (who: string) => (await api.notices(who)).find(n => n.title === 'Consultation completed')
  const [mine, theirs] = [await receipt(client), await receipt(lawyer)]
  assert.match(mine.message, /Charged Rs 27 \(Rs 20 \+ Rs 7 platform fee\)/)
  assert.match(theirs.message, /Rs 20 billed/)
  assert.equal((await api.call(lawyer, 'GET', '/api/consultations/lawyer?status=completed')).body[0].fee, 20)
})

test('a balance that covers a minute but not the ₹7 is refused, and says why', opts, async () => {
  const client = await api.account('client', { wallet: 25 }); const lawyer = await advocate()
  const ring = () => api.call(client, 'POST', '/api/consultations/initiate', { lawyerId: lawyer, type: 'chat', maxMinutes: 5 })
  const r = await ring()
  assert.equal(r.status, 402); assert.equal(r.body.code, 'OUT_OF_CREDIT'); assert.match(r.body.error, /₹27.*₹7 platform fee/)
  await api.sql(`UPDATE wallets SET balance = 27 WHERE account_id='${client}';`)
  const ok = await ring()
  assert.equal(ok.status, 201); assert.equal(ok.body.maxMinutes, 1); assert.equal(ok.body.platformFeePaise, 700)
})

test('a month either side of the change: each consultation keeps its own commission', opts, async () => {
  const client = await api.account('client'); const lawyer = await advocate()
  for (const pct of ['NULL', '25']) {
    await api.sql(`INSERT INTO consultations (client_id, lawyer_id, type, status, payment_status, fee_per_minute, lawyer_earnings, commission_percent, duration_seconds, started_at)
      VALUES ('${client}','${lawyer}','chat','completed','credits',20,100,${pct},60,now());`)
  }
  const stats = (await api.call(lawyer, 'GET', '/api/lawyers/me/stats')).body
  assert.deepEqual([stats.grossThisMonth, stats.platformFeeThisMonth, stats.consultationsThisMonth], [200, 45, 2])
  const p = await payout(lawyer)
  assert.deepEqual([p.gross_amount, p.platform_fee, p.transaction_count], [200, 45, 2])
})

// ── Document orders ──────────────────────────────────────────────────────────

const SLUG = 'rent-agreement-drafting'
async function shop(price = 100, o: { wallet?: number; grant?: number } = {}) {
  const client = await api.account('client', o); const lawyer = await advocate()
  await api.offering(lawyer, price)
  const buy = (payMethod = 'coins', more = {}) => api.call(client, 'POST', '/api/orders', {
    serviceSlug: SLUG, lawyerId: lawyer, payMethod, expectedPricePaise: price * 100, clientRequestId: randomUUID(), open_offer_consent: false, ...more,
  })
  return { client, lawyer, buy }
}
const RECEIPT = {
  base_charge_paise: 10_000, platform_fee_paise: 700, total_charged_paise: 10_700, platform_fee_refundable: false,
  platform_fee_note: 'Platform fee ₹7 is non-refundable, even if the order is cancelled',
}

test('a ₹100 document: the client pays ₹107, the advocate gets ₹80 before tax, the platform ₹27', opts, async () => {
  const s = await shop(100, { wallet: 500 })
  const r = await s.buy()
  assert.equal(r.status, 201, JSON.stringify(r.body))
  assert.deepEqual(r.body.order.receipt_summary, RECEIPT); assert.equal(r.body.order.pricePaise, 10_000)
  assert.equal(await api.balance(s.client), 393)
  await api.sql(`UPDATE service_orders SET doc_status='completed', delivered_at=now(), earning_paise=order_earning_paise(id) WHERE id='${r.body.order.id}';`)
  const p = await payout(s.lawyer)
  assert.deepEqual([p.gross_amount, p.platform_fee, p.tds_amount, p.net_amount], [100, 20, 16, 64])
  assert.equal(await api.number(`SELECT commission_percent FROM payout_items WHERE order_id='${r.body.order.id}';`), 20)
})

test('by card: ₹107 is asked for, shown line by line, and is what the order records', opts, async () => {
  const s = await shop()
  const r = await s.buy('razorpay')
  assert.equal(r.body.razorpay.amount, 10_700); assert.deepEqual(r.body.receipt_summary, RECEIPT)
  const paid = await api.call(s.client, 'POST', '/api/orders/razorpay/verify', api.pay(r.body.razorpay.orderId))
  assert.equal(paid.status, 200); assert.deepEqual(paid.body.order.receipt_summary, RECEIPT)
  // Cancelled: the price goes back to the card, the fee does not.
  const c = await api.call(s.client, 'POST', `/api/orders/${paid.body.order.id}/cancel`, { refundMethod: 'razorpay' })
  assert.equal(c.body.refund.amountPaise, 10_000)
  assert.deepEqual(api.gateway.refunds.filter(x => x.payment.endsWith(r.body.razorpay.orderId)).map(x => x.amount), [10_000])
})

test('a card checkout opened before the fee settles at the price it was opened at', opts, async () => {
  const s = await shop(); const r = await s.buy('razorpay')
  await api.sql(`UPDATE order_checkouts SET platform_fee_paise=0 WHERE account_id='${s.client}';`)
  const paid = await api.call(s.client, 'POST', '/api/orders/razorpay/verify', api.pay(r.body.razorpay.orderId))
  assert.equal(paid.body.order.receipt_summary.total_charged_paise, 10_000)
})

test('cancelling a coins order gives back the price and keeps the ₹7, and the ₹7 counts as revenue', opts, async () => {
  const revenue = async () => (await api.call(admin, 'GET', '/api/admin/stats')).body.mtdDocumentRevenue
  const was = await revenue()
  const s = await shop(100, { wallet: 200 }); const { body } = await s.buy()
  const c = await api.call(s.client, 'POST', `/api/orders/${body.order.id}/cancel`, {})
  assert.equal(c.body.refund.amountPaise, 10_000)
  assert.equal(await api.balance(s.client), 193)
  assert.equal(await revenue(), was + 7)
})

test('₹106 is not enough for a ₹100 document', opts, async () => {
  const s = await shop(100, { wallet: 106 }); const r = await s.buy()
  assert.equal(r.status, 402); assert.equal(r.body.code, 'INSUFFICIENT_FUNDS'); assert.match(r.body.error, /₹107/)
  assert.equal(await api.balance(s.client), 106)
})

test('the server says what the fee is, so no screen has to know it', opts, async () => {
  const { clientConfig } = await import('../lib/settings')
  const c = await clientConfig() as Record<string, unknown>
  assert.equal(c.order_platform_fee_paise, 700)
})

test('a ₹500 top-up is still 575 coins, with no fee', opts, async () => {
  const c = await api.account('client')
  const { body } = await api.call(c, 'POST', '/api/wallet/topup/order', { amountPaise: 50_000, packId: 'pack-500' })
  assert.equal(api.gateway.orders.get(body.orderId)!.amount, 50_000)
  await api.call(c, 'POST', '/api/wallet/topup/verify', api.pay(body.orderId))
  assert.equal(await api.balance(c), 575)
})

// ── Welcome credit on anything ───────────────────────────────────────────────

test('welcome credit pays for a document first, the wallet for the rest', opts, async () => {
  const s = await shop(150, { wallet: 100, grant: 100 }); const r = await s.buy()
  assert.equal(r.status, 201, JSON.stringify(r.body))
  assert.equal(await credit(s.client), 0); assert.equal(await api.balance(s.client), 43)
  // The wallet's own history still adds up, line by line.
  const lines = (await api.call(s.client, 'GET', '/api/wallet')).body.transactions.map((t: any) => [t.type, t.amount, t.balance_after])
  assert.deepEqual(lines, [['debit', 157, 43], ['credit', 100, 200]])
})

test('a document paid for with welcome credit earns the advocate the same as one paid for in coins', opts, async () => {
  const s = await shop(100, { wallet: 50, grant: 100 }); const { body } = await s.buy()
  assert.equal(await credit(s.client), 0)
  await api.sql(`UPDATE service_orders SET doc_status='completed', delivered_at=now(), earning_paise=order_earning_paise(id) WHERE id='${body.order.id}';`)
  const p = await payout(s.lawyer)
  assert.deepEqual([p.gross_amount, p.platform_fee, p.tds_amount, p.net_amount], [100, 20, 16, 64])
})

test('a refund returns welcome credit as welcome credit, never as coins', opts, async () => {
  const s = await shop(100, { wallet: 50, grant: 100 }); const { body } = await s.buy()
  assert.deepEqual([await credit(s.client), await api.balance(s.client)], [0, 43])
  await api.call(s.client, 'POST', `/api/orders/${body.order.id}/cancel`, {})
  assert.deepEqual([await credit(s.client), await api.balance(s.client)], [10_000, 43], 'the ₹7 that stays was real money')
})

test('the coins given as a refund bonus stay coins, and are not taken for welcome credit', opts, async () => {
  await api.setting('refund_coin_bonus_paise', 1000)
  try {
    const s = await shop(150, { wallet: 100, grant: 100 }); const { body } = await s.buy()
    const refund = (amountPaise?: number) => api.call(admin, 'POST', `/api/admin/orders/${body.order.id}/refund`, { reason: 'goodwill', amountPaise })
    await refund(3_000); assert.deepEqual([await credit(s.client), await api.balance(s.client)], [0, 83])
    await refund(); assert.deepEqual([await credit(s.client), await api.balance(s.client)], [10_000, 103])
  } finally { await api.setting('refund_coin_bonus_paise', 0) }
})

test("a partial refund returns the client's own money first, and the rest never exceeds what was paid", opts, async () => {
  const s = await shop(150, { wallet: 100, grant: 100 }); const { body } = await s.buy()
  const refund = (amountPaise?: number) => api.call(admin, 'POST', `/api/admin/orders/${body.order.id}/refund`, { reason: 'goodwill', amountPaise })
  assert.equal((await refund(6_000)).status, 200)
  assert.deepEqual([await credit(s.client), await api.balance(s.client)], [1_000, 93])
  assert.equal((await refund()).status, 200); await refund()
  assert.deepEqual([await credit(s.client), await api.balance(s.client)], [10_000, 93])
})

test('with no wallet yet, welcome credit still pays; without enough of it, nothing is touched', opts, async () => {
  const s = await shop(100, { grant: 107 })
  assert.equal((await s.buy()).status, 201); assert.equal(await credit(s.client), 0); assert.equal(await api.balance(s.client), 0)
  const poor = await shop(100, { grant: 100 })
  assert.equal((await poor.buy()).status, 402); assert.equal(await credit(poor.client), 10_000)
})

test('the same order twice at once spends the credit once', opts, async () => {
  const s = await shop(100, { wallet: 500, grant: 100 }); const clientRequestId = randomUUID()
  const rs = await Promise.all([1, 2, 3].map(() => s.buy('coins', { clientRequestId })))
  assert.ok(rs.every(r => r.status < 300), JSON.stringify(rs)); assert.equal(new Set(rs.map(r => r.body.order.id)).size, 1)
  assert.deepEqual([await credit(s.client), await api.balance(s.client)], [0, 493])
})

test('credit a call has reserved cannot also buy a document', opts, async () => {
  const s = await shop(100, { wallet: 20, grant: 100 })
  await call(s.client, await advocate(), 30)
  const r = await s.buy()
  assert.equal(r.status, 402); assert.match(r.body.error, /reserved for a consultation/)
  assert.equal(await credit(s.client), 10_000)
})

test('an add-on: no ₹7, welcome credit accepted, and returned as credit', opts, async () => {
  const client = await api.account('client', { wallet: 30, grant: 100 }); const lawyer = await api.account('lawyer')
  const id = await api.order({ client, lawyer, price: 500 })
  const quote = await api.call(lawyer, 'POST', `/api/orders/${id}/addons`, { amountPaise: 12_000, note: 'x' })
  const r = await api.call(client, 'POST', `/api/orders/${id}/addons/${quote.body.addon.id}/pay`, { payMethod: 'coins', expectedAmountPaise: 12_000 })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  assert.deepEqual([await credit(client), await api.balance(client)], [0, 10])
  await api.sql(`SELECT order_addon_refund('${quote.body.addon.id}','${id}','coins','${admin}');`)
  assert.deepEqual([await credit(client), await api.balance(client)], [10_000, 30])
})

test('a cheaper lawyer taking the order returns the difference by the same rule', opts, async () => {
  const s = await shop(150, { wallet: 100, grant: 100 }); const { body } = await s.buy('coins', { open_offer_consent: true })
  const other = await advocate(); await api.offering(other, 100)
  await api.call(s.lawyer, 'POST', `/api/orders/${body.order.id}/decline`, { reason: 'busy' })
  const r = await api.call(other, 'POST', `/api/orders/${body.order.id}/accept-offer`)
  assert.equal(r.status, 200, JSON.stringify(r.body))
  assert.deepEqual([await credit(s.client), await api.balance(s.client)], [0, 93])
  await api.call(admin, 'POST', `/api/admin/orders/${body.order.id}/cancel`)
  assert.deepEqual([await credit(s.client), await api.balance(s.client)], [10_000, 93])
})
