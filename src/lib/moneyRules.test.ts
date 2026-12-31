/** The P3b money rules, each stated once with the figures they were agreed on. */
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'

import {
  billedMinutes, calculateCharge, clientChargeRupees, consultationCharge,
  BILLING_GRACE_SECONDS, PLATFORM_FEE_PAISE,
} from './consultation'
import { buildCombinedPayout, earningsRupees, platformFeePercentFor, type ConsultationEarning } from './payout'
import { orderReceipt } from './documentOrders'

describe('whole minutes, with ten seconds of grace', () => {
  for (const [seconds, minutes] of [
    [1, 1], [9, 1], [60, 1], [70, 1], [71, 2], [90, 2], [120, 2], [130, 2], [131, 3], [190, 3], [191, 4], [600, 10], [610, 10], [611, 11],
  ]) {
    test(`${seconds}s is ${minutes} minute${minutes > 1 ? 's' : ''}`, () => {
      assert.equal(billedMinutes(seconds), minutes)
      assert.equal(clientChargeRupees(seconds, 20), minutes * 20)
    })
  }
  test('a call that never connected is free', () => {
    for (const seconds of [0, -5, Number.NaN]) assert.equal(billedMinutes(seconds), 0)
    assert.equal(clientChargeRupees(0, 20), 0)
  })
  test('no rate, no charge', () => {
    for (const fee of [0, -1, Number.NaN]) assert.equal(clientChargeRupees(60, fee), 0)
  })
  test('the grace is ten seconds', () => assert.equal(BILLING_GRACE_SECONDS, 10))
})

describe('the ₹7 platform fee on a consultation', () => {
  const charge = (seconds: number, grantPaise = 0, more = {}) => calculateCharge({ seconds, feePerMinute: 20, grantPaise, ...more })

  test('two minutes at ₹20: ₹40, then ₹7, ₹47 in all', () => {
    assert.deepEqual(charge(120), {
      minutes: 2, baseChargePaise: 4_000, platformFeePaise: 700, totalChargedPaise: 4_700,
      grantUsedPaise: 0, chargedPaise: 4_700,
    })
  })
  test('wholly on welcome credit: no fee, and no money taken', () => {
    const c = charge(180, 10_000)
    assert.equal(c.baseChargePaise, 6_000); assert.equal(c.platformFeePaise, 0)
    assert.equal(c.grantUsedPaise, 6_000); assert.equal(c.chargedPaise, 0)
  })
  test('welcome credit that covers it to the paisa still means no fee', () => {
    assert.equal(charge(300, 10_000).platformFeePaise, 0)
    assert.equal(charge(300, 9_999).platformFeePaise, 700)
  })
  test('partly on welcome credit: the fee is added once', () => {
    const c = charge(360, 10_000)
    assert.deepEqual([c.baseChargePaise, c.platformFeePaise, c.grantUsedPaise, c.chargedPaise], [12_000, 700, 10_000, 2_700])
  })
  test('once a session, however long', () => assert.equal(charge(3_600).platformFeePaise, PLATFORM_FEE_PAISE))
  test('a call that never connected costs nothing at all', () => {
    const c = charge(0); assert.equal(c.totalChargedPaise, 0); assert.equal(c.platformFeePaise, 0)
  })
  test('never past what was reserved, for the time or for the fee', () => {
    const c = charge(6_000, 0, { ceilingPaise: 4_000, platformFeeHeldPaise: 0 })
    assert.equal(c.totalChargedPaise, 4_000)
  })
})

describe('what a consultation has cost, from its row', () => {
  const NOW = new Date('2027-01-01T10:00:00Z')
  const ago = (s: number) => new Date(NOW.getTime() - s * 1000).toISOString()
  const row = { status: 'in_progress', payment_status: 'credits', fee_per_minute: 20, credits_held_paise: 20_000, platform_fee_held_paise: 700 }

  test('running: what ending it now would charge', () => {
    const c = consultationCharge({ ...row, started_at: ago(71) }, 0, NOW)
    assert.deepEqual([c.baseChargePaise, c.platformFeePaise, c.totalChargedPaise], [4_000, 700, 4_700])
  })
  test('settled: what was charged, whatever the rules say now', () => {
    const c = consultationCharge({
      ...row, status: 'completed', started_at: ago(9_000), credits_charged_paise: 12_700, platform_fee_paise: 700,
      credits_from_grant_paise: 10_000,
    }, 0, NOW)
    assert.deepEqual([c.baseChargePaise, c.platformFeePaise, c.totalChargedPaise, c.grantUsedPaise, c.chargedPaise], [12_000, 700, 12_700, 10_000, 2_700])
  })
  test('not started, or nothing behind it: nothing', () => {
    assert.equal(consultationCharge({ ...row, started_at: null }, 0, NOW).totalChargedPaise, 0)
    assert.equal(consultationCharge({ ...row, payment_status: 'unpaid', started_at: ago(90) }, 0, NOW).totalChargedPaise, 0)
  })
})

