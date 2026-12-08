import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildPayout, buildCombinedPayout } from './payout'

// The founder's condition: consultation-only payouts must give EXACTLY the same
// numbers after the change as before. With no document orders, buildCombinedPayout
// must equal the old buildPayout, byte for byte.
test('consultation-only payouts are unchanged by the combined builder', () => {
  const cases = [0, 100, 999, 12_345.67, 50_000.5]
  for (const gross of cases) {
    for (const hasPan of [true, false]) {
      for (const hasBankDetails of [true, false]) {
        const old = buildPayout({ lawyerId: 'L', grossRupees: gross, consultationCount: 3, hasPan, hasBankDetails })
        const next = buildCombinedPayout({
          lawyerId: 'L', consultationGrossRupees: gross, consultationCount: 3,
          documentOrders: [], hasPan, hasBankDetails,
        })
        assert.deepEqual(next, old, `mismatch for gross=${gross} pan=${hasPan} bank=${hasBankDetails}`)
      }
    }
  }
})

test('a document order adds its price, taxed at its own snapshot fee rate', () => {
  // No consultations; one ₹1000 order at a 20% snapshot rate, PAN on file.
  const row = buildCombinedPayout({
    lawyerId: 'L', consultationGrossRupees: 0, consultationCount: 0,
    documentOrders: [{ priceRupees: 1000, feeRate: 0.20 }], hasPan: true, hasBankDetails: true,
  })
  assert.equal(row.grossAmount, 1000)
  assert.equal(row.platformFee, 200)      // 20%
  assert.equal(row.tdsAmount, 80)         // 10% of ₹800
  assert.equal(row.netAmount, 720)        // 800 − 80
  assert.equal(row.transactionCount, 1)
})

test('each order keeps its own fee rate; a held order is simply not passed in', () => {
  // Two orders at different snapshot rates (e.g. the fee was changed between them).
  const row = buildCombinedPayout({
    lawyerId: 'L', consultationGrossRupees: 0, consultationCount: 0,
    documentOrders: [{ priceRupees: 1000, feeRate: 0.20 }, { priceRupees: 1000, feeRate: 0.30 }],
    hasPan: true, hasBankDetails: true,
  })
  assert.equal(row.grossAmount, 2000)
  assert.equal(row.platformFee, 500)      // 200 + 300
  // taxable 1500, TDS 10% = 150, net 1350
  assert.equal(row.netAmount, 1350)
})

test('consultations and document orders combine, TDS applied once', () => {
  const row = buildCombinedPayout({
    lawyerId: 'L', consultationGrossRupees: 1000, consultationCount: 2,
    documentOrders: [{ priceRupees: 1000, feeRate: 0.20 }], hasPan: false, hasBankDetails: true,
  })
  // gross 2000, fee 200 (cons) + 200 (doc) = 400, taxable 1600, TDS 20% = 320, net 1280
  assert.equal(row.grossAmount, 2000)
  assert.equal(row.platformFee, 400)
  assert.equal(row.tdsAmount, 320)
  assert.equal(row.netAmount, 1280)
  assert.equal(row.transactionCount, 3)
})
