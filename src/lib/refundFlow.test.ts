import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  runRefund, refundKey, refundReceipt,
  type RefundableOrder, type RefundDeps, type RefundResult,
} from './refundFlow'

const PRICE = 15_000      // ₹150
const BONUS = 1_000       // ₹10
const ORDER_ID = '11111111-2222-3333-4444-555555555555'

/** Yields to the event loop so two simultaneous calls really interleave. */
const tick = () => new Promise<void>(r => setImmediate(r))

/**
 * An in-memory world that enforces the guarantees the real systems give:
 *   - the wallet ledger refuses a second credit under the same key (unique index)
 *   - the gateway refuses to refund more than was captured
 *   - claimSlice is a true compare-and-swap on the order's refunded total
 * A tick sits between every check and the act that follows it, which is what
 * lets two concurrent calls both pass a check before either acts.
 */
function makeWorld(over: Partial<RefundableOrder> = {}) {
  const order: RefundableOrder = {
    id: ORDER_ID, account_id: 'client-1', order_number: 'LXD-TEST', service_slug: 'gst-registration',
    pay_method: 'coins', gateway_order_id: 'order_rzp_1',
    price_snapshot_paise: PRICE, refund_amount_paise: null, refund_bonus_paise: null, refund_method: null,
    earning_settled: false, earning_paise: null, assigned_lawyer_id: 'lawyer-1',
    ...over,
  }
  const w = {
    order,
    ledger: new Map<string, number>(),
    gatewayRefunds: [] as { paymentId: string; amountPaise: number; receipt: string }[],
    notifications: [] as string[],
    adjustments: [] as { amountPaise: number; dedupeFrom: number }[],
    fullyRefunded: false,
    refundLockedAt: 0,          // 0 = free, like the epoch default in the DB
    earningHold: false,
    adjustmentAlerts: [] as string[],
    methodConflictAlerts: [] as string[],
    // fault injection
    failClaimOnce: false,
    gatewayFails: false,
    gatewayAmbiguous: false,   // refund happens, but the call reports an error
    lookupFails: false,
    reloadFails: false,        // the fresh read under the lock fails
    holdFails: false,          // the earning-hold write fails
    adjustmentFails: false,    // the settled-earning correction write fails
    pinFails: false,           // the pin-method write fails
    paidLookupFails: false,    // the "was it actually paid" read fails
    addonsPaise: 0,            // paid add-ons not yet given back
    addonsFail: false,
    addonCalls: 0,
    actuallyPaidPaise: null as number | null,  // null → defaults to the price snapshot
    snapshot: (): RefundableOrder => ({ ...w.order }),
  }

  const deps: RefundDeps = {
    coinBonusPaise: BONUS,
    async findCoinCredit(key) { await tick(); return w.ledger.get(key) ?? null },
    async creditCoins({ amountPaise, key }) {
      await tick()
      if (w.ledger.has(key)) return 'duplicate key value violates unique constraint'
      w.ledger.set(key, amountPaise)
      return null
    },
    gateway: {
      async resolvePayment() { await tick(); return 'pay_1' },
      async listRefunds() {
        await tick()
        return w.lookupFails ? null : w.gatewayRefunds.map(r => ({ receipt: r.receipt, amountPaise: r.amountPaise }))
      },
      async refund(paymentId, amountPaise, receipt) {
        await tick()
        if (w.gatewayFails) return 'gateway unavailable'
        const refundedSoFar = w.gatewayRefunds.reduce((s, r) => s + r.amountPaise, 0)
        if (refundedSoFar + amountPaise > PRICE) return 'refund amount exceeds the captured amount'
        w.gatewayRefunds.push({ paymentId, amountPaise, receipt })
        return w.gatewayAmbiguous ? 'request timed out' : null
      },
    },
    async claimSlice(a) {
      await tick()
      if (w.failClaimOnce) { w.failClaimOnce = false; throw new Error('process died before recording') }
      if (Number(w.order.refund_amount_paise ?? 0) !== a.expectedAlready) return false
      w.order.refund_amount_paise = a.newTotal
      w.order.refund_bonus_paise = a.newBonusTotal
      w.order.refund_method = a.method
      w.fullyRefunded = a.fullyRefunded
      return true
    },
    async recordAdjustment(a) {
      await tick()
      if (w.adjustmentFails) return false
      // Idempotent per dedupeFrom, like the real check-before-insert.
      if (w.adjustments.some(x => x.dedupeFrom === a.dedupeFrom)) return true
      w.adjustments.push({ amountPaise: a.amountPaise, dedupeFrom: a.dedupeFrom })
      return true
    },
    async alertAdjustmentFailed(orderId) { w.adjustmentAlerts.push(orderId) },
    async pinRefundMethod(_orderId, method, replace) {
      await tick()
      if (w.pinFails) return false
      // One method per order: set it only if unset, like the real guarded write.
      if (w.order.refund_method == null || replace) w.order.refund_method = method
      return true
    },
    async refundNotSent() {},
    async alertMethodConflict(orderId) { w.methodConflictAlerts.push(orderId) },
    async notifyClient(a) { w.notifications.push(a.message) },

    // Atomic, like the real conditional UPDATE: no `await` before the check-set,
    // so of two simultaneous callers the first to run takes it and the second
    // sees it held. A held lock older than the TTL is treated as free (crash).
    async acquireRefundLock(_orderId, ttlMs) {
      const now = Date.now()
      if (w.refundLockedAt && now - w.refundLockedAt < ttlMs) return false
      w.refundLockedAt = now
      return true
    },
    async releaseRefundLock() { await tick(); w.refundLockedAt = 0 },
    async reloadRefundState() {
      await tick()
      if (w.reloadFails) return null
      return {
        refundAmountPaise: Number(w.order.refund_amount_paise ?? 0),
        refundBonusPaise: Number(w.order.refund_bonus_paise ?? 0),
        refundMethod: w.order.refund_method ?? null,
        price_snapshot_paise: w.order.price_snapshot_paise, earning_paise: w.order.earning_paise,
        earning_settled: w.order.earning_settled, assigned_lawyer_id: w.order.assigned_lawyer_id,
      }
    },
    async refundAddons() {
      await tick()
      w.addonCalls++
      if (w.addonsFail) return { paise: 0, error: 'add-on refund failed' }
      const paise = w.addonsPaise; w.addonsPaise = 0
      return { paise }
    },
    async holdEarning() { await tick(); if (w.holdFails) return false; w.earningHold = true; return true },
    async amountActuallyPaid() {
      await tick()
      if (w.paidLookupFails) return null
      return w.actuallyPaidPaise ?? Number(w.order.price_snapshot_paise ?? 0)
    },
  }
  return { w, deps }
}

