import { Router, Request, Response } from 'express'
import Razorpay from 'razorpay'
import multer from 'multer'
import { createClient } from '@supabase/supabase-js'
import { supabase } from '../lib/supabase'
import { logger } from '../lib/logger'
import { getAuthUser, isUsableAccount, type AuthUser } from '../lib/auth'
import { getDocument } from '../lib/documents'
import { validateBody, documentOrderCreateSchema, razorpayVerifySchema, orderRatingSchema, orderReportProblemSchema } from '../lib/validation'
import { acceptDeadlineMs, canTransition, isAllowedDeliverable, canClientCancel, canRequestRevision, canRate, type DocStatus } from '../lib/documentOrderFlow'
import { planRefund } from '../lib/documentOrders'
import { getSettings } from '../lib/settings'
import { isValidPaymentSignature, isTestKey } from '../lib/razorpay'
import { createNotification, notifyAdmins } from '../lib/notify'
import { notifyAllDevices } from '../lib/push'

// Separate storage client (never user-JWT-scoped), as in routes/upload.ts.
const storageClient = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
  auth: { persistSession: false, autoRefreshToken: false },
})
const DELIVERABLE_BUCKET = 'legalx-lawyer-docs'

// 15 MB hard ceiling at the multer layer; the exact cap is config (deliverable_max_mb).
const deliverableUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (['application/pdf', 'image/jpeg', 'image/png'].includes(file.mimetype)) return cb(null, true)
    cb(new Error('Only PDF, JPG and PNG files are accepted'))
  },
})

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

// ── Fulfilment helpers ────────────────────────────────────────────────────────

async function loadOrder(id: string): Promise<any | null> {
  const { data } = await supabase.from('service_orders').select('*').eq('id', id).maybeSingle()
  return data ?? null
}

async function recordStatus(orderId: string, status: DocStatus, actorId: string, note: string): Promise<void> {
  await supabase.from('order_status_history').insert({ order_id: orderId, status, actor_id: actorId, note })
}

/**
 * Moves an order to `to` only if it is currently in one of `from`. The
 * `.in('doc_status', from)` makes it atomic, so two taps or a race cannot
 * double-apply a transition. Returns the updated row, or null if it no longer
 * qualified.
 */
async function advance(orderId: string, from: DocStatus[], to: DocStatus, extra: Record<string, unknown> = {}): Promise<any | null> {
  const { data } = await supabase
    .from('service_orders')
    .update({ doc_status: to, updated_at: new Date().toISOString(), ...extra })
    .eq('id', orderId)
    .in('doc_status', from)
    .select('*')
  return data && data.length > 0 ? data[0] : null
}

/** The lawyer this order is assigned to, else a sent error. */
async function lawyerOnOrder(req: Request, res: Response, id: string): Promise<{ user: AuthUser; order: any } | null> {
  const user = await getAuthUser(req)
  if (!user) { res.status(401).json({ error: 'Not authenticated' }); return null }
  if (user.role !== 'lawyer') { res.status(403).json({ error: 'Only the assigned lawyer can do that' }); return null }
  const order = await loadOrder(id)
  if (!order) { res.status(404).json({ error: 'Order not found' }); return null }
  if (order.assigned_lawyer_id !== user.id) { res.status(403).json({ error: 'Not your order' }); return null }
  return { user, order }
}

/** The Razorpay payment id for an order, for issuing a refund. */
async function capturedPaymentId(razorpayOrderId: string): Promise<string | null> {
  try {
    const resp = await razorpay.orders.fetchPayments(razorpayOrderId) as unknown as { items?: Array<{ id: string; status: string }> }
    const items = resp?.items ?? []
    return (items.find(p => p.status === 'captured') ?? items[0])?.id ?? null
  } catch {
    return null
  }
}

/**
 * Refunds an order, idempotently. Claims the refund atomically (refunded_at set
 * where null) before moving any money, so two requests cannot both pay out; if
 * the money step then fails, the claim is rolled back so a retry can work.
 * Coins-paid → coins (+ bonus); Razorpay-paid → the chosen method; the amount
 * never exceeds what was paid, and admin may pass a smaller partial amount.
 * If the earning was already settled into a payout, an adjustment is recorded
 * (never an auto-clawback).
 */
