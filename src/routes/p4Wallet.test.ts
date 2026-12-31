/** The wallet's three buckets over HTTP against a real database: what is spent first,
 *  where every kind of refund goes, and what expires. */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { dockerUp, opts, startApi, type Api } from '../testSupport/realApi'

let api: Api, admin: string
before(async () => { if (dockerUp) { api = await startApi('p4wallet'); admin = await api.account('admin') } }, { timeout: 300_000 })
after(async () => { await api?.stop() }, { timeout: 60_000 })

const DAY = 86_400_000
const wallet = async (id: string) => (await api.call(id, 'GET', '/api/wallet')).body
/** [welcome, bonus, purchased], in rupees. */
const buckets = async (id: string) => {
  const { buckets: b } = await wallet(id)
  return [b.welcome.paise, b.bonus.paise, b.purchasedPaise].map(p => p / 100)
}
const give = (client: string, amount: number, more = {}) =>
  api.call(admin, 'PATCH', `/api/admin/clients/${client}/wallet`, { amount, type: 'credit', reason: 'goodwill', ...more })

async function advocate(price = 200) {
  const lawyer = await api.account('lawyer')
  await api.sql(`UPDATE lawyer_profiles SET is_online=true, last_seen_at=now(), consultation_fee_chat=20 WHERE account_id='${lawyer}';
    INSERT INTO lawyer_bank_details (lawyer_id) VALUES ('${lawyer}');`)
  await api.offering(lawyer, price)
  return lawyer
}
/** A client with ₹100 welcome, ₹50 bonus and the rest purchased. */
async function shop(price = 200, o: { welcome?: number; bonus?: number; purchased?: number } = {}) {
  const client = await api.account('client', { wallet: o.purchased ?? 500, grant: o.welcome ?? 100 })
  if (o.bonus ?? 50) assert.equal((await give(client, o.bonus ?? 50)).status, 200)
  const lawyer = await advocate(price)
  const buy = async (payMethod = 'coins', more = {}) => {
    const r = await api.call(client, 'POST', '/api/orders', { serviceSlug: 'rent-agreement-drafting', lawyerId: lawyer, payMethod, clientRequestId: randomUUID(), open_offer_consent: false, ...more })
    assert.equal(r.status, 201, JSON.stringify(r.body))
    if (payMethod === 'coins') return r.body.order.id as string
    const v = await api.call(client, 'POST', '/api/orders/razorpay/verify', api.pay(r.body.razorpay.orderId))
    assert.equal(v.status, 200); return v.body.order.id as string
  }
  return { client, lawyer, buy }
}
async function chat(client: string, lawyer: string, seconds: number) {
  const r = await api.call(client, 'POST', '/api/consultations/initiate', { lawyerId: lawyer, type: 'chat', maxMinutes: 30 })
  assert.equal(r.status, 201, JSON.stringify(r.body))
  const id: string = r.body.consultationId
  await api.sql(`UPDATE consultations SET status='in_progress', lawyer_joined_at=now(), client_joined_at=now(), started_at=now() - interval '${seconds}.2 seconds' WHERE id='${id}';`)
  return id
}

// ── Reading ──────────────────────────────────────────────────────────────────

test('one balance, three buckets, each with its own expiry; an empty one has none', opts, async () => {
  const s = await shop(200)
  const w = await wallet(s.client)
  assert.equal(w.spendablePaise, 65_000); assert.equal(w.freeCreditPaise, 15_000, 'older apps add this to walletPaise'); assert.equal(w.walletPaise, 50_000)
  const signedUp = new Date((await api.row('accounts', s.client)).created_at)
  const threeMonths = new Date(signedUp); threeMonths.setUTCMonth(threeMonths.getUTCMonth() + 3)
  assert.ok(Math.abs(Date.parse(w.buckets.welcome.expiresAt) - threeMonths.getTime()) < 4 * DAY)
  assert.ok(Math.abs(Date.parse(w.buckets.bonus.expiresAt) - Date.now() - 30 * DAY) < 60_000)
  const none = (await wallet(await api.account('client', { wallet: 5 }))).buckets
  assert.deepEqual(none, { purchasedPaise: 500, welcome: { paise: 0, expiresAt: null }, bonus: { paise: 0, expiresAt: null, lastExpiresAt: null } })
  assert.equal((await api.call(s.client, 'GET', '/api/auth/me')).body.user.freeCreditPaise, 15_000)
})

// ── Spending ─────────────────────────────────────────────────────────────────

