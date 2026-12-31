import { test, describe } from 'node:test'
import assert from 'node:assert/strict'

import {
  COIN_PACKS, findPack, bonusPaiseFor, creditPaiseFor, isTopupAmountAllowed,
  MIN_TOPUP_PAISE, MAX_TOPUP_PAISE,
} from './coins'

describe('the packs themselves', () => {
  test('every pack has a distinct id', () => {
    assert.equal(new Set(COIN_PACKS.map((p) => p.id)).size, COIN_PACKS.length)
  })

  test('no pack costs less than the minimum top-up', () => {
    for (const p of COIN_PACKS) {
      assert.ok(p.priceRupees * 100 >= MIN_TOPUP_PAISE, p.id)
    }
  })

  test('a bonus is never negative, and never exceeds what was paid', () => {
    for (const p of COIN_PACKS) {
      assert.ok(p.bonusCoins >= 0, p.id)
      assert.ok(p.bonusCoins <= p.priceRupees, p.id)
    }
  })

  test('are these five, and no ₹100 one', () => {
    assert.deepEqual(COIN_PACKS.map((p) => [p.priceRupees, p.bonusCoins]), [[250, 25], [500, 75], [1000, 200], [2500, 600], [5000, 1400]])
  })

  test('₹500 is the popular one and ₹5000 the best value', () => {
    assert.deepEqual(COIN_PACKS.filter((p) => p.popular).map((p) => p.priceRupees), [500])
    assert.deepEqual(COIN_PACKS.filter((p) => p.bestValue).map((p) => p.priceRupees), [5000])
  })

  test('a larger pack always gives a larger share back', () => {
    const shares = COIN_PACKS.map((p) => p.bonusCoins / p.priceRupees)
    assert.deepEqual(shares, [...shares].sort((a, b) => a - b))
    assert.deepEqual(shares.map((s) => Math.round(s * 100)), [10, 15, 20, 24, 28])
  })
})

describe('finding a pack', () => {
  test('a known id returns its pack', () => {
    assert.equal(findPack('pack-500')?.priceRupees, 500)
  })

  test('an unknown, empty or missing id returns nothing', () => {
    for (const id of ['pack-999', '', null, undefined]) {
      assert.equal(findPack(id), null)
    }
  })
})

describe('the bonus', () => {
  test('is paid when the amount matches the pack', () => {
    assert.equal(bonusPaiseFor('pack-500', 50_000), 7_500)
  })

  test('is not paid when the amount does not match the pack', () => {
    // Otherwise a Rs 100 order tagged pack-2500 would buy a Rs 600 bonus.
    assert.equal(bonusPaiseFor('pack-2500', 10_000), 0)
    assert.equal(bonusPaiseFor('pack-500', 49_900), 0)
  })

  test('an unknown pack earns nothing rather than throwing', () => {
    assert.equal(bonusPaiseFor('pack-forged', 50_000), 0)
    assert.equal(bonusPaiseFor(undefined, 50_000), 0)
  })

  test('a ₹100 top-up is still allowed, without a bonus', () => {
    assert.equal(isTopupAmountAllowed(10_000), true)
    assert.equal(creditPaiseFor('pack-100', 10_000), 10_000)
  })

  test('junk amounts earn nothing', () => {
    assert.equal(bonusPaiseFor('pack-500', Number.NaN), 0)
    assert.equal(bonusPaiseFor('pack-500', -50_000), 0)
  })
})

describe('what gets credited', () => {
  test('a pack credits the payment plus its bonus', () => {
    assert.equal(creditPaiseFor('pack-500', 50_000), 57_500)
    assert.equal(creditPaiseFor('pack-1000', 100_000), 120_000)
  })

  test('an amount with no pack credits exactly what was paid', () => {
    assert.equal(creditPaiseFor(null, 33_300), 33_300)
  })

  test('the credit is never less than the payment', () => {
    for (const p of COIN_PACKS) {
      const paid = p.priceRupees * 100
      assert.ok(creditPaiseFor(p.id, paid) >= paid, p.id)
    }
  })

  test('a negative payment cannot produce a credit', () => {
    assert.equal(creditPaiseFor('pack-500', -1), 0)
  })
})

describe('what amounts are allowed', () => {
  test('the bounds are inclusive', () => {
    assert.equal(isTopupAmountAllowed(MIN_TOPUP_PAISE), true)
    assert.equal(isTopupAmountAllowed(MAX_TOPUP_PAISE), true)
  })

  test('outside them is refused', () => {
    assert.equal(isTopupAmountAllowed(MIN_TOPUP_PAISE - 1), false)
    assert.equal(isTopupAmountAllowed(MAX_TOPUP_PAISE + 1), false)
  })

  test('fractional paise and junk are refused', () => {
    for (const v of [100.5, Number.NaN, Infinity, -10_000]) {
      assert.equal(isTopupAmountAllowed(v), false, String(v))
    }
  })

  test('every pack is an allowed amount', () => {
    for (const p of COIN_PACKS) {
      assert.equal(isTopupAmountAllowed(p.priceRupees * 100), true, p.id)
    }
  })
})
