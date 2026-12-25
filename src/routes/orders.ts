import { Router, Request, Response } from 'express'
import Razorpay from 'razorpay'
import multer from 'multer'
import { createClient } from '@supabase/supabase-js'
import { supabase } from '../lib/supabase'
import { logger } from '../lib/logger'
import { getAuthUser, isUsableAccount, type AuthUser } from '../lib/auth'
import { getDocument } from '../lib/documents'
import { validateBody, validateParams, uuidParamSchema, documentOrderCreateSchema, razorpayVerifySchema, orderRatingSchema, orderReportProblemSchema, orderCancelSchema, orderRevisionSchema, orderMessageSchema, orderFilingDetailsSchema, orderAddonQuoteSchema, orderAddonPaySchema } from '../lib/validation'
import { expectedPriceMatches, orderChargeKey } from '../lib/documentOrders'
import { createCoinsOrder } from '../lib/orderCreateFlow'
import { maskContent } from '../lib/masking'
import { generateAgoraToken, userIdToUid, releaseUnusedReservations } from './consultations'
import { acceptDeadlineMs, canTransition, isAllowedDeliverable, canClientCancel, canRequestRevision, canRate, type DocStatus } from '../lib/documentOrderFlow'
import { runRefund, type RefundDeps, type RefundOptions, type RefundResult, type RefundableOrder } from '../lib/refundFlow'
import { runAutoCancel, type SweepDeps, type SweepOrder, type AutoCancelResult } from '../lib/orderSweep'
import { getSettings } from '../lib/settings'
import { isValidPaymentSignature, isTestKey } from '../lib/razorpay'
import { createNotification, notifyAdmins } from '../lib/notify'
import { notifyAllDevices } from '../lib/push'
import { errorInfo } from '../lib/errorInfo'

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

/** The balance is there, but a consultation still open is using it. Same error
 *  code as a short balance, so existing apps handle it; only the words differ. */
const RESERVED_FOR_CALL = 'Your coins are reserved for a consultation that is still open. End it, or pay with Razorpay.'
const isReservedForCall = (error: { message?: string }) => (error.message ?? '').includes('reserved for a consultation')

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
  clientRequestId?: string | null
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
    // Set only when the client sent an idempotency key: a retry then returns the
    // SAME order (UNIQUE account_id, client_request_id) rather than a second one.
    ...(input.clientRequestId ? { client_request_id: input.clientRequestId } : {}),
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

  if (input.clientRequestId) {
    // Coins with an idempotency key: insert once per (client, key). A repeat is a
    // no-op that returns the existing order — never a second row or a second charge.
    const { data, error } = await supabase
      .from('service_orders')
      .upsert(row, { onConflict: 'account_id,client_request_id', ignoreDuplicates: true })
      .select('*')
    if (error) throw error
    if (data && data.length > 0) return { order: data[0], created: true }
    const { data: existing } = await supabase
      .from('service_orders').select('*')
      .eq('account_id', input.clientId).eq('client_request_id', input.clientRequestId).single()
    return { order: existing, created: false }
  }

  const { data, error } = await supabase.from('service_orders').insert(row).select('*').single()
  if (error) throw error
  return { order: data, created: true }
}

/**
 * Side effects when an order first becomes paid: timeline + notify the lawyer.
 * Idempotent — guarded on the 'new' timeline row — so a retry or two concurrent
 * same-key requests do not stamp the timeline twice or notify the lawyer twice.
 */