const OPTS = { actorId: 'admin-1', reason: 'test' }
const credited = (w: ReturnType<typeof makeWorld>['w']) => [...w.ledger.values()].reduce((s, v) => s + v, 0)

// ── Coins ────────────────────────────────────────────────────────────────────

test('a full coin refund credits the price plus the bonus, once, and records it', async () => {
  const { w, deps } = makeWorld()
  const r = await runRefund(w.snapshot(), OPTS, deps)
  assert.deepEqual(r, { ok: true, method: 'coins', amountPaise: PRICE, bonusPaise: BONUS })
  assert.equal(w.ledger.size, 1)
  assert.equal(credited(w), PRICE + BONUS)
  assert.equal(w.order.refund_amount_paise, PRICE)
  assert.equal(w.order.refund_bonus_paise, BONUS)
  assert.equal(w.fullyRefunded, true)
  assert.equal(w.notifications.length, 1)
  assert.equal(w.adjustments.length, 0)   // earning was not settled
})

test('repeating a completed refund does nothing', async () => {
  const { w, deps } = makeWorld()
  await runRefund(w.snapshot(), OPTS, deps)
  const again = await runRefund(w.snapshot(), OPTS, deps)
  assert.equal(again.ok && again.duplicate, true)
  assert.equal(w.ledger.size, 1)
  assert.equal(credited(w), PRICE + BONUS)
  assert.equal(w.notifications.length, 1)
})

