/**
 * The real order routes over the real database, for tests.
 *
 * A throwaway Postgres built from the actual migration files, the actual
 * PostgREST in front of it, and the actual Express routers — so what is tested
 * is the SQL, the grants, the column names and the handlers together. Only what
 * is outside our control is stood in for: sign-in, file storage, Razorpay, push.
 */

import { spawn, spawnSync } from 'node:child_process'
import { createHmac } from 'node:crypto'
import { readFileSync } from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import assert from 'node:assert/strict'
import express from 'express'
import jwt from 'jsonwebtoken'

const PG_IMAGE = 'public.ecr.aws/supabase/postgres:17.12.0.006'
const REST_IMAGE = 'public.ecr.aws/supabase/postgrest:v16.7'
const JWT_SECRET = 'local-test-secret-local-test-secret-0123'
export const ORDER_ROOM_MIGRATION = '20261229000001_order_room.sql'
const AUDIT_MIGRATION = '20261230000001_final_audit.sql'

const docker = (args: string[], input?: string) => spawnSync('docker', args, { input, encoding: 'utf8', maxBuffer: 1 << 26 })
export const dockerUp = (() => { try { return docker(['info', '--format', '{{.ServerVersion}}']).status === 0 } catch { return false } })()
export const opts = { skip: dockerUp ? false : 'docker not available' }

/** Line endings normalised: a Windows checkout has CRLF. */
export const migration = (name: string) =>
  readFileSync(join(__dirname, '..', '..', 'migrations', name), 'utf8').replace(/\r\n/g, '\n')