export async function refundOrder(order: any, opts: {
  actorId: string; reason: string; method?: 'coins' | 'razorpay'; amountPaise?: number
}): Promise<{ ok: true; method: 'coins' | 'razorpay'; amountPaise: number; bonusPaise: number } | { ok: false; error: string }> {
  const paidPaise = Number(order.price_snapshot_paise ?? 0)
  const requested = opts.amountPaise != null
    ? Math.min(Math.max(0, Math.floor(opts.amountPaise)), paidPaise)
    : paidPaise
  if (requested <= 0) return { ok: false, error: 'Nothing to refund' }

  const cfg = await getSettings()
  const plan = planRefund({
    paidPaise: requested,
    paidWith: order.pay_method,
    choice: opts.method ?? 'coins',
    coinBonusPaise: cfg.refund_coin_bonus_paise,
  })

  // Atomic claim — only one caller wins.
  const { data: claimed } = await supabase
    .from('service_orders')
    .update({
      refunded_at: new Date().toISOString(),
      refund_method: plan.method,
      refund_amount_paise: plan.amountPaise,
      refund_bonus_paise: plan.bonusPaise,
      updated_at: new Date().toISOString(),
    })
    .eq('id', order.id)
    .is('refunded_at', null)
    .select('id')
  if (!claimed || claimed.length === 0) {
    // Already refunded — idempotent no-op.
    return { ok: true, method: order.refund_method ?? plan.method, amountPaise: order.refund_amount_paise ?? 0, bonusPaise: order.refund_bonus_paise ?? 0 }
  }

  async function rollback() {
    await supabase.from('service_orders')
      .update({ refunded_at: null, refund_method: null, refund_amount_paise: null, refund_bonus_paise: null })
      .eq('id', order.id)
  }

  if (plan.method === 'coins') {
    const key = `order_refund:${order.id}`
    const { data: existing } = await supabase.from('wallet_transactions').select('id').eq('gateway_ref', key).maybeSingle()
    if (!existing) {
      const total = plan.amountPaise + plan.bonusPaise
      const { error } = await supabase.rpc('credit_wallet', {
        p_account_id: order.account_id, p_amount_paise: total, p_reference: key,
        p_note: `Refund for order ${order.order_number}${plan.bonusPaise ? ` (incl. ₹${plan.bonusPaise / 100} bonus)` : ''}`,
      })
      if (error) { await rollback(); return { ok: false, error: error.message } }
    }
  } else {
    const paymentId = await capturedPaymentId(order.gateway_order_id)
    if (!paymentId) { await rollback(); return { ok: false, error: 'Original payment not found' } }
    try {
      await razorpay.payments.refund(paymentId, { amount: plan.amountPaise })
    } catch (e: any) {
      await rollback()
      return { ok: false, error: e?.message ?? 'Refund failed at the gateway' }
    }
  }

  // Refund after the earning was already paid into a batch: record a correction,
  // never an automatic clawback.
  if (order.earning_settled && order.earning_paise) {
    await supabase.from('order_earning_adjustments').insert({
      order_id: order.id, lawyer_id: order.assigned_lawyer_id,
      amount_paise: -Number(order.earning_paise),
      reason: `Refund after settlement: ${opts.reason}`, created_by: opts.actorId,
    })
  }

  await createNotification({
    accountId: order.account_id, title: 'Refund issued',
    message: plan.method === 'coins'
      ? `₹${(plan.amountPaise + plan.bonusPaise) / 100} in coins has been added for your ${order.service_slug} order.`
      : `₹${plan.amountPaise / 100} has been refunded to your original payment for ${order.service_slug}.`,
    type: 'payment', link: '/orders',
  })
  return { ok: true, method: plan.method, amountPaise: plan.amountPaise, bonusPaise: plan.bonusPaise }
}

/**
 * Cancels + refunds every 'new' order whose 48h acceptance window has lapsed.
 * Called by the scheduled job. Atomic per order via the status guard.
 */
export async function autoCancelExpiredOrders(): Promise<{ cancelled: number }> {
  const nowIso = new Date().toISOString()
  const { data: expired } = await supabase
    .from('service_orders')
    .select('*')
    .eq('doc_status', 'new')
    .lt('accept_deadline', nowIso)
    .limit(200)

  let cancelled = 0
  for (const order of expired ?? []) {
    const moved = await advance(order.id, ['new'], 'cancelled', {
      cancelled_at: nowIso,
    })
    if (!moved) continue // someone accepted or cancelled it in the meantime
    await recordStatus(order.id, 'cancelled', order.assigned_lawyer_id, 'Auto-cancelled: not accepted within the window')
    await refundOrder(moved, { actorId: order.account_id, reason: 'Lawyer did not accept in time' })
    cancelled++
  }
  return { cancelled }
}

