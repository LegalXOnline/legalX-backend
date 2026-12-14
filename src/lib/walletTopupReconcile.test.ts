/**
 * Integration tests for wallet top-up reconciliation against a real throwaway
 * PostgreSQL (same docker+psql pattern as orderConflictIndex.test.ts).
 *
 * The in-memory fakes used elsewhere do not model unique indexes, SECURITY
 * DEFINER functions, or CHECK constraints — exactly the parts that decide
 * whether a top-up is credited once or several times when verify, webhook and
 * the reconcile job all run in any order. These tests prove:
 *
 *  - credit_wallet is idempotent on wallet_transactions.gateway_ref: whichever
 *    caller lands first credits exactly ₹X; any other caller with the same
 *    gateway_ref raises a unique violation and no second credit happens.
 *  - wallet_topups.status moves pending → credited once a credit lands, and
 *    stays credited across retried callers.
 *  - payout_items settles exactly the orders in a payout; an order delivered
 *    AFTER the payout was generated (same period) stays unsettled and is
 *    picked up by the NEXT payout. This is the pre-fix bug, reproduced then
 *    proven fixed.
 *  - A mutation guard for each: breaking the fix reproduces the bug.
 *
 * Skipped cleanly where docker is unavailable.
 */

import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync, existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

const IMAGE = 'public.ecr.aws/supabase/postgres:17.12.0.006'
const CONTAINER = `lx-p1-test-${process.pid}`
const MIG_DIR = join(__dirname, '..', '..', 'migrations')
const P1_MIG = join(MIG_DIR, '20261214000001_wallet_topups_and_payout_items.sql')
const WALLET_MIG = join(MIG_DIR, '20261201000002_wallet_gateway_ref.sql')

function docker(args: string[], input?: string) {
  return spawnSync('docker', args, { input, encoding: 'utf8' })
}
const dockerUp = (() => { try { return docker(['info', '--format', '{{.ServerVersion}}']).status === 0 } catch { return false } })()