// Production-shaped: the tables that predate the migrations applied below, with
// the service_orders columns no migration records (known gap G1).
const BASE = `
CREATE EXTENSION IF NOT EXISTS citext;
CREATE FUNCTION tg_set_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.updated_at = now(); RETURN NEW; END $$;
CREATE TYPE verification_status AS ENUM ('unverified','pending','verified','rejected','suspended','pending_signup','pending_verification');
CREATE TABLE accounts (id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE, role text NOT NULL DEFAULT 'client',
  status text NOT NULL DEFAULT 'active', email text, phone text, first_name text, last_name text,
  free_credit_paise integer NOT NULL DEFAULT 0, avatar_url text, last_login_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE lawyer_profiles (account_id uuid PRIMARY KEY REFERENCES accounts(id),
  verification_status verification_status NOT NULL DEFAULT 'verified', pan_number text, document_services text[],
  first_name text, last_name text, email text, phone text, bar_council_number text UNIQUE, bar_council_state text, enrolment_year smallint,
  profile_photo_url text, enrolment_cert_url text, bar_id_front_url text, bar_id_back_url text, govt_id_url text, govt_id_type text,
  bio text, firm_name text, linkedin_url text, website_url text, languages text[], courts_practiced text[], specializations text[],
  primary_specialization text, years_experience smallint, education jsonb, expertise text[], achievements text[],
  consultation_types text[], consultation_fee_chat numeric(10,2), consultation_fee_voice numeric(10,2), consultation_fee_video numeric(10,2),
  availability_slots jsonb, upi_id text, gst_number text, notable_achievements text, certifications text,
  is_online boolean NOT NULL DEFAULT false, last_seen_at timestamptz, onboarding_complete boolean NOT NULL DEFAULT false, rejection_reason text,
  avg_rating numeric(3,2), total_reviews integer, cases_handled integer,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE lawyer_bank_details (lawyer_id uuid, bank_name text);
CREATE TABLE wallets (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), account_id uuid UNIQUE NOT NULL REFERENCES accounts(id),
  balance numeric(12,2) NOT NULL DEFAULT 0 CHECK (balance >= 0), updated_at timestamptz DEFAULT now());
CREATE TABLE wallet_transactions (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), wallet_id uuid NOT NULL REFERENCES wallets(id),
  type text NOT NULL, amount numeric(12,2) NOT NULL, balance_after numeric(12,2), reference_type text, reference_id uuid,
  note text, created_at timestamptz DEFAULT now());
CREATE TABLE service_orders (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), account_id uuid NOT NULL REFERENCES accounts(id),
  order_number text, assigned_lawyer_id uuid, price numeric(10,2) NOT NULL, customer_notes text, internal_notes text,
  service_id uuid, status text NOT NULL DEFAULT 'draft', completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE reviews (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), account_id uuid NOT NULL REFERENCES accounts(id),
  target_type text NOT NULL, target_id uuid NOT NULL, rating smallint NOT NULL, comment text, created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, target_type, target_id));
CREATE TABLE transactions (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), order_id uuid, gateway_transaction_id text UNIQUE, amount numeric(10,2));
CREATE TABLE service_catalog (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), title text, slug text);
CREATE TABLE leads (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text, phone text, email text, service_slug text, service_title text,
  source text, status text DEFAULT 'new', account_id uuid REFERENCES accounts(id), created_at timestamptz NOT NULL DEFAULT now());
`
// Chat, as production has it. Needs consultations, so after the baseline.
const CHAT = `
CREATE TABLE conversations (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), type text NOT NULL DEFAULT 'consultation',
  consultation_id uuid REFERENCES consultations(id) ON DELETE CASCADE, client_id uuid REFERENCES accounts(id) ON DELETE CASCADE,
  lawyer_id uuid REFERENCES accounts(id) ON DELETE CASCADE, created_at timestamptz NOT NULL DEFAULT now());
CREATE UNIQUE INDEX ON conversations (client_id, lawyer_id) WHERE type = 'consultation';
CREATE TABLE conversation_participants (conversation_id uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, PRIMARY KEY (conversation_id, account_id));
CREATE TABLE messages (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), conversation_id uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  sender_id uuid NOT NULL REFERENCES accounts(id), consultation_id uuid REFERENCES consultations(id) ON DELETE SET NULL, content text,
  attachment_url text, attachment_name text, attachment_size integer, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE consultation_notifications (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), consultation_id uuid NOT NULL REFERENCES consultations(id) ON DELETE CASCADE,
  lawyer_id uuid NOT NULL REFERENCES lawyer_profiles(account_id) ON DELETE CASCADE, client_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  type text, expires_at timestamptz NOT NULL, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE saved_lawyers (client_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  lawyer_id uuid NOT NULL REFERENCES lawyer_profiles(account_id) ON DELETE CASCADE, PRIMARY KEY (client_id, lawyer_id));
`
/** The P2 batch, in the order it is applied. */
const P2_MIGRATIONS: string[] = [
  '20261231000002_order_checkouts.sql', '20261231000003_post_call_note.sql', '20261231000004_reporting_totals.sql',
  '20261231000005_account_anonymize.sql',
]
/** The P3b batch: 25% commission, the platform fee, whole minutes, welcome credit everywhere. */
const P3B_MIGRATIONS: string[] = [
  '20261231000006_commission_split.sql', '20261231000007_platform_fee.sql', '20261231000008_whole_minute_billing.sql',
  '20261231000009_welcome_credit_everywhere.sql',
]
/** The P4 batch: wallet buckets, add-on slots and further revisions. */
const P4_MIGRATIONS: string[] = ['20261231000010_wallet_buckets.sql', '20261231000011_addon_slots.sql']
/** The P5 batch: acceptance, payout on acceptance, delivery by version. */
const P5_MIGRATIONS: string[] = ['20261231000012_order_acceptance_and_versions.sql']
const RECENT = [...P2_MIGRATIONS, ...P3B_MIGRATIONS, ...P4_MIGRATIONS, ...P5_MIGRATIONS]
const MIGRATIONS = [
  '20260101000000_schema_baseline.sql', '20240901000001_admin_portal.sql', '20240902000001_notifications.sql',
  '20240908000001_account_deletion.sql', '20261126000003_client_account_tables.sql', '20261126000004_pending_signups.sql',
  '20260908000004_push_subscriptions.sql', '20260916000001_device_push_tokens.sql',
  '20261130000001_payout_funding_split.sql', '20261201000002_wallet_gateway_ref.sql',
  '20261205000001_lawyer_document_offerings.sql', '20261205000002_document_order_fulfilment.sql',
  '20261205000003_document_order_money.sql', '20261205000004_app_settings.sql', '20261206000001_refund_lock.sql',
  '20261208000001_order_client_request_id.sql', '20261213000001_orders_conflict_plain_unique.sql',
  '20261214000001_wallet_topups_and_payout_items.sql', '20261225000001_consultation_reservations.sql', ORDER_ROOM_MIGRATION,
]

