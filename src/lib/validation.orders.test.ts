import { test } from 'node:test'
import assert from 'node:assert/strict'
import { orderCancelSchema, documentOrderCreateSchema, orderRevisionSchema } from './validation'

const UUID = '123e4567-e89b-42d3-a456-426614174000'
const base = { serviceSlug: 'affidavit-drafting', lawyerId: UUID, payMethod: 'coins' as const }

test('an order can be placed with just the essentials', () => {
  assert.equal(documentOrderCreateSchema.safeParse(base).success, true)
})

test('the expected price, when sent, must be a positive whole number of paise', () => {
  assert.equal(documentOrderCreateSchema.safeParse({ ...base, expectedPricePaise: 15_000 }).success, true)
  assert.equal(documentOrderCreateSchema.safeParse({ ...base, expectedPricePaise: 0 }).success, false)
  assert.equal(documentOrderCreateSchema.safeParse({ ...base, expectedPricePaise: -1 }).success, false)
  assert.equal(documentOrderCreateSchema.safeParse({ ...base, expectedPricePaise: 1.5 }).success, false)
})

test('the client request id, when sent, must be a uuid', () => {
  assert.equal(documentOrderCreateSchema.safeParse({ ...base, clientRequestId: UUID }).success, true)
  assert.equal(documentOrderCreateSchema.safeParse({ ...base, clientRequestId: 'not-a-uuid' }).success, false)
})

test('a revision request says what to change', () => {
  for (const body of [{}, { note: '' }, { note: '     ' }, { note: 'fix' }]) assert.equal(orderRevisionSchema.safeParse(body).success, false)
  assert.equal(orderRevisionSchema.safeParse({ note: 'Please fix the address on page 2.' }).success, true)
  assert.equal(orderRevisionSchema.safeParse({ note: 'x'.repeat(2001) }).success, false)
})

test('cancelling needs no body — coins is the default', () => {
  assert.equal(orderCancelSchema.safeParse({}).success, true)
})

test('a client may choose coins or the original payment', () => {
  assert.equal(orderCancelSchema.safeParse({ refundMethod: 'coins' }).success, true)
  assert.equal(orderCancelSchema.safeParse({ refundMethod: 'razorpay' }).success, true)
})

test('anything else as a refund method is rejected', () => {
  assert.equal(orderCancelSchema.safeParse({ refundMethod: 'bitcoin' }).success, false)
  assert.equal(orderCancelSchema.safeParse({ refundMethod: '' }).success, false)
  assert.equal(orderCancelSchema.safeParse({ refundMethod: 42 }).success, false)
})
