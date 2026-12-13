/**
 * Integration test for the document-order create path's ON CONFLICT upserts,
 * run against a REAL throwaway PostgreSQL — not the in-memory fakes the rest of
 * the order tests use. The fakes model a working UNIQUE index, so they cannot
 * catch what actually broke prod: a partial unique index
 * (`... WHERE client_request_id IS NOT NULL`) that `ON CONFLICT (account_id,
 * client_request_id)` cannot infer, so every coins order 500s with 42P10. The
 * card path has the same shape on `gateway_order_id`.
 *
 * This test reproduces that against Postgres and proves the fix migration
 * (plain, non-partial unique indexes) lets the same upserts settle while still
 * keeping key-less rows unconstrained. The before-state DDL (BASE_TABLE,
 * PARTIAL_INDEXES) is pinned to match the live migrations; the real fix
 * migration FILE is then applied from disk, so the migration itself — not a
 * copy — is exercised end to end, and the index swap it performs is asserted.
 *
 * Postgres is obtained via docker (the Supabase image is already pulled here).
 * Where docker is unavailable the whole suite SKIPS with a clear note rather
 * than failing — a developer without docker runs the manual SQL in the report.
 */

import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

const IMAGE = 'public.ecr.aws/supabase/postgres:17.12.0.006'
const CONTAINER = `lx-conflict-test-${process.pid}`
const FIX_MIGRATION = join(__dirname, '..', '..', 'migrations', '20261213000001_orders_conflict_plain_unique.sql')

// The two partial unique indexes EXACTLY as the live migrations create them
// (20261205000003 and 20261208000001). This is the state prod is in today.
const PARTIAL_INDEXES = `
CREATE UNIQUE INDEX IF NOT EXISTS service_orders_gateway_order_id_key
  ON public.service_orders (gateway_order_id) WHERE gateway_order_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS service_orders_client_request_id_key
  ON public.service_orders (account_id, client_request_id) WHERE client_request_id IS NOT NULL;
`

// A prod-shaped slice of service_orders — only the columns these two upserts and
// their indexes touch. Enough to run the exact ON CONFLICT statements the code
// issues (orders.ts insertPaidOrder).
const BASE_TABLE = `
DROP TABLE IF EXISTS public.service_orders CASCADE;
CREATE TABLE public.service_orders (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id        uuid NOT NULL,
  service_slug      text,
  pay_method        text,
  doc_status        text NOT NULL DEFAULT 'new',
  gateway_order_id  text,
  client_request_id text,
  created_at        timestamptz NOT NULL DEFAULT now()
);
`

function docker(args: string[], input?: string) {
  return spawnSync('docker', args, { input, encoding: 'utf8' })
}

const dockerUp = (() => {
  try { return docker(['info', '--format', '{{.ServerVersion}}']).status === 0 }
  catch { return false }
})()

