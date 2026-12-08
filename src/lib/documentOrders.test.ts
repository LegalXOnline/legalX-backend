import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  MIN_OFFERING_PAISE, MIN_ADDON_PAISE, DEFAULT_REFUND_COIN_BONUS_PAISE,
  isValidOfferingPaise, assertOfferingPaise, isValidTurnaround, isValidAddonPaise,
  lawyerTakeHomeBeforeTdsPaise, lawyerTakeHomeBeforeTdsRupees, takeHomeDisclosure,
  documentOrderPayoutGrossRupees, walletCoversOrder, planRefund, refundSlice,
  expectedPriceMatches, orderChargeKey,
} from './documentOrders'

test('the ₹99 floor is enforced to the paise', () => {
  assert.equal(MIN_OFFERING_PAISE, 9_900)
  assert.equal(isValidOfferingPaise(9_899), false)
  assert.equal(isValidOfferingPaise(9_900), true)
  assert.equal(isValidOfferingPaise(9_900.5), false)
  assert.equal(isValidOfferingPaise('9900' as unknown), false)
  assert.equal(assertOfferingPaise(9_899).ok, false)
  const ok = assertOfferingPaise(15_000)
  assert.equal(ok.ok, true)
})

test('no maximum price', () => {
  assert.equal(isValidOfferingPaise(5_00_00_000), true) // ₹5,00,000 and then some
})

test('turnaround is 1 to 60 whole days', () => {
  assert.equal(isValidTurnaround(0), false)
  assert.equal(isValidTurnaround(1), true)
  assert.equal(isValidTurnaround(60), true)
  assert.equal(isValidTurnaround(61), false)
  assert.equal(isValidTurnaround(1.5), false)
})

test('an add-on quote is at least ₹1', () => {
  assert.equal(MIN_ADDON_PAISE, 100)
  assert.equal(isValidAddonPaise(99), false)
  assert.equal(isValidAddonPaise(100), true)
})

test('the lawyer takes home 80% before TDS', () => {
  assert.equal(lawyerTakeHomeBeforeTdsPaise(1_00_000), 80_000) // ₹1000 → ₹800
  assert.equal(lawyerTakeHomeBeforeTdsRupees(1000), 800)
  assert.equal(lawyerTakeHomeBeforeTdsRupees(999), 799.2)
  assert.equal(lawyerTakeHomeBeforeTdsPaise(0), 0)
})

test('the disclosure names the take-home and the TDS rule', () => {
  const line = takeHomeDisclosure(1_00_000)
  assert.match(line, /₹800\b/)
  assert.match(line, /TDS of 10% \(20% without PAN\)/)
})

test('payout gross is the full price plus paid add-ons, not the 80%', () => {
  // The 20% and TDS are applied by buildPayout, so this must be the full price.
  assert.equal(documentOrderPayoutGrossRupees(1000), 1000)
  assert.equal(documentOrderPayoutGrossRupees(1000, 500), 1500)
  assert.equal(documentOrderPayoutGrossRupees(-5), 0)
})

test('the wallet can pay, the promotional grant cannot', () => {
  // walletCoversOrder only ever sees the purchased balance, never the grant.
  assert.equal(walletCoversOrder(10_000, 9_900), true)
  assert.equal(walletCoversOrder(9_899, 9_900), false)
  assert.equal(walletCoversOrder(10_000, 0), false)
})

test('the price the client saw must equal the server price, to the paise', () => {
  // An omitted expectation is allowed (older client) — but a present one must match.
  assert.equal(expectedPriceMatches(15_000, undefined), true)
  assert.equal(expectedPriceMatches(15_000, null), true)
  assert.equal(expectedPriceMatches(15_000, 15_000), true)
  // A lawyer raised (or lowered) the price after the page loaded: refuse.
  assert.equal(expectedPriceMatches(16_000, 15_000), false)
  assert.equal(expectedPriceMatches(15_000, 14_900), false)
  // Never accept a non-integer expectation as a match.
  assert.equal(expectedPriceMatches(15_000, 15_000.5), false)
})

test('the order charge key is the per-order idempotency key', () => {
  assert.equal(orderChargeKey('abc'), 'order_charge:abc')
  assert.notEqual(orderChargeKey('a'), orderChargeKey('b'))
})

test('a coins-paid order always refunds to coins, with the bonus', () => {
  const r = planRefund({ paidPaise: 15_000, paidWith: 'coins', choice: 'razorpay' })
  assert.deepEqual(r, { method: 'coins', amountPaise: 15_000, bonusPaise: DEFAULT_REFUND_COIN_BONUS_PAISE })
})

test('a Razorpay-paid order honours the client choice', () => {
  const coins = planRefund({ paidPaise: 15_000, paidWith: 'razorpay', choice: 'coins' })
  assert.deepEqual(coins, { method: 'coins', amountPaise: 15_000, bonusPaise: DEFAULT_REFUND_COIN_BONUS_PAISE })

  const back = planRefund({ paidPaise: 15_000, paidWith: 'razorpay', choice: 'razorpay' })
  assert.deepEqual(back, { method: 'razorpay', amountPaise: 15_000, bonusPaise: 0 })
})

test('refund amount is clamped and the bonus is configurable', () => {
  const r = planRefund({ paidPaise: -1, paidWith: 'coins', choice: 'coins', coinBonusPaise: 2_000 })
  assert.equal(r.amountPaise, 0)
  assert.equal(r.bonusPaise, 2_000)
})

test('refundSlice: a full refund pays everything once', () => {
  assert.deepEqual(refundSlice({ paidPaise: 15_000, alreadyRefundedPaise: 0 }),
    { amountPaise: 15_000, isFirst: true, remainingAfter: 0 })
})

test('refundSlice: partials accumulate but never exceed the amount paid', () => {
  const first = refundSlice({ paidPaise: 15_000, alreadyRefundedPaise: 0, requestedPaise: 5_000 })
  assert.deepEqual(first, { amountPaise: 5_000, isFirst: true, remainingAfter: 10_000 })
  const second = refundSlice({ paidPaise: 15_000, alreadyRefundedPaise: 5_000, requestedPaise: 10_000 })
  assert.deepEqual(second, { amountPaise: 10_000, isFirst: false, remainingAfter: 0 })
  // Over-asking is capped at what remains.
  const over = refundSlice({ paidPaise: 15_000, alreadyRefundedPaise: 5_000, requestedPaise: 99_999 })
  assert.equal(over.amountPaise, 10_000)
})

test('refundSlice: nothing left once fully refunded', () => {
  assert.deepEqual(refundSlice({ paidPaise: 15_000, alreadyRefundedPaise: 15_000 }),
    { amountPaise: 0, isFirst: false, remainingAfter: 0 })
})
