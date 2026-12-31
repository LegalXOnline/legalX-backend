/**
 * The rules a consultation is governed by: when the clock starts, what the
 * client pays, and what the advocate earns.
 *
 * These lived inline across a 1,300-line route file, which is how the clock
 * came to work on Android and not on the web — the same rule written twice,
 * and only one copy updated. Everything here is pure: no database, no network,
 * no clock of its own. The routes decide what to persist; this decides what is
 * true.
 */

export type ConsultationType = 'chat' | 'voice' | 'video'

/** How a consultation is funded. Decided when it is placed, not at settlement. */
export type Funding = 'credits' | 'paid'

/** The welcome credit every client starts with. Spendable on anything in the app,
 *  before the wallet, but not money: it never becomes cash or purchased coins. */
export const FREE_CREDIT_PAISE = 10_000

/** Minutes at the start of a consultation that earn the advocate nothing. None:
 *  the first five used to. Kept as a number because the database takes it as one
 *  and the apps show it. */
export const LAWYER_UNPAID_MINUTES = 0

/** Seconds into a new minute before that minute is billed. */
export const BILLING_GRACE_SECONDS = 10

/** Added once to a consultation or document order paid for with real money. The
 *  platform's alone: no commission is worked out on it and no advocate shares it. */
export const PLATFORM_FEE_PAISE = 700

// ── Presence and the billing clock ───────────────────────────────────────────

export interface ClockRow {
  type: string
  client_id: string
  lawyer_id: string
  status: string
  started_at: string | null
  lawyer_joined_at: string | null
  client_joined_at: string | null
}

export interface PresenceDecision {
  lawyer_joined_at?: string
  client_joined_at?: string
  started_at?: string
  status?: string
}

/**
 * What to write when someone reaches the room, and whether that starts the clock.
 *
 * "Both are here" means different things per type, and getting it wrong costs
 * money either way. A chat has no media session to wait for, so both sides
 * having opened the room is the whole signal. Voice and video wait for media
 * to connect, because a caller sitting on "Connecting…" must not be billed for
 * an attempt that never joined anyone.
 */
export function decidePresence(
  row: ClockRow,
  userId: string,
  now: string,
  opts: { mediaConnected?: boolean } = {},
): PresenceDecision {
  if (row.status === 'completed' || row.status === 'cancelled') return {}

  const decision: PresenceDecision = {}

  // Media connecting means both sides are in the channel together, so the
  // client's report settles both. The lawyer is the one paid for the time, so
  // theirs counts only once the client has been given credentials for the call:
  // it cannot bill somebody who never opened the room.
  if (opts.mediaConnected && row.client_id === userId) {
    if (!row.lawyer_joined_at) decision.lawyer_joined_at = now
    if (!row.client_joined_at) decision.client_joined_at = now
  } else {
    if (row.lawyer_id === userId && !row.lawyer_joined_at) decision.lawyer_joined_at = now
    if (row.client_id === userId && !row.client_joined_at) decision.client_joined_at = now
  }

  const lawyerIn = Boolean(row.lawyer_joined_at || decision.lawyer_joined_at)
  const clientIn = Boolean(row.client_joined_at || decision.client_joined_at)
  const connected = row.type === 'chat' ? lawyerIn && clientIn : Boolean(opts.mediaConnected)

  if (!row.started_at && connected && lawyerIn && clientIn) {
    decision.started_at = now
    decision.status = 'in_progress'
  }

  return decision
}

// ── Money ────────────────────────────────────────────────────────────────────

/** Whole seconds between two instants, never negative. */
export function durationSeconds(startedAt: string | Date, endedAt: string | Date): number {
  const start = startedAt instanceof Date ? startedAt.getTime() : Date.parse(startedAt)
  const end = endedAt instanceof Date ? endedAt.getTime() : Date.parse(endedAt)
  if (!Number.isFinite(start) || !Number.isFinite(end)) return 0
  return Math.max(0, Math.floor((end - start) / 1000))
}

/**
 * The minutes a consultation is billed for: whole ones, each starting to count
 * ten seconds in, and at least one for any that connected. Billing, earnings,
 * both apps and settle_consultation() in the database all follow this.
 */
export function billedMinutes(seconds: number): number {
  if (!Number.isFinite(seconds) || seconds <= 0) return 0
  return Math.max(1, Math.ceil((seconds - BILLING_GRACE_SECONDS) / 60))
}

/** What the time costs, in rupees, before the platform fee. */
export function clientChargeRupees(seconds: number, feePerMinute: number): number {
  if (!Number.isFinite(feePerMinute) || feePerMinute <= 0) return 0
  return billedMinutes(seconds) * feePerMinute
}

