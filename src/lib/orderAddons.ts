/**
 * Card payments for add-ons. A capture can be reported by the app, by the
 * webhook and by the scheduled job, in any order and more than once; all three
 * come through settleAddonCard, and the database applies it once.
 */

import { supabase } from './supabase'
import { logger } from './logger'
import { errorInfo } from './errorInfo'
import { razorpay } from './razorpayClient'
import { orderRpc } from './orderAccess'
import { notifyAdminsOfOrder, notifyOrder } from './orderNotify'

export type AddonSettlement =
  | { status: 'not_addon' } | { status: 'unpaid' } | { status: 'mismatch' }
  /** The quote is paid by this payment. */
  | { status: 'paid'; addon: any }
  /** The quote could no longer be paid; the money is in the client's wallet. */
  | { status: 'returned'; addon: any }

const rupees = (paise: number): string => `₹${(paise / 100).toLocaleString('en-IN')}`

export async function announceAddonPaid(order: { id: string; account_id: string; assigned_lawyer_id: string | null; service_slug: string }, addon: any): Promise<void> {
  await notifyOrder({
    to: order.assigned_lawyer_id, toRole: 'lawyer', orderId: order.id, event: 'addon_paid', occurrence: addon.id,
    screen: 'order_addons', type: 'payment', title: 'Add-on paid', extra: { addonId: addon.id },
    message: `The client paid a ${rupees(addon.amount_paise)} add-on on ${order.service_slug}.`,
  })
}

/**
 * Throws if Razorpay or the database cannot be reached, so the webhook answers
 * 500 and is redelivered rather than losing a payment it acknowledged.
 */
export async function settleAddonCard(gatewayOrderId: string): Promise<AddonSettlement> {
  const rz = await razorpay.orders.fetch(gatewayOrderId) as unknown as
    { status: string; amount: number | string; notes?: Record<string, string> }
  const notes = rz.notes ?? {}
  if (notes.purpose !== 'document_addon' || !notes.addonId || !notes.orderId || !notes.accountId) return { status: 'not_addon' }
  if (rz.status !== 'paid') return { status: 'unpaid' }

  const r = await orderRpc('order_addon_settle_card', {
    p_addon_id: notes.addonId, p_order_id: notes.orderId, p_client_id: notes.accountId,
    p_gateway_order_id: gatewayOrderId, p_paid_paise: Number(rz.amount),
  })
  if (!r.ok) {
    // Real money we cannot place. A person has to look.
    logger.error({ gatewayOrderId, orderId: notes.orderId, code: r.code }, '[orders] a captured add-on payment matches no quote')
    await notifyAdminsOfOrder({
      orderId: notes.orderId, event: 'addon_payment_unmatched', occurrence: gatewayOrderId, type: 'payment', link: '/admin/documents',
      title: 'Add-on payment needs a look',
      message: `Razorpay order ${gatewayOrderId} was paid but matches no add-on quote. Check it and refund it if needed.`,
    })
    return { status: 'mismatch' }
  }

  const { data: order, error } = await supabase.from('service_orders')
    .select('id, account_id, assigned_lawyer_id, service_slug').eq('id', notes.orderId).single()
  if (error) throw error
  if (r.returned) {
    await notifyOrder({
      to: order.account_id, toRole: 'client', orderId: order.id, event: 'addon_payment_returned', occurrence: r.addon.id,
      screen: 'order_addons', type: 'payment', title: 'Add-on payment returned', extra: { addonId: r.addon.id },
      message: `That add-on was no longer open when your payment arrived, so ${rupees(r.addon.returned_paise)} has been added to your LX coins.`,
    })
    return { status: 'returned', addon: r.addon }
  }
  await announceAddonPaid(order, r.addon)
  return { status: 'paid', addon: r.addon }
}

const RECONCILE_WINDOW_MS = 3 * 24 * 60 * 60 * 1000
const RECONCILE_MIN_AGE_MS = 2 * 60 * 1000
const RECONCILE_LIMIT = 100
const RECONCILE_PARALLEL = 5

/** Finishes card payments neither the app nor the webhook reported. Newest
 *  first, so abandoned checkouts cannot crowd out one just paid. */
export async function reconcileAddonPayments(): Promise<{ examined: number; settled: number; failed: number }> {
  const now = Date.now()
  const { data, error } = await supabase.from('order_addon_quotes').select('gateway_order_id')
    .not('gateway_order_id', 'is', null).is('gateway_settled_at', null)
    .gt('gateway_opened_at', new Date(now - RECONCILE_WINDOW_MS).toISOString())
    .lt('gateway_opened_at', new Date(now - RECONCILE_MIN_AGE_MS).toISOString())
    .order('gateway_opened_at', { ascending: false }).limit(RECONCILE_LIMIT)
  if (error) throw error
  const ids = (data ?? []).map(r => r.gateway_order_id as string)
  let settled = 0
  let failed = 0
  for (let i = 0; i < ids.length; i += RECONCILE_PARALLEL) {
    await Promise.all(ids.slice(i, i + RECONCILE_PARALLEL).map(async id => {
      try {
        const s = await settleAddonCard(id)
        if (s.status === 'paid' || s.status === 'returned') settled++
      } catch (err) {
        failed++
        logger.error({ ...errorInfo(err), gatewayOrderId: id }, '[orders] could not reconcile an add-on payment')
      }
    }))
  }
  return { examined: ids.length, settled, failed }
}
