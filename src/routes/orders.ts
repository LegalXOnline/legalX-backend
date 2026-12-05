import { Router, Request, Response } from 'express'
import Razorpay from 'razorpay'
import { supabase } from '../lib/supabase'
import { logger } from '../lib/logger'
import { getAuthUser, isUsableAccount } from '../lib/auth'
import { getDocument } from '../lib/documents'
import { validateBody, documentOrderCreateSchema, razorpayVerifySchema } from '../lib/validation'
import { acceptDeadlineMs } from '../lib/documentOrderFlow'
import { getSettings } from '../lib/settings'
import { isValidPaymentSignature, isTestKey } from '../lib/razorpay'
import { createNotification } from '../lib/notify'
import { notifyAllDevices } from '../lib/push'

/**
 * Document orders — the lawyer-priced fulfilment flow.
 *
 * Paid upfront with purchased coins (debit_wallet_for_order, grant excluded) or
 * Razorpay. The price is always read server-side from the lawyer's offering,
 * never from the client. Payment is idempotent per order. More of the lifecycle
 * (accept, deliver, cancel, refund, rating, Order Room) is added in later steps.
 */

const router = Router()

const razorpay = new Razorpay({
  key_id: process.env.RAZORPAY_KEY_ID!,
  key_secret: process.env.RAZORPAY_KEY_SECRET!,
})
const isTestMode = isTestKey(process.env.RAZORPAY_KEY_ID)

function orderNumber(): string {
  return `LXD-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`
}

/** The order shape returned to clients. */
function publicOrder(o: any) {
  return {
    id: o.id,
    orderNumber: o.order_number,
    serviceSlug: o.service_slug,
    lawyerId: o.assigned_lawyer_id,
    status: o.doc_status,
    pricePaise: o.price_snapshot_paise,
    priceRupees: o.price_snapshot_paise != null ? o.price_snapshot_paise / 100 : null,
    payMethod: o.pay_method,
    acceptDeadline: o.accept_deadline,
    createdAt: o.created_at,
  }
}

/**
 * The chosen lawyer must actually offer this service (enabled + priced) and be
 * verified and usable. Returns the server-side price, or a refusal.
 */
async function resolveOffering(lawyerId: string, slug: string):
  Promise<{ pricePaise: number } | { error: string; status: number }> {
  const { data: offering } = await supabase
    .from('lawyer_document_offerings')
    .select('enabled, price_paise')
    .eq('lawyer_id', lawyerId).eq('service_slug', slug).maybeSingle()
  if (!offering || !offering.enabled || offering.price_paise == null) {
    return { error: 'This lawyer is not offering that service', status: 409 }
  }
  const [{ data: prof }, { data: acct }] = await Promise.all([
    supabase.from('lawyer_profiles').select('verification_status').eq('account_id', lawyerId).maybeSingle(),
    supabase.from('accounts').select('status').eq('id', lawyerId).maybeSingle(),
  ])
  if (!prof || prof.verification_status !== 'verified' || !acct || !isUsableAccount(acct.status)) {
    return { error: 'This lawyer is not available right now', status: 409 }
  }
  return { pricePaise: offering.price_paise }
}

