/**
 * The refund orchestration for document orders — the order of operations that
 * decides whether a refund can be paid twice, lost, or half-recorded.
 *
 * Every side effect goes through `RefundDeps`, so the orchestration is tested
 * against in-memory fakes (including simultaneous calls) without a database or
 * a gateway. orders.ts supplies the real dependencies.
 *
 * The rules this enforces:
 *
 *  1. MONEY FIRST, MADE IDEMPOTENT AT THE MONEY LAYER. Coins are credited under
 *     a per-slice key that the wallet ledger enforces as unique; a Razorpay
 *     refund carries a per-slice receipt that is looked up before and after any
 *     failure. A crash, a retry or an overlapping job therefore cannot pay a
 *     slice twice — and cannot lose one either, because the bookkeeping below
 *     is completed by whoever comes next.
 *
 *  2. RECORD WITH COMPARE-AND-SWAP. The order's running refunded total moves from
 *     what the caller saw to the new total only if nobody changed it meanwhile.
 *     Exactly one caller wins, and only the winner does the side effects
 *     (settled-earning adjustment, notification), so overlapping runs cannot
 *     double them.
 *
 *  3. NEVER MORE THAN WAS PAID. refundSlice caps every slice at what remains.
 */

import { planRefund, refundSlice, type PayMethod, type RefundChoice } from './documentOrders'

/** The fields of a service_orders row that a refund reads. */
export interface RefundableOrder {
  id: string
  account_id: string
  order_number: string
  service_slug: string
  pay_method: PayMethod
  gateway_order_id: string | null
  price_snapshot_paise: number | null
  refund_amount_paise: number | null
  refund_bonus_paise: number | null
  refund_method: string | null
  earning_settled: boolean | null
  earning_paise: number | null
  assigned_lawyer_id: string | null
}

export interface RefundOptions {
  actorId: string
  reason: string
  method?: RefundChoice
  amountPaise?: number
}

export type RefundResult =
  /** `addonsPaise`: paid add-ons given back by this call, on top of `amountPaise`. */
  | { ok: true; method: PayMethod; amountPaise: number; bonusPaise: number; addonsPaise?: number; duplicate?: boolean }
  | { ok: false; error: string }

/** The wallet-ledger key that makes one slice's coin credit unique. */
export function refundKey(orderId: string, alreadyRefundedPaise: number): string {
  return `order_refund:${orderId}:${alreadyRefundedPaise}`
}

/**
 * The Razorpay receipt for one slice. Short on purpose — the gateway limits
 * receipts to 40 characters, and a full uuid plus a prefix would not fit.
 */
export function refundReceipt(orderId: string, alreadyRefundedPaise: number): string {
  return `rf_${orderId.replace(/-/g, '').slice(0, 20)}_${alreadyRefundedPaise}`
}

/** What may have changed on the order since the caller read it. */
export type FreshOrder = Pick<RefundableOrder, 'price_snapshot_paise' | 'earning_paise' | 'earning_settled' | 'assigned_lawyer_id'>

export interface RefundDeps {
  /** The configured coin bonus, in paise (paid once, on the first refund). */
  coinBonusPaise: number

  /** Paise credited under this ledger key, or null if there is no such credit. */
  findCoinCredit(key: string): Promise<number | null>
  /** Credits the wallet under `key`. Returns an error message, or null on success. */
  creditCoins(a: { accountId: string; orderId: string; amountPaise: number; /** Of that, the bonus. */ bonusPaise: number; key: string; note: string }): Promise<string | null>

  gateway: {
    /** The captured payment behind a gateway order, or null if there is none. */
    resolvePayment(gatewayOrderId: string): Promise<string | null>
    /**
     * Refunds already made on the payment — each with its receipt AND the amount
     * that was actually sent — or null if the lookup failed. The amount matters:
     * when a slice turns out to be already refunded, we record what the gateway
     * really sent, not what this call planned (a prior attempt may have sent a
     * different amount for the same slice).
     */
    listRefunds(paymentId: string): Promise<Array<{ receipt: string; amountPaise: number }> | null>
    /** Issues the refund. Returns an error message, or null on success. */
    refund(paymentId: string, amountPaise: number, receipt: string): Promise<string | null>
  }

  /**
   * Compare-and-swap on the order's refunded total: succeeds only if it is still
   * `expectedAlready`. Returns false if someone else moved it first.
   */
  claimSlice(a: {
    orderId: string
    expectedAlready: number
    newTotal: number
    method: PayMethod
    newBonusTotal: number
    fullyRefunded: boolean
  }): Promise<boolean>