test('a document order spends welcome, then bonus, then purchased; what is left stays where it was', opts, async () => {
  const s = await shop(99, { welcome: 110 }); await s.buy() // ₹106
  assert.deepEqual(await buckets(s.client), [4, 50, 500])
  await s.buy(); assert.deepEqual(await buckets(s.client), [0, 0, 448])
  const t = await shop(99); await t.buy(); assert.deepEqual(await buckets(t.client), [0, 44, 500])
})

test('so does a consultation, and the advocate earns on all of it', opts, async () => {
  const s = await shop(200)
  const id = await chat(s.client, s.lawyer, 9 * 60) // ₹180 = 100 + 50 + 30, and the ₹7
  assert.equal((await api.call(s.client, 'GET', `/api/consultations/${id}`)).body.grant_used_paise, 15_000)
  await api.call(s.client, 'POST', `/api/consultations/${id}/end`)
  assert.deepEqual(await buckets(s.client), [0, 0, 463])
  const c = await api.row('consultations', id)
  assert.deepEqual([c.credits_from_grant_paise, c.credits_from_promo_paise, c.credits_from_wallet_paise, c.platform_fee_paise, c.lawyer_earnings], [15_000, 5_000, 3_000, 700, 180])
})

test('a call wholly on welcome or bonus credit: free to the client, 75% to the advocate', opts, async () => {
  for (const o of [{ welcome: 100, bonus: 0 }, { welcome: 0, bonus: 100 }]) {
    const s = await shop(200, { ...o, purchased: 0 })
    const id = await chat(s.client, s.lawyer, 5 * 60)
    await api.call(s.client, 'POST', `/api/consultations/${id}/end`)
    assert.equal((await api.row('consultations', id)).lawyer_earnings, 100)
    assert.deepEqual((await buckets(s.client)).reduce((a, b) => a + b), 0)
    const day = (n: number) => new Date(Date.now() + n * DAY).toISOString().slice(0, 10)
    await api.call(admin, 'POST', '/api/admin/payouts/generate', { periodStart: day(-1), periodEnd: day(1) })
    const p = JSON.parse((await api.sql(`SELECT row_to_json(p) FROM payouts p WHERE lawyer_id='${s.lawyer}';`))[0]!)
    assert.deepEqual([p.gross_amount, p.platform_fee], [100, 25])
  }
})

test('an add-on spends in the same order', opts, async () => {
  const s = await shop(200, { bonus: 20 })
  const id = await api.order({ client: s.client, lawyer: s.lawyer, price: 400 })
  const a = await api.call(s.lawyer, 'POST', `/api/orders/${id}/addons`, { amountPaise: 15_000, title: 'Extra clause', note: 'Add a clause', turnaroundDays: 2 })
  const r = await api.call(s.client, 'POST', `/api/orders/${id}/addons/${a.body.addon.id}/pay`, { payMethod: 'coins', expectedAmountPaise: 15_000 })
  assert.equal(r.status, 200, JSON.stringify(r.body)); assert.deepEqual(await buckets(s.client), [0, 0, 470])
  await api.call(admin, 'POST', `/api/admin/orders/${id}/cancel`, {})
  assert.deepEqual(await buckets(s.client), [100, 20, 900], 'the order was paid from purchased coins, and the add-on is refunded with it')
})

test('bonus credit that expires first is spent first', opts, async () => {
  const s = await shop(200, { welcome: 0, bonus: 0 })
  await give(s.client, 100); await give(s.client, 100)
  const [first, second] = await api.sql(`SELECT id FROM wallet_promo_credits WHERE account_id='${s.client}' ORDER BY created_at;`)
  await api.sql(`UPDATE wallet_promo_credits SET expires_at = now() + interval '2 days' WHERE id='${second}';`)
  await api.sql(`SELECT debit_wallet_for_order('${randomUUID()}','${s.client}',12000,'k-${randomUUID()}');`)
  assert.deepEqual([(await api.row('wallet_promo_credits', first!)).remaining_paise, (await api.row('wallet_promo_credits', second!)).remaining_paise], [8_000, 0])
})

// ── Refunds: always what was paid less ₹7, to where it came from ─────────────

