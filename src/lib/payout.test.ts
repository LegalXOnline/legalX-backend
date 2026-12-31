import { test, describe } from 'node:test'
import assert from 'node:assert/strict'

import { clientChargeRupees } from './consultation'
import {
  earningsRupees, buildCombinedPayout, canRegenerate, skipReason,
  validateBankDetails, maskAccountNumber, documentEarnings,
  TDS_RATE_WITH_PAN, TDS_RATE_NO_PAN,
} from './payout'

describe('what the advocate earned', () => {
  test('from the first minute, at their rate, for the minutes the client is billed', () => {
    assert.equal(earningsRupees(60, 40), 40)
    assert.equal(earningsRupees(360, 40), 240)
    for (const s of [1, 59, 60, 70, 71, 301, 600, 3600]) assert.equal(earningsRupees(s, 40), clientChargeRupees(s, 40), `${s}s`)
  })

  test('a free rate or a zero-length call earns nothing', () => {
    assert.equal(earningsRupees(900, 0), 0)
    assert.equal(earningsRupees(0, 40), 0)
    assert.equal(earningsRupees(600, Number.NaN), 0)
  })
})

describe('building a payout', () => {
  const base = { grossRupees: 1000, hasPan: true, hasBankDetails: true }
  const buildPayout = ({ grossRupees, ...rest }: typeof base) => buildCombinedPayout({
    lawyerId: 'l1', consultations: [{ earningsRupees: grossRupees, commissionPercent: 25 }], documentOrders: [], ...rest,
  })

  test('the commission comes off earnings, and TDS off what is left', () => {
    const p = buildPayout(base)
    assert.equal(p.grossAmount, 1000)
    assert.equal(p.platformFee, 250)
    assert.equal(p.tdsAmount, 750 * TDS_RATE_WITH_PAN)
    assert.equal(p.netAmount, 750 - 75)
  })

  test('no PAN on file means the higher TDS rate', () => {
    const p = buildPayout({ ...base, hasPan: false })
    assert.equal(p.tdsAmount, 750 * TDS_RATE_NO_PAN)
    assert.equal(p.netAmount, 750 - 150)
  })

  test('the parts always add back up to gross', () => {
    for (const grossRupees of [0.01, 7.77, 333.33, 1000, 99_999.99]) {
      const p = buildPayout({ ...base, grossRupees })
      const sum = p.netAmount + p.tdsAmount + p.platformFee
      assert.ok(Math.abs(sum - p.grossAmount) < 0.02, `${grossRupees} -> ${sum} vs ${p.grossAmount}`)
    }
  })

  test('without bank details it is held, not queued for payment', () => {
    const p = buildPayout({ ...base, hasBankDetails: false })
    assert.equal(p.status, 'held')
    assert.match(p.holdReason ?? '', /bank details/i)
  })

  test('with bank details it is pending', () => {
    const p = buildPayout(base)
    assert.equal(p.status, 'pending')
    assert.equal(p.holdReason, null)
  })

  test('negative earnings cannot make a negative payout', () => {
    assert.equal(buildPayout({ ...base, grossRupees: -50 }).grossAmount, 0)
  })
})

describe('regenerating a period', () => {
  test('a period never generated is open', () => {
    assert.equal(canRegenerate(null), true)
    assert.equal(canRegenerate(undefined), true)
  })

  test('a pending or held payout may be recomputed', () => {
    // This is how a late-settling consultation gets picked up.
    assert.equal(canRegenerate('pending'), true)
    assert.equal(canRegenerate('held'), true)
    assert.equal(canRegenerate('cancelled'), true)
  })

  test('money already sent is never rewritten', () => {
    // The old generator reset these to pending, which both lost the record of
    // payment and queued the same money to be sent again.
    assert.equal(canRegenerate('paid'), false)
    assert.equal(canRegenerate('processing'), false)
  })

  test('the operator is told which it was', () => {
    assert.match(skipReason('paid'), /paid/i)
    assert.match(skipReason('processing'), /progress/i)
  })
})