async function onOrderCreated(order: any): Promise<void> {
  const { data: already } = await supabase.from('order_status_history')
    .select('id').eq('order_id', order.id).eq('status', 'new').limit(1).maybeSingle()
  if (already) return
  await supabase.from('order_status_history').insert({
    order_id: order.id, status: 'new', actor_id: order.account_id, note: 'Order placed and paid',
  })
  // Lawyer-side deep link: open the order detail, not just the list.
  await createNotification({
    accountId: order.assigned_lawyer_id,
    title: 'New document order',
    message: `A client has ordered ${order.service_slug}. Accept within 48 hours or it is cancelled and refunded.`,
    type: 'document',
    link: `/lawyer-dashboard/documents/${order.id}`,
    data: { orderId: order.id },
  })
  // persist:false — createNotification above already wrote the bell row with
  // the correct type and data. Without this flag notifyAllDevices would insert
  // a second notification tagged 'info', which is the double-bell bug. [P1-B]
  void notifyAllDevices(order.assigned_lawyer_id, {
    title: 'New document order',
    body: `${order.service_slug} — accept within 48h`,
    url: `/lawyer-dashboard/documents/${order.id}`,
    persist: false,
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

/**
 * Webhook backstop for Razorpay-paid add-ons: if the client's app never calls
 * /pay/verify, the capture webhook still settles the add-on. Idempotent via
 * markAddonPaid's atomic status='quoted' claim.
 */
export async function settleRazorpayAddon(razorpayOrderId: string): Promise<{ ok: boolean }> {
  let rz: { status: string; notes?: Record<string, string> }
  try {
    rz = await razorpay.orders.fetch(razorpayOrderId) as unknown as typeof rz
  } catch {
    return { ok: false }
  }
  const notes = (rz.notes ?? {}) as Record<string, string>
  if (notes.purpose !== 'document_addon' || rz.status !== 'paid' || !notes.addonId || !notes.orderId) {
    return { ok: false }
  }
  await markAddonPaid(notes.addonId, notes.orderId, 'razorpay')
  return { ok: true }
}

// ── POST /api/orders ─────────────────────────────────────────────────────────
// Create a document order. Coins settle inline; Razorpay returns a checkout order.
router.post('/', validateBody(documentOrderCreateSchema), async (req: Request, res: Response) => {
  try {
    const user = await getAuthUser(req)
    if (!user) return res.status(401).json({ error: 'Not authenticated' })
    if (user.role !== 'client') return res.status(403).json({ error: 'Only clients can place orders' })

    const { serviceSlug, lawyerId, payMethod, customerNotes, expectedPricePaise, clientRequestId } = req.body as {
      serviceSlug: string; lawyerId: string; payMethod: 'coins' | 'razorpay'; customerNotes?: string
      expectedPricePaise?: number; clientRequestId?: string
    }
    if (!getDocument(serviceSlug)) return res.status(404).json({ error: 'Unknown service' })

    const off = await resolveOffering(lawyerId, serviceSlug)
    if ('error' in off) return res.status(off.status).json({ error: off.error })
    const pricePaise = off.pricePaise

    // The lawyer may have changed the price after the client loaded the page. If
    // the client sent the price it saw and it no longer matches, refuse so they
    // re-read the current price before paying — never charge a figure unseen.
    if (!expectedPriceMatches(pricePaise, expectedPricePaise)) {
      return res.status(409).json({
        error: 'This lawyer\'s price has changed. Please review the new price before paying.',
        code: 'PRICE_CHANGED', pricePaise, priceRupees: pricePaise / 100,
      })
    }

    const cfg = await getSettings()

    if (payMethod === 'coins') {
      // A call that ran out but was never hung up still has its money reserved.
      await releaseUnusedReservations(user.id)
      let reservedForCall = false
      const result = await createCoinsOrder({
        // The short-window fallback de-dup is only for a client that sent no key.
        findRecentDuplicate: async () => {
          if (clientRequestId) return null
          const since = new Date(Date.now() - 60_000).toISOString()
          const { data } = await supabase.from('service_orders').select('*')
            .eq('account_id', user.id).eq('assigned_lawyer_id', lawyerId).eq('service_slug', serviceSlug)
            .eq('doc_status', 'new').eq('pay_method', 'coins').gte('created_at', since)
            .order('created_at', { ascending: false }).limit(1).maybeSingle()
          return data ?? null
        },
        insert: () => insertPaidOrder({
          clientId: user.id, lawyerId, slug: serviceSlug, pricePaise, payMethod: 'coins', customerNotes, clientRequestId,
          feeRate: cfg.platform_fee_rate, freeCallMinutes: cfg.order_call_free_minutes, acceptWindowHours: cfg.accept_window_hours,
        }),
        chargeLanded: async (key) => {
          const { data, error } = await supabase.from('wallet_transactions').select('id').eq('gateway_ref', key).maybeSingle()
          if (error) return null   // unknown — the flow must not delete the order on a guess
          return Boolean(data)
        },
        debit: async (orderId, key) => {
          const { error } = await supabase.rpc('debit_wallet_for_order', {
            p_order_id: orderId, p_account_id: user.id, p_amount_paise: pricePaise, p_idem_key: key,
          })
          if (!error) return { ok: true }
          if ((error.message || '').includes('INSUFFICIENT_FUNDS')) {
            reservedForCall = isReservedForCall(error)
            return { insufficient: true }
          }
          // Log code + message only — never the full error (its details/hint can
          // echo the failing row). INSUFFICIENT_FUNDS is expected and not logged.
          logger.error({ err: errorInfo(error) }, '[orders] wallet debit failed')
          return { error: error.message || 'Wallet debit failed' }
        },
        deleteOrder: async (orderId) => { await supabase.from('service_orders').delete().eq('id', orderId) },
        onCreated: (order) => onOrderCreated(order),
      }, Boolean(clientRequestId))

      if (!result.ok) {
        if ('code' in result) {
          return res.status(402).json({ error: reservedForCall ? RESERVED_FOR_CALL : 'Not enough coins. Top up your wallet or pay with Razorpay.', code: 'INSUFFICIENT_FUNDS' })
        }
        logger.error({ err: errorInfo(result.error) }, '[orders] coins order failed')
        return res.status(500).json({ error: 'Could not place the order' })
      }
      return res.status(result.deduped ? 200 : 201).json({
        paid: true, order: publicOrder(result.order), ...(result.deduped ? { deduped: true } : {}),
      })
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
    logger.error({ err: errorInfo(err) }, '[orders] create failed')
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
    // The card create path: settleRazorpayDocOrder → insertPaidOrder throws raw
    // Postgrest/Razorpay errors whose details can echo the row. Log code+message.
    logger.error({ err: errorInfo(err) }, '[orders] verify failed')
    return res.status(500).json({ error: 'Could not confirm that payment' })
  }
})

// ── Fulfilment helpers ────────────────────────────────────────────────────────

async function loadOrder(id: string): Promise<any | null> {
  const { data } = await supabase.from('service_orders').select('*').eq('id', id).maybeSingle()
  return data ?? null
}

async function recordStatus(orderId: string, status: DocStatus, actorId: string | null, note: string): Promise<void> {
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
 * The real dependencies for lib/refundFlow — Supabase for the wallet and the
 * order row, Razorpay for card refunds. The orchestration itself (money first,
 * made idempotent; record with compare-and-swap; side effects once) lives in
 * refundFlow and is tested there against fakes.
 */
function realRefundDeps(coinBonusPaise: number): RefundDeps {
  return {
    coinBonusPaise,

    async findCoinCredit(key) {
      const { data } = await supabase.from('wallet_transactions').select('amount').eq('gateway_ref', key).maybeSingle()
      return data ? Math.round(Number(data.amount) * 100) : null
    },

    async creditCoins({ accountId, amountPaise, key, note }) {
      const { error } = await supabase.rpc('credit_wallet', {
        p_account_id: accountId, p_amount_paise: amountPaise, p_reference: key, p_note: note,
      })
      return error ? error.message : null
    },

    gateway: {
      resolvePayment: capturedPaymentId,
      async listRefunds(paymentId) {
        try {
          const resp = await razorpay.payments.fetchMultipleRefund(paymentId, { count: 100 })
          // Razorpay amounts are already in paise.
          return (resp.items ?? []).map(r => ({ receipt: String(r.receipt ?? ''), amountPaise: Number(r.amount ?? 0) }))
        } catch {
          return null
        }
      },
      async refund(paymentId, amountPaise, receipt) {
        try {
          await razorpay.payments.refund(paymentId, { amount: amountPaise, receipt })
          return null
        } catch (e: any) {
          return e?.error?.description ?? e?.message ?? 'Refund failed at the gateway'
        }
      },
    },

    // Compare-and-swap: only succeeds if the refunded total is still what the
    // caller saw, so exactly one of any number of overlapping callers records.
    async claimSlice(a) {
      const now = new Date().toISOString()
      const base = supabase.from('service_orders').update({
        refund_amount_paise: a.newTotal,
        refund_method: a.method,
        refund_bonus_paise: a.newBonusTotal,
        refunded_at: a.fullyRefunded ? now : null,
        updated_at: now,
      }).eq('id', a.orderId)
      const guarded = a.expectedAlready === 0
        ? base.or('refund_amount_paise.is.null,refund_amount_paise.eq.0')
        : base.eq('refund_amount_paise', a.expectedAlready)
      const { data, error } = await guarded.select('id')
      if (error) throw error
      return (data?.length ?? 0) > 0
    },

    async recordAdjustment(a) {
      // Idempotent: one correction per refund call, tagged with the refunded
      // total the call started from. A retry (money is idempotent) finds the tag
      // and does not insert a second correction. The whole thing runs under the
      // per-order refund lock, so the read-then-insert cannot race itself.
      const marker = `[ref:${a.orderId}:${a.dedupeFrom}]`
      const { data: existing, error: readErr } = await supabase.from('order_earning_adjustments')
        .select('id').eq('order_id', a.orderId).ilike('reason', `%${marker}%`).limit(1)
      if (readErr) return false
      if (existing && existing.length > 0) return true
      const { error } = await supabase.from('order_earning_adjustments').insert({
        order_id: a.orderId, lawyer_id: a.lawyerId, amount_paise: a.amountPaise,
        reason: `${a.reason} ${marker}`, created_by: a.actorId,
      })
      return !error
    },

    async alertAdjustmentFailed(orderId, amountPaise) {
      logger.error({ orderId, amountPaise }, '[orders] refund earning-correction could not be recorded')
      await notifyAdmins({
        title: 'Refund correction not recorded',
        message: `A client was refunded on order ${orderId}, but the ₹${amountPaise / 100} correction `
          + 'against the lawyer\'s already-paid earning could not be saved, so the refund is not yet '
          + 'complete. Retry it from the admin panel. The refund is built to reconcile what has already '
          + 'moved rather than pay again, but check the order\'s refund amount before and after the retry.',
        type: 'payment', link: '/admin/documents',
      })
    },

    async notifyClient(a) {
      await createNotification({ accountId: a.accountId, title: 'Refund issued', message: a.message, type: 'payment', link: '/orders' })
    },

    // Per-order refund lock. One conditional UPDATE: it wins only if the lock is
    // free or older than the TTL (refund_locked_at defaults to the epoch and is
    // reset to it on release, so "free" and "stale" are one `<` comparison). A
    // real DB error throws, so the sweep counts it as an error and retries — it
    // is never mistaken for "someone else holds the lock".
    async acquireRefundLock(orderId, ttlMs) {
      const cutoff = new Date(Date.now() - ttlMs).toISOString()
      const { data, error } = await supabase.from('service_orders')
        .update({ refund_locked_at: new Date().toISOString() })
        .eq('id', orderId).lt('refund_locked_at', cutoff)
        .select('id')
      if (error) throw error
      return (data?.length ?? 0) > 0
    },
    async releaseRefundLock(orderId) {
      // Best-effort: if this fails the lock simply expires via the TTL.
      await supabase.from('service_orders')
        .update({ refund_locked_at: REFUND_LOCK_EPOCH }).eq('id', orderId)
        .then(undefined, () => undefined)
    },

    async reloadRefundState(orderId) {
      const { data, error } = await supabase.from('service_orders')
        .select('refund_amount_paise, refund_bonus_paise, refund_method').eq('id', orderId).maybeSingle()
      // A failed read (or a vanished row) must NOT look like "nothing refunded":
      // return null so runRefund aborts instead of risking a second refund.
      if (error || !data) return null
      return {
        refundAmountPaise: Number(data.refund_amount_paise ?? 0),
        refundBonusPaise: Number(data.refund_bonus_paise ?? 0),
        refundMethod: data.refund_method ?? null,
      }
    },

    async holdEarning(orderId) {
      const { error } = await supabase.from('service_orders')
        .update({ earning_hold: true, updated_at: new Date().toISOString() }).eq('id', orderId)
      return !error
    },

    async amountActuallyPaid(order) {
      // A Razorpay order's row is created only after the payment is captured, so
      // its snapshot is what was paid. A coins order's row is written BEFORE its
      // wallet debit, so the truth is whether that debit landed — look it up by
      // the order's own charge key. A failed read returns null so the refund
      // aborts rather than guessing the order was paid.
      if (order.pay_method !== 'coins') return Number(order.price_snapshot_paise ?? 0)
      const { data, error } = await supabase.from('wallet_transactions')
        .select('amount').eq('gateway_ref', orderChargeKey(order.id)).maybeSingle()
      if (error) return null
      return data ? Math.round(Number(data.amount) * 100) : 0
    },

    async pinRefundMethod(orderId, method) {
      // Set it only if unset — one method per order. Under the refund lock this
      // cannot race itself; the guard is belt-and-braces for a stale-lock re-take.
      const { error } = await supabase.from('service_orders')
        .update({ refund_method: method, updated_at: new Date().toISOString() })
        .eq('id', orderId).is('refund_method', null)
      return !error
    },

    async alertMethodConflict(orderId, requested, inFlight) {
      logger.error({ orderId, requested, inFlight }, '[orders] refund blocked — a different method is in flight')
      await notifyAdmins({
        title: 'Refund blocked — method conflict',
        message: `A ${requested} refund was requested on order ${orderId}, but a ${inFlight} refund is already `
          + 'in flight on it (possibly an unconfirmed gateway refund). It was NOT paid, to avoid a double refund. '
          + 'Resolve it from the admin panel.',
        type: 'payment', link: '/admin/documents',
      })
    },
  }
}

/** The "free" value of refund_locked_at — matches the column default (see the
 *  refund-lock migration), so a released lock reads as free to acquireRefundLock. */
const REFUND_LOCK_EPOCH = '1970-01-01T00:00:00.000Z'

/**
 * Refunds an order (all of it, or a partial amount), safely to repeat and safe
 * to overlap with itself — see lib/refundFlow for exactly why. Never refunds
 * more than was paid. Coins-paid orders refund to coins; Razorpay-paid orders
 * refund to coins by default (instant, with the bonus) or to the original
 * payment when asked. A refund after the earning was already paid out records
 * an admin-visible correction rather than clawing money back.
 */
export async function refundOrder(order: any, opts: RefundOptions): Promise<RefundResult> {
  const cfg = await getSettings()
  return runRefund(order as RefundableOrder, opts, realRefundDeps(cfg.refund_coin_bonus_paise))
}

/** Shown on the order timeline when a refund could not be completed yet. Neutral
 * on purpose — the client sees the timeline; the technical reason goes to admins. */
const REFUND_DELAYED_NOTE = 'Refund delayed — being reviewed'

/** The real dependencies for lib/orderSweep, backed by Supabase. */
function realSweepDeps(): SweepDeps {
  return {
    now: () => Date.now(),

    async findExpiredNew(nowIso, limit) {
      const { data } = await supabase.from('service_orders').select('*')
        .eq('doc_status', 'new').lt('accept_deadline', nowIso).limit(limit)
      return (data ?? []) as SweepOrder[]
    },

    // Status-guarded, so of any number of overlapping runs exactly one wins.
    cancelIfNew: (orderId, nowIso) => advance(orderId, ['new'], 'cancelled', { cancelled_at: nowIso }),

    async recordCancelled(orderId, note) {
      await recordStatus(orderId, 'cancelled', null, note)
    },

    // A cancelled order with nothing refunded is an unfinished cancellation. The
    // sweep re-checks each row with needsRefundRetry, so this only has to narrow.
    async findStuckCancelled(cancelledBeforeIso, limit) {
      const { data } = await supabase.from('service_orders').select('*')
        .eq('doc_status', 'cancelled').is('refunded_at', null).gt('price_snapshot_paise', 0)
        .lt('cancelled_at', cancelledBeforeIso)
        .or('refund_amount_paise.is.null,refund_amount_paise.eq.0')
        .limit(limit)
      return (data ?? []) as SweepOrder[]
    },

    refund: (order, reason) => refundOrder(order, { actorId: order.account_id, reason }),

    async alreadyAlerted(orderId) {
      const { data } = await supabase.from('order_status_history').select('id')
        .eq('order_id', orderId).eq('note', REFUND_DELAYED_NOTE).limit(1).maybeSingle()
      return Boolean(data)
    },

    async alertStuck(order, error) {
      await supabase.from('order_status_history')
        .insert({ order_id: order.id, status: 'cancelled', actor_id: null, note: REFUND_DELAYED_NOTE })
      logger.error({ orderId: order.id, error }, '[orders] refund for a cancelled order failed — it will be retried')
      await notifyAdmins({
        title: 'Refund failed on a cancelled order',
        message: `Order ${order.order_number} (${order.service_slug}) was cancelled but its refund failed: ${error}. `
          + 'It is retried automatically on every run; if it keeps failing, refund it from the admin panel.',
        type: 'payment', link: '/admin/documents',
      })
    },

    onError(orderId, err) {
      logger.error({ err, orderId }, '[orders] auto-cancel sweep: an order was skipped')
    },
  }
}

/**
 * Cancels and refunds every 'new' order whose acceptance window has lapsed, and
 * completes any earlier cancellation whose refund never went through. Run by the
 * scheduler (POST /api/jobs/auto-cancel-orders); safe to run twice or at once —
 * see lib/orderSweep.
 */
export async function autoCancelExpiredOrders(): Promise<AutoCancelResult> {
  return runAutoCancel(realSweepDeps())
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
    await createNotification({ accountId: updated.account_id, title: 'Order accepted', message: `Your ${updated.service_slug} order has been accepted and is being worked on.`, type: 'document', link: `/orders/${updated.id}`, data: { orderId: updated.id } })
    void notifyAllDevices(updated.account_id, { title: 'Order accepted', body: updated.service_slug, url: `/orders/${updated.id}`, persist: false })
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
    await createNotification({ accountId: updated.account_id, title: 'Your input is needed', message: `Your lawyer needs more information for your ${updated.service_slug} order.`, type: 'document', link: `/orders/${updated.id}`, data: { orderId: updated.id } })
    void notifyAllDevices(updated.account_id, { title: 'Input needed', body: updated.service_slug, url: `/orders/${updated.id}`, persist: false })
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

    // Delivering records the lawyer's earning (price snapshot = the gross; the
    // fee and TDS are applied at payout using the order's snapshot rate).
    // Earning = the price snapshot + any already-paid add-ons. Recomputed (not
    // incremented) so a re-delivery after a revision never double-counts.
    const { data: paidAddons } = await supabase.from('order_addon_quotes')
      .select('amount_paise').eq('order_id', order.id).eq('status', 'paid')
    const addonTotal = (paidAddons ?? []).reduce((s, a) => s + Number(a.amount_paise || 0), 0)
    // Win the transition first — a concurrent deliver that loses here must not
    // also leave a deliverable row behind (the stray uploaded file is harmless).
    const updated = await advance(order.id, ['in_progress', 'awaiting_client'], 'delivered', {
      delivered_at: new Date().toISOString(),
      earning_paise: Number(order.price_snapshot_paise ?? 0) + addonTotal,
    })
    if (!updated) return res.status(409).json({ error: 'This order has already moved on' })

    await supabase.from('order_deliverables').insert({
      order_id: order.id, uploaded_by: ctx.user.id, storage_path: storagePath,
      file_name: req.file.originalname?.slice(0, 255) ?? `deliverable.${ext}`,
      mime_type: req.file.mimetype, size_bytes: req.file.size,
    })

    await recordStatus(updated.id, 'delivered', ctx.user.id, 'Lawyer delivered the document')
    await createNotification({ accountId: updated.account_id, title: 'Your document is ready', message: `Your ${updated.service_slug} has been delivered. Review it, request a revision, or approve.`, type: 'document', link: `/orders/${updated.id}`, data: { orderId: updated.id } })
    void notifyAllDevices(updated.account_id, { title: 'Document ready', body: updated.service_slug, url: `/orders/${updated.id}`, persist: false })
    return res.json({ order: publicOrder(updated) })
  } catch (err) {
    logger.error({ err }, '[orders] deliver failed')
    return res.status(500).json({ error: 'Could not deliver the order' })
  }
})

// ── Order Room: participants, chat, attachments ──────────────────────────────

/** Anyone allowed in the room: the client, the assigned lawyer, or an admin. */
async function participantOnOrder(req: Request, res: Response, id: string):
  Promise<{ user: AuthUser; order: any; role: 'client' | 'lawyer' | 'admin' } | null> {
  const user = await getAuthUser(req)
  if (!user) { res.status(401).json({ error: 'Not authenticated' }); return null }
  const order = await loadOrder(id)
  if (!order) { res.status(404).json({ error: 'Order not found' }); return null }
  const role = order.account_id === user.id ? 'client'
    : order.assigned_lawyer_id === user.id ? 'lawyer'
      : user.role === 'admin' ? 'admin' : null
  if (!role) { res.status(403).json({ error: 'Not your order' }); return null }
  return { user, order, role }
}

async function signAttachment(path: string | null): Promise<string | null> {
  if (!path) return null
  const { data } = await storageClient.storage.from(DELIVERABLE_BUCKET).createSignedUrl(path, 3600)
  return data?.signedUrl ?? null
}

// GET /:id/messages — the masked chat (originals are never returned here).
router.get('/:id/messages', async (req: Request, res: Response) => {
  try {
    const ctx = await participantOnOrder(req, res, String(req.params.id))
    if (!ctx) return
    const { data } = await supabase.from('order_room_messages')
      .select('id, sender_role, body_masked, attachment_path, attachment_name, attachment_mime, mask_categories, created_at')
      .eq('order_id', ctx.order.id).order('created_at', { ascending: true }).limit(500)
    const messages = await Promise.all((data ?? []).map(async m => ({
      id: m.id,
      senderRole: m.sender_role,
      body: m.body_masked,
      maskCategories: m.mask_categories ?? [],
      attachment: m.attachment_path ? { name: m.attachment_name, mime: m.attachment_mime, url: await signAttachment(m.attachment_path) } : null,
      createdAt: m.created_at,
    })))
    return res.json({ messages })
  } catch (err) {
    logger.error({ err }, '[orders] messages read failed')
    return res.status(500).json({ error: 'Could not load messages' })
  }
})

// POST /:id/messages — text is masked before storage; the original is kept for
// admins only, each attempt is logged, and repeated attempts flag the user.
router.post('/:id/messages', validateBody(orderMessageSchema), async (req: Request, res: Response) => {
  try {
    const ctx = await participantOnOrder(req, res, String(req.params.id))
    if (!ctx) return
    const { content, attachmentPath, attachmentName, attachmentMime } = req.body as {
      content?: string; attachmentPath?: string; attachmentName?: string; attachmentMime?: string
    }

    let masked: string | null = null
    let categories: string[] = []
    let hadContact = false
    if (content) {
      const r = maskContent(content)
      masked = r.masked; categories = r.categories; hadContact = r.hadContactInfo
    }

    const { data: msg, error } = await supabase.from('order_room_messages').insert({
      order_id: ctx.order.id, sender_id: ctx.user.id, sender_role: ctx.role,
      body_masked: masked, attachment_path: attachmentPath ?? null,
      attachment_name: attachmentName ?? null, attachment_mime: attachmentMime ?? null,
      mask_categories: categories,
    }).select('*').single()
    if (error) throw error

    let flagged = false
    if (hadContact && content) {
      await supabase.from('order_message_originals').insert({ message_id: msg.id, order_id: ctx.order.id, body_original: content })
      await supabase.from('order_masking_events').insert({ order_id: ctx.order.id, user_id: ctx.user.id, categories })
      const cfg = await getSettings()
      const { count } = await supabase.from('order_masking_events')
        .select('id', { count: 'exact', head: true }).eq('order_id', ctx.order.id).eq('user_id', ctx.user.id)
      if ((count ?? 0) >= cfg.mask_flag_threshold) {
        flagged = true
        await notifyAdmins({
          title: 'Repeated contact-sharing on an order',
          message: `A user has made ${count} contact-info attempts on order ${ctx.order.order_number}.`,
          type: 'dispute', link: '/admin/disputes',
        })
      }
    }

    // Counterpart notification (not the sender).
    const other = ctx.role === 'lawyer' ? ctx.order.account_id : ctx.order.assigned_lawyer_id
    if (other) void notifyAllDevices(other, { title: 'New message', body: ctx.order.service_slug })

    return res.json({
      message: {
        id: msg.id, senderRole: msg.sender_role, body: msg.body_masked,
        maskCategories: categories,
        attachment: msg.attachment_path ? { name: msg.attachment_name, mime: msg.attachment_mime, url: await signAttachment(msg.attachment_path) } : null,
        createdAt: msg.created_at,
      },
      warning: hadContact ? 'Contact details are hidden to keep the conversation on-platform. Sharing them repeatedly may be flagged.' : null,
      flagged,
    })
  } catch (err) {
    logger.error({ err }, '[orders] message send failed')
    return res.status(500).json({ error: 'Could not send the message' })
  }
})

// POST /:id/attachment — upload a chat file (PDF/JPG/PNG ≤15 MB), returns a path.
router.post('/:id/attachment', uploadDeliverable, async (req: Request, res: Response) => {
  try {
    const ctx = await participantOnOrder(req, res, String(req.params.id))
    if (!ctx) return
    if (!req.file) return res.status(400).json({ error: 'No file provided' })
    const ext = req.file.mimetype === 'application/pdf' ? 'pdf' : req.file.mimetype === 'image/png' ? 'png' : 'jpg'
    const path = `orders/${ctx.order.id}/chat/${Date.now()}-${ctx.user.id.slice(0, 8)}.${ext}`
    const { error } = await storageClient.storage.from(DELIVERABLE_BUCKET)
      .upload(path, req.file.buffer, { contentType: req.file.mimetype, upsert: false })
    if (error) { logger.error({ err: error }, '[orders] attachment upload failed'); return res.status(500).json({ error: 'Upload failed' }) }
    return res.json({ path, name: req.file.originalname?.slice(0, 255) ?? `file.${ext}`, mime: req.file.mimetype, size: req.file.size })
  } catch (err) {
    logger.error({ err }, '[orders] attachment failed')
    return res.status(500).json({ error: 'Upload failed' })
  }
})

// ── Filing details (lawyer/admin only to read; audited) ──────────────────────

const ACTIVE_STATES: DocStatus[] = ['new', 'accepted', 'in_progress', 'awaiting_client', 'delivered']

// The client supplies the filing details (their own info).
router.put('/:id/filing-details', validateBody(orderFilingDetailsSchema), async (req: Request, res: Response) => {
  try {
    const ctx = await participantOnOrder(req, res, String(req.params.id))
    if (!ctx) return
    if (ctx.role === 'lawyer') return res.status(403).json({ error: 'Only the client can provide filing details' })
    const { data } = req.body as { data: Record<string, unknown> }
    const { error } = await supabase.from('order_filing_details').upsert({
      order_id: ctx.order.id, data, updated_by: ctx.user.id, updated_at: new Date().toISOString(),
    }, { onConflict: 'order_id' })
    if (error) throw error
    return res.json({ ok: true })
  } catch (err) {
    logger.error({ err }, '[orders] filing-details write failed')
    return res.status(500).json({ error: 'Could not save filing details' })
  }
})

router.get('/:id/filing-details', async (req: Request, res: Response) => {
  try {
    const ctx = await participantOnOrder(req, res, String(req.params.id))
    if (!ctx) return
    // A lawyer may read them only while the order is active.
    if (ctx.role === 'lawyer' && !ACTIVE_STATES.includes(ctx.order.doc_status)) {
      return res.status(403).json({ error: 'Filing details are available only while the order is active' })
    }
    // Every lawyer/admin access is audited.
    if (ctx.role !== 'client') {
      await supabase.from('audit_log').insert({
        admin_id: ctx.user.id, action: 'VIEW_FILING_DETAILS', entity_type: 'service_order',
        entity_id: ctx.order.id, ip_address: req.ip ?? null,
      })
    }
    const { data } = await supabase.from('order_filing_details').select('data, updated_at').eq('order_id', ctx.order.id).maybeSingle()
    return res.json({ filingDetails: data?.data ?? null, updatedAt: data?.updated_at ?? null })
  } catch (err) {
    logger.error({ err }, '[orders] filing-details read failed')
    return res.status(500).json({ error: 'Could not load filing details' })
  }
})

// ── Deliverables (download) ───────────────────────────────────────────────────
router.get('/:id/deliverables', async (req: Request, res: Response) => {
  try {
    const ctx = await participantOnOrder(req, res, String(req.params.id))
    if (!ctx) return
    const { data } = await supabase.from('order_deliverables')
      .select('id, file_name, mime_type, size_bytes, storage_path, created_at')
      .eq('order_id', ctx.order.id).order('created_at', { ascending: false })
    const deliverables = await Promise.all((data ?? []).map(async d => ({
      id: d.id, fileName: d.file_name, mimeType: d.mime_type, sizeBytes: d.size_bytes,
      url: await signAttachment(d.storage_path), createdAt: d.created_at,
    })))
    return res.json({ deliverables })
  } catch (err) {
    logger.error({ err }, '[orders] deliverables read failed')
    return res.status(500).json({ error: 'Could not load deliverables' })
  }
})

// ── Add-on quotes ─────────────────────────────────────────────────────────────

async function markAddonPaid(addonId: string, orderId: string, method: 'coins' | 'razorpay'): Promise<boolean> {
  const { data: claimed } = await supabase.from('order_addon_quotes')
    .update({ status: 'paid', pay_method: method, paid_at: new Date().toISOString() })
    .eq('id', addonId).eq('status', 'quoted').select('amount_paise')
  if (!claimed || claimed.length === 0) return false // already paid — idempotent
  const amount = Number(claimed[0].amount_paise)
  // Only fold into earning now if the order is already delivered; otherwise the
  // delivery step recomputes earning = price + paid add-ons.
  const { data: order } = await supabase.from('service_orders').select('doc_status, earning_paise, assigned_lawyer_id, service_slug').eq('id', orderId).maybeSingle()
  // Fold into earning only while the order is delivered-but-not-yet-settled; a
  // pre-delivery add-on is picked up when delivery recomputes earning, and the
  // pay endpoint forbids add-ons once the earning is settled, so it is never
  // lost or double-counted.
  if (order && order.doc_status === 'delivered') {
    await supabase.from('service_orders').update({ earning_paise: Number(order.earning_paise ?? 0) + amount, updated_at: new Date().toISOString() }).eq('id', orderId)
  }
  if (order?.assigned_lawyer_id) {
    await createNotification({ accountId: order.assigned_lawyer_id, title: 'Add-on paid', message: `The client paid a ₹${amount / 100} add-on on ${order.service_slug}.`, type: 'payment', link: `/lawyer-dashboard/documents/${orderId}`, data: { orderId } })
  }
  return true
}

// Lawyer quotes extra work.
router.post('/:id/addons', validateBody(orderAddonQuoteSchema), async (req: Request, res: Response) => {
  try {
    const ctx = await lawyerOnOrder(req, res, String(req.params.id))
    if (!ctx) return
    if (!ACTIVE_STATES.includes(ctx.order.doc_status)) return res.status(409).json({ error: 'Can only quote add-ons on an active order' })
    const { amountPaise, note } = req.body as { amountPaise: number; note?: string }
    const { data, error } = await supabase.from('order_addon_quotes')
      .insert({ order_id: ctx.order.id, amount_paise: amountPaise, note: note ?? null, status: 'quoted' })
      .select('*').single()
    if (error) throw error
    await createNotification({ accountId: ctx.order.account_id, title: 'Extra-work quote', message: `Your lawyer sent a ₹${amountPaise / 100} add-on quote on your ${ctx.order.service_slug} order.`, type: 'payment', link: `/orders/${ctx.order.id}`, data: { orderId: ctx.order.id } })
    return res.json({ addon: { id: data.id, amountPaise: data.amount_paise, note: data.note, status: data.status, createdAt: data.created_at } })
  } catch (err) {
    logger.error({ err }, '[orders] addon quote failed')
    return res.status(500).json({ error: 'Could not create the add-on quote' })
  }
})

router.get('/:id/addons', async (req: Request, res: Response) => {
  try {
    const ctx = await participantOnOrder(req, res, String(req.params.id))
    if (!ctx) return
    const { data } = await supabase.from('order_addon_quotes')
      .select('id, amount_paise, note, status, pay_method, created_at, paid_at')
      .eq('order_id', ctx.order.id).order('created_at', { ascending: false })
    return res.json({ addons: (data ?? []).map(a => ({ id: a.id, amountPaise: a.amount_paise, note: a.note, status: a.status, payMethod: a.pay_method, createdAt: a.created_at, paidAt: a.paid_at })) })
  } catch (err) {
    logger.error({ err }, '[orders] addons read failed')
    return res.status(500).json({ error: 'Could not load add-ons' })
  }
})

// Client pays an add-on (coins settle inline; Razorpay returns a checkout order).
router.post('/:id/addons/:addonId/pay', validateBody(orderAddonPaySchema), async (req: Request, res: Response) => {
  try {
    const ctx = await clientOnOrder(req, res, String(req.params.id))
    if (!ctx) return
    const addonId = String(req.params.addonId)
    const { data: addon } = await supabase.from('order_addon_quotes').select('*').eq('id', addonId).eq('order_id', ctx.order.id).maybeSingle()
    if (!addon) return res.status(404).json({ error: 'Add-on not found' })
    if (addon.status !== 'quoted') return res.status(409).json({ error: 'This add-on is no longer payable' })
    // Add-ons can only be paid while the order is active and its earning not yet
    // settled — otherwise the extra earning could be lost or double-counted.
    if (!ACTIVE_STATES.includes(ctx.order.doc_status) || ctx.order.earning_settled) {
      return res.status(409).json({ error: 'This order is no longer taking add-on payments' })
    }
    const { payMethod } = req.body as { payMethod: 'coins' | 'razorpay' }

    if (payMethod === 'coins') {
      await releaseUnusedReservations(ctx.user.id)
      const { error } = await supabase.rpc('debit_wallet_for_order', {
        p_order_id: ctx.order.id, p_account_id: ctx.user.id, p_amount_paise: addon.amount_paise,
        p_idem_key: `order_addon:${addonId}`,
      })
      if (error) {
        if ((error.message || '').includes('INSUFFICIENT_FUNDS')) return res.status(402).json({ error: isReservedForCall(error) ? RESERVED_FOR_CALL : 'Not enough coins. Top up or pay with Razorpay.', code: 'INSUFFICIENT_FUNDS' })
        throw error
      }
      await markAddonPaid(addonId, ctx.order.id, 'coins')
      return res.json({ paid: true })
    }

    const rzOrder = await razorpay.orders.create({
      amount: addon.amount_paise, currency: 'INR', receipt: `addon_${addonId.slice(0, 8)}`,
      notes: { purpose: 'document_addon', accountId: ctx.user.id, orderId: ctx.order.id, addonId },
    })
    return res.json({ paid: false, razorpay: { orderId: rzOrder.id, amount: rzOrder.amount, currency: rzOrder.currency, keyId: process.env.RAZORPAY_KEY_ID, testMode: isTestMode } })
  } catch (err) {
    logger.error(errorInfo(err), '[orders] addon pay failed')
    return res.status(500).json({ error: 'Could not pay the add-on' })
  }
})

router.post('/:id/addons/:addonId/pay/verify', validateBody(razorpayVerifySchema), async (req: Request, res: Response) => {
  try {
    const ctx = await clientOnOrder(req, res, String(req.params.id))
    if (!ctx) return
    const addonId = String(req.params.addonId)
    const { razorpayOrderId, razorpayPaymentId, razorpaySignature } = req.body as { razorpayOrderId: string; razorpayPaymentId: string; razorpaySignature: string }
    if (!isValidPaymentSignature(razorpayOrderId, razorpayPaymentId, razorpaySignature, process.env.RAZORPAY_KEY_SECRET!)) {
      return res.status(400).json({ error: 'Invalid payment signature' })
    }
    const rz = await razorpay.orders.fetch(razorpayOrderId) as unknown as { status: string; notes?: Record<string, string> }
    if (rz.notes?.purpose !== 'document_addon' || rz.notes?.addonId !== addonId || rz.notes?.accountId !== ctx.user.id) {
      return res.status(400).json({ error: 'That payment does not match this add-on' })
    }
    if (rz.status !== 'paid') return res.status(400).json({ error: 'That payment has not completed' })
    await markAddonPaid(addonId, ctx.order.id, 'razorpay')
    return res.json({ ok: true })
  } catch (err) {
    logger.error({ err }, '[orders] addon verify failed')
    return res.status(500).json({ error: 'Could not confirm the add-on payment' })
  }
})

// ── In-order call (Agora; metadata only — no new billing) ────────────────────
// First N minutes are free (config). When they run out the app ends the call
// and offers "Book a consultation" (the existing consultation flow). The server
// only mints the per-order channel token and stores start/end/duration.
router.post('/:id/call/token', async (req: Request, res: Response) => {
  try {
    const ctx = await participantOnOrder(req, res, String(req.params.id))
    if (!ctx) return
    if (!ACTIVE_STATES.includes(ctx.order.doc_status)) {
      return res.status(409).json({ error: 'Calls are only available while the order is active' })
    }
    const channel = `order-${ctx.order.id}`
    const { data: open } = await supabase.from('order_calls')
      .select('id').eq('order_id', ctx.order.id).is('ended_at', null)
      .order('created_at', { ascending: false }).limit(1).maybeSingle()
    let callId = open?.id
    if (!callId) {
      const { data: created } = await supabase.from('order_calls')
        .insert({ order_id: ctx.order.id, channel, started_at: new Date().toISOString() })
        .select('id').single()
      callId = created?.id
    }
    const cfg = await getSettings()
    return res.json({
      callId, channel, agoraAppId: process.env.AGORA_APP_ID ?? null,
      token: generateAgoraToken(channel, ctx.user.id, ctx.role === 'lawyer' ? 'host' : 'client', 3600), // a document order's in-order call has its own free-minutes budget (order_call_free_minutes above), not credits_held_paise
      uid: userIdToUid(ctx.user.id), role: ctx.role,
      freeSeconds: cfg.order_call_free_minutes * 60,
    })
  } catch (err) {
    logger.error({ err }, '[orders] call token failed')
    return res.status(500).json({ error: 'Could not start the call' })
  }
})

router.post('/:id/call/:callId/end', async (req: Request, res: Response) => {
  try {
    const ctx = await participantOnOrder(req, res, String(req.params.id))
    if (!ctx) return
    const { data: call } = await supabase.from('order_calls').select('*').eq('id', String(req.params.callId)).eq('order_id', ctx.order.id).maybeSingle()
    if (!call) return res.status(404).json({ error: 'Call not found' })
    if (call.ended_at) return res.json({ ok: true, durationSeconds: call.duration_seconds })
    const endedAt = new Date()
    const started = call.started_at ? new Date(call.started_at).getTime() : endedAt.getTime()
    const duration = Math.max(0, Math.round((endedAt.getTime() - started) / 1000))
    await supabase.from('order_calls').update({ ended_at: endedAt.toISOString(), duration_seconds: duration }).eq('id', call.id)
    return res.json({ ok: true, durationSeconds: duration })
  } catch (err) {
    logger.error({ err }, '[orders] call end failed')
    return res.status(500).json({ error: 'Could not end the call' })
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
// The client chooses where the money goes back: LX coins (instant, with the
// bonus — the default) or, for a Razorpay-paid order, the original payment. A
// coins-paid order always refunds to coins whatever is asked.
router.post('/:id/cancel', validateBody(orderCancelSchema), async (req: Request, res: Response) => {
  try {
    const ctx = await clientOnOrder(req, res, String(req.params.id))
    if (!ctx) return
    if (!canClientCancel(ctx.order.doc_status)) {
      return res.status(409).json({ error: 'This order can no longer be cancelled — contact support.' })
    }
    const { refundMethod } = req.body as { refundMethod?: 'coins' | 'razorpay' }
    const updated = await advance(ctx.order.id, ['new'], 'cancelled', { cancelled_at: new Date().toISOString() })
    if (!updated) return res.status(409).json({ error: 'This order has already moved on' })
    await recordStatus(updated.id, 'cancelled', ctx.user.id, 'Client cancelled before acceptance')
    const refund = await refundOrder(updated, { actorId: ctx.user.id, reason: 'Client cancelled before acceptance', method: refundMethod })
    if (!refund.ok) {
      // The cancellation stands; the sweep completes the refund (as coins) and
      // alerts the admins if it keeps failing. The client gets no raw gateway text.
      logger.error({ orderId: updated.id, error: refund.error }, '[orders] refund after client cancel failed — the sweep will retry')
    }
    await createNotification({ accountId: updated.assigned_lawyer_id, title: 'Order cancelled', message: `A ${updated.service_slug} order was cancelled before acceptance.`, type: 'document', link: `/lawyer-dashboard/documents/${updated.id}`, data: { orderId: updated.id } })
    return res.json({
      order: publicOrder(updated),
      refund: refund.ok
        ? { ok: true, method: refund.method, amountPaise: refund.amountPaise, bonusPaise: refund.bonusPaise }
        : { ok: false, pending: true, message: 'Your order is cancelled. Your refund is being processed and will reach you shortly.' },
    })
  } catch (err) {
    logger.error({ err }, '[orders] client cancel failed')
    return res.status(500).json({ error: 'Could not cancel the order' })
  }
})

// Request a revision — from delivered, back to work, capped by config. An
// optional note tells the lawyer what to change (there is no chat in this phase).
router.post('/:id/request-revision', validateBody(orderRevisionSchema), async (req: Request, res: Response) => {
  try {
    const ctx = await clientOnOrder(req, res, String(req.params.id))
    if (!ctx) return
    const { note } = req.body as { note?: string }
    const cfg = await getSettings()
    if (!canRequestRevision(ctx.order.doc_status, ctx.order.revision_count ?? 0, cfg.max_revisions)) {
      return res.status(409).json({ error: `No revisions left, or the order is ${ctx.order.doc_status}.` })
    }
    const updated = await advance(ctx.order.id, ['delivered'], 'in_progress', {
      revision_count: (ctx.order.revision_count ?? 0) + 1,
    })
    if (!updated) return res.status(409).json({ error: 'This order has already moved on' })
    const base = `Client requested revision #${updated.revision_count}`
    await recordStatus(updated.id, 'in_progress', ctx.user.id, note ? `${base}: ${note}` : base)
    await createNotification({ accountId: updated.assigned_lawyer_id, title: 'Revision requested', message: `The client asked for a revision on their ${updated.service_slug} order (${updated.revision_count} of ${cfg.max_revisions}).${note ? ` Note: ${note}` : ''}`, type: 'document', link: `/lawyer-dashboard/documents/${updated.id}`, data: { orderId: updated.id } })
    void notifyAllDevices(updated.assigned_lawyer_id, { title: 'Revision requested', body: updated.service_slug, url: `/lawyer-dashboard/documents/${updated.id}`, persist: false })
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
    await createNotification({ accountId: updated.assigned_lawyer_id, title: 'Order completed', message: `The client approved their ${updated.service_slug} order.`, type: 'document', link: `/lawyer-dashboard/documents/${updated.id}`, data: { orderId: updated.id } })
    void notifyAllDevices(updated.assigned_lawyer_id, { title: 'Order completed', body: updated.service_slug, url: `/lawyer-dashboard/documents/${updated.id}`, persist: false })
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

// ── Reads (strictly read-only — no refunds, no status changes, no side effects) ─

/**
 * Hide coins orders whose charge never landed. A coins order's row exists before
 * its wallet debit, so a crash in between can leave an unpaid 'new' row. It must
 * not appear as a real order (and the refund layer already refuses to refund it).
 * One batched ledger lookup for the whole page. Razorpay orders always qualify —
 * their row is created only after the payment is captured.
 */
async function onlyPaid(rows: any[]): Promise<any[]> {
  const coinsRows = rows.filter(o => o.pay_method === 'coins')
  if (coinsRows.length === 0) return rows
  const keys = coinsRows.map(o => orderChargeKey(o.id))
  const { data, error } = await supabase.from('wallet_transactions').select('gateway_ref').in('gateway_ref', keys)
  // A failed read must NOT be treated as "none charged" — that would silently
  // drop the client's paid coins orders from an authoritative-looking list.
  if (error) throw error
  const charged = new Set((data ?? []).map(r => r.gateway_ref))
  return rows.filter(o => o.pay_method !== 'coins' || charged.has(orderChargeKey(o.id)))
}

// GET /api/orders — the caller's own document orders. A client sees only orders
// they placed; a lawyer sees only orders assigned to them. Newest first.
router.get('/', async (req: Request, res: Response) => {
  try {
    const user = await getAuthUser(req)
    if (!user) return res.status(401).json({ error: 'Not authenticated' })
    if (user.role !== 'client' && user.role !== 'lawyer') {
      return res.status(403).json({ error: 'No document orders for this account' })
    }
    const column = user.role === 'lawyer' ? 'assigned_lawyer_id' : 'account_id'
    const { data, error } = await supabase.from('service_orders').select('*')
      .eq(column, user.id).order('created_at', { ascending: false }).limit(100)
    if (error) throw error
    const visible = await onlyPaid(data ?? [])
    return res.json({ orders: visible.map(publicOrder) })
  } catch (err) {
    logger.error({ err }, '[orders] list failed')
    return res.status(500).json({ error: 'Could not load your orders' })
  }
})

// GET /api/orders/:id — the order with its full status timeline. Participants
// only (client owner, assigned lawyer, admin); a client can only ever see their
// own order, a lawyer only one assigned to them. Read-only. MUST be registered
// after the more specific GET /:id/... routes above.
router.get('/:id', validateParams(uuidParamSchema), async (req: Request, res: Response) => {
  try {
    const ctx = await participantOnOrder(req, res, String(req.params.id))
    if (!ctx) return
    const order = ctx.order

    // An unpaid coins order is hidden from the client/lawyer view, exactly as the
    // list hides it; a retry (same clientRequestId) charges it and it appears. A
    // FAILED read must not masquerade as "unpaid" (a false 404) — surface it.
    if (order.pay_method === 'coins' && ctx.role !== 'admin') {
      const { data: charge, error } = await supabase.from('wallet_transactions')
        .select('id').eq('gateway_ref', orderChargeKey(order.id)).maybeSingle()
      if (error) throw error
      if (!charge) return res.status(404).json({ error: 'Order not found' })
    }

    const [{ data: history }, cfg] = await Promise.all([
      supabase.from('order_status_history').select('status, note, created_at')
        .eq('order_id', order.id).order('created_at', { ascending: true }),
      getSettings(),
    ])

    // The other party's display name only — never contact details.
    const otherId = ctx.role === 'lawyer' ? order.account_id : order.assigned_lawyer_id
    let counterpartyName: string | null = null
    if (otherId) {
      const { data: acct } = await supabase.from('accounts').select('first_name, last_name').eq('id', otherId).maybeSingle()
      if (acct) counterpartyName = [acct.first_name, acct.last_name].filter(Boolean).join(' ').trim() || null
    }

    return res.json({
      order: {
        ...publicOrder(order),
        customerNotes: order.customer_notes ?? null,
        revisionCount: order.revision_count ?? 0,
        maxRevisions: cfg.max_revisions,
        rating: order.rating ?? null,
        ratingComment: order.rating_comment ?? null,
        deliveredAt: order.delivered_at ?? null,
        completedAt: order.completed_at ?? null,
        cancelledAt: order.cancelled_at ?? null,
        counterpartyName,
        refund: {
          method: order.refund_method ?? null,
          amountPaise: order.refund_amount_paise ?? null,
          bonusPaise: order.refund_bonus_paise ?? null,
          refundedAt: order.refunded_at ?? null,
        },
      },
      timeline: (history ?? []).map(h => ({ status: h.status, note: h.note, createdAt: h.created_at })),
    })
  } catch (err) {
    logger.error({ err }, '[orders] detail failed')
    return res.status(500).json({ error: 'Could not load the order' })
  }
})

export default router