test('₹107 paid, ₹100 back, never ₹110: every way an order is refunded', opts, async () => {
  const PAST = `accept_deadline = now() - interval '1 minute'`
  const ways: Record<string, (id: string, s: { client: string; lawyer: string }) => Promise<unknown>> = {
    'client cancels': (id, s) => api.call(s.client, 'POST', `/api/orders/${id}/cancel`, {}),
    'lawyer declines': (id, s) => api.call(s.lawyer, 'POST', `/api/orders/${id}/decline`, { reason: 'too busy' }),
    'nobody accepts in time': async id => { await api.sql(`UPDATE service_orders SET ${PAST} WHERE id='${id}';`); await api.job('auto-cancel-orders') },
    'admin cancels': id => api.call(admin, 'POST', `/api/admin/orders/${id}/cancel`, {}),
    'admin refunds': id => api.call(admin, 'POST', `/api/admin/orders/${id}/refund`, { reason: 'dispute' }),
    'admin refunds in parts': async id => {
      for (const amountPaise of [3_000, 3_000]) await api.call(admin, 'POST', `/api/admin/orders/${id}/refund`, { amountPaise })
      await api.call(admin, 'POST', `/api/admin/orders/${id}/refund`, {})
    },
  }
  for (const [how, act] of Object.entries(ways)) {
    for (const paidBy of ['coins', 'razorpay']) {
      const s = await shop(100, { welcome: 0, bonus: 0, purchased: 107 })
      const id = await s.buy(paidBy)
      const left = paidBy === 'coins' ? 0 : 107
      assert.deepEqual(await buckets(s.client), [0, 0, left])
      await act(id, s); await act(id, s) // a repeat adds nothing
      assert.deepEqual(await buckets(s.client), [0, 0, left + 100], `${how}, paid by ${paidBy}`)
      const o = await api.row('service_orders', id)
      assert.deepEqual([o.refund_amount_paise, o.refund_bonus_paise ?? 0], [10_000, 0], how)
    }
  }
})

test('an order paid from all three buckets goes back to all three, and says so', opts, async () => {
  const s = await shop(200); const id = await s.buy() // 100 + 50 + 57
  assert.deepEqual(await buckets(s.client), [0, 0, 443])
  const { refundPreview } = (await api.call(s.client, 'GET', `/api/orders/${id}`)).body.order
  assert.deepEqual(refundPreview, { amountPaise: 20_000, canChooseBank: false, purchasedPaise: 5_000, bonusPaise: 5_000, welcomePaise: 10_000 })
  const expiry = (await wallet(s.client)).buckets
  const r = await api.call(s.client, 'POST', `/api/orders/${id}/cancel`, { refundMethod: 'razorpay' })
  assert.deepEqual(r.body.refund, { ok: true, method: 'coins', amountPaise: 20_000, bonusPaise: 0 }, 'the wallet is one-way')
  assert.deepEqual(await buckets(s.client), [100, 50, 493]); assert.deepEqual(api.gateway.refunds.length, 0)
  const [n] = await api.notices(s.client, 'order_refunded')
  assert.match(n.message, /₹50 to your purchased balance, ₹50 to your bonus credit and ₹100 to your welcome credit/)
  assert.equal(expiry.bonus.expiresAt, null)
})

test('a part refund gives back purchased, then bonus, then welcome, as the preview works it out', opts, async () => {
  const s = await shop(200); const id = await s.buy()
  // Loaded here: it needs the database address the API was started with.
  const { refundSplit } = await import('../lib/walletBuckets')
  const spend = async () => JSON.parse((await api.sql(`SELECT row_to_json(w) FROM welcome_credit_spends w WHERE charge_key='order_charge:${id}';`))[0]!)
  let was = await buckets(s.client)
  for (const amountPaise of [3_000, 5_000, 4_000, undefined]) {
    const expected = refundSplit(amountPaise ?? 8_000, await spend())
    await api.call(admin, 'POST', `/api/admin/orders/${id}/refund`, { amountPaise })
    const now = await buckets(s.client)
    assert.deepEqual(now.map((n, i) => (n - was[i]!) * 100), [expected.welcomePaise, expected.bonusPaise, expected.purchasedPaise])
    was = now
  }
  assert.deepEqual(was, [100, 50, 493])
})

test('paid by card: the client picks bank or wallet, and the wallet is purchased money', opts, async () => {
  const bank = await shop(100); const a = await bank.buy('razorpay')
  assert.equal((await api.call(bank.client, 'GET', `/api/orders/${a}`)).body.order.refundPreview.canChooseBank, true)
  const before = api.gateway.refunds.length
  assert.equal((await api.call(bank.client, 'POST', `/api/orders/${a}/cancel`, { refundMethod: 'razorpay' })).body.refund.method, 'razorpay')
  assert.deepEqual(api.gateway.refunds.slice(before).map(r => r.amount), [10_000]); assert.deepEqual(await buckets(bank.client), [100, 50, 500])
  const coins = await shop(100); const b = await coins.buy('razorpay')
  await api.call(coins.client, 'POST', `/api/orders/${b}/cancel`, { refundMethod: 'coins' })
  assert.equal(api.gateway.refunds.length, before + 1); assert.deepEqual(await buckets(coins.client), [100, 50, 600])
})

