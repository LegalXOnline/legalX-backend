/**
 * What the platform owes an advocate, and when it may be paid.
 *
 * Pure: no database, no clock, no network, so the money rules can be tested
 * directly rather than inferred from what a route happened to write.
 */

/** The platform's share of a consultation, before tax. */
export const PLATFORM_FEE_RATE = 0.20

/** Section 194J. Without a PAN on file the higher rate applies. */
export const TDS_RATE_WITH_PAN = 0.10
export const TDS_RATE_NO_PAN = 0.20

/** Payout statuses that mean money is already moving or gone. */
const SETTLED = new Set(['processing', 'paid'])

export type PayoutStatus = 'pending' | 'processing' | 'paid' | 'held' | 'cancelled'

// ── What a consultation earns ────────────────────────────────────────────────

/**
 * How a consultation was funded, split by where the money actually came from.
 *
 * `payment_status` alone cannot answer this. It reads 'credits' whether the
 * client spent the ₹100 promotional grant or ₹500 they topped up themselves,
 * and those are opposite cases: one is pro bono, the other is real money the
 * advocate has earned a share of.
 */
export interface FundingSplit {
  /** Paise taken from the promotional grant. Earns the advocate nothing. */
  fromGrantPaise: number
  /** Paise taken from the client's own topped-up balance. Real money. */
  fromWalletPaise: number
  /** True when the consultation was charged to a card directly, not a balance. */
  directlyPaid: boolean
}

/**
 * The share of a consultation that was paid for with real money, 0–1.
 *
 * A consultation can be funded from both sources at once — settlement spends
 * the grant first and the wallet for the remainder — so this is a fraction
 * rather than a flag.
 */
export function paidShare(split: FundingSplit): number {
  if (split.directlyPaid) return 1

  const total = split.fromGrantPaise + split.fromWalletPaise
  if (!Number.isFinite(total) || total <= 0) return 0

  const wallet = Math.max(0, split.fromWalletPaise)
  return Math.min(1, wallet / total)
}

/**
 * What the advocate earned, in rupees.
 *
 * Two rules, both the platform's: a consultation funded by the grant earns
 * nothing, and the first `unpaidMinutes` of a paid one are the platform's.
 * Anything in between earns in proportion to the real money in it — a call
 * half-funded by the grant earns half.
 *
 * Rounded to paise, not rupees: a proportional split that rounds up to the
 * rupee pays out more than was ever collected.
 */
export function earningsRupees(
  seconds: number,
  feePerMinute: number,
  split: FundingSplit,
  unpaidMinutes: number,
): number {
  if (!Number.isFinite(feePerMinute) || feePerMinute <= 0) return 0
  if (!Number.isFinite(seconds) || seconds <= 0) return 0

  const paidSeconds = seconds - unpaidMinutes * 60
  if (paidSeconds <= 0) return 0

  const full = (paidSeconds / 60) * feePerMinute
  return round2(full * paidShare(split))
}

// ── Building a payout ────────────────────────────────────────────────────────

export interface PayoutInput {
  lawyerId: string
  /** Sum of lawyer_earnings over the period, in rupees. */
  grossRupees: number
  /** How many consultations contributed. */
  consultationCount: number
  hasPan: boolean
  hasBankDetails: boolean
}

export interface PayoutRow {
  lawyerId: string
  grossAmount: number
  platformFee: number
  tdsAmount: number
  netAmount: number
  transactionCount: number
  status: PayoutStatus
  holdReason: string | null
}

/**
 * The arithmetic of one payout.
 *
 * Gross is what the advocate earned, not what the client paid — the platform
 * fee comes off the earnings, and TDS off what is left.
 *
 * A payout with no bank details on file is held rather than marked payable.
 * Marking it pending would put it in the queue an operator works through,
 * and it would fail at the bank with the money already counted as sent.
 */
export function buildPayout(input: PayoutInput): PayoutRow {
  const gross = round2(Math.max(0, input.grossRupees))
  const platformFee = round2(gross * PLATFORM_FEE_RATE)
  const taxable = round2(gross - platformFee)
  const tds = round2(taxable * (input.hasPan ? TDS_RATE_WITH_PAN : TDS_RATE_NO_PAN))

  return {
    lawyerId: input.lawyerId,
    grossAmount: gross,
    platformFee,
    tdsAmount: tds,
    netAmount: round2(taxable - tds),
    transactionCount: input.consultationCount,
    status: input.hasBankDetails ? 'pending' : 'held',
    holdReason: input.hasBankDetails ? null : 'No bank details on file',
  }
}

