/**
 * The scheduled sweep that cancels document orders no lawyer accepted in time,
 * and makes sure each one is actually refunded.
 *
 * Written for a scheduler that may retry, overlap itself, or be killed halfway:
 *
 *  - Expiring an order is a single guarded step (`expire`), so when two runs
 *    overlap exactly one cancels a given order, and only that one refunds it.
 *    With the client's consent the first expiry opens the order to other lawyers
 *    instead; the end of that offer is then an expiry like any other.
 *  - A refund that FAILS must not be forgotten. The order is already cancelled
 *    and no longer 'new', so the first pass would never see it again; the second
 *    pass finds cancelled orders that were never refunded and tries again. The
 *    refund itself is idempotent (lib/refundFlow), so retrying — or two runs
 *    retrying at once — cannot pay it twice.
 *  - A failure is alerted to the admins once per order, not every 15 minutes.
 *  - One bad order cannot stop the rest of the sweep.
 *
 * Database-free: orders.ts supplies the real dependencies.
 */

import type { RefundResult, RefundableOrder } from './refundFlow'

export interface SweepOrder extends RefundableOrder {
  doc_status: string
  accept_deadline: string | null
  cancelled_at: string | null
  refunded_at: string | null
  /** Set when the order was cancelled, cleared when all of it was given back. */
  full_refund_due?: boolean
  /** Card money waiting for the client to say wallet or bank, until then. */
  refund_choice_until?: string | null
}

/** Whether the client still has time to say where their card money goes. */
export const awaitsRefundChoice = (order: { refund_choice_until?: string | null }, now: number): boolean =>
  Date.parse(order.refund_choice_until ?? '') > now

/** A just-cancelled order's own refund may still be running; leave it alone. */
export const REFUND_RETRY_GRACE_MS = 10 * 60 * 1000

/** Orders handled per pass per run. The next run picks up any remainder. */
export const SWEEP_BATCH = 200

/**
 * Whether a cancelled order is owed a full refund that never happened.
 *
 * Every way an order gets cancelled (auto, client, admin) is a FULL refund, so
 * a cancelled order still marked `full_refund_due` is unfinished, including one
 * partly refunded before it was cancelled. Orders cancelled before that mark
 * existed are judged by their refund: nothing refunded is unfinished, while ANY
 * refund means a person was handling it, and topping it up could overrule them.
 */
export function needsRefundRetry(
  order: Pick<SweepOrder, 'doc_status' | 'refunded_at' | 'refund_amount_paise' | 'price_snapshot_paise' | 'cancelled_at' | 'full_refund_due' | 'refund_choice_until'>,
  now: number,
): boolean {
  if (awaitsRefundChoice(order, now)) return false
  if (!order.full_refund_due) {
    if (order.doc_status !== 'cancelled') return false
    if (order.refunded_at) return false
    if (Number(order.refund_amount_paise ?? 0) > 0) return false
  }
  if (!(Number(order.price_snapshot_paise ?? 0) > 0)) return false
  // No timestamp means we cannot tell how old it is; do not auto-pay on a guess.
  const cancelledAt = Date.parse(order.cancelled_at ?? '')
  if (!Number.isFinite(cancelledAt)) return false
  return now - cancelledAt >= REFUND_RETRY_GRACE_MS
}

export interface SweepDeps {
  now(): number
  findExpiredNew(nowIso: string, limit: number): Promise<SweepOrder[]>
  /** Atomically cancels an order past its deadline, or puts it on offer. Null if
   *  it is no longer waiting, or no longer past it. */
  expire(orderId: string): Promise<{ order: SweepOrder; offered: boolean } | null>
  findStuckCancelled(cancelledBeforeIso: string, limit: number): Promise<SweepOrder[]>
  refund(order: SweepOrder, reason: string): Promise<RefundResult>
  alreadyAlerted(orderId: string): Promise<boolean>
  alertStuck(order: SweepOrder, error: string): Promise<void>
  onError(orderId: string, err: unknown): void
}

export interface AutoCancelResult {
  /** Orders cancelled by this run. */
  cancelled: number
  /** Orders opened to other lawyers by this run. */
  offered: number
  /** Earlier cancellations whose refund this run completed. */
  refundRetried: number
  /** Refunds that failed this run (they will be retried next run). */
  refundFailed: number
  /** Orders that hit an unexpected error and were skipped. */
  errors: number
}

export async function runAutoCancel(deps: SweepDeps): Promise<AutoCancelResult> {
  const result: AutoCancelResult = { cancelled: 0, offered: 0, refundRetried: 0, refundFailed: 0, errors: 0 }
  const nowMs = deps.now()
  const nowIso = new Date(nowMs).toISOString()

  /** A refund that throws is a failed refund, not a reason to abandon the sweep. */
  async function tryRefund(order: SweepOrder, reason: string): Promise<RefundResult> {
    try {
      return await deps.refund(order, reason)
    } catch (err) {
      deps.onError(order.id, err)
      return { ok: false, error: err instanceof Error ? err.message : 'refund failed unexpectedly' }
    }
  }

  async function failed(order: SweepOrder, error: string): Promise<void> {
    result.refundFailed++
    if (!(await deps.alreadyAlerted(order.id))) await deps.alertStuck(order, error)
  }

  // ── Pass 1: cancel what no lawyer accepted in time ─────────────────────────
  for (const order of await deps.findExpiredNew(nowIso, SWEEP_BATCH)) {
    try {
      const moved = await deps.expire(order.id)
      if (!moved) continue // accepted, cancelled, or taken by an overlapping run
      if (moved.offered) { result.offered++; continue }
      result.cancelled++
      if (awaitsRefundChoice(moved.order, nowMs)) continue // pass 2 refunds it once they choose, or run out of time

      const r = await tryRefund(moved.order, 'No lawyer accepted in time')
      if (!r.ok) await failed(moved.order, r.error)
    } catch (err) {
      result.errors++
      deps.onError(order.id, err)
    }
  }

  // ── Pass 2: finish refunds that never completed ────────────────────────────
  const cutoffIso = new Date(nowMs - REFUND_RETRY_GRACE_MS).toISOString()
  for (const order of await deps.findStuckCancelled(cutoffIso, SWEEP_BATCH)) {
    try {
      if (!needsRefundRetry(order, nowMs)) continue
      const r = await tryRefund(order, 'Completing the refund for a cancelled order')
      if (!r.ok) await failed(order, r.error)
      else if (!r.duplicate) result.refundRetried++
    } catch (err) {
      result.errors++
      deps.onError(order.id, err)
    }
  }

  return result
}
