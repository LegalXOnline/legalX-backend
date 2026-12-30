import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import type { AddressInfo } from 'node:net'
import cookieParser from 'cookie-parser'
import express, { type Request } from 'express'
import { rateLimit } from 'express-rate-limit'

import { callerKey, clientIp, WINDOW_MS } from './ratelimit'

function req(over: Partial<{ cookies: Record<string, string>; headers: Record<string, string>; ip: string }> = {}): Request {
  return { cookies: {}, headers: {}, ip: '203.0.113.1', ...over } as unknown as Request
}

describe('a credential is only a claim at this point', () => {
  test('cookie or Bearer, it counts against the address, whatever it says', () => {
    const claims: Parameters<typeof req>[0][] = [
      { cookies: { lx_access_token: 'token-abc' } },
      { headers: { cookie: 'lx_access_token=token-abc' } },
      { headers: { authorization: 'Bearer token-abc' } },
    ]
    for (const claim of claims) assert.equal(callerKey(req(claim)), 'ip:203.0.113.1')
  })

  for (const [kind, header] of [
    ['Bearer tokens', (i: number) => ({ authorization: `Bearer made-up-${i}` })],
    ['session cookies', (i: number) => ({ cookie: `lx_access_token=made-up-${i}` })],
  ] as const) {
    test(`ten requests with ten made-up ${kind} hit a limit of five`, async () => {
      const app = express()
      app.use(cookieParser())
      app.use(rateLimit({ windowMs: WINDOW_MS, max: 5, keyGenerator: callerKey, validate: false }))
      app.get('/', (_req, res) => { res.json({}) })
      const server = app.listen(0, '127.0.0.1')
      await new Promise(r => server.once('listening', r))
      try {
        const statuses: number[] = []
        for (let i = 0; i < 10; i++) {
          const r = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`, {
            headers: { ...header(i), connection: 'close' },
          })
          statuses.push(r.status)
        }
        assert.deepEqual(statuses, [...Array(5).fill(200), ...Array(5).fill(429)])
      } finally { server.close() }
    })
  }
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

describe('every caller is an address', () => {
  test('which is the bucket', () => {
    assert.equal(callerKey(req({ ip: '203.0.113.7' })), 'ip:203.0.113.7')
  })

  test('a missing address still yields a usable key', () => {
    assert.equal(callerKey({ cookies: {}, headers: {} } as unknown as Request), 'ip:unknown')
  })
})
