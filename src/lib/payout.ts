/**
 * What the platform owes an advocate, and when it may be paid.
 *
 * Pure: no database, no clock, no network, so the money rules can be tested
 * directly rather than inferred from what a route happened to write.
 */

import { billedMinutes } from './consultation'

/** What an advocate is paid for. */
export type EarningType = 'consult' | 'doc'

/** The platform's commission on an earning, in percent, before tax. */
export function platformFeePercentFor(type: EarningType): number {
  return type === 'consult' ? 25 : 20
}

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
 * By the same whole minutes the client is billed for, less any `unpaidMinutes`
 * at the start. A consultation funded by the grant earns nothing, and one partly
 * funded by it earns in proportion to the real money in it.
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

  const paidMinutes = Math.max(0, billedMinutes(seconds) - unpaidMinutes)
  return round2(paidMinutes * feePerMinute * paidShare(split))
}

// ── Building a payout ────────────────────────────────────────────────────────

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

/** Consultation earnings at one commission, in rupees. */
export interface ConsultationEarning {
  earningsRupees: number
  /** As recorded when it was settled, so a later change never moves it. */
  commissionPercent: number
}

/**
 * A delivered document order's contribution to a payout: the full price and the
 * fee rate snapshotted on that order (so a later settings change never moves it).
 */
export interface DocumentOrderEarning {
  priceRupees: number
  feeRate: number
}

/** The recorded percentage, or the rule for that kind of work if it makes no sense. */
const commission = (percent: number, type: EarningType) =>
  (percent >= 0 && percent <= 100 ? percent : platformFeePercentFor(type)) / 100

/**
 * The arithmetic of one payout: consultations and document orders together.
 *
 * Gross is what the advocate earned, not what the client paid — the commission
 * comes off the earnings, each at its own recorded rate, and TDS once off what
 * is left. Consultations at one rate are added up before the commission is
 * rounded, so a hundred short calls do not lose a paisa each.
 *
 * A payout with no bank details on file is held rather than marked payable.
 * Marking it pending would put it in the queue an operator works through,
 * and it would fail at the bank with the money already counted as sent.
 */
export function buildCombinedPayout(input: {
  lawyerId: string
  consultations: ConsultationEarning[]
  documentOrders: DocumentOrderEarning[]
  hasPan: boolean
  hasBankDetails: boolean
  /** When the consultations were already added up: how many there were. */
  consultationCount?: number
}): PayoutRow {
  const byRate = new Map<number, number>()
  for (const c of input.consultations) {
    const rate = commission(c.commissionPercent, 'consult')
    byRate.set(rate, round2((byRate.get(rate) ?? 0) + Math.max(0, c.earningsRupees)))
  }

  let gross = 0
  let platformFee = 0
  const add = (rupees: number, rate: number) => {
    gross = round2(gross + rupees)
    platformFee = round2(platformFee + round2(rupees * rate))
  }
  for (const [rate, rupees] of byRate) add(rupees, rate)
  for (const o of input.documentOrders) add(round2(Math.max(0, o.priceRupees)), commission(o.feeRate * 100, 'doc'))

  const taxable = round2(gross - platformFee)
  const tds = round2(taxable * (input.hasPan ? TDS_RATE_WITH_PAN : TDS_RATE_NO_PAN))

  return {
    lawyerId: input.lawyerId,
    grossAmount: gross,
    platformFee,
    tdsAmount: tds,
    netAmount: round2(taxable - tds),
    transactionCount: (input.consultationCount ?? input.consultations.length) + input.documentOrders.length,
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
