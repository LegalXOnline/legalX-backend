/** Who getAuthUser lets in: the real module and the real routes, against a
 *  pretend Supabase whose accounts row each test decides. */
import { test, before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Request } from 'express'

const USER = '11111111-1111-4111-8111-111111111111'
const LAWYER = '22222222-2222-4222-8222-222222222222'

let account: Record<string, unknown> | null = null
let accountsDown = false
let signInDown = false

const supabase = http.createServer((req, res) => {
  const path = new URL(req.url!, 'http://x').pathname
  const reply = (status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)) }
  req.resume().on('end', () => {
    if (signInDown && path.startsWith('/auth/')) return reply(503, { message: 'unavailable' })
    if (path === '/auth/v1/token') return reply(200, { access_token: 'a', refresh_token: 'r', expires_in: 3600, token_type: 'bearer', user: { id: USER, aud: 'authenticated' } })
    // The token claims to be an admin: user_metadata is the user's to edit.
    if (path === '/auth/v1/user') return reply(200, { id: USER, aud: 'authenticated', app_metadata: {}, user_metadata: { role: 'admin' } })
    if (path === '/rest/v1/accounts') {
      if (accountsDown) return reply(500, { code: 'XX000', message: 'database unavailable' })
      // PostgREST's answer when exactly one row is asked for and there is none.
      if (String(req.headers.accept).includes('vnd.pgrst.object')) {
        return account ? reply(200, account) : reply(406, { code: 'PGRST116', details: 'The result contains 0 rows', message: 'no rows' })
      }
      return reply(200, account ? [account] : [])
    }
    reply(200, [])
  })
})

/** Every router whose handlers call getAuthUser themselves. */
const ROUTERS: Record<string, string[]> = {
  '/api/orders': ['orderRoom', 'orders'], '/api/lawyers': ['lawyers'], '/api/consultations': ['consultations'],
  '/api/notifications': ['notifications'], '/api/upload': ['upload'], '/api/wallet': ['wallet'],
}

let api: http.Server
let getAuthUser: typeof import('./auth').getAuthUser
const signedIn = () => ({ cookies: {}, headers: { authorization: 'Bearer t' } }) as unknown as Request
const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
  const res = await fetch(`http://127.0.0.1:${(api.address() as AddressInfo).port}${path}`, {
    method, body: body === undefined ? undefined : JSON.stringify(body),
    headers: { 'content-type': 'application/json', authorization: 'Bearer t', connection: 'close', ...headers },
  })
  return { status: res.status, body: await res.json().catch(() => null) as any }
}

before(async () => {
  await new Promise<void>(r => supabase.listen(0, '127.0.0.1', r))
  Object.assign(process.env, {
    SUPABASE_URL: `http://127.0.0.1:${(supabase.address() as AddressInfo).port}`,
    SUPABASE_SERVICE_ROLE_KEY: 'k', SUPABASE_ANON_KEY: 'k', ADMIN_SECRET: 's', LOG_LEVEL: 'silent',
    RAZORPAY_KEY_ID: 'rzp_test_x', RAZORPAY_KEY_SECRET: 'k', RESEND_API_KEY: 're_test',
  })
  const auth = require('./auth') as typeof import('./auth')
  getAuthUser = auth.getAuthUser
  const express = require('express')
  const app = express()
  app.use(express.json())
  app.use(require('cookie-parser')())
  app.use((req: any, _res: any, next: any) => { req.body ??= {}; next() })
  for (const [path, files] of Object.entries(ROUTERS)) {
    for (const file of files) app.use(path, require(`../routes/${file}`).default)
  }
  app.use('/api/auth', require('../routes/auth').default)
  app.post('/open', auth.optionalAuth, (req: any, res: any) => res.json({ owner: req.user?.id ?? null }))
  app.get('/guarded', auth.requireAuth, (_req: any, res: any) => res.json({ ok: true }))
  app.get('/clients', auth.requireClient, (_req: any, res: any) => res.json({ ok: true }))
  app.use((err: any, _req: any, res: any, _next: any) => {
    if (!auth.answerUnavailable(err, res)) res.status(500).json({ error: 'Internal server error' })
  })
  await new Promise<void>(r => { api = app.listen(0, '127.0.0.1', r) })
})
after(() => { api?.close(); supabase.closeAllConnections(); supabase.close() })
beforeEach(() => { account = { role: 'client', status: 'active', first_name: 'A', last_name: 'B' }; accountsDown = false; signInDown = false })