test('an admin cancelling a card order can send it to the bank', opts, async () => {
  const s = await shop(100); const id = await s.buy('razorpay'); const before = api.gateway.refunds.length
  await api.call(admin, 'POST', `/api/admin/orders/${id}/cancel`, { refundMethod: 'razorpay' })
  assert.equal(api.gateway.refunds.length, before + 1)
})

test('credit that expired while the order was open comes back expired, with no new life', opts, async () => {
  const s = await shop(200); const id = await s.buy()
  await api.sql(`UPDATE accounts SET created_at = now() - interval '4 months' WHERE id='${s.client}'; UPDATE wallet_promo_credits SET expires_at = now() - interval '1 hour' WHERE account_id='${s.client}';`)
  await api.call(s.client, 'POST', `/api/orders/${id}/cancel`, {})
  assert.deepEqual(await buckets(s.client), [0, 0, 493]); assert.equal((await wallet(s.client)).spendablePaise, 49_300)
  await api.job('expire-wallet-credits')
  assert.deepEqual(await api.sql(`SELECT bucket || ' ' || amount_paise FROM wallet_credit_write_offs WHERE account_id='${s.client}' ORDER BY bucket;`), ['promo 5000', 'welcome 10000'])
})

test('a pack gives its bonus once, when bought, as purchased coins; a refund adds none', opts, async () => {
  const c = await api.account('client'); const lawyer = await advocate(500)
  const { packs } = (await api.call(null, 'GET', '/api/wallet/packs')).body
  assert.deepEqual(packs.map((p: any) => [p.id, p.totalCoins]), [['pack-250', 275], ['pack-500', 575], ['pack-1000', 1200], ['pack-2500', 3100], ['pack-5000', 6400]])
  assert.deepEqual(packs.filter((p: any) => p.bestValue).map((p: any) => p.id), ['pack-5000'])
  const { body } = await api.call(c, 'POST', '/api/wallet/topup/order', { amountPaise: 500_000, packId: 'pack-5000' })
  await api.call(c, 'POST', '/api/wallet/topup/verify', api.pay(body.orderId))
  assert.deepEqual(await buckets(c), [0, 0, 6400])
  const o = await api.call(c, 'POST', '/api/orders', { serviceSlug: 'rent-agreement-drafting', lawyerId: lawyer, payMethod: 'coins', open_offer_consent: false })
  await api.call(c, 'POST', `/api/orders/${o.body.order.id}/cancel`, {})
  assert.deepEqual(await buckets(c), [0, 0, 6393])
  assert.equal((await api.call(c, 'POST', '/api/wallet/topup/order', { amountPaise: 10_000 })).status, 201, '₹100 by hand is allowed')
  assert.equal((await api.call(c, 'POST', '/api/wallet/topup/order', { amountPaise: 10_000, packId: 'pack-100' })).status, 400)
})

// ── Expiry ───────────────────────────────────────────────────────────────────

test('expired credit cannot be spent, even before the job has run', opts, async () => {
  const s = await shop(100, { purchased: 20 })
  await api.sql(`UPDATE accounts SET created_at = now() - interval '3 months 1 minute' WHERE id='${s.client}'; UPDATE wallet_promo_credits SET expires_at = now() WHERE account_id='${s.client}';`)
  assert.equal((await wallet(s.client)).spendablePaise, 2_000)
  const r = await api.call(s.client, 'POST', '/api/orders', { serviceSlug: 'rent-agreement-drafting', lawyerId: s.lawyer, payMethod: 'coins', open_offer_consent: false })
  assert.equal(r.status, 402)
  assert.equal((await api.call(s.client, 'POST', '/api/consultations/initiate', { lawyerId: s.lawyer, type: 'chat', maxMinutes: 5 })).status, 402)
})

