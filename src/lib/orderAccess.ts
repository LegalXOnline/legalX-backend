/**
 * Who may touch a document order. One place, because every Order Room route
 * hangs off the answer.
 */

import type { Request, Response } from 'express'
import { supabase } from './supabase'
import { getAuthUser, isUsableAccount, type AuthUser } from './auth'
import { orderChargeKey } from './documentOrders'
import type { DocStatus } from './documentOrderFlow'

export type OrderRole = 'client' | 'lawyer' | 'admin'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export const isUuid = (s: unknown): s is string => typeof s === 'string' && UUID.test(s)

export const CLOSED_STATES: DocStatus[] = ['completed', 'cancelled', 'refunded']
export const isRoomClosed = (status: string): boolean => (CLOSED_STATES as string[]).includes(status)

export async function loadOrder(id: string): Promise<any | null> {
  const { data } = await supabase.from('service_orders').select('*').eq('id', id).maybeSingle()
  return data ?? null
}

/**
 * Anyone with standing on the order — the client, the assigned lawyer, or an
 * admin — or a sent error. Being a party to the order beats being an admin, so
 * an admin account that is also the client is treated as the client.
 */
export async function participantOnOrder(req: Request, res: Response, id: string):
  Promise<{ user: AuthUser; order: any; role: OrderRole } | null> {
  const user = await getAuthUser(req)
  if (!user) { res.status(401).json({ error: 'Not authenticated', code: 'NOT_AUTHENTICATED' }); return null }
  const order = await loadOrder(id)
  if (!order) { res.status(404).json({ error: 'Order not found', code: 'ORDER_NOT_FOUND' }); return null }
  const role: OrderRole | null = order.account_id === user.id ? 'client'
    : order.assigned_lawyer_id === user.id ? 'lawyer'
      : user.role === 'admin' ? 'admin' : null
  if (!role) { res.status(403).json({ error: 'Not your order', code: 'NOT_PARTICIPANT' }); return null }
  return { user, order, role }
}

/**
 * The same, for the Order Room: only the roles named, only from an account in
 * good standing, and only once the order is really paid for.
 */
export async function roomAccess(req: Request, res: Response, allowed: OrderRole[]):
  Promise<{ user: AuthUser; order: any; role: OrderRole } | null> {
  const id = String(req.params.id)
  if (!isUuid(id)) { res.status(404).json({ error: 'Order not found', code: 'ORDER_NOT_FOUND' }); return null }
  const user = await getAuthUser(req)
  if (!user) { res.status(401).json({ error: 'Not authenticated', code: 'NOT_AUTHENTICATED' }); return null }
  if (!isUsableAccount(user.status)) {
    res.status(403).json({ error: 'This account is not active.', code: 'ACCOUNT_SUSPENDED' }); return null
  }
  const ctx = await participantOnOrder(req, res, id)
  if (!ctx) return null
  if (!allowed.includes(ctx.role)) {
    res.status(403).json(ctx.role === 'admin'
      ? { error: 'Admins read a disputed chat through the audited reveal in the admin panel', code: 'ADMIN_NOT_ALLOWED' }
      : { error: `Only the ${allowed.filter(r => r !== 'admin').join(' or ')} can do that`, code: 'WRONG_ROLE' })
    return null
  }
  // A coins order's row exists before its charge lands. Until it does there is no
  // order, exactly as GET /api/orders hides it.
  if (ctx.order.doc_status === 'new' && ctx.order.pay_method === 'coins') {
    const { data, error } = await supabase.from('wallet_transactions')
      .select('id').eq('gateway_ref', orderChargeKey(ctx.order.id)).maybeSingle()
    if (error) throw error
    if (!data) { res.status(404).json({ error: 'Order not found', code: 'ORDER_NOT_FOUND' }); return null }
  }
  return ctx
}

// ── Database decisions ───────────────────────────────────────────────────────

