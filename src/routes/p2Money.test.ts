/** The P2 batch's revenue, tax and reporting fixes, over HTTP against a real database. */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { dockerUp, opts, startApi, type Api } from '../testSupport/realApi'

let api: Api, admin: string
before(async () => { if (dockerUp) { api = await startApi('p2money'); admin = await api.account('admin') } }, { timeout: 300_000 })
after(async () => { await api?.stop() }, { timeout: 60_000 })

const stats = async () => (await api.call(admin, 'GET', '/api/admin/stats')).body
const analytics = async () => (await api.call(admin, 'GET', '/api/admin/analytics')).body
/** Midnight in India at the start of this month, and its key. */
const IST = `(date_trunc('month', now() AT TIME ZONE 'Asia/Kolkata') AT TIME ZONE 'Asia/Kolkata')`
const istMonth = () => new Date(Date.now() + 5.5 * 3_600_000).toISOString().slice(0, 7)
const consult = (client: string, lawyer: string, o: { charged?: number; earnings?: number; at?: string; status?: string; copies?: number } = {}) => api.sql(`
  INSERT INTO consultations (client_id, lawyer_id, type, status, payment_status, fee_per_minute, credits_charged_paise, lawyer_earnings, duration_seconds, started_at, created_at)
  SELECT '${client}','${lawyer}','voice','${o.status ?? 'completed'}','credits',10,${(o.charged ?? 0) * 100},${o.earnings ?? 0},60,${o.at ?? 'now()'},${o.at ?? 'now()'} FROM generate_series(1,${o.copies ?? 1});`)

test('BUG-013: revenue counts coins charged and completed documents, less refunds', opts, async () => {
  const client = await api.account('client'); const lawyer = await api.account('lawyer')
  await consult(client, lawyer, { charged: 300 })
  await api.order({ client, lawyer, status: 'completed', price: 1000 })
  await api.order({ client, lawyer, status: 'in_progress', price: 700 })
  assert.deepEqual([(await stats()).mtdRevenue, (await stats()).mtdConsultationRevenue, (await stats()).mtdDocumentRevenue], [1300, 300, 1000])

  const refunded = await api.order({ client, lawyer, status: 'completed', price: 500 })
  await api.sql(`UPDATE service_orders SET refund_amount_paise=20000 WHERE id='${refunded}';`)
  assert.equal((await stats()).mtdRevenue, 1600)
  const a = await analytics(); const m = istMonth()
  assert.deepEqual([a.revenueByMonth[m], a.consultRevenue[m], a.docRevenue[m], a.totals.totalRevenue], [1600, 300, 1300, 1600])
})

test('BUG-044: 1500 consultations are all counted, for the admin and for the lawyer', opts, async () => {
  const client = await api.account('client'); const lawyer = await api.account('lawyer')
  const [was, before] = [(await stats()).mtdRevenue, await analytics()]
  await consult(client, lawyer, { charged: 10, earnings: 5, copies: 1500 })
  assert.equal((await stats()).mtdRevenue, was + 15_000)
  const now = await analytics()
  assert.equal(now.totals.consultations, before.totals.consultations + 1500)
  assert.equal(now.consultByType.voice, before.consultByType.voice + 1500)
  const mine = (await api.call(lawyer, 'GET', '/api/lawyers/me/stats')).body
  assert.deepEqual([mine.consultationsThisMonth, mine.minutesThisMonth, mine.grossThisMonth, mine.totalHandled], [1500, 1500, 7500, 1500])
})

test('BUG-044: a month begins at midnight in India', opts, async () => {
  const client = await api.account('client'); const lawyer = await api.account('lawyer')
  const [was, before] = [(await stats()).mtdRevenue, await analytics()]
  await consult(client, lawyer, { charged: 100, earnings: 40, at: `${IST} - interval '1 minute'` })
  await consult(client, lawyer, { charged: 7, earnings: 3, at: `${IST} + interval '1 second'` })
  assert.equal((await stats()).mtdRevenue, was + 7)
  const after = await analytics(); const [last, current] = after.months.slice(-2)
  assert.equal(current, istMonth()); assert.equal(after.months.length, 6)
  assert.equal(after.revenueByMonth[current] - before.revenueByMonth[current], 7)
  assert.equal(after.revenueByMonth[last] - before.revenueByMonth[last], 100)
  assert.equal((await api.call(lawyer, 'GET', '/api/lawyers/me/stats')).body.grossThisMonth, 3)
})

