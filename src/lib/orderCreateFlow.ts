/**
 * Creating and paying for a coins document order — the order of operations that
 * decides whether a slow or retried request can create a second order or charge
 * the client twice.
 *
 * Like lib/refundFlow, every side effect goes through injected deps so the
 * orchestration is tested against in-memory fakes (including simultaneous calls)
 * without a database. orders.ts supplies the real dependencies.
 *
 * The rules this enforces:
 *
 *  1. ONE ORDER PER REQUEST. When the client sends an idempotency key
 *     (clientRequestId), the order row is inserted idempotently on it: a retry —
 *     a lost reply, a slow cold start — returns the SAME order, never a second.
 *     Without a key, a short same-order window is de-duplicated as a fallback.
 *  2. CHARGE ONCE. The wallet debit is idempotent on the order's own charge key
 *     (the wallet ledger's UNIQUE gateway_ref), so re-attempting the charge for
 *     the same order — including on the retry that reconciles a crash between the
 *     insert and the debit — moves money at most once, and never loses it.
 *  3. NO PHANTOM CHARGE ROLLBACK. If a brand-new order cannot be paid (no funds,
 *     or a hard error with no charge landed), the just-created row is removed, so
 *     an unpaid order is not left behind for the sweep to "refund".
 */

import { orderChargeKey } from './documentOrders'

/** The outcome of the wallet debit. */
export type DebitResult = { ok: true } | { insufficient: true } | { error: string }

export interface CreateCoinsDeps {
  /** The short-window same-order de-dup, used ONLY when no idempotency key is given. */
  findRecentDuplicate(): Promise<unknown | null>
  /**
   * Insert the order row. When an idempotency key is in play this is idempotent
   * on it: a repeat returns the existing row with `created: false`. A brand-new
   * row returns `created: true`.
   */
  insert(): Promise<{ order: { id: string }; created: boolean }>
  /**
   * Whether a charge under this key has already landed. Returns null if the
   * lookup FAILED — the caller must then never conclude "not charged" and must
   * never delete the order on that basis (the charge key is derived from the
   * order id, so deleting the row would destroy the only thing preventing a
   * second charge on retry).
   */
  chargeLanded(key: string): Promise<boolean | null>
  /** Debit the wallet under `key`. Idempotent at the ledger (UNIQUE key). */
  debit(orderId: string, key: string): Promise<DebitResult>
  /** Remove an order row that we created and that was never charged (best effort). */
  deleteOrder(orderId: string): Promise<void>
  /** First-paid side effects (timeline + notify the lawyer); run once, by the first charger. */
  onCreated(order: { id: string }): Promise<void>
}

export type CreateCoinsResult =
  | { ok: true; order: { id: string }; deduped: boolean }
  | { ok: false; code: 'INSUFFICIENT_FUNDS' }
  | { ok: false; error: string }

/**
 * @param hasRequestId whether the client supplied an idempotency key (so `insert`
 *        is idempotent and the short-window fallback de-dup is not needed).
 */
export async function createCoinsOrder(deps: CreateCoinsDeps, hasRequestId: boolean): Promise<CreateCoinsResult> {
  // Fallback de-dup only when there is no idempotency key to rely on.
  if (!hasRequestId) {
    const dup = await deps.findRecentDuplicate()
    if (dup) return { ok: true, order: dup as { id: string }, deduped: true }
  }

  const { order, created } = await deps.insert()
  const key = orderChargeKey(order.id)

  // Was this order already charged (a retry after a successful first charge)?
  const chargedBefore = await deps.chargeLanded(key)
  if (chargedBefore === null) {
    // Could not read the charge state. Do NOT guess and do NOT delete — the order
    // may well be paid. A retry (same key) reconciles it once the read works.
    return { ok: false, error: 'Could not confirm the order — please try again shortly' }
  }
  if (chargedBefore) {
    // Already paid: never debit again. Still run the first-paid side effects
    // (idempotent), so a first request that charged but crashed before them does
    // not leave the lawyer un-notified and the timeline without its opening row.
    await deps.onCreated(order)
    return { ok: true, order, deduped: !created }
  }

  const debit = await deps.debit(order.id, key)
  if ('insufficient' in debit || 'error' in debit) {
    // The error may be a transport blip over a debit that actually committed.
    const landed = await deps.chargeLanded(key)
    if (landed === null) {
      // Charge state unknown AFTER an error. Never delete on a guess — that would
      // orphan a possibly-committed charge and let a retry (new id, new key) debit
      // a second time. Keep the order; a retry reconciles it when the read works.
      return { ok: false, error: 'Could not confirm the charge — please try again shortly' }
    }
    if (!landed) {
      // Confirmed no charge. Roll back ONLY a row we just created — never an
      // existing order from an earlier (successful) request.
      if (created) await deps.deleteOrder(order.id)
      return 'insufficient' in debit
        ? { ok: false, code: 'INSUFFICIENT_FUNDS' }
        : { ok: false, error: debit.error }
    }
    // A charge did land despite the error: fall through and settle as paid.
  }

  // We landed this order's first charge, so we run the first-paid side effects.
  await deps.onCreated(order)
  return { ok: true, order, deduped: !created }
}