/** Inserts a paid order row. For Razorpay, idempotent on gateway_order_id. */
async function insertPaidOrder(input: {
  clientId: string; lawyerId: string; slug: string; pricePaise: number
  payMethod: 'coins' | 'razorpay'; gatewayOrderId?: string | null; customerNotes?: string | null
  feeRate: number; freeCallMinutes: number; acceptWindowHours: number
}): Promise<{ order: any; created: boolean }> {
  const row = {
    order_number: orderNumber(),
    account_id: input.clientId,
    assigned_lawyer_id: input.lawyerId,
    service_slug: input.slug,
    price_snapshot_paise: input.pricePaise,
    price: input.pricePaise / 100, // legacy NOT NULL column
    pay_method: input.payMethod,
    doc_status: 'new',
    // Money snapshots: a later settings change never moves an existing order.
    accept_deadline: new Date(acceptDeadlineMs(Date.now(), input.acceptWindowHours)).toISOString(),
    platform_fee_rate_snapshot: input.feeRate,
    free_call_minutes_snapshot: input.freeCallMinutes,
    customer_notes: input.customerNotes ?? null,
    gateway_order_id: input.gatewayOrderId ?? null,
    updated_at: new Date().toISOString(),
  }

  if (input.gatewayOrderId) {
    // Settle once: the unique gateway_order_id makes a repeat a no-op.
    const { data, error } = await supabase
      .from('service_orders')
      .upsert(row, { onConflict: 'gateway_order_id', ignoreDuplicates: true })
      .select('*')
    if (error) throw error
    if (data && data.length > 0) return { order: data[0], created: true }
    const { data: existing } = await supabase
      .from('service_orders').select('*').eq('gateway_order_id', input.gatewayOrderId).single()
    return { order: existing, created: false }
  }

  const { data, error } = await supabase.from('service_orders').insert(row).select('*').single()
  if (error) throw error
  return { order: data, created: true }
}

/** Side effects when an order first becomes paid: timeline + notify the lawyer. */
async function onOrderCreated(order: any): Promise<void> {
  await supabase.from('order_status_history').insert({
    order_id: order.id, status: 'new', actor_id: order.account_id, note: 'Order placed and paid',
  })
  await createNotification({
    accountId: order.assigned_lawyer_id,
    title: 'New document order',
    message: `A client has ordered ${order.service_slug}. Accept within 48 hours or it is cancelled and refunded.`,
    type: 'document',
    link: '/lawyer-dashboard/documents',
  })
  void notifyAllDevices(order.assigned_lawyer_id, {
    title: 'New document order',
    body: `${order.service_slug} — accept within 48h`,
  })
}

/**
 * Settles a Razorpay document order: validates the order is paid and was opened
 * as a document order, then creates the paid order row idempotently. Shared by
 * the verify route and the webhook. `expectedAccountId` is set on the verify
 * path so a caller cannot settle someone else's order.
 */
export async function settleRazorpayDocOrder(razorpayOrderId: string, expectedAccountId?: string):
  Promise<{ order: any } | { error: string; status: number }> {
  let rzOrder: { status: string; notes?: Record<string, unknown> }
  try {
    rzOrder = await razorpay.orders.fetch(razorpayOrderId) as unknown as typeof rzOrder
  } catch {
    return { error: 'Payment order not found', status: 404 }
  }

  const notes = (rzOrder.notes ?? {}) as Record<string, string>
  if (notes.purpose !== 'document_order') {
    return { error: 'That payment was not a document order', status: 400 }
  }
  if (rzOrder.status !== 'paid') {
    return { error: 'That payment has not completed', status: 400 }
  }
  if (expectedAccountId && notes.accountId !== expectedAccountId) {
    return { error: 'Order not found', status: 404 }
  }

  const pricePaise = Number(notes.pricePaise)
  if (!Number.isInteger(pricePaise) || pricePaise <= 0) {
    return { error: 'Payment order is missing its price', status: 400 }
  }

  const cfg = await getSettings()
  const { order, created } = await insertPaidOrder({
    clientId: notes.accountId,
    lawyerId: notes.lawyerId,
    slug: notes.serviceSlug,
    pricePaise,
    payMethod: 'razorpay',
    gatewayOrderId: razorpayOrderId,
    customerNotes: notes.customerNotes || null,
    feeRate: cfg.platform_fee_rate,
    freeCallMinutes: cfg.order_call_free_minutes,
    acceptWindowHours: cfg.accept_window_hours,
  })
  if (created) await onOrderCreated(order)
  return { order }
}