  /**
   * Records the settled-earning correction. Idempotent per `dedupeFrom` (the
   * refunded total the refund started from), so a retry never doubles it.
   * Returns false if the write failed, so the caller can surface and retry it.
   */
  recordAdjustment(a: { orderId: string; lawyerId: string | null; amountPaise: number; reason: string; actorId: string; dedupeFrom: number }): Promise<boolean>
  /** Alerts admins once that a settled-earning correction could not be recorded. */
  alertAdjustmentFailed(orderId: string, amountPaise: number): Promise<void>

  /**
   * Persist the method this order refunds by, BEFORE any money moves, so a crash
   * or timeout cannot lose which method is in flight and let a retry pay by
   * another one. Sets it only if unset (one method per order). Returns false if
   * the write failed, so the caller refuses to move money without the pin.
   * Also marks the order as having refund money on the move, until the slice is
   * recorded or the gateway confirms nothing was sent. `replace` overrides an
   * earlier pin.
   */
  pinRefundMethod(orderId: string, method: PayMethod, replace?: boolean): Promise<boolean>
  /** The gateway refused, and confirms it sent nothing: no money is on the move. */
  refundNotSent(orderId: string): Promise<void>
  /** Alerts admins that a refund was blocked because a different method is in flight. */
  alertMethodConflict(orderId: string, requested: PayMethod, inFlight: PayMethod): Promise<void>

  /** `refundedTotalPaise` tells one refund on an order from the next. */
  notifyClient(a: { accountId: string; orderId: string; refundedTotalPaise: number; message: string }): Promise<void>

  /**
   * Serialise refund money-movement for one order. acquireRefundLock sets the
   * lock and returns true when it is free (or older than ttlMs — a crash leaves
   * it set, and the money layer here is idempotent, so re-taking a stale lock is
   * safe). It returns false when another caller holds a fresh lock, and throws
   * only on a real backend error. releaseRefundLock frees it.
   */
  acquireRefundLock(orderId: string, ttlMs: number): Promise<boolean>
  releaseRefundLock(orderId: string): Promise<void>

  /**
   * The order's money state, read fresh under the lock. The caller's row may be
   * older than a price change (an open offer taken at a lower price) or a payout.
   * Returns null if the read FAILED — the caller must then abort, never assume
   * "nothing refunded yet" (that would risk a second refund).
   */
  reloadRefundState(orderId: string): Promise<{ refundAmountPaise: number; refundBonusPaise: number; refundMethod: string | null } & FreshOrder | null>

  /**
   * Gives back every paid add-on not yet given back, each by its own idempotent
   * step, and lowers the earning by it. Resumable: a repeat does only what is left.
   */
  refundAddons(order: RefundableOrder, method: RefundChoice | undefined, actorId: string): Promise<{ paise: number; error?: string }>

  /**
   * Stop an unsettled order's earning from being paid out (sets earning_hold).
   * Returns false if it could not (the write failed, or the earning was paid out
   * this moment), so the caller refuses to refund the client meanwhile. Idempotent.
   */
  holdEarning(orderId: string): Promise<boolean>

  /**
   * How much money was ACTUALLY taken for this order, in paise — not what the
   * price snapshot says it should be. A coins order's row is written before its
   * wallet debit lands, so a crash in between leaves an order that was never
   * charged; refunding it on the strength of the snapshot would hand back money
   * (and the coin bonus) that nobody ever paid. Returns the real amount (0 if no
   * charge landed), or null if the lookup FAILED — the caller must then abort,
   * never read a failed lookup as "fully paid" and refund on a guess.
   */
  amountActuallyPaid(order: RefundableOrder): Promise<number | null>
}

/**
 * How long a refund may hold the per-order lock before another caller treats it
 * as stale. A crash leaves the lock set; this bounds the block. It is far longer
 * than a refund takes, so it only ever releases a genuinely dead holder.
 */
export const REFUND_LOCK_TTL_MS = 2 * 60 * 1000

const NOTHING = (method: PayMethod): RefundResult =>
  ({ ok: true, method, amountPaise: 0, bonusPaise: 0, duplicate: true })