// ── Lawyer fulfilment transitions ─────────────────────────────────────────────

router.post('/:id/accept', async (req: Request, res: Response) => {
  try {
    const ctx = await lawyerOnOrder(req, res, String(req.params.id))
    if (!ctx) return
    if (!canTransition(ctx.order.doc_status, 'accepted')) {
      return res.status(409).json({ error: `Cannot accept an order that is ${ctx.order.doc_status}` })
    }
    const updated = await advance(ctx.order.id, ['new'], 'accepted', { accepted_at: new Date().toISOString() })
    if (!updated) return res.status(409).json({ error: 'This order has already moved on' })
    await recordStatus(updated.id, 'accepted', ctx.user.id, 'Lawyer accepted the order')
    await createNotification({ accountId: updated.account_id, title: 'Order accepted', message: `Your ${updated.service_slug} order has been accepted and is being worked on.`, type: 'document', link: '/orders' })
    void notifyAllDevices(updated.account_id, { title: 'Order accepted', body: updated.service_slug })
    return res.json({ order: publicOrder(updated) })
  } catch (err) {
    logger.error({ err }, '[orders] accept failed')
    return res.status(500).json({ error: 'Could not accept the order' })
  }
})

router.post('/:id/start', async (req: Request, res: Response) => {
  try {
    const ctx = await lawyerOnOrder(req, res, String(req.params.id))
    if (!ctx) return
    const updated = await advance(ctx.order.id, ['accepted'], 'in_progress')
    if (!updated) return res.status(409).json({ error: `Cannot start work on an order that is ${ctx.order.doc_status}` })
    await recordStatus(updated.id, 'in_progress', ctx.user.id, 'Lawyer started work')
    return res.json({ order: publicOrder(updated) })
  } catch (err) {
    logger.error({ err }, '[orders] start failed')
    return res.status(500).json({ error: 'Could not start the order' })
  }
})

router.post('/:id/request-input', async (req: Request, res: Response) => {
  try {
    const ctx = await lawyerOnOrder(req, res, String(req.params.id))
    if (!ctx) return
    const updated = await advance(ctx.order.id, ['in_progress'], 'awaiting_client')
    if (!updated) return res.status(409).json({ error: `Cannot request input on an order that is ${ctx.order.doc_status}` })
    await recordStatus(updated.id, 'awaiting_client', ctx.user.id, 'Lawyer requested client input')
    await createNotification({ accountId: updated.account_id, title: 'Your input is needed', message: `Your lawyer needs more information for your ${updated.service_slug} order.`, type: 'document', link: '/orders' })
    void notifyAllDevices(updated.account_id, { title: 'Input needed', body: updated.service_slug })
    return res.json({ order: publicOrder(updated) })
  } catch (err) {
    logger.error({ err }, '[orders] request-input failed')
    return res.status(500).json({ error: 'Could not update the order' })
  }
})

/** Wraps multer so a rejected file returns a clean 400 instead of a 500. */
function uploadDeliverable(req: Request, res: Response, next: () => void) {
  deliverableUpload.single('file')(req as any, res as any, (err: any) => {
    if (err) {
      if (err.code === 'LIMIT_FILE_SIZE') return res.status(400).json({ error: 'File too large (max 15 MB)' })
      return res.status(400).json({ error: err.message || 'Upload failed' })
    }
    next()
  })
}