export interface GatewayOrder { id: string; amount: number; currency: string; status: string; notes: Record<string, string> }
type Reply = { status: number; body: any }
export type Api = Awaited<ReturnType<typeof startApi>>

export async function startApi(name: string) {
  const undo: (() => void)[] = []
  const stop = () => { for (const f of undo.splice(0).reverse()) f() }
  try { return await build(name, undo, stop) } catch (err) { stop(); throw err }
}

async function build(name: string, undo: (() => void)[], stop: () => void) {
  const pg = `lx-${name}-${process.pid}`
  const rest = `${pg}-rest`
  const psql = (user: string) => ['exec', '-i', '-e', 'PGPASSWORD=localonly', pg, 'psql', '-h', '127.0.0.1', '-U', user, '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-q', '-t', '-A']
  const PSQL = psql('postgres')
  undo.push(() => { live?.kill(); docker(['rm', '-f', '-v', rest, pg]) })
  const fail = (why: string): never => { throw new Error(why) }

  /** Many statements in one go, stopping at the first error. */
  const load = (text: string, user = 'postgres') => { const r = docker(psql(user), text); assert.equal(r.status, 0, r.stderr) }
  // One long-lived session for everything else: starting a psql costs a second.
  let live: ReturnType<typeof spawn> | undefined
  let queue: Promise<unknown> = Promise.resolve()
  let out = '', err = '', check = () => {}
  const run = async (text: string): Promise<string[]> => {
    if (!live) {
      live = spawn('docker', PSQL.map(a => (a === 'ON_ERROR_STOP=1' ? 'ON_ERROR_STOP=0' : a)))
      live.stdout!.setEncoding('utf8').on('data', d => { out += d; check() })
      live.stderr!.setEncoding('utf8').on('data', d => { err += d; check() })
    }
    const end = `done-${randomUUID()}`
    out = ''; err = ''
    const finished = new Promise<void>(r => { check = () => { if (out.includes(end) && err.includes(end)) r() } })
    live.stdin!.write(`${text}\n;\n\\echo ${end}\n\\warn ${end}\n`)
    await finished
    assert.doesNotMatch(err, /ERROR:/)
    return out.split('\n').map(s => s.trim()).filter(s => s && s !== end)
  }
  const sql = (text: string): Promise<string[]> => { const r = queue.then(() => run(text)); queue = r.catch(() => {}); return r }
  /** SQL in its own process, so sessions genuinely overlap. */
  const session = (text: string) => new Promise<{ status: number | null; out: string; err: string }>(resolve => {
    const p = spawn('docker', PSQL)
    let out = '', err = ''
    p.stdout.on('data', d => { out += d }); p.stderr.on('data', d => { err += d })
    p.on('close', status => resolve({ status, out: out.trim(), err }))
    p.stdin.end(text)
  })
  const pause = (ms: number) => new Promise(r => setTimeout(r, ms))

  if (docker(['run', '-d', '--name', pg, '-p', '127.0.0.1::3000', '-e', 'POSTGRES_PASSWORD=localonly', PG_IMAGE]).status !== 0) fail('could not start test postgres')
  let ready = false
  for (let i = 0; i < 90 && !ready; i++) {
    ready = docker(['exec', pg, 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres']).status === 0
    if (!ready) await pause(700)
  }
  if (!ready) fail('test postgres did not become ready')
  // Reserved by Supabase's image: only its own superuser may set this password.
  load(`ALTER ROLE authenticator WITH LOGIN PASSWORD 'localonly';`, 'supabase_admin')
  const [baseline, ...later] = MIGRATIONS
  const recent = RECENT.map(migration)
  load([BASE, migration(baseline), CHAT, ...later.map(migration), migration(ORDER_ROOM_MIGRATION),
    migration(AUDIT_MIGRATION), migration(AUDIT_MIGRATION), ...recent, ...recent].join('\n;\n')) // twice: they must be re-runnable
  const started = docker(['run', '-d', '--name', rest, '--network', `container:${pg}`,
    '-e', 'PGRST_DB_URI=postgres://authenticator:localonly@127.0.0.1:5432/postgres', '-e', 'PGRST_DB_SCHEMAS=public',
    '-e', 'PGRST_DB_ANON_ROLE=anon', '-e', 'PGRST_DB_MAX_ROWS=1000', '-e', `PGRST_JWT_SECRET=${JWT_SECRET}`, REST_IMAGE])
  if (started.status !== 0) fail(`could not start postgrest: ${started.stderr}`)
  const restPort = Number(docker(['port', pg, '3000/tcp']).stdout.trim().split(':').pop())
  let up = false
  for (let i = 0; i < 60 && !up; i++) {
    up = await fetch(`http://127.0.0.1:${restPort}/app_settings`, { headers: { Authorization: `Bearer ${jwt.sign({ role: 'service_role' }, JWT_SECRET)}` } }).then(r => r.ok, () => false)
    if (!up) await pause(300)
  }
  if (!up) fail(`postgrest did not become ready: ${docker(['logs', rest]).stderr.slice(-800)}`)

  // ── A Supabase-shaped front door: REST is real, sign-in and storage are not ─
  const files = new Map<string, Buffer>()
  const front = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', c => chunks.push(c)); req.on('end', () => {
      const body = Buffer.concat(chunks)
      const send = (status: number, value: unknown) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)) }
      const url = req.url!
      if (url.startsWith('/rest/v1')) {
        const p = http.request({ host: '127.0.0.1', port: restPort, method: req.method, path: url.slice('/rest/v1'.length) || '/', headers: { ...req.headers, host: 'rest' } }, r => {
          res.writeHead(r.statusCode!, r.headers); r.pipe(res)
        })
        p.on('error', () => send(502, { message: 'rest down' }))
        return void p.end(body)
      }
      if (url.startsWith('/auth/v1/user')) {
        const id = (req.headers.authorization ?? '').replace('Bearer user-', '')
        return /^[0-9a-f-]{36}$/.test(id) ? send(200, { id, aud: 'authenticated', email: `${id}@test.local`, user_metadata: {}, app_metadata: {}, created_at: '' }) : send(401, { message: 'bad token' })
      }
      const login = url.match(/^\/auth\/v1\/admin\/users\/([0-9a-f-]{36})$/)
      if (login) {
        // The real auth.users row, so what its foreign keys do is what is tested.
        const where = `FROM auth.users WHERE id='${login[1]}'`
        return void sql(req.method === 'DELETE' ? `DELETE ${where};` : `SELECT json_build_object('id', id, 'email', email) ${where};`)
          .then(rows => (req.method === 'DELETE' ? send(200, {}) : rows[0] ? send(200, JSON.parse(rows[0])) : send(404, { message: 'User not found', error_code: 'user_not_found' })),
            err => send(500, { message: String(err) }))
      }
      const object = url.match(/^\/storage\/v1\/object\/(?!sign)[^/]+\/(.+)$/)
      if (object && req.method === 'POST') { files.set(decodeURIComponent(object[1]), body); return send(200, { Key: object[1], Id: randomUUID() }) }
      if (url.startsWith('/storage/v1/object/sign/')) {
        const { paths } = JSON.parse(body.toString())
        if (!paths) return send(200, { signedURL: `/object/sign/${url.slice('/storage/v1/object/sign/'.length)}?token=t` })
        return send(200, (paths as string[]).map(path => ({ path, error: null, signedURL: `/object/sign/x/${path}?token=t` })))
      }
      if (req.method === 'DELETE') { for (const p of JSON.parse(body.toString()).prefixes ?? []) files.delete(p); return send(200, []) }
      send(404, { message: `unexpected ${req.method} ${url}` })
    })
  })
  await new Promise<void>(r => front.listen(0, '127.0.0.1', r))
  undo.push(() => { front.closeAllConnections(); front.close() })

  Object.assign(process.env, {
    SUPABASE_URL: `http://127.0.0.1:${(front.address() as AddressInfo).port}`,
    SUPABASE_SERVICE_ROLE_KEY: jwt.sign({ role: 'service_role' }, JWT_SECRET), SUPABASE_ANON_KEY: 'unused',
    ADMIN_SECRET: 'test-admin-secret', JOB_SECRET: 'test-job-secret-0123456789abcdef', LOG_LEVEL: 'silent', RESEND_API_KEY: 're_test',
    RAZORPAY_KEY_ID: 'rzp_test_x', RAZORPAY_KEY_SECRET: 'test-key-secret', RAZORPAY_WEBHOOK_SECRET: 'test-hook-secret',
    AGORA_APP_ID: '0123456789abcdef0123456789abcdef', AGORA_APP_CERTIFICATE: 'fedcba9876543210fedcba9876543210',
    AGORA_WEBHOOK_SECRET: 'test-agora-secret', FIELD_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
  })

  // Pushes to phones, recorded instead of sent.
  const pushes: any[] = []
  /** Emails, as handed to the provider. */
  const emails: { to: string; subject: string; html: string }[] = []
  const realFetch = globalThis.fetch
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(input?.url ?? input)
    if (url.startsWith('http://127.0.0.1:')) return realFetch(input, init)
    if (url === 'https://api.resend.com/emails') {
      emails.push(JSON.parse(init.body))
      return new Response(JSON.stringify({ id: randomUUID() }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    if (!url.startsWith('https://exp.host/')) throw new Error(`a test tried to reach ${new URL(url).host}`)
    const sent = JSON.parse(init.body)
    pushes.push(...sent)
    return new Response(JSON.stringify({ data: sent.map(() => ({ status: 'ok' })) }), { status: 200 })
  }) as typeof fetch
  undo.push(() => { globalThis.fetch = realFetch })

  // The gateway.
  const { razorpay } = await import('../lib/razorpayClient')
  const gateway = { orders: new Map<string, GatewayOrder>(), refunds: [] as { payment: string; amount: number; receipt: string }[], down: false, /** Refuses refunds, for good. */ refuses: false }
  const guard = () => { if (gateway.down) throw new Error('gateway unreachable') }
  Object.assign(razorpay.orders, {
    async create(o: any) {
      guard()
      // Razorpay's own limit, and why a long note used to fail the whole order.
      if (Object.values(o.notes ?? {}).some(v => String(v).length > 256)) throw new Error('notes value exceeds 256 characters')
      const id = `order_${randomUUID().slice(0, 14)}`; gateway.orders.set(id, { id, status: 'created', ...o }); return gateway.orders.get(id)
    },
    async fetch(id: string) { guard(); const o = gateway.orders.get(id); if (!o) throw new Error('no such order'); return o },
    async fetchPayments(id: string) { guard(); return { items: gateway.orders.get(id)?.status === 'paid' ? [{ id: `failed_${id}`, status: 'failed' }, { id: `pay_${id}`, amount: gateway.orders.get(id)!.amount, status: gateway.refunds.some(r => r.payment === `pay_${id}`) ? 'refunded' : 'captured' }] : [] } },
  })
  Object.assign(razorpay.payments, {
    async fetch(id: string) { guard(); const order_id = id.replace(/^pay_/, ''); const o = gateway.orders.get(order_id)!; return { id, order_id, amount: o.amount, status: o.status === 'paid' ? 'captured' : 'authorized' } },
    async refund(payment: string, o: any) { guard(); if (gateway.refuses) throw new Error('card closed'); gateway.refunds.push({ payment, ...o }); return {} },
    async fetchMultipleRefund(payment: string) { guard(); return { items: gateway.refunds.filter(r => r.payment === payment) } },
  })

  const [room, orders, admin, hooks, jobs, notifications, settings, lawyers, wallet, consultations, upload, profile, contact, leads, auth, accountRoutes, appRoutes] = await Promise.all([
    import('../routes/orderRoom'), import('../routes/orders'), import('../routes/admin'), import('../routes/webhooks'),
    import('../routes/jobs'), import('../routes/notifications'), import('../lib/settings'), import('../routes/lawyers'), import('../routes/wallet'),
    import('../routes/consultations'), import('../routes/upload'), import('../routes/profile'), import('../routes/contact'),
    import('../routes/leads'), import('../routes/auth'), import('../routes/account'), import('../routes/app'),
  ])
  const app = express()
  app.use(express.json({ verify: (req, _res, buf) => { (req as any).rawBody = buf } }))
  app.use((req, _res, next) => { if (req.body === undefined) req.body = {}; next() })
  app.use(['/api/orders', '/api/document-orders'], room.default, orders.default)
  app.use('/api/admin', admin.default)
  app.use('/api/webhooks', hooks.default)
  app.use('/api/jobs', jobs.default)
  app.use('/api/notifications', notifications.default)
  app.use('/api/lawyers', lawyers.default)
  app.use('/api/wallet', wallet.default)
  app.use('/api/consultations', consultations.default)
  app.use('/api/upload', upload.default)
  app.use('/api/profile', profile.default)
  app.use('/api/contact', contact.default)
  app.use('/api/leads', leads.default)
  app.use('/api/auth', auth.default)
  app.use('/api/account', accountRoutes.default)
  app.use('/api/app', appRoutes.default)
  app.use((_err: any, _req: any, res: any, _next: any) => { res.status(500).json({ error: 'Internal server error' }) })
  const server = app.listen(0, '127.0.0.1')
  await new Promise(r => server.once('listening', r))
  undo.push(() => { server.closeAllConnections(); server.close() })
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

  /** Calls the API as a user (or as nobody, with null). */
  async function call(user: string | null, method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Reply> {
    const form = body instanceof FormData
    const r = await realFetch(origin + path, {
      method, redirect: 'manual', body: body === undefined ? undefined : form ? body : JSON.stringify(body),
      headers: { ...(user ? { Authorization: `Bearer user-${user}` } : {}), ...(body !== undefined && !form ? { 'Content-Type': 'application/json' } : {}), ...headers },
    })
    return { status: r.status, body: await r.json().catch(() => null) }
  }
  const signedHook = (path: string, header: string, secret: string, event: unknown) =>
    call(null, 'POST', path, event, { [header]: createHmac('sha256', secret).update(JSON.stringify(event)).digest('hex') })

  /** Runs `text` in a transaction held open for two seconds, and returns once it
   *  has run and is holding its locks; await `done` for the commit. */
  async function hold(text: string): Promise<{ done: Promise<{ status: number | null; out: string; err: string }> }> {
    const done = session(`BEGIN; ${text} SELECT pg_sleep(2); COMMIT;`)
    for (let i = 0; i < 200; i++) {
      if (await number(`SELECT count(*) FROM pg_stat_activity WHERE wait_event = 'PgSleep';`) > 0) return { done }
      await pause(50)
    }
    throw new Error(`the held transaction never started: ${(await done).err}`)
  }

  // ── Fixtures ───────────────────────────────────────────────────────────────
  async function account(role: 'client' | 'lawyer' | 'admin', o: { wallet?: number; grant?: number; status?: string; /** A lawyer who stays online. */ online?: boolean } = {}): Promise<string> {
    const id = randomUUID()
    await sql(`INSERT INTO auth.users (id, email) VALUES ('${id}', '${id}@test.local');
      INSERT INTO accounts (id, role, status, first_name, free_credit_paise) VALUES ('${id}','${role}','${o.status ?? 'active'}','${role}',${(o.grant ?? 0) * 100});
      ${role === 'lawyer' ? `INSERT INTO lawyer_profiles (account_id, is_online, last_seen_at) VALUES ('${id}', ${Boolean(o.online)}, ${o.online ? `now() + interval '1 hour'` : 'NULL'});` : ''}
      ${o.wallet != null ? `INSERT INTO wallets (account_id, balance) VALUES ('${id}', ${o.wallet});` : ''}
      INSERT INTO device_push_tokens (account_id, token, platform) VALUES ('${id}', 'ExponentPushToken[${id}]', 'android');`)
    return id
  }
  /** An order at a given stage. Paid in coins unless a gateway order is named. */
  async function order(o: { client: string; lawyer: string; status?: string; price?: number; gateway?: string; revisions?: number; unpaid?: boolean; freeMinutes?: number | null; consent?: boolean }): Promise<string> {
    const id = randomUUID()
    const price = (o.price ?? 1000) * 100
    const delivered = ['delivered', 'completed'].includes(o.status ?? '') || (o.revisions ?? 0) > 0
    await sql(`INSERT INTO service_orders (id, account_id, assigned_lawyer_id, order_number, service_slug, price, price_snapshot_paise, pay_method,
        gateway_order_id, doc_status, accept_deadline, platform_fee_rate_snapshot, free_call_minutes_snapshot, revision_count, delivered_at, earning_paise, open_offer_consent)
      VALUES ('${id}','${o.client}','${o.lawyer}','LXD-${id.slice(0, 8)}','rent-agreement-drafting',${price / 100},${price},'${o.gateway ? 'razorpay' : 'coins'}',
        ${o.gateway ? `'${o.gateway}'` : 'NULL'},'${o.status ?? 'in_progress'}', now() + interval '1 day', 0.20, ${o.freeMinutes === undefined ? 15 : o.freeMinutes},
        ${o.revisions ?? 0}, ${delivered ? 'now()' : 'NULL'}, ${delivered ? price : 'NULL'}, ${o.consent ?? false});
      ${o.gateway || o.unpaid ? '' : `INSERT INTO wallets (account_id) VALUES ('${o.client}') ON CONFLICT DO NOTHING;
      INSERT INTO wallet_transactions (wallet_id, type, amount, gateway_ref) SELECT id, 'debit', ${price / 100}, 'order_charge:${id}' FROM wallets WHERE account_id='${o.client}';`}`)
    return id
  }
  /** A lawyer's listing of the service every test order is for. */
  const offering = (lawyer: string, price: number, enabled = true) => sql(`INSERT INTO lawyer_document_offerings (lawyer_id, service_slug, enabled, price_paise, turnaround_days)
    VALUES ('${lawyer}','rent-agreement-drafting',${enabled},${price * 100},3) ON CONFLICT (lawyer_id, service_slug) DO UPDATE SET enabled=EXCLUDED.enabled, price_paise=EXCLUDED.price_paise;`)
  const row = async (table: string, id: string): Promise<any> => JSON.parse((await sql(`SELECT row_to_json(t) FROM ${table} t WHERE id='${id}';`))[0])
  const number = async (query: string): Promise<number> => Number((await sql(query))[0])

  return {
    sql, hold, call, account, order, offering, row, number, pushes, emails, files, gateway, pause,
    balance: (id: string) => number(`SELECT balance FROM wallets WHERE account_id='${id}';`),
    notices: async (id: string, event?: string): Promise<any[]> => (await sql(`SELECT row_to_json(n) FROM notifications n WHERE account_id='${id}' ${event ? `AND data->>'event'='${event}'` : ''} ORDER BY created_at;`)).map(s => JSON.parse(s)),
    /** Marks a gateway order paid, and signs it as the checkout would. */
    pay(gatewayOrderId: string) {
      gateway.orders.get(gatewayOrderId)!.status = 'paid'
      const razorpayPaymentId = `pay_${gatewayOrderId}`
      return { razorpayOrderId: gatewayOrderId, razorpayPaymentId, razorpaySignature: createHmac('sha256', 'test-key-secret').update(`${gatewayOrderId}|${razorpayPaymentId}`).digest('hex') }
    },
    captured: (gatewayOrderId: string) => signedHook('/api/webhooks/razorpay', 'x-razorpay-signature', 'test-hook-secret',
      { event: 'payment.captured', payload: { payment: { entity: { id: `pay_${gatewayOrderId}`, order_id: gatewayOrderId, amount: gateway.orders.get(gatewayOrderId)?.amount } } } }),
    channelEmptied: (channelName: string, ts: number) => signedHook('/api/webhooks/agora', 'agora-signature-v2', 'test-agora-secret', { eventType: 102, payload: { channelName, ts } }),
    job: (path: string) => call(null, 'POST', `/api/jobs/${path}`, undefined, { 'x-job-secret': 'test-job-secret-0123456789abcdef' }),
    async setting(key: string, value: number) { await sql(`UPDATE app_settings SET value='${value}' WHERE key='${key}';`); settings.invalidateSettingsCache() },
    /** Applies the migrations with one piece broken, wherever it is now defined, runs, then puts it back. */
    async withMutation(from: string, to: string, run: () => void | Promise<void>) {
      // The later ones redefine some of the same functions, so all of them, in order.
      const texts = [ORDER_ROOM_MIGRATION, ...RECENT].map(migration)
      const at = texts.map(text => text.split(from).length - 1)
      assert.ok(at.some(n => n === 1) && at.every(n => n <= 1), `mutation target must appear once: ${from}`)
      await sql(texts.map(text => text.replace(from, () => to)).join('\n;\n'))
      try { await run() } finally { await sql(texts.join('\n;\n')) }
    },
    stop,
  }
}