/**
 * Refunds an order, all of it or a partial amount. Safe to repeat, to overlap,
 * and to resume after a crash.
 *
 *  0. ONE AT A TIME PER ORDER. A per-order lock serialises money-movement. Two
 *     refunds started at the same instant — a client cancel and an admin refund,
 *     say — would otherwise each move money before either recorded it, and since
 *     different methods use different idempotency keys the compare-and-swap could
 *     not catch that. The lock closes it; a crash releases it after a TTL and the
 *     money layer's own idempotency prevents a double on the retry.
 *  1. MONEY FIRST, IDEMPOTENT AT THE MONEY LAYER (coin ledger key / gateway
 *     receipt) — a crash or retry cannot pay a slice twice, nor lose one.
 *  2. RECORD WITH COMPARE-AND-SWAP, then the side effects once.
 *  3. NEVER MORE THAN WAS PAID.
 */
export async function runRefund(order: RefundableOrder, opts: RefundOptions, deps: RefundDeps): Promise<RefundResult> {
  // Acquire the lock OUTSIDE the try: if it throws we never took it, so there is
  // nothing to release. A false result means another refund holds it — the
  // caller (client cancel, sweep, admin) retries; the sweep's retry is idempotent.
  const locked = await deps.acquireRefundLock(order.id, REFUND_LOCK_TTL_MS)
  if (!locked) return { ok: false, error: 'A refund for this order is already in progress — try again shortly' }
  try {
    const fresh = await deps.reloadRefundState(order.id)
    // A failed read must not be read as "nothing refunded yet" — refunding on
    // that assumption could pay a second time. Abort; the caller retries.
    if (fresh === null) return { ok: false, error: 'Could not read the order to refund it — try again shortly' }
    const { refundAmountPaise, refundBonusPaise, refundMethod, ...current } = fresh
    return await settleRefund({ ...order, ...current }, opts, deps, { refundAmountPaise, refundBonusPaise, refundMethod })
  } finally {
    await deps.releaseRefundLock(order.id)
  }
}