describe('bank details', () => {
  const good = {
    beneficiary: 'Meera Rao',
    accountNumber: '123456789012',
    ifsc: 'HDFC0001234',
    bankName: 'HDFC Bank',
  }

  test('a complete set passes', () => {
    assert.deepEqual(validateBankDetails(good), [])
  })

  test('IFSC must be the real shape', () => {
    for (const ifsc of ['HDFC001234', 'HDFC1001234', '1234000123A', '', 'HDFC0001234X']) {
      assert.ok(validateBankDetails({ ...good, ifsc }).length > 0, ifsc)
    }
  })

  test('IFSC is accepted in lower case', () => {
    assert.deepEqual(validateBankDetails({ ...good, ifsc: 'hdfc0001234' }), [])
  })

  test('account numbers outside 9 to 18 digits are refused', () => {
    for (const accountNumber of ['12345678', '1234567890123456789', '12345678a', '']) {
      assert.ok(validateBankDetails({ ...good, accountNumber }).length > 0, accountNumber)
    }
  })

  test('a blank beneficiary or bank is refused', () => {
    assert.ok(validateBankDetails({ ...good, beneficiary: ' ' }).length > 0)
    assert.ok(validateBankDetails({ ...good, bankName: '' }).length > 0)
  })

  test('every problem is reported at once', () => {
    const errors = validateBankDetails({ beneficiary: '', accountNumber: 'x', ifsc: 'x', bankName: '' })
    assert.equal(errors.length, 4)
  })
})

describe('masking an account number', () => {
  test('only the last four survive', () => {
    assert.equal(maskAccountNumber('123456789012'), '••••••••9012')
  })

  test('the full number never appears in the masked form', () => {
    const n = '987654321098'
    assert.ok(!maskAccountNumber(n).includes(n.slice(0, -4)))
  })

  test('a short number is masked entirely rather than exposed', () => {
    assert.equal(maskAccountNumber('1234'), '••••')
    assert.equal(maskAccountNumber(''), '')
  })
})

describe('what one document earns', () => {
  const at = (o: Partial<Parameters<typeof documentEarnings>[0]> = {}) => documentEarnings({ pricePaise: 100_000, refundedPaise: 0, feeRate: 0.2, extras: [], ...o })

  test('80% of the document price; the platform fee is no part of it', () => {
    assert.deepEqual(at(), { lines: [{ kind: 'document', title: 'Document', grossPaise: 100_000, netPaise: 80_000 }], grossPaise: 100_000, netPaise: 80_000 })
  })

  test('a paid further revision is its own line, at 80%', () => {
    const e = at({ extras: [{ kind: 'revision', title: 'Further revision', amountPaise: 50_000 }] })
    assert.deepEqual(e.lines.map(l => [l.kind, l.netPaise]), [['document', 80_000], ['revision', 40_000]])
    assert.equal(e.netPaise, 120_000)
  })

  test('a refund after a dispute takes back 80% of what was returned, never more than was earned', () => {
    assert.equal(at({ refundedPaise: 25_000 }).netPaise, 60_000)
    assert.equal(at({ refundedPaise: 100_000 }).netPaise, 0)
    assert.equal(at({ refundedPaise: 900_000 }).netPaise, 0)
  })

  test('the lines always add up, and agree with the payout', () => {
    for (const pricePaise of [9_901, 33_333, 99_999]) {
      const e = at({ pricePaise, refundedPaise: 777, extras: [{ kind: 'addon', title: 'a', amountPaise: 1_111 }, { kind: 'revision', title: 'r', amountPaise: 3_333 }] })
      assert.equal(e.lines.reduce((n, l) => n + l.netPaise, 0), e.netPaise)
      assert.equal(e.lines.reduce((n, l) => n + l.grossPaise, 0), e.grossPaise)
      const p = buildCombinedPayout({ lawyerId: 'x', consultations: [], documentOrders: [{ priceRupees: e.grossPaise / 100, feeRate: 0.2 }], hasPan: true, hasBankDetails: true })
      assert.ok(Math.abs((p.grossAmount - p.platformFee) * 100 - e.netPaise) < 0.01, `${pricePaise}`)
    }
  })
})