router.post('/:id/deliver', uploadDeliverable, async (req: Request, res: Response) => {
  try {
    const ctx = await lawyerOnOrder(req, res, String(req.params.id))
    if (!ctx) return
    const order = ctx.order
    if (!['in_progress', 'awaiting_client'].includes(order.doc_status)) {
      return res.status(409).json({ error: `Cannot deliver an order that is ${order.doc_status}` })
    }
    if (!req.file) return res.status(400).json({ error: 'Attach the deliverable file' })

    const cfg = await getSettings()
    const maxBytes = cfg.deliverable_max_mb * 1024 * 1024
    if (!isAllowedDeliverable(req.file.mimetype, req.file.size, maxBytes)) {
      return res.status(400).json({ error: `Deliverable must be PDF, JPG or PNG up to ${cfg.deliverable_max_mb} MB` })
    }

    const ext = req.file.mimetype === 'application/pdf' ? 'pdf' : req.file.mimetype === 'image/png' ? 'png' : 'jpg'
    const storagePath = `orders/${order.id}/deliverable-${Date.now()}.${ext}`
    const { error: upErr } = await storageClient.storage
      .from(DELIVERABLE_BUCKET)
      .upload(storagePath, req.file.buffer, { contentType: req.file.mimetype, upsert: false })
    if (upErr) {
      logger.error({ err: upErr, orderId: order.id }, '[orders] deliverable upload failed')
      return res.status(500).json({ error: 'Upload failed. Please try again.' })
    }

    await supabase.from('order_deliverables').insert({
      order_id: order.id, uploaded_by: ctx.user.id, storage_path: storagePath,
      file_name: req.file.originalname?.slice(0, 255) ?? `deliverable.${ext}`,
      mime_type: req.file.mimetype, size_bytes: req.file.size,
    })

    // Delivering records the lawyer's earning (the price snapshot = the gross;
    // the 20% fee and TDS are applied at payout using the order's snapshot rate).
    const updated = await advance(order.id, ['in_progress', 'awaiting_client'], 'delivered', {
      delivered_at: new Date().toISOString(),
      earning_paise: order.price_snapshot_paise,
    })
    if (!updated) return res.status(409).json({ error: 'This order has already moved on' })

    await recordStatus(updated.id, 'delivered', ctx.user.id, 'Lawyer delivered the document')
    await createNotification({ accountId: updated.account_id, title: 'Your document is ready', message: `Your ${updated.service_slug} has been delivered. Review it, request a revision, or approve.`, type: 'document', link: '/orders' })
    void notifyAllDevices(updated.account_id, { title: 'Document ready', body: updated.service_slug })
    return res.json({ order: publicOrder(updated) })
  } catch (err) {
    logger.error({ err }, '[orders] deliver failed')
    return res.status(500).json({ error: 'Could not deliver the order' })
  }
})

// ── Client actions ────────────────────────────────────────────────────────────

/** The client who owns this order, else a sent error. */
async function clientOnOrder(req: Request, res: Response, id: string): Promise<{ user: AuthUser; order: any } | null> {
  const user = await getAuthUser(req)
  if (!user) { res.status(401).json({ error: 'Not authenticated' }); return null }
  const order = await loadOrder(id)
  if (!order) { res.status(404).json({ error: 'Order not found' }); return null }
  if (order.account_id !== user.id) { res.status(403).json({ error: 'Not your order' }); return null }
  return { user, order }
}

// Cancel for a full refund — only before the lawyer has accepted.
router.post('/:id/cancel', async (req: Request, res: Response) => {
  try {
    const ctx = await clientOnOrder(req, res, String(req.params.id))
    if (!ctx) return
    if (!canClientCancel(ctx.order.doc_status)) {
      return res.status(409).json({ error: 'This order can no longer be cancelled — contact support.' })
    }
    const updated = await advance(ctx.order.id, ['new'], 'cancelled', { cancelled_at: new Date().toISOString() })
    if (!updated) return res.status(409).json({ error: 'This order has already moved on' })
    await recordStatus(updated.id, 'cancelled', ctx.user.id, 'Client cancelled before acceptance')
    const refund = await refundOrder(updated, { actorId: ctx.user.id, reason: 'Client cancelled before acceptance' })
    await createNotification({ accountId: updated.assigned_lawyer_id, title: 'Order cancelled', message: `A ${updated.service_slug} order was cancelled before acceptance.`, type: 'document', link: '/lawyer-dashboard/documents' })
    return res.json({ order: publicOrder(updated), refund })
  } catch (err) {
    logger.error({ err }, '[orders] client cancel failed')
    return res.status(500).json({ error: 'Could not cancel the order' })
  }
})