test('a crash after the credit but before the record is healed by a retry — paid once, not twice', async () => {
  const { w, deps } = makeWorld()
  w.failClaimOnce = true
  await assert.rejects(runRefund(w.snapshot(), OPTS, deps), /process died/)
  assert.equal(credited(w), PRICE + BONUS)          // money moved
  assert.equal(w.order.refund_amount_paise, null)   // but nothing was recorded

  const retry = await runRefund(w.snapshot(), OPTS, deps)
  assert.equal(retry.ok && !retry.duplicate, true)
  assert.equal(w.ledger.size, 1)                    // NOT credited a second time
  assert.equal(credited(w), PRICE + BONUS)
  assert.equal(w.order.refund_amount_paise, PRICE)  // bookkeeping now complete
  assert.equal(w.notifications.length, 1)
})

test('two simultaneous identical refunds pay once and notify once', async () => {
  const { w, deps } = makeWorld({ earning_settled: true, earning_paise: PRICE })
  const snap = w.snapshot()
  const [a, b] = await Promise.all([runRefund({ ...snap }, OPTS, deps), runRefund({ ...snap }, OPTS, deps)])

  assert.equal(w.ledger.size, 1)
  assert.equal(credited(w), PRICE + BONUS)
  assert.equal(w.notifications.length, 1)           // not two
  assert.equal(w.adjustments.length, 1)             // not two
  const results = [a, b] as RefundResult[]
  assert.equal(results.filter(r => r.ok && !r.duplicate).length, 1)   // exactly one winner
  assert.equal(results.filter(r => !r.ok).length, 1)                  // the other is shut out by the lock, told to retry
})

test('two simultaneous refunds for DIFFERENT amounts: one credit, and the record matches what was credited', async () => {
  const { w, deps } = makeWorld()
  const snap = w.snapshot()
  const [a, b] = await Promise.all([
    runRefund({ ...snap }, { ...OPTS, amountPaise: 3_000 }, deps),
    runRefund({ ...snap }, { ...OPTS, amountPaise: 5_000 }, deps),
  ])
  assert.equal(w.ledger.size, 1)                    // only one credit landed
  const winners = ([a, b] as RefundResult[]).filter(r => r.ok && !r.duplicate)
  assert.equal(winners.length, 1)
  assert.equal(([a, b] as RefundResult[]).filter(r => !r.ok).length, 1)   // the loser is told, not silently "ok"
  // The recorded total is the principal actually credited (credit = principal + bonus).
  assert.equal(Number(w.order.refund_amount_paise) + BONUS, credited(w))
})

test('partial refunds accumulate, the bonus is paid once, and the total never exceeds what was paid', async () => {
  const { w, deps } = makeWorld()
  const first = await runRefund(w.snapshot(), { ...OPTS, amountPaise: 5_000 }, deps)
  assert.deepEqual(first, { ok: true, method: 'coins', amountPaise: 5_000, bonusPaise: BONUS })
  assert.equal(w.fullyRefunded, false)

  const second = await runRefund(w.snapshot(), { ...OPTS, amountPaise: 10_000 }, deps)
  assert.deepEqual(second, { ok: true, method: 'coins', amountPaise: 10_000, bonusPaise: 0 })   // no second bonus
  assert.equal(w.fullyRefunded, true)
  assert.equal(w.order.refund_amount_paise, PRICE)
  assert.equal(w.ledger.size, 2)
  assert.equal(credited(w), PRICE + BONUS)

  const third = await runRefund(w.snapshot(), { ...OPTS, amountPaise: 1_000 }, deps)
  assert.equal(third.ok && third.duplicate, true)   // nothing left
  assert.equal(credited(w), PRICE + BONUS)
})

test('asking for more than was paid is capped at what was paid', async () => {
  const { w, deps } = makeWorld()
  const r = await runRefund(w.snapshot(), { ...OPTS, amountPaise: 99_999 }, deps)
  assert.equal(r.ok && r.amountPaise, PRICE)
  assert.equal(credited(w), PRICE + BONUS)
})

test('a refund after the earning was settled records a correction for the refunded part only', async () => {
  const { w, deps } = makeWorld({ earning_settled: true, earning_paise: PRICE })
  await runRefund(w.snapshot(), { ...OPTS, amountPaise: 5_000 }, deps)
  assert.equal(w.adjustments.length, 1)
  assert.equal(w.adjustments[0].amountPaise, -5_000)
})