test('BUG-044: the dashboard keeps every field it had', opts, async () => {
  const a = await analytics()
  assert.deepEqual(Object.keys(a).sort(), ['clientSignups', 'consultByType', 'consultRevenue', 'docRevenue', 'lawyerSignups', 'leaderboard', 'months', 'revenueByMonth', 'totals'])
  assert.ok(a.clientSignups[istMonth()] >= 1); assert.ok(a.lawyerSignups[istMonth()] >= 1)
  assert.deepEqual(Object.keys(a.totals).sort(), ['consultations', 'disputeRate', 'disputes', 'totalRevenue'])
})

// ── BUG-014: PAN and bank details through the settings form ──────────────────

const save = (lawyer: string, body: object) => api.call(lawyer, 'PATCH', '/api/lawyers/settings', body)
const column = async (lawyer: string, table: string, name: string) =>
  JSON.parse((await api.sql(`SELECT to_json(${name}) FROM ${table} WHERE ${table === 'lawyer_profiles' ? 'account_id' : 'lawyer_id'}='${lawyer}';`))[0] ?? 'null')

test('BUG-014: a PAN has to look like one', opts, async () => {
  const lawyer = await api.account('lawyer')
  assert.equal((await save(lawyer, { panNumber: 'x' })).status, 400)
  assert.equal(await column(lawyer, 'lawyer_profiles', 'pan_number'), null)
  assert.equal((await save(lawyer, { panNumber: 'abcde1234f' })).status, 200)
  assert.equal(await column(lawyer, 'lawyer_profiles', 'pan_number'), 'ABCDE1234F')
  assert.equal((await save(lawyer, { panNumber: null, bio: 'b' })).status, 200)
  assert.equal(await column(lawyer, 'lawyer_profiles', 'pan_number'), null)
})

test('BUG-014: a junk PAN saved before the check earns no lower tax, and does not block the rest of the form', opts, async () => {
  const lawyer = await api.account('lawyer')
  await api.sql(`UPDATE lawyer_profiles SET pan_number='x' WHERE account_id='${lawyer}'; INSERT INTO lawyer_bank_details (lawyer_id) VALUES ('${lawyer}');`)
  assert.equal((await save(lawyer, { panNumber: 'x', bio: 'new' })).status, 200)
  assert.equal((await api.call(lawyer, 'GET', '/api/lawyers/me/stats')).body.tdsRate, 20)
  await consult(await api.account('client'), lawyer, { charged: 100, earnings: 100 })
  const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10)
  assert.equal((await api.call(admin, 'POST', '/api/admin/payouts/generate', { periodStart: day(-1), periodEnd: day(1) })).status, 200)
  assert.equal(await api.number(`SELECT tds_amount FROM payouts WHERE lawyer_id='${lawyer}';`), 16)
})

test('BUG-014: a PAN cannot change while a payout is being sent', opts, async () => {
  const lawyer = await api.account('lawyer')
  await save(lawyer, { panNumber: 'ABCDE1234F' })
  await api.sql(`INSERT INTO payouts (lawyer_id, period_start, period_end, status) VALUES ('${lawyer}','2026-01-01','2026-01-31','processing');`)
  assert.equal((await save(lawyer, { panNumber: 'ZZZZZ9999Z' })).status, 409)
  assert.equal((await save(lawyer, { panNumber: null })).status, 409)
  assert.equal((await save(lawyer, { panNumber: 'ABCDE1234F', bio: 'still fine' })).status, 200)
  assert.equal(await column(lawyer, 'lawyer_profiles', 'pan_number'), 'ABCDE1234F')
})

test('BUG-014: bank details are not changed from the settings form, which can still be saved', opts, async () => {
  const lawyer = await api.account('lawyer')
  await api.sql(`INSERT INTO lawyer_bank_details (lawyer_id, account_holder_name, ifsc_code) VALUES ('${lawyer}','Asha Rao','HDFC0001234');`)
  for (const change of [{ bankIfsc: 'SBIN0001234' }, { bankIfsc: 'x' }, { bankAccountName: 'Someone Else' }, { bankIfsc: null }]) {
    const r = await save(lawyer, { ...change, bio: 'not saved' })
    assert.equal(r.status, 400); assert.equal(r.body.code, 'USE_BANK_DETAILS')
  }
  assert.equal(await column(lawyer, 'lawyer_profiles', 'bio'), null)
  assert.equal((await save(lawyer, { bankIfsc: 'HDFC0001234', bankAccountName: 'Asha Rao', bio: 'saved' })).status, 200)
  assert.equal(await column(lawyer, 'lawyer_bank_details', 'ifsc_code'), 'HDFC0001234')
  // What the form sends when no account was ever added.
  assert.equal((await save(await api.account('lawyer'), { bankIfsc: null, bankAccountName: null, bio: 'b' })).status, 200)
})
