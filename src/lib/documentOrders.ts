/**
 * The money rules for lawyer-priced document services. Pure: no database, no
 * clock, no network, so each rule is tested directly.
 *
 * A document order is a fixed-price service, not a metered consultation — there
 * are no unpaid minutes in it. The lawyer sets the
 * price (≥ ₹99); the platform keeps 20% of it, and the client pays the platform
 * fee on top; the lawyer's share rides the SAME
 * payout flow as consultations, so the 20% fee and TDS are applied once, by
 * lib/payout.buildCombinedPayout, from the one module that owns them.
 */

import { platformFeePercentFor } from './payout'

/** The platform's commission on a document order when none was recorded on it. */
export const DOCUMENT_FEE_RATE = platformFeePercentFor('doc') / 100

/** ₹99 floor for any offering. No ceiling — the lawyer decides above it. */
export const MIN_OFFERING_PAISE = 9_900

/** An add-on quote (extra work on an order) must be at least ₹1. */
export const MIN_ADDON_PAISE = 100

/** Default coin-refund sweetener (₹10). A config value; the route may override. */
export const DEFAULT_REFUND_COIN_BONUS_PAISE = 1_000

/** Rupees carry two decimals; floating point does not. */
function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100
}

// ── Offering price & turnaround ───────────────────────────────────────────────

/** A whole number of paise at or above the ₹99 floor. */
export function isValidOfferingPaise(paise: unknown, minPaise: number = MIN_OFFERING_PAISE): boolean {
  return typeof paise === 'number' && Number.isInteger(paise) && paise >= minPaise
}

/** The price if it is chargeable, or the reason it is not. The minimum defaults
 * to the ₹99 floor but is overridable from config (which may only raise it). */
export function assertOfferingPaise(paise: number, minPaise: number = MIN_OFFERING_PAISE): { ok: true; paise: number } | { ok: false; reason: string } {
  if (!Number.isInteger(paise)) return { ok: false, reason: `price must be a whole number of paise: ${paise}` }
  if (paise < minPaise) return { ok: false, reason: `price is below the minimum of ₹${minPaise / 100}` }
  return { ok: true, paise }
}

/** Turnaround is 1–60 whole days. */
export function isValidTurnaround(days: unknown): boolean {
  return typeof days === 'number' && Number.isInteger(days) && days >= 1 && days <= 60
}

/** Add-on quote amount is a whole number of paise ≥ ₹1. */
export function isValidAddonPaise(paise: unknown): boolean {
  return typeof paise === 'number' && Number.isInteger(paise) && paise >= MIN_ADDON_PAISE
}

// ── The split ─────────────────────────────────────────────────────────────────

/**
 * What the lawyer takes home before TDS — 80% of the price — in paise. This is
 * the "you will receive ₹X" figure shown on the offering. TDS (10% with PAN,
 * 20% without) is withheld later, at payout, which is why it is only named here.
 */
export function lawyerTakeHomeBeforeTdsPaise(pricePaise: number, feeRate: number = DOCUMENT_FEE_RATE): number {
  if (!Number.isFinite(pricePaise) || pricePaise <= 0) return 0
  return Math.round(pricePaise * (1 - feeRate))
}

/** The same figure in rupees. */
export function lawyerTakeHomeBeforeTdsRupees(priceRupees: number, feeRate: number = DOCUMENT_FEE_RATE): number {
  if (!Number.isFinite(priceRupees) || priceRupees <= 0) return 0
  return round2(priceRupees * (1 - feeRate))
}

/** One line the UI can show verbatim under an offering's price. */
export function takeHomeDisclosure(pricePaise: number, feeRate: number = DOCUMENT_FEE_RATE): string {
  const rupees = Math.round(lawyerTakeHomeBeforeTdsPaise(pricePaise, feeRate)) / 100
  const shown = Number.isInteger(rupees) ? String(rupees) : rupees.toFixed(2)
  return `You will receive ₹${shown}. TDS of 10% (20% without PAN) is deducted at payout.`
}

/**
 * What a delivered order contributes to the lawyer's payout GROSS, in rupees —
 * the full price (plus any paid add-ons). buildCombinedPayout then takes the 20% fee
 * and TDS off the batch, exactly as it does for consultation earnings, so the
 * 20% is applied once and in one place, never here.
 */
