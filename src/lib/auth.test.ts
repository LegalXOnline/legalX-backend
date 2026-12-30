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

const supabase = http.createServer((req, res) => {
  const path = new URL(req.url!, 'http://x').pathname
  const reply = (status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)) }
  req.resume().on('end', () => {
    // The token claims to be an admin: user_metadata is the user's to edit.
    if (path === '/auth/v1/user') return reply(200, { id: USER, aud: 'authenticated', app_metadata: {}, user_metadata: { role: 'admin' } })
    if (path === '/rest/v1/accounts') {
      if (accountsDown) return reply(500, { code: 'XX000', message: 'database unavailable' })
      return reply(200, account ? [account] : [])
    }
    reply(200, [])
  })
})

let api: http.Server
let getAuthUser: typeof import('./auth').getAuthUser
const signedIn = () => ({ cookies: {}, headers: { authorization: 'Bearer t' } }) as unknown as Request
const call = async (method: string, path: string, body?: unknown) => {
  const res = await fetch(`http://127.0.0.1:${(api.address() as AddressInfo).port}${path}`, {
    method, body: body === undefined ? undefined : JSON.stringify(body),
    headers: { 'content-type': 'application/json', authorization: 'Bearer t', connection: 'close' },
  })
  return { status: res.status, body: await res.json() as any }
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
  app.use('/api/orders', require('../routes/orders').default)
  app.use('/api/lawyers', require('../routes/lawyers').default)
  app.get('/guarded', auth.requireAuth, (_req: any, res: any) => res.json({ ok: true }))
  app.get('/clients', auth.requireClient, (_req: any, res: any) => res.json({ ok: true }))
  await new Promise<void>(r => { api = app.listen(0, '127.0.0.1', r) })
})
after(() => { api?.close(); supabase.closeAllConnections(); supabase.close() })
beforeEach(() => { account = { role: 'client', status: 'active', first_name: 'A', last_name: 'B' }; accountsDown = false })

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

test('when the accounts query fails nobody is signed in, whatever the token claims', async () => {
  accountsDown = true
  assert.equal(await getAuthUser(signedIn()), null)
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
