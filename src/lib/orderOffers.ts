/**
 * Open offers: an order its lawyer declined or never answered, which the client
 * agreed another lawyer may take. Every rule (who may see one, who wins, what
 * the client is credited) is in the database functions; this only tells people.
 */

import { supabase } from './supabase'
import { logger } from './logger'
import { errorInfo } from './errorInfo'
import { chunk } from './batch'
import { getDocument } from './documents'
import { notifyOrder } from './orderNotify'

const rupees = (paise: number): string => `₹${(paise / 100).toLocaleString('en-IN')}`
const NOTIFY_PARALLEL = 20

/** The order is on offer: the client may wait or cancel, and lawyers may take it. */
export async function announceOffer(order: any, why: { declined: boolean }): Promise<void> {
  const until = new Date(order.open_offer_expires_at)
    .toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })
  await notifyOrder({
    to: order.account_id, toRole: 'client', orderId: order.id, event: 'order_offered',
    title: why.declined ? 'Your lawyer declined' : 'Your lawyer did not answer',
    message: `${why.declined && order.decline_reason ? `Reason: ${order.decline_reason}. ` : ''}Your ${order.service_slug} order is open to other lawyers until ${until}. `
      + 'You can cancel for a full refund until one accepts.',
  })
  if (!why.declined) {
    await notifyOrder({
      to: order.original_lawyer_id, toRole: 'lawyer', orderId: order.id, event: 'order_lapsed', screen: 'open_offers',
      title: 'Order no longer yours', message: `A ${order.service_slug} order was not accepted in time and is now open to other lawyers.`,
    })
  }
  const { data, error } = await supabase.rpc('order_offer_lawyers', { p_order_id: order.id })
  // They will still find it in their list, so this must not undo anything.
  if (error) { logger.error({ ...errorInfo(error), orderId: order.id }, '[orders] could not tell lawyers about an offer'); return }
  const service = getDocument(order.service_slug)?.title ?? order.service_slug
  for (const batch of chunk(data as string[], NOTIFY_PARALLEL)) {
    await Promise.all(batch.map(to => notifyOrder({
      to, toRole: 'lawyer', orderId: order.id, event: 'offer_available', screen: 'open_offers',
      title: 'Order open to accept', message: `${service}, ${rupees(order.price_snapshot_paise)}, open until ${until}. The first lawyer to accept gets it.`,
    })))
  }
}

/** Another lawyer took it, at their own price. */
export async function announceOfferTaken(order: any): Promise<void> {
  const credit = Number(order.offer_credit_paise ?? 0)
  await notifyOrder({
    to: order.account_id, toRole: 'client', orderId: order.id, event: 'order_accepted', title: 'A new lawyer accepted your order',
    message: `Your ${order.service_slug} order is being worked on, at ${rupees(order.price_snapshot_paise)}.`
      + (credit > 0 ? ` The difference of ${rupees(credit)} has been added to your LX coins.` : ''),
  })
}