describe('commission: 25% of a consultation, 20% of a document', () => {
  const pay = (consultations: ConsultationEarning[], docs: { priceRupees: number; feeRate: number }[] = []) =>
    buildCombinedPayout({ lawyerId: 'L', consultations, documentOrders: docs, hasPan: true, hasBankDetails: true })

  test('the two rates', () => {
    assert.equal(platformFeePercentFor('consult'), 25)
    assert.equal(platformFeePercentFor('doc'), 20)
  })
  test('₹100 consultation: ₹25 to the platform, ₹75 less TDS to the advocate', () => {
    const p = pay([{ earningsRupees: 100, commissionPercent: platformFeePercentFor('consult') }])
    assert.deepEqual([p.grossAmount, p.platformFee, p.tdsAmount, p.netAmount], [100, 25, 7.5, 67.5])
  })
  test('₹100 document: ₹20 to the platform, ₹80 less TDS to the advocate', () => {
    const p = pay([], [{ priceRupees: 100, feeRate: platformFeePercentFor('doc') / 100 }])
    assert.deepEqual([p.grossAmount, p.platformFee, p.tdsAmount, p.netAmount], [100, 20, 8, 72])
  })
  test('one settled before the change keeps its 20%', () => {
    const p = pay([{ earningsRupees: 100, commissionPercent: 20 }, { earningsRupees: 100, commissionPercent: 25 }])
    assert.equal(p.platformFee, 45); assert.equal(p.transactionCount, 2)
  })
  test('a rate that makes no sense falls back to the rule', () => {
    for (const commissionPercent of [Number.NaN, -1, 101]) assert.equal(pay([{ earningsRupees: 100, commissionPercent }]).platformFee, 25)
  })
  test('two minutes at ₹20: the advocate gets 75% of ₹40, the ₹7 is not shared', () => {
    const c = calculateCharge({ seconds: 120, feePerMinute: 20, grantPaise: 0 })
    const gross = earningsRupees(120, 20)
    assert.equal(gross, 40); assert.equal(c.baseChargePaise, 4_000)
    const p = pay([{ earningsRupees: gross, commissionPercent: 25 }])
    assert.equal(p.grossAmount - p.platformFee, 30)
  })
})

describe('what an advocate earns, from the first minute', () => {
  test('by the same minutes the client is billed for', () => {
    for (const s of [1, 60, 70, 71, 130, 131, 3_599]) assert.equal(earningsRupees(s, 30), clientChargeRupees(s, 30))
  })
  test('the same whoever paid: credit costs the client nothing, and the advocate nothing', () => {
    const onCredit = calculateCharge({ seconds: 300, feePerMinute: 20, grantPaise: 10_000 })
    const onCoins = calculateCharge({ seconds: 300, feePerMinute: 20, grantPaise: 0 })
    assert.equal(onCredit.chargedPaise, 0); assert.equal(onCoins.chargedPaise, 10_700)
    assert.equal(onCredit.baseChargePaise, onCoins.baseChargePaise)
    const p = buildCombinedPayout({ lawyerId: 'L', consultations: [{ earningsRupees: earningsRupees(300, 20), commissionPercent: 25 }], documentOrders: [], hasPan: true, hasBankDetails: true })
    assert.equal(p.grossAmount - p.platformFee, 75)
  })
})

describe('the document order receipt', () => {
  test('₹100 document: the client pays ₹107', () => {
    assert.deepEqual(orderReceipt(10_000, 700), {
      base_charge_paise: 10_000, platform_fee_paise: 700, total_charged_paise: 10_700,
      platform_fee_refundable: false,
      platform_fee_note: 'Platform fee ₹7 is non-refundable, even if the order is cancelled',
    })
  })
  test('an order from before the fee has none, and no note about one', () => {
    const r = orderReceipt(10_000, 0)
    assert.equal(r.total_charged_paise, 10_000); assert.equal(r.platform_fee_note, null)
  })
})
