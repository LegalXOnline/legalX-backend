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
import { announceExtraPaid } from './orderOffers'
import type { RefundableOrder, RefundDeps } from './refundFlow'
import type { RefundChoice } from './documentOrders'

export type AddonSettlement =
  | { status: 'not_addon' } | { status: 'unpaid' } | { status: 'mismatch' }
  /** The quote is paid by this payment. */
  | { status: 'paid'; addon: any }
  /** The quote could no longer be paid; the money is in the client's wallet. */
  | { status: 'returned'; addon: any }

const rupees = (paise: number): string => `₹${(paise / 100).toLocaleString('en-IN')}`

export async function announceAddonPaid(order: { id: string; account_id: string; assigned_lawyer_id: string | null; service_slug: string }, addon: any): Promise<void> {
  if (addon.kind === 'offer') return announceExtraPaid(order, addon)
  await notifyOrder({
    to: order.assigned_lawyer_id, toRole: 'lawyer', orderId: order.id, event: 'addon_paid', occurrence: addon.id,
    screen: addon.kind === 'revision' ? 'order_revision' : 'order_addons', type: 'payment', extra: { addonId: addon.id },
    title: addon.kind === 'revision' ? 'Revision paid for' : 'Add-on accepted and paid',
    message: addon.kind === 'revision'
      ? `The client paid ${rupees(addon.amount_paise)} for a further revision of ${order.service_slug}. You can start on it.`
      : `The client paid a ${rupees(addon.amount_paise)} add-on on ${order.service_slug}.`,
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
      ...(r.addon.kind === 'offer'
        ? { screen: 'order' as const, title: 'Payment returned to your wallet', email: true }
        : { screen: 'order_addons' as const, title: 'Add-on payment returned' }),
      type: 'payment', extra: { addonId: r.addon.id },
      message: `${r.addon.kind === 'offer' ? 'That offer' : 'That add-on'} was no longer open when your payment arrived, so ${rupees(r.addon.returned_paise)} has been added to your LegalX wallet.`,
    })
    return { status: 'returned', addon: r.addon }
  }
  await announceAddonPaid(order, r.addon)
  return { status: 'paid', addon: r.addon }
}

/** Gives back the paid add-ons of an order being refunded in full. Coins, unless
 *  the add-on was paid by card and the card was asked for. Under the refund lock. */
export async function refundPaidAddons(
  order: RefundableOrder, method: RefundChoice | undefined, actorId: string, gateway: RefundDeps['gateway'],
): Promise<{ paise: number; error?: string }> {
  const { data, error } = await supabase.from('order_addon_quotes').select('*')
    .eq('order_id', order.id).eq('status', 'paid').is('refunded_at', null).order('paid_at', { ascending: true })
  if (error) throw error
  let paise = 0
  const notRefunded = { paise, error: 'An add-on could not be refunded yet — try again shortly' }
  for (const a of data ?? []) {
    // Paid by card before its gateway order was kept: there is no card payment to
    // find, so it can only come back as coins.
    let how: RefundChoice = a.pay_method === 'razorpay' && a.gateway_order_id ? a.refund_method ?? method ?? 'coins' : 'coins'
    const pin = async (to: RefundChoice) => {
      const { error: pinErr } = await supabase.from('order_addon_quotes').update({ refund_method: to }).eq('id', a.id).is('refunded_at', null)
      if (pinErr) throw pinErr
    }
    if (how === 'razorpay') {
      const payment = await gateway.resolvePayment(a.gateway_order_id)
      if (!payment) return notRefunded
      const receipt = `ad_${String(a.id).replace(/-/g, '')}`
      const sent = async () => (await gateway.listRefunds(payment))?.some(r => r.receipt === receipt) ?? null
      const already = await sent()
      if (already === null) return notRefunded
      // The card would not take it back, the gateway confirms nothing was sent,
      // and someone has now asked for coins: the only way out of a dead card.
      if (!already && a.refund_method === 'razorpay' && method === 'coins') how = 'coins'
      // Fixed before the money moves, so no retry can send it another way.
      if (how !== a.refund_method) await pin(how)
      // An error can follow a refund that did happen, so look again before believing it.
      if (how === 'razorpay' && !already && await gateway.refund(payment, a.amount_paise, receipt) && !(await sent())) return notRefunded
    }
    const r = await orderRpc('order_addon_refund', { p_addon_id: a.id, p_order_id: order.id, p_method: how, p_actor_id: actorId })
    if (!r.ok) return notRefunded
    if (r.duplicate) continue
    paise += a.amount_paise
    const what = a.kind === 'offer' ? 'the extra you paid' : 'an add-on'
    await notifyOrder({
      to: order.account_id, toRole: 'client', orderId: order.id, event: 'addon_refunded', occurrence: a.id,
      screen: 'order_addons', type: 'payment', title: a.kind === 'offer' ? 'Extra payment refunded' : 'Add-on refunded', extra: { addonId: a.id },
      message: how === 'coins'
        ? `${rupees(a.amount_paise)} has been returned to your LegalX wallet for ${what} on your ${order.service_slug} order.`
        : `${rupees(a.amount_paise)} has been refunded to your original payment for ${what} on ${order.service_slug}.`,
    })
  }
  return { paise }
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