export interface ConsultationCharge {
  /** What the time costs. The advocate's commission is worked out on this alone. */
  baseChargePaise: number
  platformFeePaise: number
  /** The two together. */
  totalChargedPaise: number
  /** The part of it met by welcome credit. */
  grantUsedPaise: number
  /** The part of it that was the client's own money. */
  chargedPaise: number
}

function splitCharge(baseChargePaise: number, platformFeePaise: number, grantUsedPaise: number): ConsultationCharge {
  const totalChargedPaise = baseChargePaise + platformFeePaise
  return { baseChargePaise, platformFeePaise, totalChargedPaise, grantUsedPaise, chargedPaise: totalChargedPaise - grantUsedPaise }
}

/**
 * What a consultation of this length costs. The platform fee is the last step,
 * and only when the client's own money is in it: one wholly on welcome credit
 * has no fee. Both parts stay within what was reserved for them.
 */
export function calculateCharge(input: {
  seconds: number
  feePerMinute: number
  grantPaise: number
  ceilingPaise?: number
  platformFeeHeldPaise?: number
}): ConsultationCharge & { minutes: number } {
  const full = Math.round(clientChargeRupees(input.seconds, input.feePerMinute) * 100)
  const base = Math.min(full, input.ceilingPaise ?? full)
  const grantUsed = Math.min(base, Math.max(0, input.grantPaise))
  const fee = base > grantUsed ? Math.min(PLATFORM_FEE_PAISE, input.platformFeeHeldPaise ?? PLATFORM_FEE_PAISE) : 0
  return { minutes: billedMinutes(input.seconds), ...splitCharge(base, fee, grantUsed) }
}

/**
 * Whether this consultation will earn the advocate anything, known before it
 * starts. Shown on the incoming call so nobody accepts a free one believing
 * otherwise.
 */
export function isPaidForLawyer(funding: Funding): boolean {
  return funding === 'paid'
}

/** How a consultation's payment_status maps onto who is funding it. */
export function fundingOf(paymentStatus: string | null | undefined): Funding {
  return paymentStatus === 'credits' ? 'credits' : 'paid'
}

// ── Running out ──────────────────────────────────────────────────────────────

/** How long before the money runs out that we start saying so. */
export const LOW_BALANCE_SECONDS = 60

/** How many seconds the credit authorised at the start actually buys. */
export function fundedSeconds(heldPaise: number, feePerMinute: number): number {
  if (!Number.isFinite(heldPaise) || heldPaise <= 0) return 0
  if (!Number.isFinite(feePerMinute) || feePerMinute <= 0) return 0
  return Math.floor((heldPaise / (feePerMinute * 100)) * 60)
}

export interface BalanceState {
  /** Seconds of talking left. 0 once the credit is gone. */
  secondsRemaining: number
  /** True inside the final minute, so the room can say "top up to continue". */
  lowBalance: boolean
  /** True once there is nothing left to spend. */
  exhausted: boolean
}

/**
 * What is left of the authorised credit, given how long they have been
 * talking. The ceiling is what was held when the consultation was placed, so
 * this can never promise more than the client agreed to spend.
 */
export function balanceState(
  heldPaise: number,
  feePerMinute: number,
  elapsedSeconds: number,
): BalanceState {
  const funded = fundedSeconds(heldPaise, feePerMinute)
  const secondsRemaining = Math.max(0, funded - Math.max(0, elapsedSeconds))

  return {
    secondsRemaining,
    // Unfunded from the outset is not a warning, it is the exhausted case.
    lowBalance: funded > 0 && secondsRemaining > 0 && secondsRemaining <= LOW_BALANCE_SECONDS,
    exhausted: funded > 0 && secondsRemaining === 0,
  }
}

// ── Enforcing the balance, not just displaying it ────────────────────────────
//
// The Agora token used to be minted for a flat hour regardless of what was
// paid for. Agora enforces its own token's expiry on its own servers — once
// granted, neither side of our API can get that time back — so a flat hour
// meant a consultation could keep running, fully functional, for up to an
// hour past the balance that was supposed to pay for it. Nothing server-side
// or client-side stopped it; `exhausted` was computed and shown to the chat
// UI but never acted on, and the call screen did not compute it at all.
//
// The fix is to make the token itself the enforcement: mint it for no longer
// than the balance can still afford right now, and refuse to mint at all once
// exhausted. That half holds the instant this deploys, for any client, old or
// new, modified or not — a token is never minted for more than the balance
// at hand already bought, so there is nothing for Agora's own servers to
// enforce past that point regardless of what asks for one. Picking up a
// mid-call top-up quickly, and re-validating a very large balance on a short
// cycle rather than its one token's full, generous ceiling, is the app's own
// job — it re-fetches and hot-swaps the credential every 30 seconds once it
// is built to. Until a client updates, it still gets the correctness
// guarantee; it just does not get the fast top-up pickup.