/** Every refusal the order functions can answer with, and how it is said. */
const REFUSALS: Record<string, [status: number, error: string]> = {
  NOT_PARTICIPANT: [403, 'Not your order'],
  ORDER_NOT_FOUND: [404, 'Order not found'],
  ACCEPT_WINDOW_PASSED: [409, 'The time to accept this order has passed'],
  OFFER_CLOSED: [409, 'This order is no longer available'],
  OFFER_TAKEN: [409, 'This offer is no longer available — order has been accepted by another lawyer.'],
  OFFER_OVER: [409, 'This offer is no longer available.'],
  ACCEPT_DIRECTLY: [409, 'Your price is within what the client paid, so you can accept this order now'],
  REFUND_CHOSEN: [409, 'This refund has already been arranged'],
  NO_LAWYER_YET: [409, 'No lawyer has taken this order yet. The chat opens once one does.'],
  REFUND_RUNNING: [409, 'A refund on this order is still running. Try again in a few minutes.'],
  REFUND_UNFINISHED: [409, 'A refund on this order was started but not finished. Run the refund again first.'],
  PAYOUT_PAID: [409, 'This payout has already been paid and cannot be held.'],
  PAYOUT_NOT_FOUND: [404, 'Payout not found'],
  PAYOUT_ORDER_HELD: [409, 'An order in this payout is on hold. Release it, or generate the period again to leave it out.'],
  PAYOUT_OUT_OF_DATE: [409, 'Something in this payout has changed since it was generated. Generate the period again, then pay it.'],
  ROOM_CLOSED: [409, 'This order is closed, so its room is read-only'],
  RATE_LIMITED: [429, 'You are sending messages too quickly. Wait a moment and try again.'],
  FILE_NOT_FOUND: [404, 'That file was not found. Upload it again.'],
  FREE_MINUTES_USED: [409, 'The free call minutes for this order have been used'],
  CALL_ENDED: [409, 'That call has ended'],
  CALL_NOT_FOUND: [404, 'Call not found'],
  UNDER_REVIEW: [409, 'An admin is reviewing this order. Wait for their decision.'],
  ORDER_NOT_ACTIVE: [409, 'That is not possible at this stage of the order'],
  ORDER_SETTLED: [409, 'This order has already been settled, so nothing can be added to it'],
  ADDON_NOT_FOUND: [404, 'Add-on not found'],
  ADDON_NOT_PAYABLE: [409, 'This add-on is no longer open'],
  PRICE_CHANGED: [409, 'The add-on amount is different from what you were shown. Review it before paying.'],
  PAYMENT_MISMATCH: [400, 'That payment does not match this add-on'],
  ADDON_LIMIT: [409, 'Both add-on requests on this order have been used'],
  ADDON_ALREADY_DECLINED: [409, 'The client has already declined this work on this order, so it cannot be asked for again'],
  REASON_REQUIRED: [400, 'Say why, in at least 10 characters'],
  REVISION_PENDING: [409, 'Your lawyer has not answered your last revision request yet'],
  REVISION_QUOTED: [409, 'You have already sent a price for this revision'],
  QUOTE_FIRST: [409, 'Send a price first. You can refuse the revision if the client declines it.'],
  REVISION_AGREED: [409, 'You agreed to do this revision, so a corrected document is needed'],
  NO_OPEN_REVISION: [409, 'There is no revision request to answer'],
  REVISION_ORDERED_BY_ADMIN: [409, 'An admin ordered this revision, so a corrected document is needed'],
  REVIEW_NOT_AVAILABLE: [409, 'An admin review is available once the lawyer has answered your revision request'],
  REVIEW_NOT_FOUND: [404, 'Review not found'],
  REVIEW_CLOSED: [409, 'This review has already been decided'],
}

/** How a refusal is worded, for a screen that shows it before anyone taps. */
export const refusalText = (code: string): string => REFUSALS[code]?.[1] ?? 'That is not possible right now'

export type OrderResult = { ok: boolean; code?: string } & Record<string, any>

/** Calls one of the order functions. Throws on a fault; a refusal is a result. */
export async function orderRpc(name: string, args: Record<string, unknown>): Promise<OrderResult> {
  const { data, error } = await supabase.rpc(name, args)
  if (error) throw error
  return data as OrderResult
}

export function refuse(res: Response, result: OrderResult, extra: Record<string, unknown> = {}): Response {
  const [status, error] = REFUSALS[result.code ?? ''] ?? [409, 'That is not possible right now']
  return res.status(status).json({ error, code: result.code, ...extra })
}