/** Run SQL in the container. ON_ERROR_STOP so the first error is the exit. */
function sql(text: string) {
  return docker(['exec', '-i', '-e', 'PGPASSWORD=localonly', CONTAINER,
    'psql', '-h', '127.0.0.1', '-U', 'postgres', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-q'], text)
}

/** The exact upsert the coins path issues (ON CONFLICT ... DO NOTHING). */
function coinsUpsert(accountId: string, key: string) {
  return sql(`INSERT INTO public.service_orders (account_id, client_request_id, service_slug, pay_method)
              VALUES ('${accountId}', '${key}', 'gst-registration', 'coins')
              ON CONFLICT (account_id, client_request_id) DO NOTHING;`)
}

/** The exact upsert the card path issues. */
function cardUpsert(accountId: string, gatewayId: string) {
  return sql(`INSERT INTO public.service_orders (account_id, gateway_order_id, service_slug, pay_method)
              VALUES ('${accountId}', '${gatewayId}', 'gst-registration', 'razorpay')
              ON CONFLICT (gateway_order_id) DO NOTHING;`)
}

function count(where: string): number {
  const r = sql(`SELECT count(*) FROM public.service_orders WHERE ${where};`)
  const m = r.stdout.match(/(\d+)/)
  return m ? Number(m[1]) : -1
}

function buildBefore() { assert.equal(sql(BASE_TABLE + PARTIAL_INDEXES).status, 0, 'before-state schema failed to build') }

function buildAfter() {
  assert.equal(sql(BASE_TABLE + PARTIAL_INDEXES).status, 0)
  assert.ok(existsSync(FIX_MIGRATION), `fix migration not found at ${FIX_MIGRATION}`)
  const r = sql(readFileSync(FIX_MIGRATION, 'utf8'))
  assert.equal(r.status, 0, `fix migration failed to apply:\n${r.stderr}`)
}

const NO_CONSTRAINT = /no unique or exclusion constraint matching the ON CONFLICT/i

before(() => {
  if (!dockerUp) return
  docker(['rm', '-f', CONTAINER])
  const run = docker(['run', '-d', '--name', CONTAINER, '-e', 'POSTGRES_PASSWORD=localonly', IMAGE])
  if (run.status !== 0) throw new Error(`could not start test postgres: ${run.stderr}`)
  for (let i = 0; i < 60; i++) {
    if (docker(['exec', CONTAINER, 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres']).status === 0) return
    spawnSync(process.execPath, ['-e', 'setTimeout(()=>{},1000)']) // ~1s pause, no extra deps
  }
  throw new Error('test postgres did not become ready')
}, { timeout: 300_000 }) // generous: first run may pull the postgres image

after(() => { if (dockerUp) docker(['rm', '-f', CONTAINER]) }, { timeout: 60_000 })

const opts = { skip: dockerUp ? false : 'docker not available — run the manual SQL check from the fix report' }

// ── The bug, reproduced, and the fix, proven ─────────────────────────────────

test('coins create upsert settles against the schema the migrations build', opts, () => {
  buildAfter()
  const r = coinsUpsert(randomUUID(), randomUUID())
  assert.equal(r.status, 0, `coins upsert failed: ${r.stderr}`)
  assert.doesNotMatch(r.stderr, NO_CONSTRAINT)
})

test('card create upsert settles against the schema the migrations build', opts, () => {
  buildAfter()
  const r = cardUpsert(randomUUID(), `order_${randomUUID()}`)
  assert.equal(r.status, 0, `card upsert failed: ${r.stderr}`)
  assert.doesNotMatch(r.stderr, NO_CONSTRAINT)
})

test('a retried coins order with the same key stays one row (idempotent)', opts, () => {
  buildAfter()
  const acc = randomUUID(); const key = randomUUID()
  assert.equal(coinsUpsert(acc, key).status, 0)
  assert.equal(coinsUpsert(acc, key).status, 0) // the retry — DO NOTHING
  assert.equal(count(`account_id = '${acc}'`), 1, 'retry must not create a second order')
})

test('a resettled card order with the same gateway id stays one row (idempotent)', opts, () => {
  buildAfter()
  const acc = randomUUID(); const gw = `order_${randomUUID()}`
  assert.equal(cardUpsert(acc, gw).status, 0)
  assert.equal(cardUpsert(acc, gw).status, 0) // webhook + verify both settle — DO NOTHING
  assert.equal(count(`gateway_order_id = '${gw}'`), 1, 'a second settle must not create a second order')
})

test('the migration swaps the partial indexes for plain ones (and is safe to re-run)', opts, () => {
  buildAfter()
  // Applying the fix migration a second time is a no-op (idempotent).
  assert.equal(sql(readFileSync(FIX_MIGRATION, 'utf8')).status, 0)
  const idx = sql(`SELECT indexdef FROM pg_indexes WHERE schemaname='public' AND tablename='service_orders';`).stdout
  assert.doesNotMatch(idx, /WHERE/i, 'no partial (WHERE) index should remain on service_orders')
  assert.match(idx, /service_orders_client_request_id_uidx/)
  assert.match(idx, /service_orders_gateway_order_id_uidx/)
})

test('orders with no idempotency key stay unconstrained (the partial behaviour is preserved)', opts, () => {
  buildAfter()
  const acc = randomUUID()
  assert.equal(sql(`INSERT INTO public.service_orders (account_id, pay_method) VALUES ('${acc}','coins'),('${acc}','coins');`).status, 0,
    'two key-less rows for one account must be allowed')
  assert.equal(count(`account_id = '${acc}' AND client_request_id IS NULL`), 2)
})

// ── Mutation guard: the test genuinely depends on the index being non-partial ─

test('MUTATION: restoring the partial index reintroduces the 42P10 failure', opts, () => {
  buildAfter()
  // Revert to the pre-fix state: drop the plain indexes the fix created, then
  // put the old partial indexes back exactly as the pre-fix migrations had them.
  assert.equal(sql(
    `DROP INDEX IF EXISTS public.service_orders_client_request_id_uidx;
     DROP INDEX IF EXISTS public.service_orders_gateway_order_id_uidx;` + PARTIAL_INDEXES).status, 0)
  const r = coinsUpsert(randomUUID(), randomUUID())
  assert.notEqual(r.status, 0, 'with the partial index back, the upsert MUST fail')
  assert.match(r.stderr, NO_CONSTRAINT)
})