async function settleRefund(
  order: RefundableOrder,
  opts: RefundOptions,
  deps: RefundDeps,
  fresh: { refundAmountPaise: number; refundBonusPaise: number; refundMethod: string | null },
): Promise<RefundResult> {
  // What the order COULD owe (its price) capped by what was ACTUALLY taken. An
  // order row can exist before its coins charge lands (a crash between the two);
  // refunding such an order on the snapshot alone would return money, plus the
  // coin bonus, that was never paid.
  const actuallyPaid = await deps.amountActuallyPaid(order)
  if (actuallyPaid === null) {
    // A failed read must never be taken as "fully paid" — that could refund a
    // charge that never happened. Abort; the caller (cancel, sweep, admin) retries.
    return { ok: false, error: 'Could not confirm the order was paid before refunding — try again shortly' }
  }
  const paid = Math.min(Number(order.price_snapshot_paise ?? 0), Math.max(0, actuallyPaid))
  const startAlready = Number(fresh.refundAmountPaise ?? 0)

  // Nothing was ever taken for this order. Close it (so the sweep stops trying)
  // and pay nothing — no refund, no bonus. Only stamp a fresh, untouched order,
  // so this never overwrites a real refund already recorded.
  if (paid <= 0) {
    if (startAlready === 0 && fresh.refundMethod === null) {
      await deps.claimSlice({
        orderId: order.id, expectedAlready: 0, newTotal: 0,
        method: order.pay_method, newBonusTotal: 0, fullyRefunded: true,
      })
    }
    return NOTHING(order.pay_method)
  }
  let pinned = (fresh.refundMethod === 'coins' || fresh.refundMethod === 'razorpay')
    ? (fresh.refundMethod as RefundChoice) : null

  // A partial request carries the caller's view of the refunded total. If the
  // order moved under them, make them reload rather than stacking another slice
  // on top (that could over-refund). A full refund needs no such view — it is
  // idempotent against whatever has been refunded so far.
  if (opts.amountPaise !== undefined && startAlready !== Number(order.refund_amount_paise ?? 0)) {
    return { ok: false, error: 'This order\'s refunds changed — reload and try again' }
  }

  // Refund up to this total: everything (full), or the caller's amount, capped.
  const targetTotal = opts.amountPaise === undefined
    ? paid
    : Math.min(paid, startAlready + Math.max(0, opts.amountPaise))

  let already = startAlready
  let method: PayMethod = (pinned ?? 'coins') as PayMethod
  let totalPrincipal = 0
  let totalBonus = 0
  let moved = false
  let adjustmentAlerted = false
  let methodPersisted = false

  // A deliberate switch of method on an order that already has a refund in
  // flight — possibly an unconfirmed gateway refund — could pay it a second
  // time. Refuse and alert rather than guess. (A coins-paid order can only ever
  // refund to coins, so there is nothing to switch.) The sweep passes no method
  // and so is never blocked here; it follows whatever is pinned.
  const full = opts.amountPaise === undefined
  if (targetTotal > startAlready && pinned && opts.method && opts.method !== pinned && order.pay_method !== 'coins') {
    // One way out of a card that will not take the money: nothing recorded yet,
    // the gateway confirms it sent nothing, and a person now asks for coins.
    if (opts.method === 'coins' && startAlready === 0 && order.gateway_order_id) {
      const paymentId = await deps.gateway.resolvePayment(order.gateway_order_id)
      const sent = paymentId ? await deps.gateway.listRefunds(paymentId) : null
      if (sent && !sent.some(r => r.receipt === refundReceipt(order.id, 0)) && await deps.pinRefundMethod(order.id, 'coins', true)) pinned = 'coins'
    }
  }
  if (targetTotal > startAlready && pinned && opts.method && opts.method !== pinned && order.pay_method !== 'coins') {
    // The order's own method is fixed, but its add-ons are separate payments and
    // can go back as asked. Otherwise one stuck add-on would block both.
    if (full && (order.earning_settled || await deps.holdEarning(order.id))) await deps.refundAddons(order, opts.method, opts.actorId)
    await deps.alertMethodConflict(order.id, opts.method, pinned)
    return { ok: false, error: 'This order already has a refund in progress by a different method — resolve it from the admin panel.' }
  }

  // Secure the lawyer's earning BEFORE any client money moves. If this order's
  // earning is not yet settled and we cannot hold it, we must not refund the
  // client — otherwise the client is refunded and the lawyer is still paid for
  // the same order. Only when there is actually something to refund; holding is
  // idempotent, so a retry re-holds harmlessly.
  // Also before delivery: if this process dies between paying and recording, the
  // order must not go on to be delivered and paid out as if nothing was refunded.
  if ((full || targetTotal > startAlready) && !order.earning_settled) {
    const held = await deps.holdEarning(order.id)
    if (!held) return { ok: false, error: 'Could not secure the order before refunding — try again shortly' }
  }

  // A full refund returns the paid add-ons too. They go FIRST: if one fails, the
  // order itself still shows nothing refunded, which is what the sweep looks for,
  // so a cancelled order is retried until all of it has been given back.
  let addonsPaise = 0
  if (full) {
    const addons = await deps.refundAddons(order, opts.method, opts.actorId)
    if (addons.error) return { ok: false, error: addons.error }
    addonsPaise = addons.paise
  }

  // One slice per pass, and normally a single pass. A second pass happens only
  // to ADOPT an orphan credit that a crash left behind (money moved, record did
  // not) and then finish the remainder — so a crashed partial is reconciled AND
  // the client still ends fully refunded, never silently short.
  while (already < targetTotal) {
    const slice = refundSlice({ paidPaise: paid, alreadyRefundedPaise: already, requestedPaise: targetTotal - already })
    if (slice.amountPaise <= 0) break
    const plan = planRefund({
      paidPaise: slice.amountPaise,
      paidWith: order.pay_method,
      // Once an order's first refund has chosen a method, later slices follow it.
      choice: pinned ?? opts.method ?? 'coins',
      // The coin bonus is paid once, on the first refund of the order.
      coinBonusPaise: slice.isFirst ? deps.coinBonusPaise : 0,
    })
    method = plan.method
    // Pin the method before this order's first rupee moves, so a crash or a
    // gateway timeout cannot lose which method is in flight and let a retry pay
    // by another. Persist it or refuse — never move money unpinned.
    if (!methodPersisted) {
      const pinnedOk = await deps.pinRefundMethod(order.id, plan.method)
      if (!pinnedOk) return moved ? done() : { ok: false, error: 'Could not start the refund — try again shortly' }
      methodPersisted = true
    }
    let principal = plan.amountPaise
    const bonus = plan.bonusPaise

    if (plan.method === 'coins') {
      const key = refundKey(order.id, already)
      const credited = await deps.findCoinCredit(key)
      if (credited === null) {
        const err = await deps.creditCoins({
          accountId: order.account_id, orderId: order.id, amountPaise: plan.amountPaise + bonus, bonusPaise: bonus, key,
          note: `Refund for order ${order.order_number}${bonus ? ` (incl. ₹${bonus / 100} bonus)` : ''}`,
        })
        if (err) {
          // The ledger refuses a duplicate key, and a reply can be lost after the
          // commit — an error is only real if the credit is genuinely absent.
          const recheck = await deps.findCoinCredit(key)
          if (recheck === null) {
            if (!moved) return { ok: false, error: err }
            break
          }
          principal = recheck - bonus
        }
      } else {
        // A prior attempt already credited this exact slice (a crash between the
        // credit and the record, now retried, or a stale-lock re-take). The money
        // is on the client's wallet — adopt what actually landed and record it,
        // rather than refuse and leave the order wedged.
        principal = credited - bonus
      }
    } else {
      if (!order.gateway_order_id) return moved ? done() : { ok: false, error: 'Original payment not found' }
      const paymentId = await deps.gateway.resolvePayment(order.gateway_order_id)
      if (!paymentId) return moved ? done() : { ok: false, error: 'Original payment not found' }

      const receipt = refundReceipt(order.id, already)
      const before = await deps.gateway.listRefunds(paymentId)
      // If we cannot tell whether this slice was already refunded, refusing is
      // the only safe answer: guessing wrong pays it twice.
      if (before === null) return moved ? done() : { ok: false, error: 'Could not check existing refunds — try again shortly' }

      const existing = before.find(r => r.receipt === receipt)
      if (existing) {
        // Already refunded this slice at the gateway — record what the gateway
        // actually sent, not what this call planned. A prior attempt may have
        // sent a different amount for the same slice (e.g. a partial, now being
        // retried as a full refund); recording the plan would overstate it.
        principal = existing.amountPaise
      } else {
        const err = await deps.gateway.refund(paymentId, plan.amountPaise, receipt)
        if (err) {
          // A timeout can follow a refund that actually happened. Look again; if
          // it did go through, record the amount the gateway shows for it.
          const after = await deps.gateway.listRefunds(paymentId)
          const landed = after?.find(r => r.receipt === receipt)
          if (after && !landed) await deps.refundNotSent(order.id)
          if (!landed) return moved ? done() : { ok: false, error: err }
          principal = landed.amountPaise
        }
      }
    }

    if (principal < 0) principal = 0

    // The settled-earning correction is recorded BEFORE this slice is marked
    // refunded. The money is already idempotent, so if the correction cannot be
    // saved we leave the slice unrecorded and abort: a retry redoes the (no-op)
    // money, the correction and the record together. It never pays the client
    // twice, and the refund is not called done until the correction is saved.
    if (order.earning_settled && order.earning_paise && principal > 0) {
      const adjusted = await deps.recordAdjustment({
        orderId: order.id, lawyerId: order.assigned_lawyer_id,
        amountPaise: -principal, reason: `Refund after settlement: ${opts.reason}`,
        actorId: opts.actorId, dedupeFrom: already,
      })
      if (!adjusted) {
        if (!adjustmentAlerted) { await deps.alertAdjustmentFailed(order.id, principal); adjustmentAlerted = true }
        if (!moved) return { ok: false, error: 'Could not record the refund correction — try again shortly' }
        break
      }
    }

    const newTotal = already + principal
    const won = await deps.claimSlice({
      orderId: order.id,
      expectedAlready: already,
      newTotal,
      method: plan.method,
      newBonusTotal: Number(fresh.refundBonusPaise ?? 0) + totalBonus + bonus,
      fullyRefunded: paid - newTotal <= 0,
    })
    // Someone else recorded this slice (a stale-lock race, caught by the CAS);
    // they will finish it. Keep whatever earlier slices of this call did.
    if (!won) break

    moved = moved || principal > 0 || bonus > 0
    totalPrincipal += principal
    totalBonus += bonus
    already = newTotal
    // An adopted slice that moved the total nowhere cannot make progress — stop
    // rather than loop forever on the same key.
    if (principal <= 0) break
    // Recording that slice ended its hold and its mark. The rest is new money on
    // the move, so both are taken again first.
    if (already < targetTotal) {
      if (!order.earning_settled && !await deps.holdEarning(order.id)) break
      methodPersisted = false
    }
  }

  function done(): RefundResult {
    return { ok: true, method, amountPaise: totalPrincipal, bonusPaise: totalBonus, ...(addonsPaise ? { addonsPaise } : {}) }
  }

  // Nothing moved: a repeat of a completed refund is a harmless no-op. (The
  // earning hold and the settled-earning correction happen above, before and
  // during the money movement respectively, so by here they are already done.)
  if (!moved) return addonsPaise ? done() : NOTHING(method)

  await deps.notifyClient({
    accountId: order.account_id,
    orderId: order.id,
    refundedTotalPaise: already,
    message: method === 'coins'
      ? `₹${(totalPrincipal + totalBonus) / 100} in coins has been added for your ${order.service_slug} order.`
      : `₹${totalPrincipal / 100} has been refunded to your original payment for ${order.service_slug}.`,
  })

  return done()
}
