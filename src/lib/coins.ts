/**
 * What a top-up buys.
 *
 * One coin is ₹1. Larger packs carry a bonus, and the bonus is decided here
 * rather than taken from the request — for the same reason the paid amount is
 * read back from Razorpay rather than trusted: a client that can name its own
 * bonus can name any of them.
 *
 * The app renders this list, so the price and the bonus it shows are the ones
 * that will actually be credited.
 */

export interface CoinPack {
  id: string
  /** Rupees paid. Also the coins credited before any bonus. */
  priceRupees: number
  /** Extra coins, free. Given once, when the pack is bought, and never by a refund. */
  bonusCoins: number
  popular?: boolean
  bestValue?: boolean
}

export const COIN_PACKS: readonly CoinPack[] = [
  { id: 'pack-250', priceRupees: 250, bonusCoins: 25 },
  { id: 'pack-500', priceRupees: 500, bonusCoins: 75, popular: true },
  { id: 'pack-1000', priceRupees: 1000, bonusCoins: 200 },
  { id: 'pack-2500', priceRupees: 2500, bonusCoins: 600 },
  { id: 'pack-5000', priceRupees: 5000, bonusCoins: 1400, bestValue: true },
] as const

/** The smallest and largest a hand-entered top-up may be. */
export const MIN_TOPUP_PAISE = 10_000
export const MAX_TOPUP_PAISE = 10_000_000

export function findPack(packId: string | undefined | null): CoinPack | null {
  if (!packId) return null
  return COIN_PACKS.find((p) => p.id === packId) ?? null
}

/**
 * The bonus owed on a payment, in paise.
 *
 * Only paid when the amount actually matches the pack's price. A pack id
 * attached to a smaller order would otherwise buy the bonus of a larger one.
 */
export function bonusPaiseFor(packId: string | undefined | null, paidPaise: number): number {
  const pack = findPack(packId)
  if (!pack) return 0
  if (!Number.isFinite(paidPaise)) return 0
  if (paidPaise !== pack.priceRupees * 100) return 0

  return pack.bonusCoins * 100
}

/** Total credited for a payment: what was paid, plus any bonus earned. */
export function creditPaiseFor(packId: string | undefined | null, paidPaise: number): number {
  const paid = Math.max(0, Math.floor(paidPaise));
  return paid + bonusPaiseFor(packId, paid)
}

export function isTopupAmountAllowed(paise: number): boolean {
  return Number.isInteger(paise) && paise >= MIN_TOPUP_PAISE && paise <= MAX_TOPUP_PAISE
}
