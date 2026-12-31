/**
 * Open offers: an order its lawyer declined or never answered, and what follows.
 * A lawyer priced within what the client paid takes it at once; a dearer one asks
 * the client to pay the difference. Every rule (who may see one, who wins, what the
 * client is credited) is in the database functions; this only tells people.
 */

import { supabase } from './supabase'
import { logger } from './logger'
import { errorInfo } from './errorInfo'
import { chunk } from './batch'
import { getDocument } from './documents'
import { notifyOrder } from './orderNotify'
import { LAWYER_CARD_COLUMNS, lawyerCard } from './lawyerCard'
import { orderBasePaise } from './addonRules'
import { orderRpc, refusalText } from './orderAccess'

const rupees = (paise: number): string => `₹${(paise / 100).toLocaleString('en-IN')}`
const NOTIFY_PARALLEL = 20
const titleOf = (order: { service_slug: string }): string => getDocument(order.service_slug)?.title ?? order.service_slug

/** What leaving gives back, wherever a client is told they may. */
export const refundTerms = (order: { platform_fee_paise?: number | null }): string => {
  const fee = Number(order.platform_fee_paise ?? 0)
  return fee > 0 ? `what you paid, less the ${rupees(fee)} platform fee` : 'everything you paid'
}

/** A moment as people here read it. */
export const whenIst = (iso: string): string => new Date(iso)
  .toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })

/** The order is on offer: the client may wait or cancel, and lawyers may take it. */
export async function announceOffer(order: any, why: { declined: boolean }): Promise<void> {
  const until = whenIst(order.open_offer_expires_at)
  await notifyOrder({
    to: order.account_id, toRole: 'client', orderId: order.id, event: 'order_offered', email: true,
    title: why.declined ? 'Your lawyer declined' : 'Your lawyer did not answer',
    message: `${why.declined && order.decline_reason ? `Reason: ${order.decline_reason}. ` : ''}Your ${order.service_slug} order is open to other lawyers until ${until}. `
      + `If none takes it, we cancel it and refund ${refundTerms(order)}. You can also cancel until one accepts.`,
  })
  if (!why.declined) {
    await notifyOrder({
      to: order.original_lawyer_id, toRole: 'lawyer', orderId: order.id, event: 'order_lapsed', screen: 'open_offers',
      title: 'Order no longer yours', message: `A ${order.service_slug} order was not accepted in time and is now open to other lawyers.`,
    })
  }
  const { data, error } = await supabase.rpc('order_offer_audience', { p_order_id: order.id })
  // They will still find it in their list, so this must not undo anything.
  if (error) { logger.error({ ...errorInfo(error), orderId: order.id }, '[orders] could not tell lawyers about an offer'); return }
  const paid = Number(order.price_snapshot_paise)
  for (const batch of chunk(data as { lawyer_id: string; price_paise: number; online: boolean }[], NOTIFY_PARALLEL)) {
    await Promise.all(batch.map(l => notifyOrder({
      // Offline, a push may go unseen for the whole day the offer lasts.
      to: l.lawyer_id, toRole: 'lawyer', orderId: order.id, event: 'offer_available', screen: 'open_offers', email: !l.online,
      title: 'Order open to accept',
      message: `${titleOf(order)}, ${rupees(paid)}, open until ${until}. `
        + (l.price_paise <= paid ? 'The first lawyer to accept gets it.'
          : `Your price is ${rupees(l.price_paise)}, so you can ask the client to pay ${rupees(l.price_paise - paid)} more.`),
    })))
  }
}

/** Another lawyer took it, at their own price. */
export async function announceOfferTaken(order: any): Promise<void> {
  const credit = Number(order.offer_credit_paise ?? 0)
  await notifyOrder({
    to: order.account_id, toRole: 'client', orderId: order.id, event: 'order_accepted', email: true, title: 'A new lawyer accepted your order',
    message: `Your ${order.service_slug} order is being worked on, at ${rupees(orderBasePaise(order))}.`
      + (credit > 0 ? ` The difference of ${rupees(credit)} has been added to your LX coins.` : ''),
  })
}

