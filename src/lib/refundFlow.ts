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
  | { ok: true; method: PayMethod; amountPaise: number; bonusPaise: number; duplicate?: boolean }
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

export interface RefundDeps {
  /** The configured coin bonus, in paise (paid once, on the first refund). */
  coinBonusPaise: number

  /** Paise credited under this ledger key, or null if there is no such credit. */
  findCoinCredit(key: string): Promise<number | null>
  /** Credits the wallet under `key`. Returns an error message, or null on success. */
  creditCoins(a: { accountId: string; amountPaise: number; key: string; note: string }): Promise<string | null>

  gateway: {
    /** The captured payment behind a gateway order, or null if there is none. */
    resolvePayment(gatewayOrderId: string): Promise<string | null>
    /** Receipts of refunds already made on the payment, or null if the lookup failed. */
    listRefundReceipts(paymentId: string): Promise<string[] | null>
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

  recordAdjustment(a: { orderId: string; lawyerId: string | null; amountPaise: number; reason: string; actorId: string }): Promise<void>
  notifyClient(a: { accountId: string; message: string }): Promise<void>
}

const NOTHING = (method: PayMethod): RefundResult =>
  ({ ok: true, method, amountPaise: 0, bonusPaise: 0, duplicate: true })

export async function runRefund(order: RefundableOrder, opts: RefundOptions, deps: RefundDeps): Promise<RefundResult> {
  const paid = Number(order.price_snapshot_paise ?? 0)
  const already = Number(order.refund_amount_paise ?? 0)
  const slice = refundSlice({ paidPaise: paid, alreadyRefundedPaise: already, requestedPaise: opts.amountPaise })

  // Nothing left to refund: a repeat of a completed refund is a harmless no-op.
  if (slice.amountPaise <= 0) return NOTHING((order.refund_method as PayMethod) ?? 'coins')

  const plan = planRefund({
    paidPaise: slice.amountPaise,
    paidWith: order.pay_method,
    choice: opts.method ?? 'coins',
    // The coin bonus is paid once, on the first refund of the order.
    coinBonusPaise: slice.isFirst ? deps.coinBonusPaise : 0,
  })

  // ── 1. Money, idempotently ──────────────────────────────────────────────────
  if (plan.method === 'coins') {
    const key = refundKey(order.id, already)
    const total = plan.amountPaise + plan.bonusPaise

    const credited = await deps.findCoinCredit(key)
    if (credited === null) {
      const err = await deps.creditCoins({
        accountId: order.account_id, amountPaise: total, key,
        note: `Refund for order ${order.order_number}${plan.bonusPaise ? ` (incl. ₹${plan.bonusPaise / 100} bonus)` : ''}`,
      })
      if (err) {
        // The ledger refuses a duplicate key, and a response can be lost after a
        // commit — so an error is only a failure if the credit is really absent.
        if ((await deps.findCoinCredit(key)) !== total) return { ok: false, error: err }
      }
    } else if (credited !== total) {
      // Someone else already used this slice's key for a different amount: a
      // concurrent refund of this order. Record nothing; the caller can retry.
      return { ok: false, error: 'Another refund for this order is in progress — reload and try again' }
    }
  } else {
    if (!order.gateway_order_id) return { ok: false, error: 'Original payment not found' }
    const paymentId = await deps.gateway.resolvePayment(order.gateway_order_id)
    if (!paymentId) return { ok: false, error: 'Original payment not found' }

    const receipt = refundReceipt(order.id, already)
    const before = await deps.gateway.listRefundReceipts(paymentId)
    // If we cannot tell whether this slice was already refunded, refusing is the
    // only safe answer: guessing wrong pays it twice.
    if (before === null) return { ok: false, error: 'Could not check existing refunds — try again shortly' }

    if (!before.includes(receipt)) {
      const err = await deps.gateway.refund(paymentId, plan.amountPaise, receipt)
      if (err) {
        // A timeout can follow a refund that actually happened. Look again.
        const after = await deps.gateway.listRefundReceipts(paymentId)
        if (after === null || !after.includes(receipt)) return { ok: false, error: err }
      }
    }
  }

  // ── 2. Record, compare-and-swap ─────────────────────────────────────────────
  const won = await deps.claimSlice({
    orderId: order.id,
    expectedAlready: already,
    newTotal: already + plan.amountPaise,
    method: plan.method,
    newBonusTotal: Number(order.refund_bonus_paise ?? 0) + plan.bonusPaise,
    fullyRefunded: slice.remainingAfter <= 0,
  })
  // Someone else recorded this slice first; they did the side effects.
  if (!won) return NOTHING(plan.method)

  // ── 3. Side effects — once, by the caller that recorded ─────────────────────
  // A refund after the earning was already paid into a batch gets an admin-visible
  // correction for the refunded part only; never an automatic clawback.
  if (order.earning_settled && order.earning_paise) {
    await deps.recordAdjustment({
      orderId: order.id, lawyerId: order.assigned_lawyer_id,
      amountPaise: -plan.amountPaise, reason: `Refund after settlement: ${opts.reason}`, actorId: opts.actorId,
    })
  }

  await deps.notifyClient({
    accountId: order.account_id,
    message: plan.method === 'coins'
      ? `₹${(plan.amountPaise + plan.bonusPaise) / 100} in coins has been added for your ${order.service_slug} order.`
      : `₹${plan.amountPaise / 100} has been refunded to your original payment for ${order.service_slug}.`,
  })

  return { ok: true, method: plan.method, amountPaise: plan.amountPaise, bonusPaise: plan.bonusPaise }
}