/** Lets an in-progress word finish before Agora's own cutoff lands. */
export const AGORA_GRACE_SECONDS = 30

/**
 * The ceiling on a single token, independent of balance.
 *
 * Matches the system's own absolute cap on a consultation's length (120
 * minutes, validated in POST /consultations/initiate) rather than something
 * tighter, specifically so a device still running an app build from before
 * this change — which fetches this token once and never renews it — behaves
 * exactly as it did before: a long, well-funded call still runs to its full
 * length on an old client. The actual tightening, re-validating on a short
 * cycle regardless of how large the balance is, comes from the app renewing
 * this token every 30 seconds once it is rebuilt to do so — not from
 * shortening the ceiling itself, which would cut an old client's legitimate
 * call short for a balance the client genuinely holds.
 */
export const AGORA_MAX_GRANT_SECONDS = 7200

/**
 * Extra life for a token minted before the clock starts. It is already ticking
 * while the phone rings and media connects, and today's apps never renew it, so
 * without this a slow answer would cut off minutes the client has paid for.
 */
export const AGORA_RING_ALLOWANCE_SECONDS = 90

/** Never mint a token that is already expired, or expires too soon to be
 *  worth the round trip. */
export const AGORA_MIN_GRANT_SECONDS = 30

/**
 * How long a freshly minted Agora token should live, given what the balance
 * can still afford right now.
 *
 * Only meaningful when the balance is not already exhausted — call
 * `canContinueConsultation` first and refuse outright when it says no, rather than
 * padding a token for a consultation that should already have stopped. The
 * grace here covers the gap between "the balance says zero" and "the current
 * sentence finishes," not a renewable allowance: it is spent once, by the one
 * token minted right at the boundary, and after that `canContinueConsultation`
 * refuses — so polling faster cannot accumulate free time.
 */
export function agoraTokenTtlSeconds(balance: BalanceState, clockRunning = true): number {
  const waiting = clockRunning ? 0 : AGORA_RING_ALLOWANCE_SECONDS
  return Math.min(
    AGORA_MAX_GRANT_SECONDS,
    Math.max(AGORA_MIN_GRANT_SECONDS, balance.secondsRemaining + AGORA_GRACE_SECONDS + waiting),
  )
}

/** Whether the consultation may keep running at all — a fresh Agora token
 *  handed out, or another chat message accepted. */
export function canContinueConsultation(balance: BalanceState): boolean {
  return !balance.exhausted
}

// ── What a consultation may spend, and when it is over ───────────────────────

/**
 * How long a consultation stays open after its paid time runs out, so that a
 * top-up already in progress can still save it. No token is issued and no
 * message accepted in it, and none of it is billed unless the client extends.
 */
export const EXHAUSTION_GRACE_SECONDS = 120

/** The same ceiling `initiate` validates a client's requested minutes against —
 *  reused here so an extension can never commit a consultation to more than
 *  initiating one ever could. */
export const MAX_HELD_MINUTES = 120

export interface BudgetRow {
  payment_status?: string | null
  fee_per_minute?: number | string | null
  credits_held_paise?: number | null
  started_at?: string | null
}

/**
 * The most this consultation may cost, in paise: what was reserved for it from
 * the client's coins. Anything else has no money behind it — zero, not
 * unlimited. That includes a card authorisation from before consultations were
 * paid from the wallet alone; it is never captured.
 */
export function spendingCeilingPaise(row: BudgetRow): number {
  return row.payment_status === 'credits' ? Number(row.credits_held_paise ?? 0) : 0
}

export interface ConsultationBudget extends BalanceState {
  /** Whole minutes paid for in total, which is what an extension asks to raise. */
  heldMinutes: number
  /** While exhausted: how long is left to extend before it is closed. */
  graceSecondsRemaining: number
  /** Exhausted, and the grace is over too: close it. */
  graceOver: boolean
}

