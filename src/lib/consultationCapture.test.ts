import { test } from 'node:test'
import assert from 'node:assert/strict'
import { captureConsultationPayment } from './consultationCapture'

function fake(over: { statuses: string[]; captureError?: unknown; recordError?: unknown }) {
  const captured: number[] = [], recorded: boolean[] = []
  const statuses = [...over.statuses]
  return {
    captured, recorded,
    deps: {
      paymentStatus: async () => { const s = statuses.length > 1 ? statuses.shift()! : statuses[0]!; if (s === 'down') throw new Error('timeout'); return s },
      capture: async (n: number) => { captured.push(n); if (over.captureError) throw over.captureError },
      record: async (ok: boolean) => { if (over.recordError) throw over.recordError; recorded.push(ok) },
      log: () => {},
    },
  }
}

test('captures the measured amount, then records it', async () => {
  const f = fake({ statuses: ['authorized'] })
  assert.equal(await captureConsultationPayment(f.deps, 24_000), 'captured')
  assert.deepEqual(f.captured, [24_000]); assert.deepEqual(f.recorded, [true])
})

test('already captured is not captured again', async () => {
  const f = fake({ statuses: ['captured'] })
  assert.equal(await captureConsultationPayment(f.deps, 24_000), 'captured')
  assert.deepEqual(f.captured, []); assert.deepEqual(f.recorded, [true])
})

test('losing the race to another caller is a success, not a failure', async () => {
  const f = fake({ statuses: ['authorized', 'captured'], captureError: { statusCode: 400 } })
  assert.equal(await captureConsultationPayment(f.deps, 24_000), 'captured')
  assert.deepEqual(f.recorded, [true])
})

test('a refused capture decides nothing while the payment is still authorised', async () => {
  // Another capture may be in progress and about to succeed.
  const f = fake({ statuses: ['authorized'], captureError: { statusCode: 400 } })
  assert.equal(await captureConsultationPayment(f.deps, 24_000), 'retry')
  assert.deepEqual(f.recorded, [])
})

test('an authorisation that lapsed is final and earns nothing', async () => {
  const f = fake({ statuses: ['refunded'] })
  assert.equal(await captureConsultationPayment(f.deps, 24_000), 'failed')
  assert.deepEqual(f.captured, []); assert.deepEqual(f.recorded, [false])
})

test('an outage decides nothing, so it can be retried', async () => {
  for (const over of [
    { statuses: ['down'] },
    { statuses: ['authorized'], captureError: { statusCode: 502 } },
    { statuses: ['authorized'], captureError: new Error('socket hang up') },
    { statuses: ['authorized', 'down'], captureError: { statusCode: 400 } },
    { statuses: ['authorized'], recordError: new Error('db down') },
  ]) {
    const f = fake(over)
    assert.equal(await captureConsultationPayment(f.deps, 24_000), 'retry')
    assert.deepEqual(f.recorded, [])
  }
})

test('nothing to charge, or a dead payment, captures nothing', async () => {
  const zero = fake({ statuses: ['authorized'] })
  assert.equal(await captureConsultationPayment(zero.deps, 0), 'failed')
  assert.deepEqual(zero.captured, [])
  assert.equal(await captureConsultationPayment(fake({ statuses: ['refunded'] }).deps, 100), 'failed')
})