// ── Never refund money that was never taken ──────────────────────────────────

test('a coins order whose charge never landed is NOT refunded — no money, no bonus', async () => {
  // An order row can be written before its wallet debit lands (a crash between
  // the two). The price snapshot says ₹150, but nothing was taken, so a refund
  // would hand back ₹150 plus the bonus that nobody ever paid.
  const { w, deps } = makeWorld()
  w.actuallyPaidPaise = 0
  const r = await runRefund(w.snapshot(), OPTS, deps)
  assert.equal(r.ok, true)
  assert.equal(r.ok && r.amountPaise, 0)
  assert.equal(r.ok && r.bonusPaise, 0)
  assert.equal(w.ledger.size, 0)               // no coins credited
  assert.equal(credited(w), 0)
  assert.equal(w.notifications.length, 0)      // nothing to tell the client about
})

test('an unpaid order is closed so the sweep stops retrying it', async () => {
  const { w, deps } = makeWorld()
  w.actuallyPaidPaise = 0
  await runRefund(w.snapshot(), OPTS, deps)
  // refunded_at is stamped (fullyRefunded) even though nothing was owed, so
  // needsRefundRetry will not keep selecting it forever.
  assert.equal(w.fullyRefunded, true)
  assert.equal(w.order.refund_amount_paise, 0)
})

test('a partly-charged coins order refunds only what was actually taken', async () => {
  // Defensive: if the snapshot and the ledger ever disagree, the smaller wins.
  const { w, deps } = makeWorld()
  w.actuallyPaidPaise = 9_900            // only ₹99 landed, snapshot says ₹150
  const r = await runRefund(w.snapshot(), OPTS, deps)
  assert.equal(r.ok && r.amountPaise, 9_900)
  assert.equal(credited(w), 9_900 + BONUS)
})

test('if whether the order was paid cannot be read, the refund aborts and moves no money', async () => {
  const { w, deps } = makeWorld()
  w.paidLookupFails = true
  const r = await runRefund(w.snapshot(), OPTS, deps)
  assert.equal(r.ok, false)                    // retryable, never a guess
  assert.equal(w.ledger.size, 0)
  assert.equal(w.order.refund_amount_paise, null)
})

// ── Razorpay ─────────────────────────────────────────────────────────────────

test('a coins-paid order always refunds to coins, even if the original method is requested', async () => {
  const { w, deps } = makeWorld({ pay_method: 'coins' })
  const r = await runRefund(w.snapshot(), { ...OPTS, method: 'razorpay' }, deps)
  assert.equal(r.ok && r.method, 'coins')
  assert.equal(w.gatewayRefunds.length, 0)
})

test('a Razorpay-paid order refunds to coins by default (instant, with the bonus)', async () => {
  const { w, deps } = makeWorld({ pay_method: 'razorpay' })
  const r = await runRefund(w.snapshot(), OPTS, deps)
  assert.deepEqual(r, { ok: true, method: 'coins', amountPaise: PRICE, bonusPaise: BONUS })
  assert.equal(w.gatewayRefunds.length, 0)
})

test('a Razorpay-paid order can refund to the original payment — no bonus, receipt attached', async () => {
  const { w, deps } = makeWorld({ pay_method: 'razorpay' })
  const r = await runRefund(w.snapshot(), { ...OPTS, method: 'razorpay' }, deps)
  assert.deepEqual(r, { ok: true, method: 'razorpay', amountPaise: PRICE, bonusPaise: 0 })
  assert.equal(w.gatewayRefunds.length, 1)
  assert.equal(w.gatewayRefunds[0].receipt, refundReceipt(ORDER_ID, 0))
  assert.equal(w.order.refund_method, 'razorpay')
  assert.equal(w.ledger.size, 0)
})

