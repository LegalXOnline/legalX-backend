/**
 * Order notifications: one per event, each opening the exact place it is about.
 *
 * Every event has a key. The bell row is unique on (account, key), and the push
 * goes out only when that row is new — so a retried request, an overlapping job
 * or a webhook arriving after the app already confirmed cannot tell anyone the
 * same thing twice.
 */

import { createNotificationOnce, notifyAdmins, type NotificationType } from './notify'
import { notifyAllDevices, type PushPayload } from './push'
import { sendOrderUpdate } from './email'
import { publicAppUrl } from './env'
import { supabase } from './supabase'

/** Where in the app the notification opens. */
export type OrderScreen = 'order' | 'open_offers' | 'order_chat' | 'order_call' | 'order_addons' | 'order_revision' | 'offer_request'

export type OrderEvent =
  | 'order_placed' | 'order_accepted' | 'order_started' | 'order_input_needed' | 'order_delivered'
  | 'order_declined' | 'order_offered' | 'order_lapsed' | 'offer_available'
  | 'offer_extra_requested' | 'offer_extra_withdrawn' | 'refund_choice'
  | 'order_completed' | 'order_cancelled' | 'order_refunded' | 'order_assigned'
  | 'chat_message' | 'call_incoming'
  | 'addon_quoted' | 'addon_paid' | 'addon_declined' | 'addon_withdrawn' | 'addon_payment_returned' | 'addon_refunded'
  | 'revision_requested' | 'revision_replied' | 'review_requested' | 'review_decided'

export interface OrderNotice {
  to: string | null | undefined
  toRole: 'client' | 'lawyer'
  orderId: string
  event: OrderEvent
  /** What makes this occurrence unique within the order, when it can recur. */
  occurrence?: string | number
  screen?: OrderScreen
  title: string
  message: string
  type?: NotificationType
  /** Shorter text for the phone's lock screen; the message otherwise. */
  pushBody?: string
  kind?: PushPayload['kind']
  extra?: Record<string, unknown>
  /** Chat: many messages share one unread bell row, but each still pushes. */
  pushEvenIfSeen?: boolean
  /** Opens this instead of the order, on the website. */
  path?: string
  /** Email it too: the few moments someone should hear of without the app. */
  email?: boolean
}

export function orderLink(role: 'client' | 'lawyer', orderId: string): string {
  return role === 'client' ? `/orders/${orderId}` : `/lawyer-dashboard/documents/${orderId}`
}

/** Best-effort, like every notification: it follows something already done. */
export async function notifyOrder(n: OrderNotice): Promise<void> {
  if (!n.to) return
  // An offer is not yet the lawyer's order, so its page would refuse them.
  const url = n.path ? n.path : n.screen === 'open_offers' ? '/lawyer-dashboard/documents' : orderLink(n.toRole, n.orderId)
  const data = { ...n.extra, orderId: n.orderId, event: n.event, screen: n.screen ?? 'order' }
  const isNew = await createNotificationOnce({
    accountId: n.to, title: n.title, message: n.message, type: n.type ?? 'document', link: url, data,
    dedupeKey: `order:${n.orderId}:${n.event}${n.occurrence != null ? `:${n.occurrence}` : ''}`,
  })
  if (!isNew && !n.pushEvenIfSeen) return
  if (n.email && isNew) void emailOrder(n.to, n, publicAppUrl.replace(/\/+$/, '') + url).catch(() => undefined)
  // persist:false — the bell row is already written, above.
  void notifyAllDevices(n.to, {
    title: n.title, body: n.pushBody ?? n.message, url, data, kind: n.kind, persist: false,
    tag: n.event === 'chat_message' || n.event === 'call_incoming' ? `${n.event}:${n.orderId}` : undefined,
  }).catch(() => undefined)
}

async function emailOrder(accountId: string, n: OrderNotice, link: string): Promise<void> {
  const { data } = await supabase.from('accounts').select('email, first_name').eq('id', accountId).maybeSingle()
  if (data?.email) await sendOrderUpdate({ to: data.email, name: data.first_name ?? '', title: n.title, message: n.message, link })
}

export async function notifyAdminsOfOrder(n: {
  orderId: string; event: string; occurrence?: string | number
  title: string; message: string; type?: NotificationType; link: string
}): Promise<void> {
  await notifyAdmins({
    title: n.title, message: n.message, type: n.type ?? 'dispute', link: n.link,
    data: { orderId: n.orderId, event: n.event },
    dedupeKey: `order:${n.orderId}:${n.event}${n.occurrence != null ? `:${n.occurrence}` : ''}`,
  })
}
