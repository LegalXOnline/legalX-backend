import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import type { Request } from 'express'

import {
  callerKey, isAuthenticatedCaller, maxForRequest,
  AUTHENTICATED_MAX, ANONYMOUS_MAX,
} from './ratelimit'

function req(over: Partial<{ cookies: Record<string, string>; headers: Record<string, string>; ip: string }> = {}): Request {
  return { cookies: {}, headers: {}, ip: '203.0.113.1', ...over } as unknown as Request
}

describe('a signed-in caller gets their own bucket', () => {
  test('the cookie identifies them', () => {
    const k = callerKey(req({ cookies: { lx_access_token: 'token-abc' } }))
    assert.ok(k.startsWith('u:'), k)
  })

  test('a Bearer token does too', () => {
    const k = callerKey(req({ headers: { authorization: 'Bearer token-abc' } }))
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