test('Razorpay: a crash after the gateway refund is healed by a retry — refunded once, not twice', async () => {
  const { w, deps } = makeWorld({ pay_method: 'razorpay' })
  w.failClaimOnce = true
  await assert.rejects(runRefund(w.snapshot(), { ...OPTS, method: 'razorpay' }, deps), /process died/)
  assert.equal(w.gatewayRefunds.length, 1)

  const retry = await runRefund(w.snapshot(), { ...OPTS, method: 'razorpay' }, deps)
  assert.equal(retry.ok, true)
  assert.equal(w.gatewayRefunds.length, 1)          // found by receipt, not issued again
  assert.equal(w.order.refund_amount_paise, PRICE)
})

test('Razorpay: a crash after a PARTIAL gateway refund is healed by a retry — the cap cannot rescue a double partial', async () => {
  // A full refund twice would be stopped by the gateway's own cap; a partial one
  // would not. This is the case where only the receipt lookup prevents a double.
  const { w, deps } = makeWorld({ pay_method: 'razorpay' })
  w.failClaimOnce = true
  await assert.rejects(runRefund(w.snapshot(), { ...OPTS, method: 'razorpay', amountPaise: 5_000 }, deps), /process died/)
  assert.equal(w.gatewayRefunds.length, 1)

  const retry = await runRefund(w.snapshot(), { ...OPTS, method: 'razorpay', amountPaise: 5_000 }, deps)
  assert.equal(retry.ok, true)
  assert.equal(w.gatewayRefunds.length, 1)          // not 2: found by its receipt
  assert.equal(w.order.refund_amount_paise, 5_000)
})

test('a stale request for a different amount, after a slice was already credited, is refused — not silently "ok"', async () => {
  const { w, deps } = makeWorld()
  const stale = w.snapshot()                         // both callers saw refunded = 0
  const first = await runRefund({ ...stale }, { ...OPTS, amountPaise: 3_000 }, deps)
  assert.equal(first.ok && !first.duplicate, true)

  const second = await runRefund({ ...stale }, { ...OPTS, amountPaise: 5_000 }, deps)
  assert.equal(second.ok, false)                     // told to reload
  assert.equal(w.ledger.size, 1)
  assert.equal(w.order.refund_amount_paise, 3_000)   // the record still matches the credit
})

test('Razorpay: a definite gateway failure records nothing, so it can be retried cleanly', async () => {
  const { w, deps } = makeWorld({ pay_method: 'razorpay' })
  w.gatewayFails = true
  const r = await runRefund(w.snapshot(), { ...OPTS, method: 'razorpay' }, deps)
  assert.equal(r.ok, false)
  assert.equal(w.order.refund_amount_paise, null)
  assert.equal(w.notifications.length, 0)
})

test('Razorpay: an ambiguous failure (it happened, but the call reported an error) is reconciled by receipt', async () => {
  const { w, deps } = makeWorld({ pay_method: 'razorpay' })
  w.gatewayAmbiguous = true
  const r = await runRefund(w.snapshot(), { ...OPTS, method: 'razorpay' }, deps)
  assert.equal(r.ok, true)                          // it really did go through
  assert.equal(w.gatewayRefunds.length, 1)
  assert.equal(w.order.refund_amount_paise, PRICE)
})

test('Razorpay: if existing refunds cannot be checked, refuse rather than risk paying twice', async () => {
  const { w, deps } = makeWorld({ pay_method: 'razorpay' })
  w.lookupFails = true
  const r = await runRefund(w.snapshot(), { ...OPTS, method: 'razorpay' }, deps)
  assert.equal(r.ok, false)
  assert.equal(w.gatewayRefunds.length, 0)
  assert.equal(w.order.refund_amount_paise, null)
})

test('Razorpay: two simultaneous FULL refunds end with one refund and one record', async () => {
  // The per-order lock lets exactly one through and tells the other to retry, so
  // only one gateway refund is ever issued. (The gateway's own cap on the total
  // is a second line of defence, no longer the only thing standing between two
  // concurrent refunds and a double.)
  const { w, deps } = makeWorld({ pay_method: 'razorpay' })
  const snap = w.snapshot()
  const [a, b] = await Promise.all([
    runRefund({ ...snap }, { ...OPTS, method: 'razorpay' }, deps),
    runRefund({ ...snap }, { ...OPTS, method: 'razorpay' }, deps),
  ])
  assert.equal(w.gatewayRefunds.length, 1)
  assert.equal(w.order.refund_amount_paise, PRICE)
  assert.equal(w.notifications.length, 1)
  const results = [a, b] as RefundResult[]
  assert.equal(results.filter(r => r.ok && !r.duplicate).length, 1)   // one winner
  assert.equal(results.filter(r => !r.ok).length, 1)                  // one shut out by the lock
})

