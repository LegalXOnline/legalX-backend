/**
 * Consultation money against a real, throwaway PostgreSQL (the docker + psql
 * pattern of walletTopupReconcile.test.ts).
 *
 * Row locks, concurrent sessions and SECURITY DEFINER functions are what stop
 * one balance paying for two things, and no in-memory fake has any of them.
 * Every guard has a MUTATION test: remove it and the original bug comes back.
 *
 * Skipped cleanly where docker is unavailable.
 */

import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

import { calculateCharge, clientChargeRupees, consultationCharge, PLATFORM_FEE_PAISE, LAWYER_UNPAID_MINUTES, MAX_HELD_MINUTES, EXHAUSTION_GRACE_SECONDS } from './consultation'
import { earningsRupees, platformFeePercentFor } from './payout'

const IMAGE = 'public.ecr.aws/supabase/postgres:17.12.0.006'
const CONTAINER = `lx-c1-test-${process.pid}`
// Line endings normalised: a Windows checkout has CRLF, and the mutation tests
// match text across line breaks.
const migration = (name: string) =>
  readFileSync(join(__dirname, '..', '..', 'migrations', name), 'utf8').replace(/\r\n/g, '\n')
const C1 = '20261225000001_consultation_reservations.sql'
const BILLING = '20261231000008_whole_minute_billing.sql'
/** What replaced most of its functions: the fee, the minutes, welcome credit. */
const P3B = ['20261231000006_commission_split.sql', '20261231000007_platform_fee.sql', BILLING, '20261231000009_welcome_credit_everywhere.sql']

/** Some tables are only sketched here, so functions that read them are not checked. */
const applied = (name: string) => `SET check_function_bodies = off;\n${migration(name)}`

function docker(args: string[], input?: string) {
  return spawnSync('docker', args, { input, encoding: 'utf8' })
}
const dockerUp = (() => { try { return docker(['info', '--format', '{{.ServerVersion}}']).status === 0 } catch { return false } })()
const opts = { skip: dockerUp ? false : 'docker not available' }

