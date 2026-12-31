import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  runAutoCancel, needsRefundRetry, REFUND_RETRY_GRACE_MS,
  type SweepOrder, type SweepDeps,
} from './orderSweep'
import { runRefund, type RefundDeps, type RefundResult } from './refundFlow'

const tick = () => new Promise<void>(r => setImmediate(r))
const T0 = Date.UTC(2026, 11, 10, 12, 0, 0)
const MIN = 60_000
const PRICE = 15_000

function order(id: string, over: Partial<SweepOrder> = {}): SweepOrder {
  return {
    id, account_id: `client-${id}`, order_number: `LXD-${id}`, service_slug: 'gst-registration',
    pay_method: 'coins', gateway_order_id: null, price_snapshot_paise: PRICE,
    refund_amount_paise: null, refund_method: null,
    earning_settled: false, earning_paise: null, assigned_lawyer_id: 'lawyer-1',
    doc_status: 'new', accept_deadline: new Date(T0 - 60 * MIN).toISOString(),   // expired an hour ago
    cancelled_at: null, refunded_at: null,
    ...over,
  }
}

function makeSweep(orders: SweepOrder[]) {
  const w = {
    nowMs: T0,
    orders: new Map(orders.map(o => [o.id, { ...o }])),
    refundCalls: [] as string[],
    /** Orders whose client agreed to an open offer not yet made. */
    consent: new Set<string>(),
    alerts: [] as string[],
    alerted: new Set<string>(),
    errors: [] as string[],
    /** Per-order scripted refund outcome; default succeeds. May throw. */
    refundFor: (_o: SweepOrder): RefundResult | Promise<RefundResult> =>
      ({ ok: true, method: 'coins', amountPaise: PRICE }),
  }
  const deps: SweepDeps = {
    now: () => w.nowMs,
    async findExpiredNew(nowIso) {
      await tick()
      return [...w.orders.values()].filter(o => o.doc_status === 'new' && o.accept_deadline! < nowIso).map(o => ({ ...o }))
    },
    async expire(id) {
      await tick()
      const o = w.orders.get(id)
      if (!o || o.doc_status !== 'new' || Date.parse(o.accept_deadline!) > w.nowMs) return null   // an overlapping run got it
      if (w.consent.delete(id)) {
        o.assigned_lawyer_id = null; o.accept_deadline = new Date(w.nowMs + 24 * 60 * MIN).toISOString()
        return { order: { ...o }, offered: true }
      }
      o.doc_status = 'cancelled'; o.cancelled_at = new Date(w.nowMs).toISOString()
      return { order: { ...o }, offered: false }
    },
    async findStuckCancelled() {
      await tick()
      // Deliberately BROADER than the real query: the sweep's own check is the guard.
      return [...w.orders.values()].filter(o => o.doc_status === 'cancelled' && !o.refunded_at).map(o => ({ ...o }))
    },
    async refund(o, _reason) {
      w.refundCalls.push(o.id)
      const r = await w.refundFor(o)
      if (r.ok) { const live = w.orders.get(o.id)!; live.refund_amount_paise = PRICE; live.refunded_at = new Date(w.nowMs).toISOString() }
      return r
    },
    async alreadyAlerted(id) { return w.alerted.has(id) },
    async alertStuck(o, error) { w.alerted.add(o.id); w.alerts.push(`${o.id}: ${error}`) },
    onError(id, err) { w.errors.push(`${id}: ${err instanceof Error ? err.message : String(err)}`) },
  }
  return { w, deps }
}

// ── The sweep ────────────────────────────────────────────────────────────────

test('cancels and refunds an order no lawyer accepted in time — and only that', async () => {
  const { w, deps } = makeSweep([
    order('expired'),
    order('fresh', { accept_deadline: new Date(T0 + 60 * MIN).toISOString() }),   // still inside its window
    order('accepted', { doc_status: 'accepted' }),
  ])
  const r = await runAutoCancel(deps)
  assert.deepEqual(r, { cancelled: 1, offered: 0, refundRetried: 0, refundFailed: 0, errors: 0 })
  assert.equal(w.orders.get('expired')!.doc_status, 'cancelled')
  assert.equal(w.orders.get('fresh')!.doc_status, 'new')
  assert.equal(w.orders.get('accepted')!.doc_status, 'accepted')
  assert.deepEqual(w.refundCalls, ['expired'])
})

test('with consent an expired order is offered first, and refunded only when the offer runs out', async () => {
  const { w, deps } = makeSweep([order('a')])
  w.consent.add('a')
  const [r1, r2] = await Promise.all([runAutoCancel(deps), runAutoCancel(deps)])
  assert.equal(r1.offered + r2.offered, 1)
  assert.equal(r1.cancelled + r2.cancelled, 0)
  assert.deepEqual(w.refundCalls, [])
  w.nowMs += 25 * 60 * MIN
  assert.equal((await runAutoCancel(deps)).cancelled, 1)
  assert.deepEqual(w.refundCalls, ['a'])
})

