import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chunk } from './batch'

test('splits into batches no larger than the size, preserving order', () => {
  assert.deepEqual(chunk([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]])
  assert.deepEqual(chunk([1, 2, 3, 4], 2), [[1, 2], [3, 4]])
  assert.deepEqual(chunk([1], 100), [[1]])
})

test('an empty list gives no batches', () => {
  assert.deepEqual(chunk([], 5), [])
})

test('every batch of 2000 ids stays far below a 8 KB URL at the size the purge uses', () => {
  const ids = Array.from({ length: 2000 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`)
  const batches = chunk(ids, 100)
  assert.equal(batches.length, 20)
  for (const b of batches) assert.ok(b.join(',').length < 8_000, 'batch too long for a URL')
  assert.deepEqual(batches.flat(), ids)               // nothing lost, nothing repeated
})

test('a bad size is refused rather than looping forever', () => {
  assert.throws(() => chunk([1, 2], 0), RangeError)
  assert.throws(() => chunk([1, 2], -1), RangeError)
  assert.throws(() => chunk([1, 2], 1.5), RangeError)
})