const requestPath = (orderId: string, requestId: string): string => `/orders/${orderId}/offers/${requestId}`

/** A dearer lawyer asks for the difference. Each request has its own page to pay on. */
export async function announceExtraRequested(order: any, request: any): Promise<void> {
  const extra = Number(request.amount_paise)
  await notifyOrder({
    to: order.account_id, toRole: 'client', orderId: order.id, event: 'offer_extra_requested', occurrence: request.id, email: true,
    screen: 'offer_request', path: requestPath(order.id, request.id), type: 'payment', extra: { requestId: request.id },
    title: 'A lawyer wants to take your order',
    message: `${rupees(Number(order.price_snapshot_paise) + extra)} lawyer wants to take your order. Pay ${rupees(extra)} extra to assign it to them.`,
  })
}

export async function announceExtraWithdrawn(order: any, requestId: string): Promise<void> {
  await notifyOrder({
    to: order.account_id, toRole: 'client', orderId: order.id, event: 'offer_extra_withdrawn', occurrence: requestId,
    title: 'A lawyer withdrew their offer', message: `Your ${order.service_slug} order is still open to other lawyers.`,
  })
}

/** The client paid the difference, which is also that lawyer's acceptance. */
export async function announceExtraPaid(order: { id: string; account_id: string; service_slug: string }, request: any): Promise<void> {
  await Promise.all([
    notifyOrder({
      to: request.created_by, toRole: 'lawyer', orderId: order.id, event: 'order_assigned', occurrence: request.id,
      title: 'The order is yours', message: `The client paid the extra ${rupees(request.amount_paise)}, so their ${titleOf(order)} order is now yours. You can start work.`,
    }),
    notifyOrder({
      to: order.account_id, toRole: 'client', orderId: order.id, event: 'order_accepted', email: true, title: 'A new lawyer has your order',
      message: `You paid ${rupees(request.amount_paise)} extra and your ${order.service_slug} order has been assigned. Your lawyer can start work now.`,
    }),
  ])
}

/** Cancelled with card money to give back: they choose where, or it goes to the wallet. */
export async function announceRefundChoice(order: any): Promise<void> {
  await notifyOrder({
    to: order.account_id, toRole: 'client', orderId: order.id, event: 'refund_choice', type: 'payment', email: true,
    title: 'Choose where your refund goes',
    message: `No lawyer took your ${order.service_slug} order, so it was cancelled. Choose your LegalX wallet or your bank for the ${rupees(Number(order.price_snapshot_paise))} refund `
      + `by ${whenIst(order.refund_choice_until)}. After that it goes to your wallet.`,
  })
}

export type OfferRequestState = 'open' | 'paid' | 'taken' | 'over'

/** The requests on an order as its client sees them, cheapest first. */
export async function offerRequests(orderId: string) {
  const rows = await orderRpc('order_offer_requests', { p_order_id: orderId }) as unknown as any[]
  if (rows.length === 0) return []
  const { data, error } = await supabase.from('lawyer_profiles').select(LAWYER_CARD_COLUMNS).in('account_id', rows.map(r => r.lawyer_id))
  if (error) throw error
  const profiles = new Map((data as any[]).map(p => [p.account_id, p]))
  return rows.map(r => {
    const state: OfferRequestState = r.refusal === null ? 'open' : r.refusal === 'PAID' ? 'paid' : r.refusal === 'OFFER_TAKEN' ? 'taken' : 'over'
    return {
      id: r.id as string, state, extraPaise: r.extra_paise as number, createdAt: r.created_at as string,
      // Shown as it is, with the button off.
      message: state === 'taken' || state === 'over' ? refusalText(r.refusal) : null,
      returnedPaise: r.returned_paise as number | null,
      lawyer: lawyerCard(r.lawyer_id, profiles.get(r.lawyer_id), r.price_paise, r.turnaround_days ?? null),
    }
  })
}