export function documentOrderPayoutGrossRupees(priceRupees: number, addonsRupees = 0): number {
  const gross = Math.max(0, priceRupees) + Math.max(0, addonsRupees)
  return round2(gross)
}

// ── The charge key ──────────────────────────────────────────────────────────

/**
 * The wallet-ledger idempotency key for an order's own coins charge. One key per
 * order, written to wallet_transactions.gateway_ref (UNIQUE), so a retry of the
 * SAME order can never debit twice, and so a refund can tell whether this order's
 * money was ever actually taken (an order row can exist before its charge lands).
 * Named in one place because both the charge and the "was it paid" check use it.
 */
export function orderChargeKey(orderId: string): string {
  return `order_charge:${orderId}`
}

// ── Price agreement ───────────────────────────────────────────────────────────

/**
 * The lawyer sets the price and may change it at any moment. When the client
 * places an order it sends back the price it displayed; it must still equal the
 * server's current price to the paise, or the order is refused so the client
 * re-reads the (possibly higher) price before paying — never charged a figure
 * they did not see.
 *
 * The expectation is optional only so an older client that does not send it is
 * not hard-broken; such a client loses this protection. The server NEVER takes
 * the client's figure as the price — it only compares it to its own.
 */
export function expectedPriceMatches(actualPaise: number, expectedPaise?: number | null): boolean {
  if (expectedPaise == null) return true
  return Number.isInteger(expectedPaise) && expectedPaise === actualPaise
}

// ── Refunds ───────────────────────────────────────────────────────────────────

export type PayMethod = 'coins' | 'razorpay'
export type RefundChoice = 'coins' | 'razorpay'

export interface RefundPlan {
  /** Where the money goes back. */
  method: PayMethod
  /** The order amount returned, in paise. */
  amountPaise: number
  /** Extra coins added on top, only ever when refunding to coins. */
  bonusPaise: number
}

/**
 * How a refund is paid out.
 *
 * A coins-paid order always refunds to coins. A Razorpay-paid order lets the
 * client choose: coins (instant, with the bonus) or the original card via the
 * Razorpay refund API (no bonus). The bonus rides any coin refund.
 */
/**
 * One slice of a possibly-cumulative refund: how much of the still-unrefunded
 * balance this call pays, whether it is the first refund on the order (the coin
 * bonus is paid once), and what would remain afterward. Never exceeds the amount
 * paid, so repeated partials can total — but never overshoot — the full amount.
 */
export function refundSlice(opts: { paidPaise: number; alreadyRefundedPaise: number; requestedPaise?: number }):
  { amountPaise: number; isFirst: boolean; remainingAfter: number } {
  const paid = Math.max(0, Math.floor(opts.paidPaise))
  const already = Math.max(0, Math.floor(opts.alreadyRefundedPaise))
  const remaining = Math.max(0, paid - already)
  const amountPaise = opts.requestedPaise != null
    ? Math.min(Math.max(0, Math.floor(opts.requestedPaise)), remaining)
    : remaining
  return { amountPaise, isFirst: already === 0, remainingAfter: remaining - amountPaise }
}

export function planRefund(opts: {
  paidPaise: number
  paidWith: PayMethod
  choice: RefundChoice
  coinBonusPaise?: number
}): RefundPlan {
  const amountPaise = Math.max(0, Math.floor(opts.paidPaise))
  const bonus = Math.max(0, Math.floor(opts.coinBonusPaise ?? DEFAULT_REFUND_COIN_BONUS_PAISE))

  // Coins never go back to a card; a coins-paid order can only refund to coins.
  const method: PayMethod = opts.paidWith === 'coins' ? 'coins' : opts.choice

  return {
    method,
    amountPaise,
    bonusPaise: method === 'coins' ? bonus : 0,
  }
}

// ── The receipt ─────────────────────────────────────────────────────────────

/**
 * What the client pays for an order: the lawyer's price, then the platform fee
 * as its own line. The note is shown before they pay, because the fee is kept
 * even when the order is cancelled and the price goes back.
 */
export function orderReceipt(pricePaise: number, platformFeePaise: number) {
  return {
    base_charge_paise: pricePaise,
    platform_fee_paise: platformFeePaise,
    total_charged_paise: pricePaise + platformFeePaise,
    platform_fee_refundable: false,
    platform_fee_note: platformFeePaise > 0
      ? `Platform fee ₹${platformFeePaise / 100} is non-refundable, even if the order is cancelled` : null,
  }
}
