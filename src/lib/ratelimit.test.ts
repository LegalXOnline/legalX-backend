import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import type { AddressInfo } from 'node:net'
import express, { type Request } from 'express'
import { rateLimit } from 'express-rate-limit'

import {
  callerKey, clientIp, isAuthenticatedCaller, maxForRequest,
  AUTHENTICATED_MAX, ANONYMOUS_MAX, WINDOW_MS,
} from './ratelimit'

function req(over: Partial<{ cookies: Record<string, string>; headers: Record<string, string>; ip: string }> = {}): Request {
  return { cookies: {}, headers: {}, ip: '203.0.113.1', ...over } as unknown as Request
}

describe('a signed-in caller gets their own bucket', () => {
  test('the cookie identifies them', () => {
    const k = callerKey(req({ cookies: { lx_access_token: 'token-abc' } }))
    assert.ok(k.startsWith('u:'), k)
  })

  test('the same credential always lands in the same bucket', () => {
    const a = callerKey(req({ cookies: { lx_access_token: 'token-abc' } }))
    const b = callerKey(req({ cookies: { lx_access_token: 'token-abc' }, ip: '198.51.100.9' }))
    assert.equal(a, b, 'the IP must not change the bucket for a signed-in caller')
  })

  test('two different credentials never share one', () => {
    const a = callerKey(req({ cookies: { lx_access_token: 'token-abc' } }))
    const b = callerKey(req({ cookies: { lx_access_token: 'token-xyz' } }))
    assert.notEqual(a, b)
  })

  test('the token itself is never the key', () => {
    // A rate-limit store is not somewhere a bearer token should sit.
    const k = callerKey(req({ cookies: { lx_access_token: 'super-secret-jwt' } }))
    assert.ok(!k.includes('super-secret-jwt'))
  })
})

describe('a Bearer token is only a claim at this point', () => {
  test('it counts against the address, whatever it says', () => {
    const k = callerKey(req({ headers: { authorization: 'Bearer token-abc' } }))
    assert.equal(k, 'ip:203.0.113.1')
  })

  test('twelve requests with twelve made-up tokens hit a limit of ten', async () => {
    const app = express()
    app.use(rateLimit({ windowMs: WINDOW_MS, max: 10, keyGenerator: callerKey, validate: false }))
    app.get('/', (_req, res) => { res.json({}) })
    const server = app.listen(0, '127.0.0.1')
    await new Promise(r => server.once('listening', r))
    try {
      const statuses: number[] = []
      for (let i = 0; i < 12; i++) {
        const r = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`, {
          headers: { authorization: `Bearer made-up-${i}`, connection: 'close' },
        })
        statuses.push(r.status)
      }
      assert.deepEqual(statuses, [...Array(10).fill(200), 429, 429])
    } finally { server.close() }
  })
})

describe('the address behind the proxies', () => {
  const from = (xff: string) => clientIp(req({ headers: { 'x-forwarded-for': xff }, ip: '10.9.9.9' }))

  test('is the first valid entry of X-Forwarded-For', () => {
    assert.equal(from('203.0.113.7, 172.68.1.1, 10.0.0.1'), '203.0.113.7')
    assert.equal(from('unknown, <script>, 999.1.1.1, 203.0.113.7'), '203.0.113.7')
  })

  test('may carry a port, brackets or an IPv4-mapped prefix', () => {
    assert.equal(from('203.0.113.7:51234'), '203.0.113.7')
    assert.equal(from('::ffff:203.0.113.7'), '203.0.113.7')
    assert.equal(from('[2001:db8:1:2::1]:443'), from('2001:db8:1:2::1'))
  })

  test('is one bucket for the whole IPv6 block a household is given', () => {
    assert.equal(from('2001:db8:1:2::1'), from('2001:db8:1:2:ffff::9'))
    assert.notEqual(from('2001:db8:1:2::1'), from('2001:db8:9:2::1'))
  })

  test('falls back to the connection when the header has nothing usable', () => {
    assert.equal(from('unknown, nonsense'), '10.9.9.9')
    assert.equal(clientIp(req()), '203.0.113.1')
  })
})

describe('anonymous callers fall back to the address', () => {
  test('no credential means an ip bucket', () => {
    assert.equal(callerKey(req({ ip: '203.0.113.7' })), 'ip:203.0.113.7')
  })

  test('an empty or malformed header is not mistaken for a credential', () => {
    for (const authorization of ['', 'Bearer', 'Bearer ', 'Basic abc', 'token-abc']) {
      const k = callerKey(req({ headers: { authorization } }))
      assert.ok(k.startsWith('ip:'), `${JSON.stringify(authorization)} -> ${k}`)
    }
  })

  test('a missing address still yields a usable key', () => {
    assert.equal(callerKey({ cookies: {}, headers: {} } as unknown as Request), 'ip:unknown')
  })

  test('credential and address buckets cannot collide', () => {
    // The prefixes keep the two namespaces apart whatever the values are.
    const u = callerKey(req({ cookies: { lx_access_token: 'x' } }))
    const i = callerKey(req({ ip: 'x' }))
    assert.notEqual(u, i)
  })
})

describe('the allowance follows who is asking', () => {
  test('a signed-in session gets the smaller, real limit', () => {
    const r = req({ cookies: { lx_access_token: 'token-abc' } })
    assert.equal(isAuthenticatedCaller(r), true)
    assert.equal(maxForRequest(r), AUTHENTICATED_MAX)
  })

  test('anonymous traffic keeps the generous one', () => {
    // Everyone behind the rewrite shares this bucket, which is exactly the
    // bug a low cap here caused before.
    const r = req()
    assert.equal(isAuthenticatedCaller(r), false)
    assert.equal(maxForRequest(r), ANONYMOUS_MAX)
  })

  test('the anonymous allowance is the larger of the two', () => {
    assert.ok(ANONYMOUS_MAX > AUTHENTICATED_MAX)
  })
})