// ── Fresh-review findings ──────────────────────────────────────────────────

test('refunding a delivered order whose earning is NOT yet settled holds the earning', async () => {
  // Without the hold, the payout run would still pay the lawyer for an order the
  // client was refunded. (HIGH — fresh money review, finding 1.)
  const { w, deps } = makeWorld({ earning_settled: false, earning_paise: 9_000 })
  const r = await runRefund(w.snapshot(), OPTS, deps)
  assert.equal(r.ok, true)
  assert.equal(w.earningHold, true)        // the payout query will now skip it
  assert.equal(w.adjustments.length, 0)    // not settled → no clawback adjustment
})

test('a refund on an order with no lawyer earning is still held, in case it is delivered before this is recorded', async () => {
  const { w, deps } = makeWorld({ earning_paise: null })
  await runRefund(w.snapshot(), OPTS, deps)
  assert.equal(w.earningHold, true)
  assert.equal(w.adjustments.length, 0)
})

test('two simultaneous refunds requesting DIFFERENT methods move money once, not once each', async () => {
  // A client cancel (to coins) and an admin refund (to the card) firing together
  // must not BOTH move money — the per-order lock lets one through and shuts the
  // other out, so the client cannot get coins AND a card refund for one order.
  // (HIGH — fresh money review, finding 2.)
  const { w, deps } = makeWorld({ pay_method: 'razorpay' })
  const snap = w.snapshot()
  const [a, b] = await Promise.all([
    runRefund({ ...snap }, { ...OPTS, method: 'coins' }, deps),
    runRefund({ ...snap }, { ...OPTS, method: 'razorpay' }, deps),
  ])
  const movedCoins = w.ledger.size > 0
  const movedCard = w.gatewayRefunds.length > 0
  assert.equal(movedCoins !== movedCard, true)        // exactly one path moved money
  assert.equal(w.notifications.length, 1)
  const results = [a, b] as RefundResult[]
  assert.equal(results.filter(r => r.ok && !r.duplicate).length, 1)   // one winner
  assert.equal(results.filter(r => !r.ok).length, 1)                  // one shut out by the lock
})

test('a crash mid-way through a PARTIAL coin refund is reconciled on retry AND the client still ends fully refunded', async () => {
  // The crashed slice's credit is adopted (not re-paid, not refused) and the
  // remainder is then refunded — so the order is never wedged and the client is
  // never left short. (MEDIUM — fresh money review, finding 4.)
  const { w, deps } = makeWorld()
  w.failClaimOnce = true
  await assert.rejects(runRefund(w.snapshot(), { ...OPTS, amountPaise: 5_000 }, deps), /process died/)
  assert.equal(credited(w), 5_000 + BONUS)           // the ₹50 slice's money moved
  assert.equal(w.order.refund_amount_paise, null)    // but nothing was recorded

  const retry = await runRefund(w.snapshot(), OPTS, deps)   // a full refund now
  assert.equal(retry.ok, true)
  assert.equal(w.order.refund_amount_paise, PRICE)   // fully refunded, not stuck at ₹50
  assert.equal(credited(w), PRICE + BONUS)           // adopted slice + remainder = price + one bonus
  assert.equal(w.ledger.size, 2)                     // orphan slice adopted, remainder credited
  assert.equal(retry.ok && retry.bonusPaise, BONUS)  // the bonus is still paid exactly once
})

// ── Error-handling gaps (second review) ─────────────────────────────────────