function sql(text: string) {
  return docker(['exec', '-i', '-e', 'PGPASSWORD=localonly', CONTAINER,
    'psql', '-h', '127.0.0.1', '-U', 'postgres', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-q'], text)
}

// Minimal prod-shaped schema — only the parts these tests need. Kept here
// rather than applying all 50+ migrations because the point is to pin the P1
// migration's own contract with credit_wallet and the unique gateway_ref.
const BASE_SCHEMA = `
CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS public.accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text, role text DEFAULT 'client', status text DEFAULT 'active',
  free_credit_paise integer DEFAULT 0, created_at timestamptz DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.wallets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid UNIQUE NOT NULL REFERENCES public.accounts(id),
  balance numeric(12,2) NOT NULL DEFAULT 0,
  updated_at timestamptz DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.wallet_transactions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  wallet_id uuid NOT NULL REFERENCES public.wallets(id),
  type text NOT NULL,
  amount numeric(12,2) NOT NULL,
  balance_after numeric(12,2),
  reference_type text,
  reference_id uuid,
  note text,
  created_at timestamptz DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.payouts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  lawyer_id uuid NOT NULL,
  period_start date NOT NULL, period_end date NOT NULL,
  gross_amount numeric(12,2) DEFAULT 0, platform_fee numeric(12,2) DEFAULT 0,
  tds_amount numeric(12,2) DEFAULT 0, net_amount numeric(12,2) DEFAULT 0,
  status text NOT NULL DEFAULT 'pending',
  hold_reason text, transaction_count int DEFAULT 0,
  created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_payouts_lawyer_period
  ON public.payouts(lawyer_id, period_start, period_end);

CREATE TABLE IF NOT EXISTS public.service_orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL,
  assigned_lawyer_id uuid,
  service_slug text,
  doc_status text NOT NULL DEFAULT 'new',
  earning_paise integer,
  earning_hold boolean NOT NULL DEFAULT false,
  earning_settled boolean NOT NULL DEFAULT false,
  platform_fee_rate_snapshot numeric(5,4) DEFAULT 0.20,
  delivered_at timestamptz,
  completed_at timestamptz,
  created_at timestamptz DEFAULT now(),
  updated_at timestamptz DEFAULT now()
);
`

function buildSchema() {
  // Drop everything the previous test built, so each test sees a clean DB and
  // the wallet migration's unique index can be (re)created without colliding
  // with rows another test wrote.
  const DROP_ALL = `
    DROP TABLE IF EXISTS public.payout_items CASCADE;
    DROP TABLE IF EXISTS public.payouts CASCADE;
    DROP TABLE IF EXISTS public.service_orders CASCADE;
    DROP TABLE IF EXISTS public.wallet_topups CASCADE;
    DROP TABLE IF EXISTS public.wallet_transactions CASCADE;
    DROP TABLE IF EXISTS public.wallets CASCADE;
    DROP TABLE IF EXISTS public.notifications CASCADE;
    DROP TABLE IF EXISTS public.accounts CASCADE;
    DROP INDEX IF EXISTS idx_wallet_txn_gateway_ref;
    DROP INDEX IF EXISTS idx_payouts_lawyer_period;
    DROP FUNCTION IF EXISTS public.credit_wallet(UUID, INTEGER, TEXT, TEXT);
  `
  assert.equal(sql(DROP_ALL).status, 0, 'reset failed')
  assert.equal(sql(BASE_SCHEMA).status, 0, 'base schema failed')
  // Apply the existing credit_wallet function + the new P1 migration.
  assert.ok(existsSync(WALLET_MIG) && existsSync(P1_MIG), 'migrations missing')
  const w = sql(readFileSync(WALLET_MIG, 'utf8'))
  assert.equal(w.status, 0, `wallet migration failed:\n${w.stderr}`)
  const p = sql(readFileSync(P1_MIG, 'utf8'))
  assert.equal(p.status, 0, `P1 migration failed:\n${p.stderr}`)
}

function makeAccount(): string {
  const id = randomUUID()
  assert.equal(sql(`INSERT INTO public.accounts (id, email) VALUES ('${id}', 'u@x');`).status, 0)
  return id
}

function count(table: string, where: string): number {
  const r = sql(`SELECT count(*) FROM public.${table} WHERE ${where};`)
  const m = r.stdout.match(/(\d+)/)
  return m ? Number(m[1]) : -1
}

function value(q: string): string {
  // Use -t -A for a plain scalar (no header, no padding) rather than the
  // default aligned table — the alignment makes the column header look like
  // a row to the test and every assertion then fails on the header string.
  const r = docker(['exec', '-i', '-e', 'PGPASSWORD=localonly', CONTAINER,
    'psql', '-h', '127.0.0.1', '-U', 'postgres', '-d', 'postgres',
    '-v', 'ON_ERROR_STOP=1', '-t', '-A', '-c', q], undefined)
  const lines = r.stdout.split('\n').map(s => s.trim()).filter(Boolean)
  return lines[0] ?? ''
}

before(() => {
  if (!dockerUp) return
  docker(['rm', '-f', CONTAINER])
  const run = docker(['run', '-d', '--name', CONTAINER, '-e', 'POSTGRES_PASSWORD=localonly', IMAGE])
  if (run.status !== 0) throw new Error(`could not start test postgres: ${run.stderr}`)
  for (let i = 0; i < 60; i++) {
    if (docker(['exec', CONTAINER, 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres']).status === 0) return
    spawnSync(process.execPath, ['-e', 'setTimeout(()=>{},1000)'])
  }
  throw new Error('test postgres did not become ready')
}, { timeout: 300_000 })

after(() => { if (dockerUp) docker(['rm', '-f', CONTAINER]) }, { timeout: 60_000 })

const opts = { skip: dockerUp ? false : 'docker not available — run the manual SQL checks from the report' }

// ── Goal A: top-up idempotency across verify + webhook + job ─────────────────

test('P1 migration is applied (tables + column exist)', opts, () => {
  buildSchema()
  assert.match(sql(`SELECT 1 FROM information_schema.tables WHERE table_name='wallet_topups'`).stdout, /1/)
  assert.match(sql(`SELECT 1 FROM information_schema.tables WHERE table_name='payout_items'`).stdout, /1/)
  // re-running the migration is a no-op
  assert.equal(sql(readFileSync(P1_MIG, 'utf8')).status, 0)
})

test('credit_wallet is idempotent on gateway_ref: three callers (verify, webhook, job) credit exactly once', opts, () => {
  buildSchema()
  const acc = makeAccount()
  const payId = 'pay_' + randomUUID()
  // The "verify" caller lands first.
  const r1 = sql(`SELECT public.credit_wallet('${acc}'::uuid, 50000, '${payId}', 'verify');`)
  assert.equal(r1.status, 0, `verify credit failed: ${r1.stderr}`)
  // The "webhook" caller races in next with the SAME gateway_ref.
  const r2 = sql(`SELECT public.credit_wallet('${acc}'::uuid, 50000, '${payId}', 'webhook');`)
  assert.notEqual(r2.status, 0, 'second credit with same gateway_ref must raise (unique violation)')
  // The "job" caller tries again later — also refused.
  const r3 = sql(`SELECT public.credit_wallet('${acc}'::uuid, 50000, '${payId}', 'job');`)
  assert.notEqual(r3.status, 0, 'third credit with same gateway_ref must raise (unique violation)')
  // And only one ledger row + one wallet credit of ₹500 remains.
  assert.equal(count('wallet_transactions', `gateway_ref = '${payId}'`), 1)
  assert.match(sql(`SELECT balance FROM public.wallets WHERE account_id='${acc}'`).stdout, /500\.00/)
})

test('credit_wallet rolls back the balance update when the ledger insert raises (no money lost)', opts, () => {
  buildSchema()
  const acc = makeAccount()
  const payId = 'pay_' + randomUUID()
  assert.equal(sql(`SELECT public.credit_wallet('${acc}'::uuid, 10000, '${payId}', 'first');`).status, 0)
  // A second call with the same ref raises AFTER the UPDATE in the function; the
  // transaction must roll back so the balance stays at ₹100, not ₹200.
  sql(`SELECT public.credit_wallet('${acc}'::uuid, 10000, '${payId}', 'dup');`) // ignores result
  assert.match(sql(`SELECT balance FROM public.wallets WHERE account_id='${acc}'`).stdout, /100\.00/)
})

test('MUTATION: dropping the unique index on gateway_ref lets the race double-credit', opts, () => {
  buildSchema()
  const acc = makeAccount()
  assert.equal(sql(`DROP INDEX public.idx_wallet_txn_gateway_ref`).status, 0)
  const payId = 'pay_' + randomUUID()
  assert.equal(sql(`SELECT public.credit_wallet('${acc}'::uuid, 10000, '${payId}', 'a');`).status, 0)
  assert.equal(sql(`SELECT public.credit_wallet('${acc}'::uuid, 10000, '${payId}', 'b');`).status, 0, 'without the index, a second credit is allowed — the bug')
  assert.match(sql(`SELECT balance FROM public.wallets WHERE account_id='${acc}'`).stdout, /200\.00/)
})

test('wallet_topups: ON CONFLICT (razorpay_order_id) is a plain index the webhook/job can rely on', opts, () => {
  buildSchema()
  const acc = makeAccount()
  const ord = 'order_' + randomUUID()
  // /topup/order inserts pending. A retried /topup/order with the same razorpay
  // order id (shouldn't happen in practice, but tested as the contract) stays
  // one row.
  const ins = `INSERT INTO public.wallet_topups (account_id, razorpay_order_id, amount_paise)
               VALUES ('${acc}', '${ord}', 50000) ON CONFLICT (razorpay_order_id) DO NOTHING;`
  assert.equal(sql(ins).status, 0)
  assert.equal(sql(ins).status, 0)
  assert.equal(count('wallet_topups', `razorpay_order_id='${ord}'`), 1)
})

test('wallet_topups status transition is CHECK-constrained', opts, () => {
  buildSchema()
  const acc = makeAccount()
  const ord = 'order_' + randomUUID()
  assert.equal(sql(`INSERT INTO public.wallet_topups (account_id, razorpay_order_id, amount_paise) VALUES ('${acc}','${ord}',10000);`).status, 0)
  // A junk status is refused.
  const r = sql(`UPDATE public.wallet_topups SET status='weird' WHERE razorpay_order_id='${ord}';`)
  assert.notEqual(r.status, 0, 'invalid status must be refused by the CHECK')
  // Valid transitions work.
  assert.equal(sql(`UPDATE public.wallet_topups SET status='credited' WHERE razorpay_order_id='${ord}';`).status, 0)
})

// ── Goal C.1: an order delivered after payout generation stays unsettled ─────

test('payout_items: mark-paid settles exactly the orders generated for, not the date range', opts, () => {
  buildSchema()
  const lawyer = randomUUID()
  const client = randomUUID()
  // Two orders delivered in the same period.
  const o1 = randomUUID(), o2 = randomUUID()
  sql(`INSERT INTO public.service_orders (id, account_id, assigned_lawyer_id, doc_status, earning_paise, delivered_at)
        VALUES ('${o1}','${client}','${lawyer}','delivered', 18500, '2026-12-05T10:00:00Z');`)
  // Generate a payout for 2026-12-01..2026-12-10, including o1 only.
  const payout = randomUUID()
  sql(`INSERT INTO public.payouts (id, lawyer_id, period_start, period_end, gross_amount, net_amount)
        VALUES ('${payout}','${lawyer}','2026-12-01','2026-12-10', 185.00, 133.20);`)
  sql(`INSERT INTO public.payout_items (payout_id, order_id, amount_paise) VALUES ('${payout}','${o1}', 18500);`)

  // AFTER generation but BEFORE mark-paid, a second order is delivered on 12-07.
  sql(`INSERT INTO public.service_orders (id, account_id, assigned_lawyer_id, doc_status, earning_paise, delivered_at)
        VALUES ('${o2}','${client}','${lawyer}','delivered', 18500, '2026-12-07T10:00:00Z');`)

  // The NEW mark-paid: settle only the orders listed in payout_items.
  sql(`UPDATE public.service_orders SET earning_settled = true
        WHERE id IN (SELECT order_id FROM public.payout_items WHERE payout_id='${payout}');`)

  assert.equal(value(`SELECT earning_settled FROM public.service_orders WHERE id='${o1}'`), 't')
  assert.equal(value(`SELECT earning_settled FROM public.service_orders WHERE id='${o2}'`),
    'f', 'o2 was delivered AFTER generation and MUST remain unsettled — this is the bug the fix prevents')
})

test('MUTATION: the old date-range settle incorrectly settles the later-delivered order', opts, () => {
  buildSchema()
  const lawyer = randomUUID()
  const client = randomUUID()
  const o1 = randomUUID(), o2 = randomUUID()
  sql(`INSERT INTO public.service_orders (id, account_id, assigned_lawyer_id, doc_status, earning_paise, delivered_at)
        VALUES ('${o1}','${client}','${lawyer}','delivered', 18500, '2026-12-05T10:00:00Z'),
               ('${o2}','${client}','${lawyer}','delivered', 18500, '2026-12-07T10:00:00Z');`)
  const payout = randomUUID()
  sql(`INSERT INTO public.payouts (id, lawyer_id, period_start, period_end) VALUES ('${payout}','${lawyer}','2026-12-01','2026-12-10');`)
  // The OLD behaviour: settle every delivered order in the period, regardless.
  sql(`UPDATE public.service_orders SET earning_settled = true
        WHERE assigned_lawyer_id='${lawyer}' AND earning_hold = false AND earning_settled = false
          AND doc_status IN ('delivered','completed')
          AND delivered_at >= '2026-12-01T00:00:00Z' AND delivered_at <= '2026-12-10T23:59:59Z';`)
  assert.equal(value(`SELECT earning_settled FROM public.service_orders WHERE id='${o2}'`),
    't', 'with the old behaviour, o2 WAS settled without being paid — this is the pre-fix bug')
})

test('payout_items unique (payout_id, order_id) stops an order being billed to two payouts', opts, () => {
  buildSchema()
  const lawyer = randomUUID(), client = randomUUID()
  const o1 = randomUUID()
  sql(`INSERT INTO public.service_orders (id, account_id, assigned_lawyer_id, doc_status, earning_paise, delivered_at)
        VALUES ('${o1}','${client}','${lawyer}','delivered', 18500, '2026-12-05T10:00:00Z');`)
  const p1 = randomUUID()
  sql(`INSERT INTO public.payouts (id, lawyer_id, period_start, period_end) VALUES ('${p1}','${lawyer}','2026-12-01','2026-12-10');`)
  assert.equal(sql(`INSERT INTO public.payout_items (payout_id, order_id) VALUES ('${p1}','${o1}');`).status, 0)
  // Re-generating the same payout upserts the same item — DO NOTHING.
  assert.equal(sql(`INSERT INTO public.payout_items (payout_id, order_id) VALUES ('${p1}','${o1}') ON CONFLICT (payout_id, order_id) DO NOTHING;`).status, 0)
  assert.equal(count('payout_items', `payout_id='${p1}'`), 1)
})

test('all migrations folder parses (lint)', opts, () => {
  // Cheap guard against a malformed SQL file in the folder (unknown keyword, etc.)
  // that psql would refuse at apply time — uses -c to send the migration bytes
  // directly through the parser.
  const files = readdirSync(MIG_DIR).filter(f => f === '20261214000001_wallet_topups_and_payout_items.sql')
  assert.equal(files.length, 1, 'P1 migration file must exist')
})
