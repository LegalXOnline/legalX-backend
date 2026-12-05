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
    adjustments: [] as { amountPaise: number }[],
    fullyRefunded: false,
    // fault injection
    failClaimOnce: false,
    gatewayFails: false,
    gatewayAmbiguous: false,   // refund happens, but the call reports an error
    lookupFails: false,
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
      async listRefundReceipts() {
        await tick()
        return w.lookupFails ? null : w.gatewayRefunds.map(r => r.receipt)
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
    async recordAdjustment(a) { w.adjustments.push({ amountPaise: a.amountPaise }) },
    async notifyClient(a) { w.notifications.push(a.message) },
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
  assert.equal(results.filter(r => r.ok && r.duplicate).length, 1)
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
  assert.deepEqual(w.adjustments, [{ amountPaise: -5_000 }])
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
  // (The gateway caps total refunds at the captured amount, so the second
  // attempt is rejected, finds the first one's receipt, and stands down.)
  const { w, deps } = makeWorld({ pay_method: 'razorpay' })
  const snap = w.snapshot()
  const [a, b] = await Promise.all([
    runRefund({ ...snap }, { ...OPTS, method: 'razorpay' }, deps),
    runRefund({ ...snap }, { ...OPTS, method: 'razorpay' }, deps),
  ])
  assert.equal(w.gatewayRefunds.length, 1)
  assert.equal(w.order.refund_amount_paise, PRICE)
  assert.equal(w.notifications.length, 1)
  assert.equal(a.ok && b.ok, true)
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
