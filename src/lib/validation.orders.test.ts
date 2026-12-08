import { test } from 'node:test'
import assert from 'node:assert/strict'
import { orderCancelSchema } from './validation'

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