/**
 * A delivered document order's contribution to a payout: the full price and the
 * fee rate snapshotted on that order (so a later settings change never moves it).
 */
export interface DocumentOrderEarning {
  priceRupees: number
  feeRate: number
}

/**
 * A payout that combines consultation earnings with document-order earnings.
 *
 * Consultations keep their existing 20% platform fee; each document order uses
 * its OWN snapshot fee rate. TDS is applied once, to the whole taxable total.
 *
 * With no document orders this is arithmetically identical to buildPayout — the
 * regression test depends on that, so consultation-only payouts never change.
 */
export function buildCombinedPayout(input: {
  lawyerId: string
  consultationGrossRupees: number
  consultationCount: number
  documentOrders: DocumentOrderEarning[]
  hasPan: boolean
  hasBankDetails: boolean
}): PayoutRow {
  const consGross = round2(Math.max(0, input.consultationGrossRupees))
  const consFee = round2(consGross * PLATFORM_FEE_RATE)

  let docGross = 0
  let docFee = 0
  for (const o of input.documentOrders) {
    const price = round2(Math.max(0, o.priceRupees))
    const rate = Number.isFinite(o.feeRate) && o.feeRate >= 0 && o.feeRate <= 1 ? o.feeRate : PLATFORM_FEE_RATE
    docGross = round2(docGross + price)
    docFee = round2(docFee + round2(price * rate))
  }

  const gross = round2(consGross + docGross)
  const platformFee = round2(consFee + docFee)
  const taxable = round2(gross - platformFee)
  const tds = round2(taxable * (input.hasPan ? TDS_RATE_WITH_PAN : TDS_RATE_NO_PAN))

  return {
    lawyerId: input.lawyerId,
    grossAmount: gross,
    platformFee,
    tdsAmount: tds,
    netAmount: round2(taxable - tds),
    transactionCount: input.consultationCount + input.documentOrders.length,
    status: input.hasBankDetails ? 'pending' : 'held',
    holdReason: input.hasBankDetails ? null : 'No bank details on file',
  }
}

/**
 * Whether a period may be regenerated over an existing payout.
 *
 * Regenerating is how an operator picks up a consultation that settled late,
 * so it has to stay re-runnable. But the existing generator rewrote every row
 * it touched back to `pending`, including ones already paid — which both
 * loses the record of payment and puts the money back in the queue to be sent
 * a second time. Once a payout is processing or paid it is history.
 */
export function canRegenerate(existing: PayoutStatus | null | undefined): boolean {
  if (!existing) return true
  return !SETTLED.has(existing)
}

/** Why a payout was skipped, for the operator who asked for the run. */
export function skipReason(existing: PayoutStatus): string {
  return existing === 'paid'
    ? 'Already paid'
    : 'Payment in progress'
}

// ── Bank details ─────────────────────────────────────────────────────────────

/** 11 characters: four for the bank, a reserved zero, six for the branch. */
const IFSC = /^[A-Z]{4}0[A-Z0-9]{6}$/

/** Indian account numbers run 9–18 digits across banks. */
const ACCOUNT_NUMBER = /^\d{9,18}$/

export interface BankDetailsInput {
  beneficiary: string
  accountNumber: string
  ifsc: string
  bankName: string
}

export function validateBankDetails(input: BankDetailsInput): string[] {
  const errors: string[] = []

  if (input.beneficiary.trim().length < 2) {
    errors.push('Beneficiary name is required.')
  }
  if (!ACCOUNT_NUMBER.test(input.accountNumber)) {
    errors.push('Account number must be 9 to 18 digits.')
  }
  if (!IFSC.test(input.ifsc.toUpperCase())) {
    errors.push('IFSC must be 11 characters, like HDFC0001234.')
  }
  if (input.bankName.trim().length < 2) {
    errors.push('Bank name is required.')
  }

  return errors
}

/**
 * The only form an account number is ever read back in.
 *
 * Stored in full because a payout file needs it, returned masked because a
 * screen does not — and an account number on a screen is an account number in
 * a screenshot, a support ticket and a log.
 */
export function maskAccountNumber(accountNumber: string): string {
  const digits = accountNumber.trim()
  if (digits.length <= 4) return '•'.repeat(digits.length)
  return `${'•'.repeat(digits.length - 4)}${digits.slice(-4)}`
}

/** Rupees carry two decimal places; floating point does not. */
function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100
}