test('two overlapping runs cancel and refund an order exactly once', async () => {
  const { w, deps } = makeSweep([order('a'), order('b')])
  const [r1, r2] = await Promise.all([runAutoCancel(deps), runAutoCancel(deps)])
  assert.equal(r1.cancelled + r2.cancelled, 2)       // each order cancelled once in total, not twice
  assert.deepEqual([...w.refundCalls].sort(), ['a', 'b'])
})

test('a refund that fails is alerted once and retried by a later run, after the grace period', async () => {
  const { w, deps } = makeSweep([order('x')])
  let attempts = 0
  w.refundFor = () => (++attempts === 1 ? { ok: false, error: 'wallet unavailable' } : { ok: true, method: 'coins', amountPaise: PRICE })

  const first = await runAutoCancel(deps)
  assert.deepEqual(first, { cancelled: 1, offered: 0, refundRetried: 0, refundFailed: 1, errors: 0 })
  assert.equal(w.alerts.length, 1)
  assert.equal(w.orders.get('x')!.refunded_at, null)   // client still owed

  // Soon after: inside the grace period, so it is left alone.
  w.nowMs = T0 + 2 * MIN
  const tooSoon = await runAutoCancel(deps)
  assert.deepEqual(tooSoon, { cancelled: 0, offered: 0, refundRetried: 0, refundFailed: 0, errors: 0 })
  assert.equal(attempts, 1)

  // Past the grace period: retried, and this time it works.
  w.nowMs = T0 + REFUND_RETRY_GRACE_MS + MIN
  const healed = await runAutoCancel(deps)
  assert.deepEqual(healed, { cancelled: 0, offered: 0, refundRetried: 1, refundFailed: 0, errors: 0 })
  assert.ok(w.orders.get('x')!.refunded_at)
  assert.equal(w.alerts.length, 1)                   // no second alert

  // And then it is done: later runs do nothing.
  w.nowMs += 60 * MIN
  assert.deepEqual(await runAutoCancel(deps), { cancelled: 0, offered: 0, refundRetried: 0, refundFailed: 0, errors: 0 })
  assert.equal(attempts, 2)
})

test('a refund that keeps failing alerts the admins once, not on every run', async () => {
  const { w, deps } = makeSweep([order('stuck')])
  w.refundFor = () => ({ ok: false, error: 'gateway down' })
  await runAutoCancel(deps)
  for (let i = 1; i <= 4; i++) {
    w.nowMs = T0 + REFUND_RETRY_GRACE_MS * (i + 1)
    const r = await runAutoCancel(deps)
    assert.equal(r.refundFailed, 1)                  // still being tried every run…
  }
  assert.equal(w.alerts.length, 1)                   // …but the admins were told once
})

test('a refund that THROWS is a failed refund, not the end of the sweep', async () => {
  const { w, deps } = makeSweep([order('boom'), order('fine')])
  w.refundFor = (o) => {
    if (o.id === 'boom') throw new Error('database timeout')
    return { ok: true, method: 'coins', amountPaise: PRICE }
  }
  const r = await runAutoCancel(deps)
  assert.equal(r.cancelled, 2)
  assert.equal(r.refundFailed, 1)
  assert.ok(w.orders.get('fine')!.refunded_at)       // the other order was still refunded
  assert.equal(w.errors.length, 1)
  assert.equal(w.alerts.length, 1)
})

test('needsRefundRetry: only an unfinished full cancellation, past the grace period', () => {
  const base = {
    doc_status: 'cancelled', refunded_at: null, refund_amount_paise: null,
    price_snapshot_paise: PRICE, cancelled_at: new Date(T0 - 30 * MIN).toISOString(),
  }
  assert.equal(needsRefundRetry(base, T0), true)
  assert.equal(needsRefundRetry({ ...base, doc_status: 'delivered' }, T0), false)           // not cancelled
  assert.equal(needsRefundRetry({ ...base, refunded_at: new Date(T0).toISOString() }, T0), false)   // done
  assert.equal(needsRefundRetry({ ...base, refund_amount_paise: 5_000 }, T0), false)        // a person is handling it
  assert.equal(needsRefundRetry({ ...base, refund_amount_paise: 5_000, full_refund_due: true }, T0), true)   // partly refunded, then cancelled
  assert.equal(needsRefundRetry({ ...base, full_refund_due: true, cancelled_at: new Date(T0 - 2 * MIN).toISOString() }, T0), false)
  assert.equal(needsRefundRetry({ ...base, price_snapshot_paise: 0 }, T0), false)
  assert.equal(needsRefundRetry({ ...base, cancelled_at: null }, T0), false)                // cannot tell its age
  assert.equal(needsRefundRetry({ ...base, cancelled_at: new Date(T0 - 2 * MIN).toISOString() }, T0), false)   // too recent
})

test('an order with a partial refund already recorded is never topped up automatically', async () => {
  const { w, deps } = makeSweep([order('partial', {
    doc_status: 'cancelled', cancelled_at: new Date(T0 - 60 * MIN).toISOString(), refund_amount_paise: 5_000,
  })])
  const r = await runAutoCancel(deps)
  assert.deepEqual(r, { cancelled: 0, offered: 0, refundRetried: 0, refundFailed: 0, errors: 0 })
  assert.deepEqual(w.refundCalls, [])
})

