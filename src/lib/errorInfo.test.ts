import { test } from 'node:test'
import assert from 'node:assert/strict'
import { errorInfo } from './errorInfo'

test('keeps only code and message from a Postgres/Supabase error', () => {
  // details/hint can echo the failing row (customer notes, ids) — must be dropped.
  const pgErr = {
    code: '42P10',
    message: 'there is no unique or exclusion constraint matching the ON CONFLICT specification',
    details: 'Failing row contains (acc-123, "my private note", ...)',
    hint: 'some hint',
  }
  assert.deepEqual(errorInfo(pgErr), {
    code: '42P10',
    message: 'there is no unique or exclusion constraint matching the ON CONFLICT specification',
  })
})

test('an Error becomes its message, and never its stack', () => {
  const info = errorInfo(new Error('wallet debit failed'))
  assert.deepEqual(info, { message: 'wallet debit failed' })
  assert.ok(!('stack' in info))
})

test('a plain string is the message', () => {
  assert.deepEqual(errorInfo('Could not confirm the charge'), { message: 'Could not confirm the charge' })
})

test('anything else degrades to a safe string, with no code key', () => {
  assert.deepEqual(errorInfo(null), { message: 'null' })
  assert.deepEqual(errorInfo(undefined), { message: 'undefined' })
})

test('a Razorpay SDK error uses its nested code and description, not [object Object]', () => {
  // The SDK rejects with { statusCode, error: { code, description, ... } } and
  // no top-level message — the create path's catch must stay diagnosable.
  const rzErr = { statusCode: 400, error: { code: 'BAD_REQUEST_ERROR', description: 'amount exceeds maximum amount allowed' } }
  assert.deepEqual(errorInfo(rzErr), { code: 'BAD_REQUEST_ERROR', message: 'amount exceeds maximum amount allowed' })
})