test('if the order cannot be re-read under the lock, the refund aborts and moves no money', async () => {
  // A failed read must never be taken as "nothing refunded yet" — that could
  // pay a second time on top of a refund that already happened.
  const { w, deps } = makeWorld()
  w.reloadFails = true
  const r = await runRefund(w.snapshot(), OPTS, deps)
  assert.equal(r.ok, false)                        // retryable, not a silent refund
  assert.equal(w.ledger.size, 0)                   // no money moved
  assert.equal(w.order.refund_amount_paise, null)  // nothing recorded
})

test('if the earning cannot be held, an unsettled-earning order is NOT refunded', async () => {
  // If we cannot stop the lawyer's payout, we must not refund the client — else
  // the client is refunded AND the lawyer is still paid for the same order.
  const { w, deps } = makeWorld({ earning_settled: false, earning_paise: 9_000 })
  w.holdFails = true
  const r = await runRefund(w.snapshot(), OPTS, deps)
  assert.equal(r.ok, false)                        // refused, retryable
  assert.equal(w.ledger.size, 0)                   // client not refunded
  assert.equal(w.earningHold, false)
})

test('a settled-earning correction that fails to record alerts admins and leaves the refund retryable, then completes once', async () => {
  const { w, deps } = makeWorld({ earning_settled: true, earning_paise: PRICE })
  w.adjustmentFails = true
  const first = await runRefund(w.snapshot(), { ...OPTS, amountPaise: 5_000 }, deps)
  assert.equal(first.ok, false)                    // not marked done while the correction is unrecorded
  assert.equal(w.adjustmentAlerts.length, 1)       // admins told, with the order id
  assert.equal(w.order.refund_amount_paise, null)  // refund not recorded as complete

  // The client's money DID move (idempotent). The retry reconciles it, records
  // the correction, and completes — crediting the client only once.
  w.adjustmentFails = false
  const retry = await runRefund(w.snapshot(), { ...OPTS, amountPaise: 5_000 }, deps)
  assert.equal(retry.ok, true)
  assert.equal(w.ledger.size, 1)                   // credited once
  assert.equal(w.adjustments.length, 1)            // corrected once
  assert.equal(w.order.refund_amount_paise, 5_000)
})

// ── Retry must not change the refund method (third review) ──────────────────

test('a card refund sent but not recorded is NOT paid again as coins by the sweep retry', async () => {
  // The method must be pinned before the money moves, so a retry (the sweep
  // defaults to coins) follows the card, not pays coins on top of the card.
  const { w, deps } = makeWorld({ pay_method: 'razorpay' })
  w.failClaimOnce = true
  await assert.rejects(runRefund(w.snapshot(), { ...OPTS, method: 'razorpay' }, deps), /process died/)
  assert.equal(w.gatewayRefunds.length, 1)          // the card refund was sent
  assert.equal(w.order.refund_amount_paise, null)   // but not recorded
  assert.equal(w.order.refund_method, 'razorpay')   // the method was pinned before money moved

  const retry = await runRefund(w.snapshot(), OPTS, deps)   // sweep retry, no method (default coins)
  assert.equal(retry.ok, true)
  assert.equal(w.ledger.size, 0)                    // NOT paid as coins on top
  assert.equal(w.gatewayRefunds.length, 1)          // found by receipt, not re-sent
  assert.equal(w.order.refund_amount_paise, PRICE)  // recorded once
})

test('an admin refund by a DIFFERENT method on an order with a refund in flight is blocked, not paid', async () => {
  const { w, deps } = makeWorld({ pay_method: 'razorpay' })
  w.failClaimOnce = true
  await assert.rejects(runRefund(w.snapshot(), { ...OPTS, method: 'razorpay', amountPaise: 5_000 }, deps), /process died/)
  assert.equal(w.order.refund_method, 'razorpay')   // pinned before the money moved

  // An admin now tries a different method and a different amount.
  const r = await runRefund(w.snapshot(), { ...OPTS, method: 'coins', amountPaise: 10_000 }, deps)
  assert.equal(r.ok, false)                          // blocked
  assert.equal(w.ledger.size, 0)                     // no coins paid
  assert.equal(w.methodConflictAlerts.length, 1)     // admins alerted
})

