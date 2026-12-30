/** Who the sign-in, OTP, reset, lead and contact limits count against. The real
 *  routers over HTTP; Supabase is a stand-in that refuses every password. */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import type { AddressInfo } from 'node:net'

const supabase = http.createServer((req, res) => {
  req.resume().on('end', () => {
    res.writeHead(400, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ code: 'invalid_credentials', message: 'Invalid login credentials' }))
  })
})

let api: http.Server
/** As Render delivers it: the client's address first, then the proxies'. */
const post = async (path: string, ip: string, body: unknown): Promise<number> => {
  const res = await fetch(`http://127.0.0.1:${(api.address() as AddressInfo).port}${path}`, {
    method: 'POST', body: JSON.stringify(body),
    headers: { 'content-type': 'application/json', 'x-forwarded-for': `${ip}, 10.0.0.1`, connection: 'close' },
  })
  await res.arrayBuffer()
  return res.status
}
const times = async (n: number, send: (i: number) => Promise<number>) => {
  const statuses: number[] = []
  for (let i = 0; i < n; i++) statuses.push(await send(i))
  return statuses
}
const A = '203.0.113.10', B = '198.51.100.20'

before(async () => {
  await new Promise<void>(r => supabase.listen(0, '127.0.0.1', r))
  Object.assign(process.env, {
    SUPABASE_URL: `http://127.0.0.1:${(supabase.address() as AddressInfo).port}`,
    SUPABASE_SERVICE_ROLE_KEY: 'k', SUPABASE_ANON_KEY: 'k', ADMIN_SECRET: 's', RESEND_API_KEY: 're_test', LOG_LEVEL: 'silent',
  })
  const express = require('express')
  const app = express()
  app.use(express.json())
  app.use('/api/auth', require('./auth').default)
  app.use('/api/leads', require('./leads').default)
  app.use('/api/contact', require('./contact').default)
  await new Promise<void>(r => { api = app.listen(0, '127.0.0.1', r) })
})
after(() => { api?.close(); supabase.closeAllConnections(); supabase.close() })

// The limiters sit ahead of body validation, so an incomplete body answers 400
// until the limit is reached and 429 after it, and no email is ever sent.

// ── BUG-002 ──────────────────────────────────────────────────────────────────

for (const [name, path, max] of [
  ['signup OTP', '/api/auth/signup/request-otp', 10],
  ['password reset', '/api/auth/forgot-password', 5],
] as const) {
  // forgot-password needs only an email, so its body carries a bad origin instead.
  const body = (email: string) => ({ email, origin: 1 })

  test(`${name}: one visitor using up the limit does not use up anybody else's`, async () => {
    const statuses = await times(max + 1, () => post(path, A, body('same@example.com')))
    assert.deepEqual(statuses, [...Array(max).fill(400), 429])
    assert.equal(await post(path, B, body('same@example.com')), 400, 'another address')
    assert.equal(await post(path, A, body('other@example.com')), 400, 'another email')
  })

  test(`${name}: changing address does not give unlimited tries at one email`, async () => {
    const statuses = await times(max * 3 + 1, i => post(path, `192.0.2.${i + 1}`, body('victim@example.com')))
    assert.deepEqual(statuses, [...Array(max * 3).fill(400), 429])
  })
}

test('one address cannot spread OTP requests over many emails', async () => {
  const statuses = await times(25, i => post('/api/auth/signup/request-otp', '203.0.113.50', { email: `inbox${i % 3}@example.com` }))
  assert.deepEqual(statuses, [...Array(20).fill(400), ...Array(5).fill(429)])
  assert.equal(await post('/api/auth/signup/request-otp', '203.0.113.51', { email: 'inbox0@example.com' }), 400, 'another address')
})

test('nor password resets', async () => {
  const statuses = await times(12, i => post('/api/auth/forgot-password', '203.0.113.60', { email: `reset${i % 3}@example.com`, origin: 1 }))
  assert.deepEqual(statuses, [...Array(10).fill(400), 429, 429])
  assert.equal(await post('/api/auth/forgot-password', '203.0.113.61', { email: 'reset0@example.com', origin: 1 }), 400, 'another address')
})

test('leads and contact count per address', async () => {
  for (const [path, max] of [['/api/leads', 10], ['/api/contact', 5]] as const) {
    assert.deepEqual(await times(max + 1, () => post(path, A, {})), [...Array(max).fill(400), 429], path)
    assert.equal(await post(path, B, {}), 400, path)
  }
})

// ── BUG-028 ──────────────────────────────────────────────────────────────────

const wrong = (email: string) => ({ email, password: 'wrong' })

test('eight wrong passwords lock that address out of the account, not its owner', async () => {
  const statuses = await times(9, () => post('/api/auth/login', A, wrong('owner@example.com')))
  assert.deepEqual(statuses, [...Array(8).fill(401), 429])
  assert.equal(await post('/api/auth/login', A, wrong(' Owner@Example.com ')), 429, 'the same email written differently')
  assert.equal(await post('/api/auth/login', B, wrong('owner@example.com')), 401)
})

test('changing address does not give unlimited guesses at one password', async () => {
  // X-Forwarded-For's first entry is the caller's to write when they skip the website.
  const statuses = await Promise.all(Array.from({ length: 45 }, (_, i) => post('/api/auth/login', `192.0.2.${i + 1}`, wrong('target@example.com'))))
  assert.equal(statuses.filter(s => s === 401).length, 40)
  assert.equal(statuses.filter(s => s === 429).length, 5)
})