test('the job writes off what expired, once, and leaves everything else alone', opts, async () => {
  const gone = await shop(200); const fresh = await shop(200)
  await api.sql(`UPDATE accounts SET created_at = now() - interval '4 months' WHERE id='${gone.client}';`)
  const runs = await Promise.all([api.job('expire-wallet-credits'), api.job('expire-wallet-credits')])
  assert.ok(runs.every(r => r.status === 200)); await api.job('expire-wallet-credits')
  assert.equal((await api.row('accounts', gone.client)).free_credit_paise, 0)
  assert.deepEqual(await buckets(gone.client), [0, 50, 500]); assert.deepEqual(await buckets(fresh.client), [100, 50, 500])
  assert.deepEqual(await api.sql(`SELECT bucket || ' ' || amount_paise FROM wallet_credit_write_offs WHERE account_id='${gone.client}';`), ['welcome 10000'])
  assert.equal((await api.call(null, 'POST', '/api/jobs/expire-wallet-credits')).status, 401)
})

test('credit that runs out during a call still pays for that call, and only then lapses', opts, async () => {
  const s = await shop(200, { purchased: 0, bonus: 0 })
  const id = await chat(s.client, s.lawyer, 3 * 60)
  // It began five days ago and the credit ran out since. (Not "a second from now": three
  // months before the 31st is the 30th.)
  await api.sql(`UPDATE consultations SET created_at = now() - interval '5 days' WHERE id='${id}';
    UPDATE accounts SET created_at = now() - interval '3 months 1 day' WHERE id='${s.client}';`)
  await api.job('expire-wallet-credits')
  await api.call(s.client, 'POST', `/api/consultations/${id}/end`)
  assert.equal((await api.row('consultations', id)).credits_charged_paise, 6_000)
  await api.job('expire-wallet-credits')
  assert.equal(await api.number(`SELECT amount_paise FROM wallet_credit_write_offs WHERE account_id='${s.client}';`), 4_000)
})

// ── What an admin gives ──────────────────────────────────────────────────────

test('an admin credit is bonus credit for 30 days, or purchased when putting something right', opts, async () => {
  const c = await api.account('client', { wallet: 10 })
  const r = await give(c, 75.5); assert.equal(r.body.buckets.bonus.paise, 7_550)
  assert.match((await api.notices(c))[0].message, /₹75.5 bonus credit was added.*Use it by/)
  await give(c, 40, { bucket: 'purchased' }); assert.deepEqual(await buckets(c), [0, 75.5, 50])
  const over = await api.call(admin, 'PATCH', `/api/admin/clients/${c}/wallet`, { amount: 60, type: 'debit', reason: 'mistake' })
  assert.equal(over.status, 400, 'a debit never reaches into credit')
  const detail = (await api.call(admin, 'GET', `/api/admin/clients/${c}`)).body
  assert.equal(detail.buckets.bonus.paise, 7_550)
  assert.equal(await api.number(`SELECT count(*) FROM audit_log WHERE action='ADJUST_CLIENT_WALLET' AND entity_id='${c}';`), 2)
  assert.equal((await give(await api.account('lawyer'), 5)).status, 404)
})

test('a deleted account keeps no credit', opts, async () => {
  const s = await shop(200)
  await api.sql(`UPDATE accounts SET deleted_at = now() WHERE id='${s.client}';`)
  assert.equal(await api.number(`SELECT SUM(remaining_paise) FROM wallet_promo_credits WHERE account_id='${s.client}';`), 0)
})

test('the same credit cannot pay for two things at once', opts, async () => {
  const s = await shop(100, { purchased: 0, bonus: 10 }) // ₹110: enough for one
  const body = () => ({ serviceSlug: 'rent-agreement-drafting', lawyerId: s.lawyer, payMethod: 'coins', clientRequestId: randomUUID(), open_offer_consent: false })
  const rs = await Promise.all([1, 2, 3].map(() => api.call(s.client, 'POST', '/api/orders', body())))
  assert.deepEqual(rs.map(r => r.status).sort(), [201, 402, 402]); assert.deepEqual(await buckets(s.client), [0, 3, 0])
})

test('only the server can touch the credit tables and functions', opts, async () => {
  assert.deepEqual(await api.sql(`SELECT p.proname FROM pg_proc p WHERE p.pronamespace='public'::regnamespace AND p.proname ~ '^(wallet_|welcome_credit|admin_grant|admin_addon|addon_|refund_order)'
    AND (has_function_privilege('anon', p.oid, 'execute') OR has_function_privilege('authenticated', p.oid, 'execute'));`), [])
  assert.deepEqual(await api.sql(`SELECT relname FROM pg_class WHERE relname IN ('wallet_promo_credits','wallet_credit_write_offs')
    AND (NOT relrowsecurity OR has_table_privilege('authenticated', oid, 'select') OR has_table_privilege('anon', oid, 'select'));`), [])
})
