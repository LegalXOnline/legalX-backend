import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildCombinedPayout } from './payout'

const at = (earningsRupees: number, commissionPercent = 25) => [{ earningsRupees, commissionPercent }]

// A period of consultations settled before the 25% rule must be paid exactly as
// it would have been then, to the paisa.
test('consultations recorded at 20% are paid as they always were', () => {
  for (const [gross, fee, tds, net] of [[0, 0, 0, 0], [100, 20, 8, 72], [999, 199.8, 79.92, 719.28], [12_345.67, 2_469.13, 987.65, 8_888.89]]) {
    const row = buildCombinedPayout({ lawyerId: 'L', consultations: at(gross!, 20), documentOrders: [], hasPan: true, hasBankDetails: true })
    assert.deepEqual([row.grossAmount, row.platformFee, row.tdsAmount, row.netAmount], [gross, fee, tds, net])
  }
})

test('the commission is rounded once on the total, not on every short call', () => {
  const row = buildCombinedPayout({
    lawyerId: 'L', consultations: Array.from({ length: 100 }, () => at(0.01)[0]!), documentOrders: [], hasPan: true, hasBankDetails: true,
  })
  assert.equal(row.grossAmount, 1); assert.equal(row.platformFee, 0.25); assert.equal(row.transactionCount, 100)
})

test('a document order adds its price, taxed at its own snapshot fee rate', () => {
  // No consultations; one ₹1000 order at a 20% snapshot rate, PAN on file.
  const row = buildCombinedPayout({
    lawyerId: 'L', consultations: [],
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
    lawyerId: 'L', consultations: [],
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
    lawyerId: 'L', consultations: [...at(400), ...at(600)],
    documentOrders: [{ priceRupees: 1000, feeRate: 0.20 }], hasPan: false, hasBankDetails: true,
  })
  // gross 2000, fee 250 (cons) + 200 (doc) = 450, taxable 1550, TDS 20% = 310, net 1240
  assert.equal(row.grossAmount, 2000)
  assert.equal(row.platformFee, 450)
  assert.equal(row.tdsAmount, 310)
  assert.equal(row.netAmount, 1240)
  assert.equal(row.transactionCount, 3)
})
