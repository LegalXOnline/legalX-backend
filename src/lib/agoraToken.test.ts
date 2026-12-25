import { test } from 'node:test'
import assert from 'node:assert/strict'

import { generateAgoraToken, userIdToUid } from './agoraToken'
// The library's own decoder: what matters is what Agora will read out of the
// token, not which arguments we believe we passed.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { AccessToken2 } = require('agora-token/src/AccessToken2')

process.env.AGORA_APP_ID = 'a'.repeat(32)
process.env.AGORA_APP_CERTIFICATE = 'b'.repeat(32)

function decode(token: string) {
  const t = new AccessToken2('', '', 0, 0)
  t.from_string(token)
  const privileges = Object.values(t.services as Record<string, { __privileges: Record<string, number> }>)
    .flatMap(s => Object.values(s.__privileges))
  return { expire: t.expire as number, issueTs: t.issueTs as number, privileges }
}

test('the decoded token lives for the seconds asked for, not until a clock timestamp', () => {
  for (const ttl of [30, 330, 7200]) {
    const d = decode(generateAgoraToken('chan', 'user-1', 'client', ttl))
    assert.equal(d.expire, ttl)
    assert.ok(d.privileges.length > 0)
    for (const p of d.privileges) assert.equal(p, ttl, 'every privilege expires with the token')
    assert.ok(Math.abs(d.issueTs - Date.now() / 1000) < 5)
  }
})

test('a fractional or junk TTL never becomes a long-lived token', () => {
  assert.equal(decode(generateAgoraToken('chan', 'u', 'host', 45.9)).expire, 45)
  assert.throws(() => generateAgoraToken('chan', 'u', 'host', NaN))
  assert.throws(() => generateAgoraToken('chan', 'u', 'host', 0))
  assert.throws(() => generateAgoraToken('chan', 'u', 'host', Math.floor(Date.now() / 1000) + 330),
    'a clock timestamp is the original bug and must be refused')
})

test('uids stay inside the signed 32-bit range the SDKs accept', () => {
  for (let i = 0; i < 200; i++) {
    const uid = userIdToUid(`user-${i}`)
    assert.ok(uid >= 1 && uid <= 2_147_483_647)
  }
})