test('an active account is let in with the role on its row, not the one in its token', async () => {
  const user = await getAuthUser(signedIn())
  assert.equal(user?.id, USER)
  assert.equal(user?.role, 'client')
})

test('a row from before the status column is still let in', async () => {
  account = { role: 'lawyer', status: null }
  assert.equal((await getAuthUser(signedIn()))?.role, 'lawyer')
})

// ── BUG-022 ──────────────────────────────────────────────────────────────────

test('when the accounts query fails there is no answer, rather than a role from the token', async () => {
  accountsDown = true
  await assert.rejects(getAuthUser(signedIn()), { name: 'AuthUnavailableError' })
})

test('a user with no accounts row is not signed in, whatever the token claims', async () => {
  account = null
  assert.equal(await getAuthUser(signedIn()), null)
})

// ── BUG-005 ──────────────────────────────────────────────────────────────────

test('suspended, banned and deleted accounts are nobody to getAuthUser', async () => {
  for (const status of ['suspended', 'banned', 'pending_deletion', 'deleted']) {
    account = { role: 'client', status }
    assert.equal(await getAuthUser(signedIn()), null, status)
  }
})

test('a suspended client cannot place an order', async () => {
  account = { role: 'client', status: 'suspended' }
  const r = await call('POST', '/api/orders', { serviceSlug: 'rent-agreement-drafting', lawyerId: LAWYER, payMethod: 'coins' })
  assert.ok([401, 403].includes(r.status), `${r.status} ${JSON.stringify(r.body)}`)
})

test('a suspended lawyer cannot read their payouts', async () => {
  account = { role: 'lawyer', status: 'suspended' }
  const r = await call('GET', '/api/lawyers/payouts')
  assert.ok([401, 403].includes(r.status), `${r.status} ${JSON.stringify(r.body)}`)
})

test('guarded routes still tell a suspended account why, rather than "sign in again"', async () => {
  account = { role: 'client', status: 'suspended' }
  for (const path of ['/guarded', '/clients']) {
    const r = await call('GET', path)
    assert.equal(r.status, 403, path)
    assert.equal(r.body.code, 'ACCOUNT_SUSPENDED', path)
  }
})

// ── A fault on our side is a 503, never "sign in again" ──────────────────────

/** 401 is what makes the apps drop their session, so a fault must not send one. */
const unavailable = (r: { status: number; body: any }, what: string) => {
  assert.equal(r.status, 503, `${what}: ${r.status} ${JSON.stringify(r.body)}`)
  assert.equal(r.body.error, 'Service temporarily unavailable', what)
}
const REFRESH = { cookie: 'lx_refresh_token=r' }

test('with the accounts table out of reach, guards and session checks answer 503', async () => {
  accountsDown = true
  for (const path of ['/guarded', '/clients', '/api/auth/me']) unavailable(await call('GET', path), path)
  unavailable(await call('POST', '/api/auth/refresh', {}, REFRESH), 'refresh')
  // Taken as a guest's, a signed-in client's enquiry would lose its owner.
  unavailable(await call('POST', '/open', {}), 'optionalAuth')
})

test('with sign-in itself out of reach, the same', async () => {
  signInDown = true
  for (const path of ['/guarded', '/api/auth/me']) unavailable(await call('GET', path), path)
  unavailable(await call('POST', '/api/auth/refresh', {}, REFRESH), 'refresh')
})

test('every route that looks up its own caller answers 503 too', async () => {
  accountsDown = true
  let refused = 0
  for (const [base, files] of Object.entries(ROUTERS)) {
    for (const file of files) {
      for (const layer of require(`../routes/${file}`).default.stack) {
        // /push/key asks for no caller, and has a 503 of its own when push is not set up.
        if (!layer.route || layer.route.path === '/push/key') continue
        const path = base + String(layer.route.path).replace(/:\w+/g, LAWYER)
        for (const method of Object.keys(layer.route.methods)) {
          const r = await call(method.toUpperCase(), path, method === 'get' ? undefined : {})
          // 400: refused on its body first. 200 and 404: public, no caller needed.
          assert.ok([200, 400, 404, 503].includes(r.status), `${method} ${path}: ${r.status} ${JSON.stringify(r.body)}`)
          if (r.status === 503) { unavailable(r, path); refused++ }
        }
      }
    }
  }
  assert.ok(refused >= 40, `only ${refused} routes reached the lookup`)
})

test('a missing accounts row is still a 401', async () => {
  account = null
  for (const path of ['/guarded', '/api/auth/me', '/api/lawyers/payouts']) {
    assert.equal((await call('GET', path)).status, 401, path)
  }
})