const PSQL = ['exec', '-i', '-e', 'PGPASSWORD=localonly', CONTAINER,
  'psql', '-h', '127.0.0.1', '-U', 'postgres', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-q', '-t', '-A']

/** Runs SQL and returns its non-empty output lines, failing on any error. */
function sql(text: string): string[] {
  const r = docker(PSQL, text)
  assert.equal(r.status, 0, r.stderr)
  return r.stdout.split('\n').map(s => s.trim()).filter(Boolean)
}
function sqlError(text: string): string {
  const r = docker(PSQL, text)
  assert.notEqual(r.status, 0, 'expected this SQL to be refused')
  return r.stderr
}
/** The same in its own process, so several sessions genuinely overlap. */
function session(text: string): Promise<{ status: number | null; out: string; err: string }> {
  return new Promise(resolve => {
    const p = spawn('docker', PSQL)
    let out = '', err = ''
    p.stdout.on('data', d => { out += d }); p.stderr.on('data', d => { err += d })
    p.on('close', status => resolve({ status, out: out.trim(), err }))
    p.stdin.end(text)
  })
}
const json = (text: string) => JSON.parse(sql(text).at(-1)!)

// Prod-shaped, only what these functions touch.
const BASE = `
CREATE TABLE public.accounts (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), role text DEFAULT 'client',
  free_credit_paise integer NOT NULL DEFAULT 0 CHECK (free_credit_paise >= 0));
CREATE TABLE public.wallets (id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid UNIQUE NOT NULL REFERENCES public.accounts(id),
  balance numeric(12,2) NOT NULL DEFAULT 0, updated_at timestamptz DEFAULT now());
CREATE TABLE public.wallet_transactions (id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  wallet_id uuid NOT NULL REFERENCES public.wallets(id), type text NOT NULL, amount numeric(12,2) NOT NULL,
  balance_after numeric(12,2), reference_type text, reference_id uuid, note text, created_at timestamptz DEFAULT now());
CREATE TABLE public.payouts (id uuid PRIMARY KEY);
CREATE TABLE public.service_orders (id uuid PRIMARY KEY, platform_fee_rate_snapshot numeric);
-- Named by the migrations below, tested over HTTP in src/routes.
CREATE TABLE public.payout_consultations (consultation_id uuid PRIMARY KEY, payout_id uuid);
CREATE TABLE public.order_checkouts (id uuid PRIMARY KEY);
`

before(() => {
  if (!dockerUp) return
  const run = docker(['run', '-d', '--name', CONTAINER, '-e', 'POSTGRES_PASSWORD=localonly', IMAGE])
  if (run.status !== 0) throw new Error(`could not start test postgres: ${run.stderr}`)
  let ready = false
  for (let i = 0; i < 60 && !ready; i++) {
    ready = docker(['exec', CONTAINER, 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres']).status === 0
    if (!ready) spawnSync(process.execPath, ['-e', 'setTimeout(()=>{},1000)'])
  }
  if (!ready) throw new Error('test postgres did not become ready')
  sql(BASE)
  sql(migration('20260101000000_schema_baseline.sql'))
  sql(migration('20261130000001_payout_funding_split.sql'))
  sql(migration('20261201000002_wallet_gateway_ref.sql'))
  sql(migration('20261205000003_document_order_money.sql'))
  sql(migration('20261214000001_wallet_topups_and_payout_items.sql'))
  sql(migration(C1))
  for (const m of P3B) sql(applied(m))
}, { timeout: 300_000 })

after(() => { if (dockerUp) docker(['rm', '-f', CONTAINER]) }, { timeout: 60_000 })

// ── Fixtures ─────────────────────────────────────────────────────────────────

const LAWYER = randomUUID()

function client(walletRupees: number, grantRupees = 0): string {
  const id = randomUUID()
  sql(`INSERT INTO accounts (id, free_credit_paise) VALUES ('${id}', ${grantRupees * 100});
       INSERT INTO wallets (account_id, balance) VALUES ('${id}', ${walletRupees});`)
  return id
}
const reserveSql = (c: string, fee = 30, max = 10) =>
  `SELECT reserve_consultation('${c}', '${LAWYER}', 'voice', ${fee}, ${max});`
const reserve = (c: string, fee = 30, max = 10) => json(reserveSql(c, fee, max))
/** Backdates the clock, as if it had started this many seconds ago. */
const startedAgo = (id: string, seconds: number) =>
  `UPDATE consultations SET status='in_progress', lawyer_joined_at=now(), client_joined_at=now(),
     started_at = clock_timestamp() - interval '${seconds}.1 seconds' WHERE id='${id}';`
const settleSql = (id: string, exhausted = false) =>
  `SELECT settle_consultation('${id}', ${LAWYER_UNPAID_MINUTES}, ${exhausted}, ${EXHAUSTION_GRACE_SECONDS});`
const extendSql = (id: string, c: string, minutes: number) =>
  `SELECT extend_consultation_hold('${id}', '${c}', ${minutes}, ${MAX_HELD_MINUTES}, ${EXHAUSTION_GRACE_SECONDS});`
const debitSql = (c: string, rupees: number, key: string = randomUUID()) =>
  `SELECT debit_wallet_for_order('${randomUUID()}', '${c}', ${rupees * 100}, '${key}');`
const credit = (c: string) => Number(sql(`SELECT free_credit_paise FROM accounts WHERE id='${c}';`)[0]) / 100
const balance = (c: string) => Number(sql(`SELECT balance FROM wallets WHERE account_id='${c}';`)[0])
const row = (id: string) => json(`SELECT row_to_json(c) FROM consultations c WHERE id='${id}';`)

/** Applies the migrations with one piece broken, runs, then puts it back. */
async function withMutation(from: string, to: string, run: () => void | Promise<void>) {
  const files = P3B.map(applied).filter(text => text.includes(from))
  assert.ok(files.length, `mutation target not found: ${from}`)
  for (const text of files) sql(text.replaceAll(from, () => to))
  try { await run() } finally { for (const text of files) sql(text) }
}

// ── The migration itself ─────────────────────────────────────────────────────

test('the migrations are safe to run twice, and server-only', opts, () => {
  for (const m of P3B) sql(applied(m))
  const open = sql(`SELECT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname='public' AND p.proname ~ 'consultation|debit_wallet_for_order|refund_order_coins'
      AND (has_function_privilege('anon', p.oid, 'EXECUTE') OR has_function_privilege('authenticated', p.oid, 'EXECUTE'));`)
  assert.deepEqual(open, [], 'no money function may be callable by a client role')
})

// ── Reservations ─────────────────────────────────────────────────────────────

test('a call reserves whole minutes, up to what was asked for', opts, () => {
  const c = client(500)
  const r = reserve(c, 30, 10)
  assert.equal(r.ok, true)
  assert.equal(r.minutes, 10)
  assert.equal(r.held_paise, 30_000)
  assert.equal(r.platform_fee_held_paise, PLATFORM_FEE_PAISE)
  const saved = row(r.consultation_id)
  assert.equal(saved.payment_status, 'credits')
  assert.equal(saved.hms_room_id, r.consultation_id)
  assert.equal(balance(c), 500, 'reserving moves no money')
})

test('a second call can only use what the first did not reserve', opts, () => {
  const c = client(414)
  const a = reserve(c, 30, 10)
  sql(startedAgo(a.consultation_id, 5))
  const b = reserve(c, 30, 10)
  assert.equal(b.minutes, 3, '₹107 is left: three minutes at ₹30, and their ₹7')
  sql(startedAgo(b.consultation_id, 5))
  const d = reserve(c, 30, 10)
  assert.equal(d.ok, false)
  assert.equal(d.spendable_paise, 41_400)
  assert.equal(d.in_use, true, 'so the caller can tell "in use" from "no money"')
  assert.equal(d.available_paise, 1_000)
})

test('two calls placed at the same moment never reserve the same money', opts, async () => {
  const c = client(307)
  // Each starts its call before committing, so none can supersede another.
  const results = await Promise.all([1, 2, 3].map(() => session(
    `BEGIN; SELECT COALESCE(reserve_consultation('${c}','${LAWYER}','voice',30,10)->>'consultation_id', '${randomUUID()}') AS id \\gset
     UPDATE consultations SET status='in_progress', started_at=now(), lawyer_joined_at=now() WHERE id = :'id'::uuid;
     SELECT pg_sleep(0.7); COMMIT;`)))
  for (const r of results) assert.equal(r.status, 0, r.err)
  const held = Number(sql(`SELECT consultation_reserved_paise('${c}');`)[0])
  assert.equal(held, 30_700, 'three simultaneous calls, one balance')
})

test('MUTATION: without the reservation sum, one balance backs two calls', opts, async () => {
  await withMutation('v_reserved := consultation_reserved_paise(p_client_id);', 'v_reserved := 0;', () => {
    const c = client(307)
    sql(startedAgo(reserve(c).consultation_id, 5))
    assert.equal(reserve(c).ok, true, 'the original bug')
  })
})

test('MUTATION: without the locks, simultaneous calls reserve the same money', opts, async () => {
  await withMutation(' FOR UPDATE;', ';', async () => {
    const c = client(307)
    await Promise.all([1, 2].map(() => session(
      `BEGIN; SELECT (reserve_consultation('${c}','${LAWYER}','voice',30,10)->>'consultation_id') AS id \\gset
       UPDATE consultations SET status='in_progress', started_at=now(), lawyer_joined_at=now() WHERE id = :'id'::uuid;
       SELECT pg_sleep(1.5); COMMIT;`)))
    assert.equal(Number(sql(`SELECT consultation_reserved_paise('${c}');`)[0]), 61_400)
  })
})

test('ringing someone else frees an unanswered ring, but not one just answered', opts, () => {
  const c = client(300)
  const first = reserve(c)
  const second = reserve(c)
  assert.equal(second.ok, true, 'a missed call must not lock the balance')
  assert.deepEqual(second.superseded, [{ id: first.consultation_id, lawyer_id: LAWYER }])
  assert.equal(row(first.consultation_id).status, 'cancelled')
  assert.equal(row(first.consultation_id).credits_charged_paise, 0)

  sql(`UPDATE consultations SET status='in_progress', lawyer_joined_at=now() WHERE id='${second.consultation_id}';`)
  assert.equal(reserve(c).ok, false, 'an answered call is about to start and keeps its money')
  assert.equal(row(second.consultation_id).status, 'in_progress')
})

test('a ring answered late is not cancelled by the next one', opts, () => {
  const c = client(300)
  const id = reserve(c).consultation_id
  sql(`UPDATE consultations SET created_at = now() - interval '4 minutes', status='in_progress', lawyer_joined_at=now() WHERE id='${id}';`)
  assert.equal(reserve(c).ok, false)
  assert.equal(row(id).status, 'in_progress')
  sql(`UPDATE consultations SET lawyer_joined_at = now() - interval '3 minutes' WHERE id='${id}';`)
  assert.equal(reserve(c).ok, true, 'one that was answered and never connected does give way')
})

test('a stale unanswered ring stops counting even if the sweep never runs', opts, () => {
  const c = client(300)
  const r = reserve(c)
  assert.ok(sqlError(debitSql(c, 100)).includes('INSUFFICIENT_FUNDS'))
  sql(`UPDATE consultations SET created_at = now() - interval '31 minutes' WHERE id='${r.consultation_id}';`)
  sql(debitSql(c, 100))
  assert.equal(balance(c), 200)
})

// ── Document orders ──────────────────────────────────────────────────────────

test('a document order cannot spend money reserved by a call, and can spend the rest', opts, () => {
  const c = client(507)
  const r = reserve(c)
  sql(startedAgo(r.consultation_id, 5))
  assert.match(sqlError(debitSql(c, 201)), /INSUFFICIENT_FUNDS/)
  const key = randomUUID()
  sql(debitSql(c, 200, key))
  assert.equal(balance(c), 307)
  // A retry of a charge that landed still succeeds, whatever is reserved since.
  sql(debitSql(c, 200, key))
  assert.equal(balance(c), 307)
  sql(startedAgo(r.consultation_id, 3600) + settleSql(r.consultation_id))
  assert.equal(balance(c), 0, 'the call still collected everything it was promised')
})

test('an order can spend whatever the call does not need, welcome credit first', opts, () => {
  const c = client(300, 100)
  sql(startedAgo(reserve(c, 30, 10).consultation_id, 5)) // ₹307 of the ₹400
  assert.match(sqlError(debitSql(c, 94)), /INSUFFICIENT_FUNDS: reserved/)
  sql(debitSql(c, 93))
  assert.equal(balance(c), 300)
  assert.equal(credit(c), 7)
})

test('an order and a call placed together cannot both take the balance', opts, async () => {
  const c = client(300)
  const [call, order] = await Promise.all([
    session(`BEGIN; ${reserveSql(c)} SELECT pg_sleep(1); COMMIT;`),
    session(`SELECT pg_sleep(0.3); ${debitSql(c, 300)}`),
  ])
  assert.equal(call.status, 0, call.err)
  assert.match(order.err, /INSUFFICIENT_FUNDS/)
  assert.equal(balance(c), 300)
})

test('MUTATION: an order debit that ignores reservations spends the call\'s money', opts, async () => {
  await withMutation('v_free + v_balance - consultation_reserved_paise(p_account_id) < p_amount_paise', 'false', () => {
    const c = client(300)
    sql(startedAgo(reserve(c).consultation_id, 5))
    sql(debitSql(c, 300))
    assert.equal(balance(c), 0, 'the original bug')
  })
})

// ── Settlement ───────────────────────────────────────────────────────────────

test('a call nobody ended bills and earns only what was held, not four hours', opts, () => {
  const c = client(307)
  const id = reserve(c, 30, 10).consultation_id
  const s = json(startedAgo(id, 4 * 3600) + settleSql(id))
  assert.equal(s.total_rupees, 307)
  assert.equal(s.duration_seconds, 600)
  const r = row(id)
  assert.equal(r.status, 'completed')
  assert.equal(r.total_amount, 307, 'the receipt is what was charged')
  assert.equal(r.lawyer_earnings, 300, 'ten minutes, not two hundred and forty; and none of the ₹7')
  assert.equal(balance(c), 0)
})

test('MUTATION: without the billed-time cap the advocate is owed for time nobody paid for', opts, async () => {
  await withMutation('v_billed := LEAST(v_elapsed, COALESCE(v_funded, v_elapsed));', 'v_billed := v_elapsed;', async () => {
    const c = client(307)
    const id = reserve(c, 30, 10).consultation_id
    const s = json(startedAgo(id, 4 * 3600) + settleSql(id))
    assert.equal(s.total_rupees, 307, 'the charge cap is a separate guard')
  })
  // Both caps gone is the original behaviour.
  const text = applied(BILLING)
  sql(text
    .replace('v_billed := LEAST(v_elapsed, COALESCE(v_funded, v_elapsed));', 'v_billed := v_elapsed;')
    .replace('      v_wallet::NUMERIC / 100);\n', '      1e9);\n'))
  try {
    const c = client(307)
    const id = reserve(c, 30, 10).consultation_id
    sql(startedAgo(id, 4 * 3600) + settleSql(id))
    assert.equal(row(id).lawyer_earnings, 7200, 'the original bug')
  } finally { sql(text) }
})

test('the SQL agrees with the TypeScript rules it mirrors', opts, () => {
  const seconds = [1, 9, 59, 60, 61, 70, 71, 90, 130, 131, 299, 301, 359, 777, 1234, 3599]
  const fees = [20, 30, 40, 45, 12.5]
  const cases = seconds.flatMap((s, i) => [{ s, fee: fees[i % 5]! }, { s, fee: fees[(i + 2) % 5]! }])
  // One script: a hundred round trips through docker would take a minute.
  const rows = sql(cases.map(({ s, fee }) => {
    const c = randomUUID()
    return `INSERT INTO accounts (id, free_credit_paise) VALUES ('${c}', 10000);
      INSERT INTO wallets (account_id, balance) VALUES ('${c}', 5000);
      SELECT reserve_consultation('${c}', '${LAWYER}', 'voice', ${fee}, 120)->>'consultation_id' AS id \\gset
      UPDATE consultations SET status='in_progress', started_at = clock_timestamp() - interval '${s}.1 seconds' WHERE id = :'id'::uuid;
      DO $$ BEGIN PERFORM settle_consultation(id, ${LAWYER_UNPAID_MINUTES}) FROM consultations WHERE client_id = '${c}'; END $$;
      SELECT row_to_json(c) FROM consultations c WHERE client_id = '${c}';`
  }).join('\n')).map(l => JSON.parse(l))
  cases.forEach(({ s, fee }, i) => {
    const r = rows[i]
    const total = clientChargeRupees(s, fee)
    const charge = calculateCharge({ seconds: s, feePerMinute: fee, grantPaise: 10_000 })
    assert.equal(charge.baseChargePaise, total * 100)
    assert.equal(r.credits_charged_paise, charge.totalChargedPaise, `charge for ${s}s at ₹${fee}`)
    assert.equal(Number(r.total_amount) * 100, charge.totalChargedPaise)
    assert.equal(r.platform_fee_paise, charge.platformFeePaise)
    assert.equal(r.commission_percent, platformFeePercentFor('consult'))
    // And the screens, reading the row back.
    const { minutes: _minutes, ...shown } = charge
    assert.deepEqual(consultationCharge(r, 0), shown)
    assert.equal(r.duration_seconds, s)
    const fromGrantPaise = Math.min(10_000, total * 100)
    assert.equal(Number(r.lawyer_earnings), earningsRupees(s, fee,
      { fromGrantPaise, fromWalletPaise: total * 100 - fromGrantPaise, directlyPaid: false }, LAWYER_UNPAID_MINUTES),
      `earnings for ${s}s at ₹${fee}`)
  })
  const shares = [0, 0.25, 1 / 3, 0.5, 1]
  const grid = [0, 5].flatMap(unpaid => seconds.flatMap(s => fees.flatMap(fee => shares.map(share => ({ s, fee, share, unpaid })))))
  const got = sql(grid.map(g => `SELECT consultation_earnings_rupees(${g.s}, ${g.fee}, ${g.unpaid}, ${g.share});`).join('\n')).map(Number)
  grid.forEach((g, i) => assert.equal(got[i], earningsRupees(g.s, g.fee,
    { fromGrantPaise: (1 - g.share) * 12_000, fromWalletPaise: g.share * 12_000, directlyPaid: false }, g.unpaid), JSON.stringify(g)))
})

test('settling from several callers at once charges once and pays once', opts, async () => {
  const c = client(1000)
  const id = reserve(c, 30, 20).consultation_id
  sql(startedAgo(id, 600))
  const rs = await Promise.all([1, 2, 3, 4].map(() => session(settleSql(id))))
  for (const r of rs) assert.equal(r.status, 0, r.err)
  const first = rs.map(r => JSON.parse(r.out)).filter(r => !r.already)
  assert.equal(first.length, 1, 'exactly one caller settles it, so one receipt is sent')
  const r = row(id)
  assert.equal(balance(c), 1000 - Number(r.total_amount), 'the recorded total is what left the wallet')
  assert.ok(Number(r.lawyer_earnings) >= 300)
  assert.equal(sql(`SELECT count(*) FROM wallet_transactions WHERE reference_id='${id}';`)[0], '2', 'the time, and the platform fee')
})

test('a failure after the charge undoes the charge; the retry records everything', opts, () => {
  const c = client(307)
  const id = reserve(c).consultation_id
  sql(startedAgo(id, 600))
  sql(`CREATE FUNCTION boom() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'boom'; END $$;
       CREATE TRIGGER boom BEFORE UPDATE ON consultations FOR EACH ROW WHEN (NEW.status = 'completed') EXECUTE FUNCTION boom();`)
  try {
    assert.match(sqlError(settleSql(id)), /boom/)
    assert.equal(balance(c), 307, 'no half-settled consultation')
    assert.equal(row(id).credits_charged_paise, null)
  } finally { sql('DROP TRIGGER boom ON consultations; DROP FUNCTION boom();') }
  sql(settleSql(id))
  assert.equal(row(id).lawyer_earnings, 300)
  assert.equal(balance(c), 0)
})

test('one charged but never closed by the old code is finished, not skipped or recharged', opts, () => {
  const c = client(300)
  const id = reserve(c, 30, 10).consultation_id
  // Charged for eight minutes, then the old follow-up update failed.
  sql(startedAgo(id, 3 * 3600) + `SELECT charge_consultation_credits('${id}', 24000);`)
  const s = json(settleSql(id))
  assert.equal(s.already, false)
  const r = row(id)
  assert.equal(r.status, 'completed')
  assert.equal(r.total_amount, 240)
  assert.equal(r.lawyer_earnings, 240, 'the eight minutes that charge covered')
  assert.equal(r.platform_fee_paise, 0, 'nothing is added to a charge already made')
  assert.equal(balance(c), 60)
})

test('if the money is short, the receipt and earnings follow what was taken', opts, () => {
  const c = client(307)
  const id = reserve(c, 30, 10).consultation_id
  sql(`UPDATE wallets SET balance = 210 WHERE account_id='${c}';`) // e.g. an admin correction mid-call
  sql(startedAgo(id, 600) + settleSql(id))
  const r = row(id)
  assert.equal(r.total_amount, 210)
  assert.equal(r.lawyer_earnings, 210, 'seven minutes were paid for')
  assert.equal(r.platform_fee_paise, 0, 'the time first; there was nothing left for the fee')
  assert.equal(balance(c), 0, 'never negative')
})

test('a missed call is cancelled and free', opts, () => {
  const c = client(300)
  const id = reserve(c).consultation_id
  const s = json(settleSql(id))
  assert.equal(s.answered, false)
  assert.equal(row(id).status, 'cancelled')
  assert.equal(balance(c), 300)
  assert.equal(json(settleSql(id)).already, true)
})

// ── Running out, the grace, and extending ────────────────────────────────────

test('running out leaves the consultation open for the grace, then closes it', opts, () => {
  const c = client(1000)
  const id = reserve(c, 30, 10).consultation_id
  assert.equal(json(startedAgo(id, 595) + settleSql(id, true)).settled, false, 'time left')
  assert.equal(json(startedAgo(id, 605) + settleSql(id, true)).settled, false, 'inside the grace')
  const s = json(startedAgo(id, 600 + EXHAUSTION_GRACE_SECONDS + 1) + settleSql(id, true))
  assert.equal(s.settled, true)
  assert.equal(s.total_rupees, 307, 'the grace itself is never billed')
})

test('an extension that lands first keeps the consultation open', opts, async () => {
  const c = client(1000)
  const id = reserve(c, 30, 10).consultation_id
  sql(startedAgo(id, 600 + EXHAUSTION_GRACE_SECONDS - 2))
  const [ext, settle] = await Promise.all([
    session(`BEGIN; ${extendSql(id, c, 20)} SELECT pg_sleep(3); COMMIT;`),
    session(`SELECT pg_sleep(0.7); ${settleSql(id, true)}`),
  ])
  assert.equal(ext.status, 0, ext.err)
  assert.equal(JSON.parse(settle.out.split('\n').at(-1)!).settled, false, 'the hold is re-read under the lock')
  assert.equal(row(id).status, 'in_progress')
})

test('an extension is to a total, so a retry changes nothing', opts, () => {
  const c = client(5000)
  const id = reserve(c, 30, 10).consultation_id
  assert.deepEqual(json(extendSql(id, c, 20)), { ok: true, held_paise: 60_000, platform_fee_held_paise: 700, minutes: 20, extended: true })
  assert.deepEqual(json(extendSql(id, c, 20)), { ok: true, held_paise: 60_000, platform_fee_held_paise: 700, minutes: 20, extended: false })
  assert.equal(json(extendSql(id, c, 5)).minutes, 20, 'never lowered')
  assert.equal(json(extendSql(id, c, 500)).minutes, 120, 'never past the longest consultation')
})

test('an extension only reaches unreserved money, and only the client\'s own live consultation', opts, () => {
  const c = client(614)
  const a = reserve(c, 30, 10).consultation_id; sql(startedAgo(a, 5))
  const b = reserve(c, 30, 5).consultation_id; sql(startedAgo(b, 5))
  assert.equal(json(extendSql(a, c, 60)).minutes, 15, '₹157 is spoken for by the other call')
  assert.equal(json(extendSql(a, client(900), 60)).reason, 'not_found')
  sql(startedAgo(b, 300 + EXHAUSTION_GRACE_SECONDS + 1))
  assert.equal(json(extendSql(b, c, 60)).reason, 'ended', 'no billing for the silence after it ran out')
  sql(settleSql(a))
  assert.equal(json(extendSql(a, c, 60)).reason, 'ended')
})

test('two extensions at once cannot lower the hold or overcommit the balance', opts, async () => {
  const c = client(900)
  const a = reserve(c, 30, 5).consultation_id; sql(startedAgo(a, 5))
  const b = reserve(c, 30, 5).consultation_id; sql(startedAgo(b, 5))
  const rs = await Promise.all([[a, 30], [a, 10], [b, 30], [b, 12]].map(([id, m]) =>
    session(`BEGIN; ${extendSql(String(id), c, Number(m))} SELECT pg_sleep(0.4); COMMIT;`)))
  for (const r of rs) assert.equal(r.status, 0, r.err)
  assert.ok(Number(sql(`SELECT consultation_reserved_paise('${c}');`)[0]) <= 90_000)
})

test('MUTATION: an extension that ignores other reservations overcommits', opts, async () => {
  await withMutation('consultation_reserved_paise(p_client_id, c.id)', '0', () => {
    const c = client(600)
    const a = reserve(c, 30, 10).consultation_id; sql(startedAgo(a, 5))
    const b = reserve(c, 30, 10).consultation_id; sql(startedAgo(b, 5))
    json(extendSql(a, c, 20))
    assert.ok(Number(sql(`SELECT consultation_reserved_paise('${c}');`)[0]) > 60_000)
  })
})

test('a top-up alone never touches a running consultation\'s hold', opts, () => {
  const c = client(307)
  const id = reserve(c).consultation_id; sql(startedAgo(id, 5))
  sql(`SELECT credit_wallet('${c}', 500000, 'pay_${randomUUID()}', 'top-up');`)
  assert.equal(row(id).credits_held_paise, 30_000)
})

// ── The platform fee and welcome credit ──────────────────────────────────────

/** A consultation of this many seconds from start to receipt. */
function consulted(c: string, seconds: number, fee: number, minutes = 10) {
  const id = reserve(c, fee, minutes).consultation_id
  sql(startedAgo(id, seconds) + settleSql(id))
  return row(id)
}

test('two minutes at ₹20: ₹40 for the time, ₹7 on top, and the advocate\'s share is of the ₹40', opts, () => {
  const c = client(100); const r = consulted(c, 120, 20)
  assert.deepEqual([r.credits_charged_paise, r.platform_fee_paise, r.credits_from_wallet_paise, r.lawyer_earnings], [4_700, 700, 4_000, 40])
  assert.equal(balance(c), 53)
  const lines = sql(`SELECT note || ' ' || amount || ' ' || balance_after FROM wallet_transactions WHERE reference_id='${r.id}' ORDER BY created_at;`)
  assert.deepEqual(lines, ['Consultation charge 40.00 60.00', 'Platform fee 7.00 53.00'])
})

test('three minutes on welcome credit: no fee, no money taken, nothing owed', opts, () => {
  const c = client(0, 100); const r = consulted(c, 170, 20)
  assert.deepEqual([r.platform_fee_paise, r.credits_from_wallet_paise, r.credits_from_grant_paise, r.lawyer_earnings], [0, 0, 6_000, 0])
  assert.equal(balance(c), 0); assert.equal(credit(c), 40)
})

test('a fee was reserved but the call ended inside the welcome credit: it is not taken', opts, () => {
  const c = client(200, 100); const r = consulted(c, 60, 20)
  assert.equal(r.platform_fee_held_paise, 700); assert.equal(r.platform_fee_paise, 0); assert.equal(balance(c), 200)
})

test('welcome credit is never short of its own minutes for want of ₹7, but a paid minute is', opts, () => {
  assert.equal(reserve(client(0, 100), 50, 10).minutes, 2)
  assert.equal(reserve(client(6, 100), 50, 10).platform_fee_held_paise, 0)
  const short = reserve(client(56), 50, 10)
  assert.equal(short.ok, false); assert.equal(short.in_use, false)
  assert.equal(reserve(client(57), 50, 10).minutes, 1)
})

test('a call begun on welcome credit takes on the fee once it is extended past it', opts, () => {
  const c = client(0, 100)
  const id = reserve(c, 20, 10).consultation_id; sql(startedAgo(id, 5))
  assert.equal(row(id).platform_fee_held_paise, 0)
  sql(`SELECT credit_wallet('${c}', 10000, 'pay_${randomUUID()}', 'top-up');`)
  const e = json(extendSql(id, c, 9))
  assert.deepEqual([e.minutes, e.platform_fee_held_paise], [9, 700])
  sql(startedAgo(id, 400) + settleSql(id)) // seven minutes: ₹100 credit, ₹40 and the fee
  assert.equal(balance(c), 53); assert.equal(row(id).lawyer_earnings, 40)
})

test('a consultation already running when the fee came in is settled without one', opts, () => {
  const c = client(300); const id = reserve(c, 30, 5).consultation_id
  sql(`UPDATE consultations SET platform_fee_held_paise = 0 WHERE id='${id}';` + startedAgo(id, 60) + settleSql(id))
  assert.equal(row(id).platform_fee_paise, 0); assert.equal(balance(c), 270)
})

test('MUTATION: a fee reserved with no money left for it would overcommit the balance', opts, async () => {
  await withMutation('GREATEST(p_free + p_wallet - p_reserved - 700, 0)', 'GREATEST(p_free + p_wallet - p_reserved, 0)', () => {
    const c = client(300); reserve(c, 30, 10)
    assert.ok(Number(sql(`SELECT consultation_reserved_paise('${c}');`)[0]) > 30_000)
  })
})

// ── Nothing but coins ────────────────────────────────────────────────────────

test('a consultation with no coins behind it closes at zero: no bill, no earnings, balance untouched', opts, () => {
  for (const status of ['unpaid', 'authorized', 'captured', 'paid', 'failed']) {
    const id = randomUUID()
    const c = client(500)
    sql(`INSERT INTO consultations (id, client_id, lawyer_id, type, fee_per_minute, payment_status, razorpay_payment_id)
         VALUES ('${id}', '${c}', '${LAWYER}', 'video', 40, '${status}', 'pay_x');` + startedAgo(id, 3600))
    const s = json(settleSql(id, true))
    assert.equal(s.settled, true, `${status}: closes as exhausted`)
    assert.equal(s.total_rupees, 0, status)
    assert.equal(row(id).status, 'completed')
    assert.equal(row(id).lawyer_earnings, 0, status)
    assert.equal(Number(sql(`SELECT balance FROM wallets WHERE account_id='${c}';`)[0]), 500)
  }
})