// ── POST /api/orders ─────────────────────────────────────────────────────────
// Create a document order. Coins settle inline; Razorpay returns a checkout order.
router.post('/', validateBody(documentOrderCreateSchema), async (req: Request, res: Response) => {
  try {
    const user = await getAuthUser(req)
    if (!user) return res.status(401).json({ error: 'Not authenticated' })
    if (user.role !== 'client') return res.status(403).json({ error: 'Only clients can place orders' })

    const { serviceSlug, lawyerId, payMethod, customerNotes } = req.body as {
      serviceSlug: string; lawyerId: string; payMethod: 'coins' | 'razorpay'; customerNotes?: string
    }
    if (!getDocument(serviceSlug)) return res.status(404).json({ error: 'Unknown service' })

    const off = await resolveOffering(lawyerId, serviceSlug)
    if ('error' in off) return res.status(off.status).json({ error: off.error })
    const pricePaise = off.pricePaise
    const cfg = await getSettings()

    if (payMethod === 'coins') {
      const { order } = await insertPaidOrder({
        clientId: user.id, lawyerId, slug: serviceSlug, pricePaise, payMethod: 'coins', customerNotes,
        feeRate: cfg.platform_fee_rate, freeCallMinutes: cfg.order_call_free_minutes, acceptWindowHours: cfg.accept_window_hours,
      })
      const { error } = await supabase.rpc('debit_wallet_for_order', {
        p_order_id: order.id, p_account_id: user.id, p_amount_paise: pricePaise,
        p_idem_key: `order_charge:${order.id}`,
      })
      if (error) {
        // Nothing was charged — remove the just-created order so it does not sit unpaid.
        await supabase.from('service_orders').delete().eq('id', order.id)
        if ((error.message || '').includes('INSUFFICIENT_FUNDS')) {
          return res.status(402).json({
            error: 'Not enough coins. Top up your wallet or pay with Razorpay.',
            code: 'INSUFFICIENT_FUNDS',
          })
        }
        throw error
      }
      await onOrderCreated(order)
      return res.status(201).json({ paid: true, order: publicOrder(order) })
    }

    // Razorpay: open a checkout order; the service_orders row is created on settle.
    const rzOrder = await razorpay.orders.create({
      amount: pricePaise,
      currency: 'INR',
      receipt: `doc_${lawyerId.slice(0, 6)}_${Date.now()}`,
      notes: {
        purpose: 'document_order',
        accountId: user.id,
        lawyerId,
        serviceSlug,
        pricePaise: String(pricePaise),
        customerNotes: customerNotes ?? '',
      },
    })
    return res.status(201).json({
      paid: false,
      razorpay: {
        orderId: rzOrder.id, amount: rzOrder.amount, currency: rzOrder.currency,
        keyId: process.env.RAZORPAY_KEY_ID, testMode: isTestMode,
      },
    })
  } catch (err) {
    logger.error({ err }, '[orders] create failed')
    return res.status(500).json({ error: 'Could not place the order' })
  }
})

// ── POST /api/orders/razorpay/verify ─────────────────────────────────────────
router.post('/razorpay/verify', validateBody(razorpayVerifySchema), async (req: Request, res: Response) => {
  try {
    const user = await getAuthUser(req)
    if (!user) return res.status(401).json({ error: 'Not authenticated' })

    const { razorpayOrderId, razorpayPaymentId, razorpaySignature } = req.body as {
      razorpayOrderId: string; razorpayPaymentId: string; razorpaySignature: string
    }
    if (!isValidPaymentSignature(razorpayOrderId, razorpayPaymentId, razorpaySignature, process.env.RAZORPAY_KEY_SECRET!)) {
      logger.warn({ razorpayOrderId, callerId: user.id }, '[orders] signature mismatch')
      return res.status(400).json({ error: 'Invalid payment signature' })
    }

    const settled = await settleRazorpayDocOrder(razorpayOrderId, user.id)
    if ('error' in settled) return res.status(settled.status).json({ error: settled.error })
    return res.json({ ok: true, order: publicOrder(settled.order) })
  } catch (err) {
    logger.error({ err }, '[orders] verify failed')
    return res.status(500).json({ error: 'Could not confirm that payment' })
  }
})

export default router