test('when a prior card refund is reconciled, the recorded amount is what the gateway actually sent', async () => {
  const { w, deps } = makeWorld({ pay_method: 'razorpay' })
  w.failClaimOnce = true
  // Attempt 1: a ₹50 partial to the card, sent but not recorded.
  await assert.rejects(runRefund(w.snapshot(), { ...OPTS, method: 'razorpay', amountPaise: 5_000 }, deps), /process died/)
  assert.equal(w.gatewayRefunds.length, 1)
  assert.equal(w.gatewayRefunds[0].amountPaise, 5_000)

  // Retry as a FULL refund: reconcile the ₹50 already sent (record ₹50 for that
  // slice, not ₹150), then send the remaining ₹100.
  const retry = await runRefund(w.snapshot(), { ...OPTS, method: 'razorpay' }, deps)
  assert.equal(retry.ok, true)
  const sent = w.gatewayRefunds.reduce((s, r) => s + r.amountPaise, 0)
  assert.equal(sent, PRICE)                          // ₹50 + ₹100 = ₹150 to the card
  assert.equal(w.order.refund_amount_paise, sent)    // recorded == actually sent
  assert.equal(w.ledger.size, 0)                     // nothing paid as coins
})

test('if the method cannot be pinned, no money moves', async () => {
  const { w, deps } = makeWorld({ pay_method: 'razorpay' })
  w.pinFails = true
  const r = await runRefund(w.snapshot(), { ...OPTS, method: 'razorpay' }, deps)
  assert.equal(r.ok, false)
  assert.equal(w.gatewayRefunds.length, 0)
  assert.equal(w.ledger.size, 0)
})

// ── Add-ons and a caller's stale view ────────────────────────────────────────

test('a full refund returns paid add-ons; a partial one never touches them', async () => {
  const { w, deps } = makeWorld()
  w.addonsPaise = 2_000
  await runRefund(w.snapshot(), { ...OPTS, amountPaise: 1_000 }, deps)
  assert.equal(w.addonCalls, 0)
  const r = await runRefund(w.snapshot(), OPTS, deps)
  assert.ok(r.ok && r.addonsPaise === 2_000 && r.amountPaise === PRICE - 1_000)
})

test('if an add-on cannot be refunded the order shows nothing refunded, so the sweep retries all of it', async () => {
  const { w, deps } = makeWorld()
  w.addonsPaise = 2_000; w.addonsFail = true
  assert.equal((await runRefund(w.snapshot(), OPTS, deps)).ok, false)
  assert.equal(w.ledger.size, 0); assert.equal(w.order.refund_method, null)
  w.addonsFail = false
  const r = await runRefund(w.snapshot(), OPTS, deps)
  assert.ok(r.ok && r.addonsPaise === 2_000)
})

test('an add-on left over from an earlier full refund is still returned, and is not called a duplicate', async () => {
  const { w, deps } = makeWorld()
  await runRefund(w.snapshot(), OPTS, deps)
  w.addonsPaise = 2_000
  const r = await runRefund(w.snapshot(), OPTS, deps)
  assert.ok(r.ok && !r.duplicate && r.amountPaise === 0 && r.addonsPaise === 2_000)
})

test('the price is the one on the order now, not the one the caller read before a lawyer took it for less', async () => {
  const { w, deps } = makeWorld()
  const stale = w.snapshot()
  w.order.price_snapshot_paise = PRICE - 4_000
  w.actuallyPaidPaise = PRICE
  const r = await runRefund(stale, OPTS, deps)
  assert.ok(r.ok && r.amountPaise === PRICE - 4_000)
})

// ── Keys ─────────────────────────────────────────────────────────────────────

test('refund keys are deterministic and distinct per slice', () => {
  assert.equal(refundKey(ORDER_ID, 0), refundKey(ORDER_ID, 0))
  assert.notEqual(refundKey(ORDER_ID, 0), refundKey(ORDER_ID, 5_000))
  assert.notEqual(refundReceipt(ORDER_ID, 0), refundReceipt(ORDER_ID, 5_000))
})

test('the gateway receipt fits the 40-character limit even for a huge refunded total', () => {
  assert.ok(refundReceipt(ORDER_ID, 0).length <= 40)
  assert.ok(refundReceipt(ORDER_ID, 99_999_999).length <= 40)
})
