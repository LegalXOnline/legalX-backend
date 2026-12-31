import { test, describe } from 'node:test'
import assert from 'node:assert/strict'

import { clientChargeRupees } from './consultation'
import {
  paidShare, earningsRupees, buildCombinedPayout, canRegenerate, skipReason,
  validateBankDetails, maskAccountNumber,
  TDS_RATE_WITH_PAN, TDS_RATE_NO_PAN,
  type FundingSplit,
} from './payout'

// Any number works; five shows the rule that zero hides.
const UNPAID_MINUTES = 5

function split(over: Partial<FundingSplit> = {}): FundingSplit {
  return { fromGrantPaise: 0, fromWalletPaise: 0, directlyPaid: false, ...over }
}

describe('how much of a consultation was real money', () => {
  test('the promotional grant is not', () => {
    assert.equal(paidShare(split({ fromGrantPaise: 10_000 })), 0)
  })

  test('a topped-up balance is', () => {
    assert.equal(paidShare(split({ fromWalletPaise: 10_000 })), 1)
  })

  test('a card charge is, without a balance involved at all', () => {
    assert.equal(paidShare(split({ directlyPaid: true })), 1)
  })

  test('a consultation spanning both is a fraction', () => {
    // Settlement spends the grant first, so a long call runs off the end of it.
    assert.equal(paidShare(split({ fromGrantPaise: 2_500, fromWalletPaise: 7_500 })), 0.75)
  })

  test('a consultation that charged nothing earns nothing', () => {
    assert.equal(paidShare(split()), 0)
  })

  test('junk never escapes the 0–1 range', () => {
    assert.equal(paidShare(split({ fromWalletPaise: -500, fromGrantPaise: 100 })), 0)
    assert.equal(paidShare(split({ fromWalletPaise: NaN })), 0)
  })
})

describe('what the advocate earned', () => {
  test('a grant-funded consultation earns nothing, however long', () => {
    assert.equal(earningsRupees(3600, 40, split({ fromGrantPaise: 10_000 }), UNPAID_MINUTES), 0)
  })

  test('the first five minutes of a paid one earn nothing', () => {
    assert.equal(earningsRupees(300, 40, split({ directlyPaid: true }), UNPAID_MINUTES), 0)
    assert.equal(earningsRupees(299, 40, split({ directlyPaid: true }), UNPAID_MINUTES), 0)
  })

  test('earning starts in the sixth minute', () => {
    // 60 paid seconds at ₹40/min.
    assert.equal(earningsRupees(360, 40, split({ directlyPaid: true }), UNPAID_MINUTES), 40)
  })

  test('a wallet-funded consultation pays the same as a card one', () => {
    // This is the whole point: the client spent real money either way.
    const wallet = earningsRupees(900, 40, split({ fromWalletPaise: 60_000 }), UNPAID_MINUTES)
    const card = earningsRupees(900, 40, split({ directlyPaid: true }), UNPAID_MINUTES)
    assert.equal(wallet, card)
    assert.equal(wallet, 400)
  })

  test('a half-grant consultation earns half', () => {
    const mixed = earningsRupees(
      900, 40, split({ fromGrantPaise: 30_000, fromWalletPaise: 30_000 }), UNPAID_MINUTES,
    )
    assert.equal(mixed, 200)
  })

  test('earnings are rounded to paise, not up to the rupee', () => {
    // Rounding a proportional split up to the rupee pays out more than was
    // ever collected.
    const e = earningsRupees(
      400, 33, split({ fromGrantPaise: 1_000, fromWalletPaise: 2_000 }), UNPAID_MINUTES,
    )
    assert.ok(Number.isFinite(e))
    assert.equal(e, Math.round(e * 100) / 100)
  })

  test('a free rate or a zero-length call earns nothing', () => {
    assert.equal(earningsRupees(900, 0, split({ directlyPaid: true }), UNPAID_MINUTES), 0)
    assert.equal(earningsRupees(0, 40, split({ directlyPaid: true }), UNPAID_MINUTES), 0)
    assert.equal(earningsRupees(600, Number.NaN, split({ directlyPaid: true }), UNPAID_MINUTES), 0)
  })

  test('the client is still billed for the unpaid minutes', () => {
    // The difference is the platform's, and is never shown as a discount.
    const seconds = 10 * 60
    assert.equal(clientChargeRupees(seconds, 40), 400)
    assert.equal(earningsRupees(seconds, 40, split({ directlyPaid: true }), UNPAID_MINUTES), 200)
  })

  test('earnings never exceed what the client paid', () => {
    for (const seconds of [1, 59, 60, 301, 600, 3600]) {
      for (const funding of [
        split({ directlyPaid: true }),
        split({ fromWalletPaise: 100_000 }),
        split({ fromGrantPaise: 10_000, fromWalletPaise: 90_000 }),
      ]) {
        const paid = clientChargeRupees(seconds, 40)
        const earned = earningsRupees(seconds, 40, funding, UNPAID_MINUTES)
        assert.ok(earned <= paid, `${seconds}s: advocate ${earned} > client ${paid}`)
      }
    }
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