/** Where a consultation stands against its money, right now. */
export function consultationBudget(row: BudgetRow, now: Date = new Date()): ConsultationBudget {
  const fee = Number(row.fee_per_minute ?? 0)
  const ceiling = spendingCeilingPaise(row)
  const elapsed = row.started_at ? durationSeconds(row.started_at, now) : 0
  const funded = fundedSeconds(ceiling, fee)
  const balance = balanceState(ceiling, fee, elapsed)
  const exhausted = balance.secondsRemaining === 0
  const graceSecondsRemaining = exhausted ? Math.max(0, funded + EXHAUSTION_GRACE_SECONDS - elapsed) : 0

  return {
    ...balance,
    exhausted,
    heldMinutes: Math.floor(funded / 60),
    graceSecondsRemaining,
    graceOver: exhausted && graceSecondsRemaining === 0,
  }
}

export interface ChargeRow extends BudgetRow {
  status: string
  platform_fee_held_paise?: number | null
  credits_charged_paise?: number | null
  credits_from_grant_paise?: number | null
  platform_fee_paise?: number | null
}

/**
 * What a consultation has cost: once settled, what was recorded; while it runs,
 * what ending it now would charge. The same steps as settle_consultation() in
 * the database, so the figure a screen shows is the one the receipt will.
 */
export function consultationCharge(row: ChargeRow, grantPaise: number, now: Date = new Date()): ConsultationCharge {
  if (row.status !== 'pending' && row.status !== 'in_progress') {
    const fee = Number(row.platform_fee_paise ?? 0)
    return splitCharge(Number(row.credits_charged_paise ?? 0) - fee, fee, Number(row.credits_from_grant_paise ?? 0))
  }
  const feePerMinute = Number(row.fee_per_minute ?? 0)
  const ceilingPaise = spendingCeilingPaise(row)
  const elapsed = row.started_at ? durationSeconds(row.started_at, now) : 0
  const { minutes: _minutes, ...charge } = calculateCharge({
    seconds: Math.min(elapsed, fundedSeconds(ceilingPaise, feePerMinute)),
    feePerMinute, grantPaise, ceilingPaise,
    platformFeeHeldPaise: Number(row.platform_fee_held_paise ?? 0),
  })
  return charge
}

/**
 * Whether an advocate may (still) accept this one. A finished consultation
 * must stay finished: accepting it again would reopen it, and it can never be
 * charged a second time.
 */
export function canAcceptConsultation(
  row: { status: string; ended_at?: string | null; started_at?: string | null; created_at?: string },
  now: number = Date.now(),
): boolean {
  if ((row.status !== 'pending' && row.status !== 'in_progress') || row.ended_at) return false
  // A ring this old no longer has money reserved behind it, whether or not the
  // sweep has been round to cancel it yet.
  if (row.started_at || !row.created_at) return true
  return now - Date.parse(row.created_at) <= STALE_PENDING_MINUTES * 60_000
}

// ── Account state ────────────────────────────────────────────────────────────

/**
 * Whether an account may still use the API. [SEC-05]
 *
 * A suspended account kept full access for the life of its token: login and
 * refresh checked status, no route did. Null is allowed — rows predating the
 * column have none, and locking those out is a worse bug than the one fixed.
 */
export function isUsableAccount(status: string | null | undefined): boolean {
  return status == null || status === 'active'
}

// ── Sweeping the ones nobody closed ──────────────────────────────────────────

/**
 * A ring nobody answered. Twenty seconds is the window, so anything still
 * pending after this was never going to connect.
 */
export const STALE_PENDING_MINUTES = 30

/**
 * A call still running after this long was almost certainly abandoned — a
 * killed app, a closed laptop — rather than genuinely in progress. Generous
 * on purpose: cutting a real consultation short is worse than settling a dead
 * one late.
 */
export const STALE_RUNNING_HOURS = 4

export type SweepAction = 'cancel' | 'settle' | null

/**
 * What to do with a consultation nobody closed.
 *
 * `cancel` is a missed call: never started, so free. `settle` bills what was
 * actually used, exactly as ending it normally would. Returning null is the
 * common case and means leave it alone.
 */
export function sweepAction(
  row: { status: string; started_at: string | null; created_at: string },
  now: number = Date.now(),
): SweepAction {
  if (row.status !== 'pending' && row.status !== 'in_progress') return null

  const created = Date.parse(row.created_at)
  if (!Number.isFinite(created)) return null
  const ageMs = now - created

  // Started means two people were in a room together. However it ended, the
  // time used has to be billed rather than written off.
  if (row.started_at) {
    const started = Date.parse(row.started_at)
    if (!Number.isFinite(started)) return null
    return now - started > STALE_RUNNING_HOURS * 3_600_000 ? 'settle' : null
  }

  return ageMs > STALE_PENDING_MINUTES * 60_000 ? 'cancel' : null
}