// Request a revision — from delivered, back to work, capped by config.
router.post('/:id/request-revision', async (req: Request, res: Response) => {
  try {
    const ctx = await clientOnOrder(req, res, String(req.params.id))
    if (!ctx) return
    const cfg = await getSettings()
    if (!canRequestRevision(ctx.order.doc_status, ctx.order.revision_count ?? 0, cfg.max_revisions)) {
      return res.status(409).json({ error: `No revisions left, or the order is ${ctx.order.doc_status}.` })
    }
    const updated = await advance(ctx.order.id, ['delivered'], 'in_progress', {
      revision_count: (ctx.order.revision_count ?? 0) + 1,
    })
    if (!updated) return res.status(409).json({ error: 'This order has already moved on' })
    await recordStatus(updated.id, 'in_progress', ctx.user.id, `Client requested revision #${updated.revision_count}`)
    await createNotification({ accountId: updated.assigned_lawyer_id, title: 'Revision requested', message: `The client asked for a revision on their ${updated.service_slug} order (${updated.revision_count} of ${cfg.max_revisions}).`, type: 'document', link: '/lawyer-dashboard/documents' })
    void notifyAllDevices(updated.assigned_lawyer_id, { title: 'Revision requested', body: updated.service_slug })
    return res.json({ order: publicOrder(updated) })
  } catch (err) {
    logger.error({ err }, '[orders] request-revision failed')
    return res.status(500).json({ error: 'Could not request a revision' })
  }
})

// Approve the delivered document — the order completes.
router.post('/:id/approve', async (req: Request, res: Response) => {
  try {
    const ctx = await clientOnOrder(req, res, String(req.params.id))
    if (!ctx) return
    const updated = await advance(ctx.order.id, ['delivered'], 'completed', { completed_at: new Date().toISOString() })
    if (!updated) return res.status(409).json({ error: `Cannot approve an order that is ${ctx.order.doc_status}` })
    await recordStatus(updated.id, 'completed', ctx.user.id, 'Client approved the document')
    await createNotification({ accountId: updated.assigned_lawyer_id, title: 'Order completed', message: `The client approved their ${updated.service_slug} order.`, type: 'document', link: '/lawyer-dashboard/documents' })
    void notifyAllDevices(updated.assigned_lawyer_id, { title: 'Order completed', body: updated.service_slug })
    return res.json({ order: publicOrder(updated) })
  } catch (err) {
    logger.error({ err }, '[orders] approve failed')
    return res.status(500).json({ error: 'Could not approve the order' })
  }
})

// Rate the order (1–5 + optional comment), once delivered or completed.
router.post('/:id/rate', validateBody(orderRatingSchema), async (req: Request, res: Response) => {
  try {
    const ctx = await clientOnOrder(req, res, String(req.params.id))
    if (!ctx) return
    if (!canRate(ctx.order.doc_status)) {
      return res.status(409).json({ error: 'You can rate once the document is delivered.' })
    }
    const { rating, comment } = req.body as { rating: number; comment?: string }
    const { error } = await supabase.from('service_orders')
      .update({ rating, rating_comment: comment ?? null, rated_at: new Date().toISOString(), updated_at: new Date().toISOString() })
      .eq('id', ctx.order.id)
    if (error) throw error
    return res.json({ ok: true, rating, comment: comment ?? null })
  } catch (err) {
    logger.error({ err }, '[orders] rate failed')
    return res.status(500).json({ error: 'Could not save your rating' })
  }
})

// Report a problem — holds the earning out of payouts and opens a dispute.
router.post('/:id/report-problem', validateBody(orderReportProblemSchema), async (req: Request, res: Response) => {
  try {
    const ctx = await clientOnOrder(req, res, String(req.params.id))
    if (!ctx) return
    const order = ctx.order
    if (['cancelled', 'refunded'].includes(order.doc_status)) {
      return res.status(409).json({ error: 'This order is already closed.' })
    }
    const { reason } = req.body as { reason: string }

    // Hold the earning if it has not yet been paid into a batch.
    if (!order.earning_settled) {
      await supabase.from('service_orders').update({ earning_hold: true, updated_at: new Date().toISOString() }).eq('id', order.id)
    }
    await supabase.from('disputes').insert({
      service_order_id: order.id, client_id: order.account_id, lawyer_id: order.assigned_lawyer_id,
      reason, status: 'open', opened_by: ctx.user.id,
    })
    await notifyAdmins({
      title: 'Problem reported on a document order',
      message: `A client reported a problem with ${order.service_slug} (order ${order.order_number}).`,
      type: 'dispute', link: '/admin/disputes',
    })
    return res.json({ ok: true, held: !order.earning_settled })
  } catch (err) {
    logger.error({ err }, '[orders] report-problem failed')
    return res.status(500).json({ error: 'Could not report the problem' })
  }
})

export default router
