import { test } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'

// A valid 256-bit key for the whole suite. key() reads this lazily, so setting
// it before any test body runs is enough.
process.env.FIELD_ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64')

import { encryptField, decryptField, isEncrypted, last4 } from './crypto'

const SAMPLE = '50100212345678'

test('round-trips a value back to exactly what went in', () => {
  assert.equal(decryptField(encryptField(SAMPLE)), SAMPLE)
})

test('round-trips unicode and empty strings', () => {
  assert.equal(decryptField(encryptField('')), '')
  assert.equal(decryptField(encryptField('Ravi ₹ Kumar — 账户')), 'Ravi ₹ Kumar — 账户')
})

test('writes the versioned v1:iv:tag:data form', () => {
  const enc = encryptField(SAMPLE)
  const parts = enc.split(':')
  assert.equal(parts.length, 4)
  assert.equal(parts[0], 'v1')
  assert.ok(isEncrypted(enc))
  assert.equal(isEncrypted(SAMPLE), false)
  assert.equal(isEncrypted(null), false)
})

test('uses a fresh IV each time, so the same input never encrypts alike', () => {
  assert.notEqual(encryptField(SAMPLE), encryptField(SAMPLE))
})

// Flip one byte inside a base64 part of the ciphertext.
function corrupt(enc: string, index: number): string {
  const parts = enc.split(':')
  const buf = Buffer.from(parts[index], 'base64')
  buf[0] ^= 0xff
  parts[index] = buf.toString('base64')
  return parts.join(':')
}

test('tampering with the data is detected, not silently decoded', () => {
  assert.throws(() => decryptField(corrupt(encryptField(SAMPLE), 3)))
})

test('tampering with the auth tag is detected', () => {
  assert.throws(() => decryptField(corrupt(encryptField(SAMPLE), 2)))
})

test('a malformed or unversioned value is refused', () => {
  assert.throws(() => decryptField('not-encrypted'))
  assert.throws(() => decryptField('v2:a:b:c'))
  assert.throws(() => decryptField(SAMPLE))
})

test('a value written under one key cannot be read under another', () => {
  const enc = encryptField(SAMPLE)
  const original = process.env.FIELD_ENCRYPTION_KEY
  process.env.FIELD_ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64')
  try {
    assert.throws(() => decryptField(enc))
  } finally {
    process.env.FIELD_ENCRYPTION_KEY = original
  }
})

test('a key of the wrong length is rejected rather than used', () => {
  const original = process.env.FIELD_ENCRYPTION_KEY
  process.env.FIELD_ENCRYPTION_KEY = Buffer.alloc(16).toString('base64') // 128-bit, too short
  try {
    assert.throws(() => encryptField(SAMPLE), /32 bytes/)
  } finally {
    process.env.FIELD_ENCRYPTION_KEY = original
  }
})

test('last4 shows only the final four digits, ignoring spacing', () => {
  assert.equal(last4('50100212345678'), '5678')
  assert.equal(last4('5010 0212 3456 78'), '5678')
  assert.equal(last4('123'), '123')
})