// ── End to end: the sweep composed with the REAL refund orchestration ─────────

/** A wallet ledger with a unique key and a CAS'd order row, shared by every run. */
function refundBackend(o: Map<string, SweepOrder>) {
  const ledger = new Map<string, number>()
  const notifications: string[] = []
  const lockAt = new Map<string, number>()
  let failCreditOnce = false
  const deps: RefundDeps = {
    async findCoinCredit(key) { await tick(); return ledger.get(key) ?? null },
    async creditCoins({ amountPaise, key }) {
      await tick()
      if (failCreditOnce) { failCreditOnce = false; return 'wallet unavailable' }
      if (ledger.has(key)) return 'duplicate key'
      ledger.set(key, amountPaise); return null
    },
    gateway: { async resolvePayment() { return null }, async listRefunds() { return [] }, async refund() { return null } },
    async claimSlice(a) {
      await tick()
      const live = o.get(a.orderId)!
      if (Number(live.refund_amount_paise ?? 0) !== a.expectedAlready) return false
      live.refund_amount_paise = a.newTotal
      live.refunded_at = a.fullyRefunded ? new Date(T0).toISOString() : null
      return true
    },
    async recordAdjustment() { return true },
    async alertAdjustmentFailed() {},
    async pinRefundMethod() { return true },
    async refundNotSent() {},
    async alertMethodConflict() {},
    async notifyClient(a) { notifications.push(a.accountId) },
    // Atomic check-set, like the real conditional UPDATE.
    async acquireRefundLock(orderId, ttlMs) {
      const now = Date.now()
      const held = lockAt.get(orderId) ?? 0
      if (held && now - held < ttlMs) return false
      lockAt.set(orderId, now); return true
    },
    async releaseRefundLock(orderId) { await tick(); lockAt.delete(orderId) },
    async refundAddons() { return { paise: 0 } },
    async reloadRefundState(orderId) {
      await tick()
      const live = o.get(orderId)!
      return {
        refundAmountPaise: Number(live.refund_amount_paise ?? 0),
        refundMethod: live.refund_method ?? null,
        price_snapshot_paise: live.price_snapshot_paise, earning_paise: live.earning_paise,
        earning_settled: live.earning_settled, assigned_lawyer_id: live.assigned_lawyer_id,
      }
    },
    async holdEarning() { return true },
    // These sweep orders are paid orders past their acceptance window, so the
    // full price was taken; the guard sees the snapshot as actually paid.
    async amountActuallyPaid(order) { await tick(); return Number(order.price_snapshot_paise ?? 0) },
  }
  return { ledger, notifications, deps, failCreditOnce: () => { failCreditOnce = true } }
}

test('END TO END: overlapping sweeps credit the client exactly once', async () => {
  const { w, deps } = makeSweep([order('e1')])
  const be = refundBackend(w.orders)
  deps.refund = (o, reason) => runRefund(o, { actorId: o.account_id, reason }, be.deps)

  await Promise.all([runAutoCancel(deps), runAutoCancel(deps), runAutoCancel(deps)])

  assert.equal(be.ledger.size, 1)                                  // one credit, never two
  assert.equal([...be.ledger.values()][0], PRICE)          // exactly the price
  assert.equal(be.notifications.length, 1)
  assert.equal(w.orders.get('e1')!.refund_amount_paise, PRICE)
})

test('END TO END: a refund that fails once is completed by the next run, credited once', async () => {
  const { w, deps } = makeSweep([order('e2')])
  const be = refundBackend(w.orders)
  deps.refund = (o, reason) => runRefund(o, { actorId: o.account_id, reason }, be.deps)

  be.failCreditOnce()
  const first = await runAutoCancel(deps)
  assert.equal(first.refundFailed, 1)
  assert.equal(be.ledger.size, 0)                                  // client not yet refunded…
  assert.equal(w.alerts.length, 1)                                 // …but the admins know

  w.nowMs = T0 + REFUND_RETRY_GRACE_MS + MIN
  const second = await runAutoCancel(deps)
  assert.equal(second.refundRetried, 1)
  assert.equal(be.ledger.size, 1)                                  // now refunded, once
  assert.equal(be.notifications.length, 1)

  w.nowMs += 60 * MIN
  await runAutoCancel(deps)
  assert.equal(be.ledger.size, 1)                                  // and never again
})

test('card money waits for the client to choose, then is refunded like any other', async () => {
  const until = new Date(T0 + 48 * 60 * MIN).toISOString()
  const { w, deps } = makeSweep([order('o1', { pay_method: 'razorpay', refund_choice_until: until })])
  assert.equal((await runAutoCancel(deps)).cancelled, 1); assert.deepEqual(w.refundCalls, [])
  w.nowMs = Date.parse(until) - 1; await runAutoCancel(deps); assert.deepEqual(w.refundCalls, [], 'not a moment early')
  w.nowMs = Date.parse(until); assert.equal((await runAutoCancel(deps)).refundRetried, 1); await runAutoCancel(deps)
  assert.deepEqual(w.refundCalls, ['o1'])
})
