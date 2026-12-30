/** The final audit's money fixes, over HTTP against a real database: one payout
 *  per consultation, wallet adjustments, and top-ups nobody confirmed. */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { dockerUp, migration, opts, startApi, type Api } from '../testSupport/realApi'

let api: Api, admin: string
before(async () => { if (dockerUp) { api = await startApi('audit'); admin = await api.account('admin') } }, { timeout: 300_000 })
after(async () => { await api?.stop() }, { timeout: 60_000 })

const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10)
const generate = (from: number, to: number) =>
  api.call(admin, 'POST', '/api/admin/payouts/generate', { periodStart: day(from), periodEnd: day(to) })
const mark = (id: string, status: string) => api.call(admin, 'PATCH', `/api/admin/payouts/${id}/status`, { status, bankRef: 'UTR1' })
const payouts = async (lawyer: string): Promise<any[]> =>
  (await api.sql(`SELECT row_to_json(p) FROM payouts p WHERE lawyer_id='${lawyer}' ORDER BY created_at;`)).map(s => JSON.parse(s))

async function lawyerWith(earnings: number[]) {
  const lawyer = await api.account('lawyer'); const client = await api.account('client')
  await api.sql(`INSERT INTO lawyer_bank_details (lawyer_id) VALUES ('${lawyer}');`)
  const add = (rupees: number) => api.sql(`INSERT INTO consultations (id, client_id, lawyer_id, type, status, fee_per_minute, lawyer_earnings, started_at, ended_at)
    VALUES ('${randomUUID()}','${client}','${lawyer}','voice','completed',10,${rupees}, now() - interval '10 minutes', now() - interval '1 minute');`)
  for (const e of earnings) await add(e)
  return { lawyer, client, add }
}
const live = (rows: any[]) => rows.filter(p => p.status !== 'cancelled').reduce((n, p) => n + Number(p.gross_amount), 0)

// ── One payout per consultation ──────────────────────────────────────────────

test('overlapping periods pay a consultation once', opts, async () => {
  const s = await lawyerWith([100, 50])
  assert.equal((await generate(-3, 1)).status, 200)
  await generate(-10, 2)
  assert.equal(live(await payouts(s.lawyer)), 150)
})

test('two overlapping runs at the same moment still pay it once', opts, async () => {
  const s = await lawyerWith([100])
  await Promise.all([generate(-4, 1), generate(-9, 2), generate(-20, 3)])
  assert.equal(live(await payouts(s.lawyer)), 100)
})

test('the same period again picks up a consultation settled late', opts, async () => {
  const s = await lawyerWith([100]); await generate(-3, 1); await s.add(40); await generate(-3, 1)
  const [p, ...rest] = await payouts(s.lawyer)
  assert.equal(rest.length, 0); assert.equal(Number(p.gross_amount), 140); assert.equal(p.transaction_count, 2)
  assert.equal((await mark(p.id, 'paid')).status, 200)
})

test('one settled after its period was paid goes into the next overlapping payout', opts, async () => {
  const s = await lawyerWith([100]); await generate(-3, 1)
  await mark((await payouts(s.lawyer))[0].id, 'paid'); await s.add(40)
  await generate(-10, 2)
  assert.deepEqual((await payouts(s.lawyer)).map(p => Number(p.gross_amount)), [100, 40])
})

test('cancelling a payout frees its consultations, and it cannot then be paid as well', opts, async () => {
  const s = await lawyerWith([100]); await generate(-3, 1)
  const [first] = await payouts(s.lawyer); assert.equal((await mark(first.id, 'cancelled')).status, 200)
  await generate(-10, 2)
  const second = (await payouts(s.lawyer))[1]; assert.equal(Number(second.gross_amount), 100)
  assert.equal((await mark(first.id, 'paid')).body.code, 'PAYOUT_OUT_OF_DATE')
  assert.equal((await mark(second.id, 'paid')).status, 200)
})

test('a payout made out before the fix that repeats a consultation cannot be paid', opts, async () => {
  const s = await lawyerWith([100]); await generate(-3, 1)
  const old = randomUUID()
  await api.sql(`INSERT INTO payouts (id, lawyer_id, period_start, period_end, gross_amount, platform_fee, tds_amount, net_amount, transaction_count, status)
    VALUES ('${old}','${s.lawyer}','${day(-30)}','${day(3)}',100,20,8,72,1,'pending');`)
  assert.equal((await mark(old, 'processing')).body.code, 'PAYOUT_OUT_OF_DATE')
})

test('a payout of orders and consultations together can be paid', opts, async () => {
  const s = await lawyerWith([100])
  await api.order({ client: s.client, lawyer: s.lawyer, status: 'delivered', price: 500 })
  await generate(-3, 1)
  const [p] = await payouts(s.lawyer); assert.equal(Number(p.gross_amount), 600)
  assert.equal((await mark(p.id, 'paid')).status, 200)
})

// ── Admin wallet adjustments ─────────────────────────────────────────────────

const adjust = (client: string, type: string, amount: number) =>
  api.call(admin, 'PATCH', `/api/admin/clients/${client}/wallet`, { type, amount, reason: 'goodwill' })

test('adjustments at the same moment as each other and a top-up all count', opts, async () => {
  const c = await api.account('client', { wallet: 100 })
  await Promise.all([
    ...Array.from({ length: 6 }, () => adjust(c, 'credit', 10)),
    ...Array.from({ length: 4 }, (_, i) => api.sql(`SELECT credit_wallet('${c}', 500, 'race_${c}_${i}', 'top-up');`)),
  ])
  assert.equal(await api.balance(c), 180)
  assert.equal(await api.number(`SELECT count(*) FROM wallet_transactions t JOIN wallets w ON w.id=t.wallet_id WHERE w.account_id='${c}';`), 10)
})

test('a debit past the balance is refused, and a client without a wallet gets one', opts, async () => {
  const c = await api.account('client')
  assert.equal((await adjust(c, 'debit', 5)).status, 400)
  assert.deepEqual((await adjust(c, 'credit', 25.5)).body, { balance: 25.5, previousBalance: 0 })
})

// ── Top-ups ──────────────────────────────────────────────────────────────────

const topup = async (o: { row?: boolean } = {}) => {
  const c = await api.account('client')
  const { body } = await api.call(c, 'POST', '/api/wallet/topup/order', { amountPaise: 50_000, packId: 'pack-500' })
  assert.ok(body.orderId, JSON.stringify(body))
  if (o.row === false) await api.sql(`DELETE FROM wallet_topups WHERE razorpay_order_id='${body.orderId}';`)
  return { c, order: body.orderId as string }
}

test('an authorised but uncaptured payment credits nothing', opts, async () => {
  const t = await topup(); const signed = api.pay(t.order); api.gateway.orders.get(t.order)!.status = 'attempted'
  const r = await api.call(t.c, 'POST', '/api/wallet/topup/verify', signed)
  assert.equal(r.status, 409); assert.equal(r.body.code, 'PAYMENT_PENDING')
  assert.equal(await api.number(`SELECT count(*) FROM wallets WHERE account_id='${t.c}' AND balance > 0;`), 0)
})

test('webhook and browser together credit once, with the bonus', opts, async () => {
  const t = await topup(); const signed = api.pay(t.order)
  await Promise.all([api.captured(t.order), api.captured(t.order), api.call(t.c, 'POST', '/api/wallet/topup/verify', signed)])
  assert.equal(await api.balance(t.c), 575)
})

test('the webhook credits a top-up whose own record was never written', opts, async () => {
  const t = await topup({ row: false }); api.pay(t.order)
  assert.equal((await api.captured(t.order)).status, 200)
  assert.equal(await api.balance(t.c), 575)
})

test('with Razorpay out of reach the webhook asks to be sent again', opts, async () => {
  const t = await topup(); api.pay(t.order); api.gateway.down = true
  try { assert.equal((await api.captured(t.order)).status, 500) } finally { api.gateway.down = false }
  assert.equal((await api.captured(t.order)).status, 200)
  assert.equal(await api.balance(t.c), 575)
})

test('a failed first try does not hide the payment that followed it', opts, async () => {
  const t = await topup()
  await api.sql(`UPDATE wallet_topups SET status='failed', created_at = now() - interval '20 minutes' WHERE razorpay_order_id='${t.order}';`)
  api.pay(t.order); const r = await api.job('reconcile-topups'); assert.equal(r.body?.credited, 1, JSON.stringify(r))
  assert.equal(await api.balance(t.c), 575)
})

// ── Signup role (BUG-001) ────────────────────────────────────────────────────

test('signing up with role=admin in the metadata makes a client, not an admin', opts, async () => {
  await api.sql(`CREATE TYPE account_role AS ENUM ('client','lawyer','admin');
    CREATE TABLE deleted_accounts (email text);`)
  // Production's trigger as it stood, then the fix over it, twice: re-runnable.
  await api.sql(migration('20261125000004_grant_clients_only.sql'))
  const fix = migration('20261231000001_role_restriction.sql')
  await api.sql(fix); await api.sql(fix)
  await api.sql(`CREATE TRIGGER on_auth_user_created AFTER INSERT ON auth.users FOR EACH ROW EXECUTE FUNCTION public.handle_new_auth_user();`)

  const signUp = async (meta: object) => {
    const id = randomUUID()
    await api.sql(`INSERT INTO auth.users (id, email, raw_user_meta_data) VALUES ('${id}', '${id}@test.local', '${JSON.stringify(meta)}');`)
    const [account] = await api.sql(`SELECT row_to_json(a) FROM accounts a WHERE id='${id}';`)
    return { ...JSON.parse(account), profiles: await api.number(`SELECT count(*) FROM lawyer_profiles WHERE account_id='${id}';`) }
  }
  const became = async (meta: object) => { const a = await signUp(meta); return [a.role, a.free_credit_paise, a.profiles] }

  assert.deepEqual(await became({ role: 'admin' }), ['client', 10_000, 0])
  for (const role of ['ADMIN', ' admin', 'superuser', '', null, ['admin']]) {
    assert.deepEqual(await became({ role }), ['client', 10_000, 0], JSON.stringify(role))
  }
  assert.deepEqual(await became({}), ['client', 10_000, 0])
  assert.deepEqual(await became({ role: 'client' }), ['client', 10_000, 0])
  assert.deepEqual(await became({ role: 'lawyer' }), ['lawyer', 0, 1])
  const named = await signUp({ role: 'lawyer', first_name: 'Asha', last_name: 'Rao' })
  assert.deepEqual([named.first_name, named.last_name, named.status], ['Asha', 'Rao', 'active'])
})
