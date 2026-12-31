import { Router, Request, Response } from 'express'
import multer from 'multer'
import { randomUUID } from 'node:crypto'
import { supabase } from '../lib/supabase'
import { logger } from '../lib/logger'
import { getAuthUser, isUsableAccount, refusedAsSuspended, type AuthUser } from '../lib/auth'
import { getDocument } from '../lib/documents'
import { validateBody, validateParams, uuidParamSchema, documentOrderCreateSchema, razorpayVerifySchema, orderRatingSchema, orderReportProblemSchema, orderCancelSchema, orderRefundChoiceSchema, orderDeclineSchema, orderRevisionSchema, orderDeliverSchema } from '../lib/validation'
import { expectedPriceMatches, orderChargeKey, orderReceipt } from '../lib/documentOrders'
import { createCoinsOrder } from '../lib/orderCreateFlow'
import { PLATFORM_FEE_PAISE } from '../lib/consultation'
import { maskContent, maskFileName } from '../lib/masking'
import { releaseUnusedReservations } from './consultations'
import { acceptDeadlineMs, isAllowedDeliverable, canClientCancel, canRate, workStatus, MAX_DELIVERABLE_BYTES, type DocStatus, type WorkStatus } from '../lib/documentOrderFlow'
import { runRefund, type RefundDeps, type RefundOptions, type RefundResult, type RefundableOrder } from '../lib/refundFlow'
import { awaitsRefundChoice, runAutoCancel, type SweepDeps, type SweepOrder, type AutoCancelResult } from '../lib/orderSweep'
import { getSettings } from '../lib/settings'
import { isValidPaymentSignature, isTestKey } from '../lib/razorpay'
import { notifyAdmins } from '../lib/notify'
import { notifyAdminsOfOrder, notifyOrder } from '../lib/orderNotify'
import { loadOrder, orderRpc, participantOnOrder, refuse } from '../lib/orderAccess'
import { announceExtraRequested, announceExtraWithdrawn, announceOffer, announceOfferTaken, announceRefundChoice, offerRequests, refundTerms, whenIst } from '../lib/orderOffers'
import { orderBasePaise } from '../lib/addonRules'
import { documentEarningsForLawyer } from '../lib/orderEarnings'
import { sniffFile } from '../lib/orderRoom'
import { scanFile } from '../lib/fileScan'
import { refundPaidAddons } from '../lib/orderAddons'
import { describeSplit, refundPreview, refundSplit, type RefundSplit } from '../lib/walletBuckets'
import { DELIVERABLE_BUCKET, DELIVERABLE_LINK_SECONDS, signFiles, storageClient } from '../lib/orderFiles'
import { razorpay } from '../lib/razorpayClient'
import { errorInfo } from '../lib/errorInfo'

// Hard ceiling at the multer layer; the exact cap is config (deliverable_max_mb).
// One file a request: ten at once would hold 200 MB in memory.
const deliverableUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_DELIVERABLE_BYTES, files: 1 } })
/** Uploaded and not yet delivered, per order. */
const MAX_WAITING_UPLOADS = 30

/**
 * Document orders — the lawyer-priced fulfilment flow.
 *
 * Paid upfront with coins (debit_wallet_for_order: welcome credit first, then the
 * wallet) or Razorpay, for the lawyer's price plus the platform fee. The price is always read server-side from the lawyer's offering,
 * never from the client. Payment is idempotent per order. More of the lifecycle
 * (accept, deliver, cancel, refund, rating) follows below; the Order Room — chat,
 * calls, add-ons, filing details, revision replies — is routes/orderRoom.ts.
 */

/** The balance is there, but a consultation still open is using it. Same error
 *  code as a short balance, so existing apps handle it; only the words differ. */
const RESERVED_FOR_CALL = 'Your coins are reserved for a consultation that is still open. End it, or pay with Razorpay.'
const isReservedForCall = (error: { message?: string }) => (error.message ?? '').includes('reserved for a consultation')

const router = Router()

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
    // All of it, with any difference paid for a dearer lawyer.
    pricePaise: o.price_snapshot_paise != null ? orderBasePaise(o) : null,
    priceRupees: o.price_snapshot_paise != null ? orderBasePaise(o) / 100 : null,
    receipt_summary: orderReceipt(orderBasePaise(o), Number(o.platform_fee_paise ?? 0)),
    payMethod: o.pay_method,
    acceptDeadline: o.accept_deadline,
    openOfferConsent: o.open_offer_consent ?? false,
    // Set while no lawyer has it and others may take it.
    openOffer: o.doc_status === 'new' && !o.assigned_lawyer_id && o.open_offer_expires_at ? { expiresAt: o.open_offer_expires_at } : null,
    // Cancelled because no lawyer took it: the client says where card money goes.
    refundChoice: o.doc_status === 'cancelled' && !o.refund_method && !o.refunded_at && awaitsRefundChoice(o, Date.now())
      ? { until: o.refund_choice_until, amountPaise: Number(o.price_snapshot_paise) } : null,
    // When silence becomes acceptance. Null unless it is waiting for the client.
    autoAcceptAt: o.doc_status === 'delivered' && !o.review_open && !o.earning_hold ? o.auto_accept_at ?? null : null,
    createdAt: o.created_at,
  }
}

/**
 * The lawyer's name for where each order stands (lib/documentOrderFlow), and whether a
 * revision is waiting for them: one to deliver, or one past the free ones to decide on.
 */
async function workStatuses(orders: any[]): Promise<Map<string, { workStatus: WorkStatus | null; revisionPending: boolean }>> {
  const ids = orders.map(o => o.id)
  if (ids.length === 0) return new Map()
  const [disputes, revisions, undecided] = await Promise.all([
    supabase.from('disputes').select('service_order_id').in('service_order_id', ids).in('status', ['open', 'investigating', 'escalated']),
    supabase.from('order_addon_quotes').select('order_id, status').in('order_id', ids).eq('kind', 'revision').in('status', ['paid', 'quoted']).is('refunded_at', null),
    supabase.from('order_revisions').select('order_id').in('order_id', ids).eq('status', 'extra_requested'),
  ])
  for (const r of [disputes, revisions, undecided]) if (r.error) throw r.error
  const disputed = new Set(disputes.data!.map(d => d.service_order_id)); const waiting = new Set(undecided.data!.map(x => x.order_id))
  const priced = (status: string) => new Set(revisions.data!.filter(q => q.status === status).map(q => q.order_id))
  const paid = priced('paid'); const quoted = priced('quoted')
  return new Map(orders.map(o => {
    const work = workStatus({
      status: o.doc_status, revisions: o.revision_count ?? 0, disputed: Boolean(o.review_open) || disputed.has(o.id), paidRevision: paid.has(o.id),
    })
    // Once they have sent a price it is the client's move.
    const undecidedHere = work === 'delivered' && waiting.has(o.id) && !quoted.has(o.id)
    return [o.id, { workStatus: work, revisionPending: undecidedHere || Boolean(work?.startsWith('revision_')) }]
  }))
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

/** What the client pays for an order: its own price and its own fee, so a retry
 *  of one placed earlier charges what that one said. */
const orderTotalPaise = (o: { price_snapshot_paise: number; platform_fee_paise?: number | null }) =>
  Number(o.price_snapshot_paise) + Number(o.platform_fee_paise ?? 0)

/** Inserts a paid order row. For Razorpay, idempotent on gateway_order_id. */
async function insertPaidOrder(input: {
  /** Decided before the row exists, for a card order. */
  id?: string
  clientId: string; lawyerId: string; slug: string; pricePaise: number; platformFeePaise: number
  payMethod: 'coins' | 'razorpay'; gatewayOrderId?: string | null; customerNotes?: string | null
  clientRequestId?: string | null
  openOfferConsent: boolean
  feeRate: number; freeCallMinutes: number; acceptWindowHours: number
}): Promise<{ order: any; created: boolean }> {
  const row = {
    ...(input.id ? { id: input.id } : {}),
    order_number: orderNumber(),
    account_id: input.clientId,
    assigned_lawyer_id: input.lawyerId,
    service_slug: input.slug,
    price_snapshot_paise: input.pricePaise,
    price: input.pricePaise / 100, // legacy NOT NULL column
    // On top of the price, so a refund (which goes by the price) keeps it back.
    platform_fee_paise: input.platformFeePaise,
    pay_method: input.payMethod,
    doc_status: 'new',
    // Money snapshots: a later settings change never moves an existing order.
    accept_deadline: new Date(acceptDeadlineMs(Date.now(), input.acceptWindowHours)).toISOString(),
    platform_fee_rate_snapshot: input.feeRate,
    free_call_minutes_snapshot: input.freeCallMinutes,
    customer_notes: input.customerNotes ?? null,
    open_offer_consent: input.openOfferConsent,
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
    // 23505: the webhook and the browser arrived together and collided on the id
    // before the gateway order was looked at. The other one made the order.
    if (error && error.code !== '23505') throw error
    if (data && data.length > 0) return { order: data[0], created: true }
    const { data: existing, error: readErr } = await supabase
      .from('service_orders').select('*').eq('gateway_order_id', input.gatewayOrderId).single()
    if (readErr) throw readErr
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
  const { accept_window_hours } = await getSettings()
  await notifyOrder({
    to: order.assigned_lawyer_id, toRole: 'lawyer', orderId: order.id, event: 'order_placed',
    title: 'New document order',
    message: `A client has ordered ${order.service_slug}. Accept within ${accept_window_hours} hours or it is cancelled and refunded.`,
    pushBody: `${order.service_slug} — accept within ${accept_window_hours}h`,
  })
}

interface Checkout {
  id?: string
  accountId: string; lawyerId: string; serviceSlug: string; pricePaise: number; platformFeePaise: number
  customerNotes: string | null; openOfferConsent: boolean
}

/**
 * What a card payment is for. The Razorpay order carries only an id, because its
 * notes hold 256 characters each and a client's description is often longer.
 * One opened before that change carries everything itself, and still counts.
 */
async function checkoutFor(notes: Record<string, string>): Promise<Checkout | null> {
  if (!notes.orderId) {
    return {
      accountId: notes.accountId, lawyerId: notes.lawyerId, serviceSlug: notes.serviceSlug,
      pricePaise: Number(notes.pricePaise), platformFeePaise: 0,
      customerNotes: notes.customerNotes || null, openOfferConsent: notes.openOfferConsent === 'true',
    }
  }
  const { data, error } = await supabase.from('order_checkouts').select('*').eq('id', notes.orderId).maybeSingle()
  // Not "no such checkout": money has been taken, so the webhook must try again.
  if (error) throw error
  return data && {
    id: data.id, accountId: data.account_id, lawyerId: data.lawyer_id, serviceSlug: data.service_slug,
    pricePaise: Number(data.price_paise), platformFeePaise: Number(data.platform_fee_paise ?? 0), customerNotes: data.customer_notes, openOfferConsent: data.open_offer_consent,
  }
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
  const checkout = await checkoutFor(notes)
  if (!checkout || (expectedAccountId && checkout.accountId !== expectedAccountId)) {
    return { error: 'Order not found', status: 404 }
  }

  const { pricePaise } = checkout
  if (!Number.isInteger(pricePaise) || pricePaise <= 0) {
    return { error: 'Payment order is missing its price', status: 400 }
  }

  const cfg = await getSettings()
  const { order, created } = await insertPaidOrder({
    id: checkout.id,
    clientId: checkout.accountId,
    lawyerId: checkout.lawyerId,
    slug: checkout.serviceSlug,
    pricePaise,
    platformFeePaise: checkout.platformFeePaise,
    payMethod: 'razorpay',
    gatewayOrderId: razorpayOrderId,
    customerNotes: checkout.customerNotes,
    openOfferConsent: checkout.openOfferConsent,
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
    if (refusedAsSuspended(user, res)) return

    const { serviceSlug, lawyerId, payMethod, customerNotes, expectedPricePaise, clientRequestId, open_offer_consent: openOfferConsent } = req.body as {
      serviceSlug: string; lawyerId: string; payMethod: 'coins' | 'razorpay'; customerNotes?: string
      expectedPricePaise?: number; clientRequestId?: string; open_offer_consent: boolean
    }
    if (!getDocument(serviceSlug)) return res.status(404).json({ error: 'Unknown service' })

    const off = await resolveOffering(lawyerId, serviceSlug)
    if ('error' in off) return res.status(off.status).json({ error: off.error })
    const pricePaise = off.pricePaise
    const receipt = orderReceipt(pricePaise, PLATFORM_FEE_PAISE)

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
      let placed: any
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
        insert: async () => {
          const r = await insertPaidOrder({
            clientId: user.id, lawyerId, slug: serviceSlug, pricePaise, platformFeePaise: receipt.platform_fee_paise, payMethod: 'coins', customerNotes, clientRequestId, openOfferConsent,
            feeRate: cfg.platform_fee_rate, freeCallMinutes: cfg.order_call_free_minutes, acceptWindowHours: cfg.accept_window_hours,
          })
          placed = r.order
          return r
        },
        chargeLanded: async (key) => {
          const { data, error } = await supabase.from('wallet_transactions').select('id').eq('gateway_ref', key).maybeSingle()
          if (error) return null   // unknown — the flow must not delete the order on a guess
          return Boolean(data)
        },
        debit: async (orderId, key) => {
          const { error } = await supabase.rpc('debit_wallet_for_order', {
            p_order_id: orderId, p_account_id: user.id, p_amount_paise: orderTotalPaise(placed), p_idem_key: key,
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
          return res.status(402).json({ error: reservedForCall ? RESERVED_FOR_CALL : `Not enough coins: this order is ₹${receipt.total_charged_paise / 100} with the platform fee. Top up your wallet or pay with Razorpay.`, code: 'INSUFFICIENT_FUNDS' })
        }
        logger.error({ err: errorInfo(result.error) }, '[orders] coins order failed')
        return res.status(500).json({ error: 'Could not place the order' })
      }
      return res.status(result.deduped ? 200 : 201).json({
        paid: true, order: publicOrder(result.order), ...(result.deduped ? { deduped: true } : {}),
      })
    }

    // Razorpay: open a checkout order; the service_orders row is created on settle.
    // Saved first, so a payment can never arrive for a checkout we do not have.
    const orderId = randomUUID()
    const { error: checkoutErr } = await supabase.from('order_checkouts').insert({
      id: orderId, account_id: user.id, lawyer_id: lawyerId, service_slug: serviceSlug, price_paise: pricePaise, platform_fee_paise: receipt.platform_fee_paise,
      customer_notes: customerNotes || null, open_offer_consent: openOfferConsent,
    })
    if (checkoutErr) throw checkoutErr
    const rzOrder = await razorpay.orders.create({
      amount: receipt.total_charged_paise,
      currency: 'INR',
      receipt: `doc_${lawyerId.slice(0, 6)}_${Date.now()}`,
      notes: { purpose: 'document_order', orderId },
    })
    return res.status(201).json({
      paid: false,
      receipt_summary: receipt,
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
  const { data, error } = await supabase
    .from('service_orders')
    .update({ doc_status: to, updated_at: new Date().toISOString(), ...extra })
    .eq('id', orderId)
    .in('doc_status', from)
    // While an admin is deciding, only their decision moves the order.
    .eq('review_open', false)
    .select('*')
  // A database fault is not "someone else got there first".
  if (error) throw error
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
    // 'refunded' is a captured payment since given back in full: a retry must still
    // find it. Never a failed attempt, whose empty refund list would mean nothing.
    const resp = await razorpay.orders.fetchPayments(razorpayOrderId) as unknown as { items?: Array<{ id: string; status: string }> }
    const items = resp?.items ?? []
    return items.find(p => p.status === 'captured' || p.status === 'refunded')?.id ?? null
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
function realRefundDeps(): RefundDeps {
  // A bonus paid before refunds stopped carrying one stays on the order's record.
  let earlierBonus = 0
  // Where the coins of this refund went, for the message about it.
  let went: RefundSplit | null = null
  return {
    async findCoinCredit(key) {
      const { data } = await supabase.from('wallet_transactions').select('amount').eq('gateway_ref', key).maybeSingle()
      return data ? Math.round(Number(data.amount) * 100) : null
    },

    // Each part goes back to the bucket the order took it from.
    async creditCoins({ accountId, orderId, amountPaise, key, note }) {
      const { data: spend } = await supabase.from('welcome_credit_spends').select('*').eq('charge_key', orderChargeKey(orderId)).maybeSingle()
      const { error } = await supabase.rpc('refund_order_coins', {
        p_account_id: accountId, p_amount_paise: amountPaise, p_reference: key, p_note: note, p_charge_key: orderChargeKey(orderId),
      })
      if (error) return error.message
      went = refundSplit(amountPaise, spend)
      return null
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
    // caller saw, so exactly one of any number of overlapping callers records. The
    // lawyer's unpaid earning comes down in the same transaction.
    async claimSlice(a) {
      const r = await orderRpc('order_refund_record', {
        p_order_id: a.orderId, p_expected: a.expectedAlready, p_total: a.newTotal,
        p_method: a.method, p_bonus: earlierBonus, p_full: a.fullyRefunded,
      })
      return r.ok
    },

    refundAddons(order, method, actorId) { return refundPaidAddons(order, method, actorId, this.gateway) },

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
      await notifyOrder({
        to: a.accountId, toRole: 'client', orderId: a.orderId, event: 'order_refunded', occurrence: a.refundedTotalPaise,
        type: 'payment', title: 'Refund issued',
        // Credit goes back with the expiry it had, so it is named apart from the rest.
        message: went && (went.bonusPaise > 0 || went.welcomePaise > 0)
          ? `${a.message} ${describeSplit(went)}. Credit keeps its original expiry date.` : a.message,
      })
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
        .select('refund_amount_paise, refund_bonus_paise, refund_method, price_snapshot_paise, earning_paise, earning_settled, assigned_lawyer_id')
        .eq('id', orderId).maybeSingle()
      // A failed read (or a vanished row) must NOT look like "nothing refunded":
      // return null so runRefund aborts instead of risking a second refund.
      if (error || !data) return null
      earlierBonus = Number(data.refund_bonus_paise ?? 0)
      return {
        refundAmountPaise: Number(data.refund_amount_paise ?? 0),
        refundMethod: data.refund_method ?? null,
        price_snapshot_paise: data.price_snapshot_paise, earning_paise: data.earning_paise,
        earning_settled: data.earning_settled, assigned_lawyer_id: data.assigned_lawyer_id,
      }
    },

    async holdEarning(orderId) {
      // Not if a payout settled it this moment: then the refund owes a correction
      // instead, and the retry will see that. Held, no payout can settle it.
      // Before delivery the hold is only for as long as the refund is unrecorded.
      const { error: ownErr } = await supabase.from('service_orders').update({ earning_hold: true, refund_hold: true })
        .eq('id', orderId).eq('earning_hold', false).eq('earning_settled', false).is('earning_paise', null)
      if (ownErr) return false
      const { data, error } = await supabase.from('service_orders')
        .update({ earning_hold: true, updated_at: new Date().toISOString() })
        .eq('id', orderId).eq('earning_settled', false).select('id')
      return !error && data.length > 0
    },

    async amountActuallyPaid(order) {
      // A Razorpay order's row is created only after the payment is captured, so
      // its snapshot is what was paid — or, after a new lawyer took it for less,
      // what is left of it once the difference went back as coins. A coins order's row is written BEFORE its
      // wallet debit, so the truth is whether that debit landed — look it up by
      // the order's own charge key. A failed read returns null so the refund
      // aborts rather than guessing the order was paid.
      if (order.pay_method !== 'coins') return Number(order.price_snapshot_paise ?? 0)
      const { data, error } = await supabase.from('wallet_transactions')
        .select('amount').eq('gateway_ref', orderChargeKey(order.id)).maybeSingle()
      if (error) return null
      return data ? Math.round(Number(data.amount) * 100) : 0
    },

    async pinRefundMethod(orderId, method, replace) {
      // Set it only if unset — one method per order. Under the refund lock this
      // cannot race itself; the guard is belt-and-braces for a stale-lock re-take.
      const pin = supabase.from('service_orders').update({ refund_method: method }).eq('id', orderId)
      const { error } = await (replace ? pin : pin.is('refund_method', null))
      if (error) return false
      const { error: markErr } = await supabase.from('service_orders')
        .update({ refund_pending: true, updated_at: new Date().toISOString() }).eq('id', orderId)
      return !markErr
    },

    async refundNotSent(orderId) {
      const { error } = await supabase.from('service_orders').update({ refund_pending: false }).eq('id', orderId)
      if (error) logger.error({ ...errorInfo(error), orderId }, '[orders] could not clear a refund that was not sent')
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
 * more than was paid, less the platform fee, and never adds to it. Coins-paid
 * orders go back to the wallet, each part to the bucket it came from; Razorpay-paid
 * orders go to the wallet by default (instant) or to the original payment when asked. A refund after the earning was already paid out records
 * an admin-visible correction rather than clawing money back.
 */
export async function refundOrder(order: any, opts: RefundOptions): Promise<RefundResult> {
  // Coins need a wallet to go to. Refused before anything is held or marked.
  if (!order.account_id && (order.pay_method === 'coins' || (order.refund_method ?? opts.method ?? 'coins') === 'coins')) {
    return { ok: false, error: 'This client has deleted their account, so coins cannot be returned. Refund a card payment to the card instead.' }
  }
  const result = await runRefund(order as RefundableOrder, opts, realRefundDeps())
  if (result.ok && opts.amountPaise === undefined) {
    // Nothing is owed any more. If this is not saved the job repeats a refund that
    // finds nothing left to do, and tries this again.
    const { error } = await supabase.from('service_orders').update({ full_refund_due: false })
      .eq('id', order.id).eq('full_refund_due', true).not('refunded_at', 'is', null)
    if (error) logger.error({ ...errorInfo(error), orderId: order.id }, '[orders] could not mark a full refund finished')
  }
  return result
}

/** Shown on the order timeline when a refund could not be completed yet. Neutral
 * on purpose — the client sees the timeline; the technical reason goes to admins. */
const REFUND_DELAYED_NOTE = 'Refund delayed — being reviewed'

/** Tells both sides an order is off. The refund announces itself separately. */
export async function notifyCancelled(order: any, what: string): Promise<void> {
  const common = { orderId: order.id, event: 'order_cancelled' as const, title: 'Order cancelled' }
  await Promise.all([
    notifyOrder({ ...common, to: order.account_id, toRole: 'client', email: true, message: `Your ${order.service_slug} order ${what}. Your refund is on its way.` }),
    notifyOrder({ ...common, to: order.assigned_lawyer_id, toRole: 'lawyer', message: `A ${order.service_slug} order ${what}.` }),
  ])
}

/** The real dependencies for lib/orderSweep, backed by Supabase. */
function realSweepDeps(): SweepDeps {
  return {
    now: () => Date.now(),

    async findExpiredNew(nowIso, limit) {
      const { data } = await supabase.from('service_orders').select('*')
        .eq('doc_status', 'new').lt('accept_deadline', nowIso).limit(limit)
      return (data ?? []) as SweepOrder[]
    },

    // Decided under the order's lock, so of any number of overlapping runs exactly
    // one wins — and an order accepted or put on offer meanwhile is left alone.
    async expire(orderId) {
      const { open_offer_hours } = await getSettings()
      const r = await orderRpc('order_release', { p_order_id: orderId, p_lawyer_id: null, p_reason: null, p_offer_hours: open_offer_hours })
      if (r.outcome === 'none') return null
      if (r.outcome === 'offered') await announceOffer(r.order, { declined: false })
      // An order that was never charged was never shown to anyone, and has no refund.
      else if (r.paid && awaitsRefundChoice(r.order, Date.now())) {
        await announceRefundChoice(r.order)
        await notifyOrder({
          to: r.order.assigned_lawyer_id, toRole: 'lawyer', orderId, event: 'order_cancelled', title: 'Order cancelled',
          message: `A ${r.order.service_slug} order was cancelled because it was not accepted in time.`,
        })
      }
      else if (r.paid) {
        await notifyCancelled(r.order, r.order.original_lawyer_id
          ? 'was cancelled because no other lawyer took it' : 'was cancelled because it was not accepted in time')
      }
      return { order: r.order as SweepOrder, offered: r.outcome === 'offered' }
    },

    // A cancelled order with nothing refunded is an unfinished cancellation. The
    // sweep re-checks each row with needsRefundRetry, so this only has to narrow.
    async findStuckCancelled(cancelledBeforeIso, limit) {
      const { data } = await supabase.from('service_orders').select('*')
        .in('doc_status', ['cancelled', 'refunded']).gt('price_snapshot_paise', 0)
        .lt('cancelled_at', cancelledBeforeIso)
        .or(`refund_choice_until.is.null,refund_choice_until.lte.${new Date().toISOString()}`)
        .or('full_refund_due.eq.true,and(doc_status.eq.cancelled,refunded_at.is.null,or(refund_amount_paise.is.null,refund_amount_paise.eq.0))')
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
 * Cancels and refunds every 'new' order whose acceptance window or open offer has
 * lapsed (or, with the client's consent, first opens it to other lawyers), and
 * completes any earlier cancellation whose refund never went through. Run by the
 * scheduler (POST /api/jobs/auto-cancel-orders); safe to run twice or at once —
 * see lib/orderSweep.
 */
export async function autoCancelExpiredOrders(): Promise<AutoCancelResult> {
  return runAutoCancel(realSweepDeps())
}

/**
 * Accepts every delivered document whose client has let the time run out, exactly
 * as if they had tapped Approve. Decided under each order's lock, so overlapping
 * runs accept it, and tell people, once.
 */
export async function autoAcceptDelivered(): Promise<{ accepted: number }> {
  const { data, error } = await supabase.rpc('order_auto_accept', { p_limit: 200 })
  if (error) throw error
  const orders = data as any[]
  await Promise.all(orders.flatMap(o => [
    notifyOrder({
      to: o.account_id, toRole: 'client', orderId: o.id, event: 'order_completed', email: true, title: 'Your order is complete',
      message: `Your ${o.service_slug} order was accepted automatically because we did not hear from you in time. You can still download your document.`,
    }),
    notifyOrder({
      to: o.assigned_lawyer_id, toRole: 'lawyer', orderId: o.id, event: 'order_completed', title: 'Order completed',
      message: `The client did not answer in time, so their ${o.service_slug} order was accepted automatically.`, pushBody: o.service_slug,
    }),
  ]))
  return { accepted: orders.length }
}

// ── Lawyer fulfilment transitions ─────────────────────────────────────────────

router.post('/:id/accept', async (req: Request, res: Response) => {
  try {
    const ctx = await lawyerOnOrder(req, res, String(req.params.id))
    if (!ctx) return
    const r = await orderRpc('order_accept', { p_order_id: ctx.order.id, p_lawyer_id: ctx.user.id })
    if (!r.ok) return refuse(res, r)
    const updated = r.order
    await notifyOrder({
      to: updated.account_id, toRole: 'client', orderId: updated.id, event: 'order_accepted', email: true, title: 'Order accepted',
      message: `Your ${updated.service_slug} order has been accepted and is being worked on.`, pushBody: updated.service_slug,
    })
    return res.json({ order: publicOrder(updated) })
  } catch (err) {
    logger.error({ err }, '[orders] accept failed')
    return res.status(500).json({ error: 'Could not accept the order' })
  }
})

// Decline an order not yet accepted. With the client's consent it opens to other
// lawyers, once; otherwise it is cancelled and refunded in full. A repeat changes
// nothing, except to finish a refund the first attempt could not.
router.post('/:id/decline', validateParams(uuidParamSchema), validateBody(orderDeclineSchema), async (req: Request, res: Response) => {
  try {
    const user = await getAuthUser(req)
    if (!user) return res.status(401).json({ error: 'Not authenticated' })
    if (user.role !== 'lawyer') return res.status(403).json({ error: 'Only the assigned lawyer can do that' })
    const id = String(req.params.id)
    if (!(await loadOrder(id))) return refuse(res, { ok: false, code: 'ORDER_NOT_FOUND' })
    // The client reads this, so it is masked like anything else they are sent.
    const reason = maskContent((req.body as { reason: string }).reason).masked
    const { open_offer_hours } = await getSettings()
    const r = await orderRpc('order_release', { p_order_id: id, p_lawyer_id: user.id, p_reason: reason, p_offer_hours: open_offer_hours })
    if (!r.ok) return refuse(res, r)
    // To the lawyer both mean the order goes on without them, and apps know only these two.
    const reply = { ok: true, outcome: r.outcome === 'cancelled' ? 'cancelled' : 'offered', duplicate: r.duplicate as boolean }
    if (r.outcome === 'offered') {
      // On a repeat too, while it is still on offer: each person is told once.
      if (r.order.doc_status === 'new' && !r.order.assigned_lawyer_id) await announceOffer(r.order, { declined: true })
      return res.json(reply)
    }
    await notifyOrder({
      to: r.order.account_id, toRole: 'client', orderId: id, event: 'order_declined', email: true, title: 'Your lawyer declined',
      message: `Your ${r.order.service_slug} order was declined. Reason: ${r.order.decline_reason}. `
        + (awaitsRefundChoice(r.order, Date.now()) ? 'It has been cancelled.' : `We are refunding ${refundTerms(r.order)}.`),
    })
    // Declined by a second lawyer: card money waits for the client to say where.
    if (awaitsRefundChoice(r.order, Date.now())) {
      await announceRefundChoice(r.order)
      return res.json(reply)
    }
    // They have chosen since, and that refund is the one to finish.
    if (r.duplicate && r.order.original_lawyer_id && r.order.refund_method) return res.json(reply)
    const refund = await refundOrder(r.order, { actorId: user.id, reason: 'Lawyer declined the order' })
      .catch((err: unknown) => ({ ok: false as const, error: errorInfo(err).message }))
    if (!refund.ok) logger.error({ orderId: id, error: refund.error }, '[orders] refund after a decline failed — the sweep will retry')
    return res.json(reply)
  } catch (err) {
    logger.error(errorInfo(err), '[orders] decline failed')
    return res.status(500).json({ error: 'Could not decline the order' })
  }
})

// ── Open offers ───────────────────────────────────────────────────────────────
// Orders this lawyer could take over now. Only the service, amount and expiry:
// nothing about the client or their notes until the order is theirs.
router.get('/open-offers', async (req: Request, res: Response) => {
  try {
    const user = await getAuthUser(req)
    if (!user) return res.status(401).json({ error: 'Not authenticated' })
    if (user.role !== 'lawyer') return res.status(403).json({ error: 'Only lawyers can see open offers' })
    const [direct, above] = await Promise.all([
      supabase.rpc('order_offers_for', { p_lawyer_id: user.id }), supabase.rpc('order_offers_above', { p_lawyer_id: user.id }),
    ])
    for (const r of [direct, above]) if (r.error) throw r.error
    const offer = (o: any) => ({
      id: o.id, serviceSlug: o.service_slug, serviceTitle: getDocument(o.service_slug)?.title ?? o.service_slug,
      amountPaise: o.amount_paise, expiresAt: o.expires_at,
    })
    return res.json({
      offers: (direct.data as any[]).map(offer),
      // Priced above what the client paid. Apart from the others, because an app that
      // does not know of these would offer to accept them.
      aboveBudget: (above.data as any[]).map(o => ({
        ...offer(o), yourPricePaise: o.price_paise, extraPaise: o.price_paise - o.amount_paise, requestId: o.request_id ?? null,
      })),
    })
  } catch (err) {
    logger.error(errorInfo(err), '[orders] open offers failed')
    return res.status(500).json({ error: 'Could not load open offers' })
  }
})

// Take one over. The first to accept gets it, at the price on their own listing.
router.post('/:id/accept-offer', validateParams(uuidParamSchema), async (req: Request, res: Response) => {
  try {
    const user = await getAuthUser(req)
    if (!user) return res.status(401).json({ error: 'Not authenticated' })
    if (user.role !== 'lawyer') return res.status(403).json({ error: 'Only lawyers can accept an offer' })
    const r = await orderRpc('order_offer_accept', { p_order_id: String(req.params.id), p_lawyer_id: user.id })
    if (!r.ok) return refuse(res, r)
    await announceOfferTaken(r.order)
    return res.json({ order: publicOrder(r.order) })
  } catch (err) {
    logger.error(errorInfo(err), '[orders] accept offer failed')
    return res.status(500).json({ error: 'Could not accept the offer' })
  }
})

// Too dear to accept outright: ask the client to pay up to the lawyer's own listed
// price. If they do, the order is that lawyer's.
for (const [path, fn] of [['/:id/offer-request', 'order_offer_request'], ['/:id/offer-request/withdraw', 'order_offer_withdraw']] as const) {
  router.post(path, validateParams(uuidParamSchema), async (req: Request, res: Response) => {
    try {
      const user = await getAuthUser(req)
      if (!user) return res.status(401).json({ error: 'Not authenticated' })
      if (user.role !== 'lawyer') return res.status(403).json({ error: 'Only lawyers can do that' })
      const r = await orderRpc(fn, { p_order_id: String(req.params.id), p_lawyer_id: user.id })
      if (!r.ok) return refuse(res, r)
      if (fn === 'order_offer_withdraw') {
        if (r.request_id) await announceExtraWithdrawn(r.order, r.request_id)
        return res.json({ ok: true, withdrawn: Boolean(r.request_id) })
      }
      await announceExtraRequested(r.order, r.request)
      return res.status(r.duplicate ? 200 : 201).json({ request: { id: r.request.id, extraPaise: r.request.amount_paise, createdAt: r.request.created_at } })
    } catch (err) {
      logger.error(errorInfo(err), '[orders] offer request failed')
      return res.status(500).json({ error: 'Something went wrong. Please try again.' })
    }
  })
}

// The client's page for one request, open or not: a link in an email outlives the
// offer, and has to say so. Paid like an add-on (routes/orderRoom.ts).
router.get('/:id/offer-requests/:requestId', async (req: Request, res: Response) => {
  try {
    const ctx = await clientOnOrder(req, res, String(req.params.id))
    if (!ctx) return
    const request = (await offerRequests(ctx.order.id)).find(r => r.id === req.params.requestId)
    if (!request) return res.status(404).json({ error: 'Offer not found', code: 'OFFER_NOT_FOUND' })
    return res.json({ order: publicOrder(ctx.order), serviceTitle: getDocument(ctx.order.service_slug)?.title ?? ctx.order.service_slug, request })
  } catch (err) {
    logger.error(errorInfo(err), '[orders] offer request read failed')
    return res.status(500).json({ error: 'Could not load the offer' })
  }
})

router.post('/:id/start', async (req: Request, res: Response) => {
  try {
    const ctx = await lawyerOnOrder(req, res, String(req.params.id))
    if (!ctx) return
    const updated = await advance(ctx.order.id, ['accepted'], 'in_progress')
    if (!updated) return res.status(409).json({ error: `Cannot start work on an order that is ${ctx.order.doc_status}` })
    await recordStatus(updated.id, 'in_progress', ctx.user.id, 'Lawyer started work')
    await notifyOrder({
      to: updated.account_id, toRole: 'client', orderId: updated.id, event: 'order_started', title: 'Work has started',
      message: `Your lawyer has started work on your ${updated.service_slug} order.`,
    })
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
    await notifyOrder({
      to: updated.account_id, toRole: 'client', orderId: updated.id, event: 'order_input_needed', occurrence: updated.updated_at,
      screen: 'order_chat', title: 'Your input is needed',
      message: `Your lawyer needs more information for your ${updated.service_slug} order.`,
    })
    return res.json({ order: publicOrder(updated) })
  } catch (err) {
    logger.error({ err }, '[orders] request-input failed')
    return res.status(500).json({ error: 'Could not update the order' })
  }
})

/** Wraps multer so a rejected file returns a clean 400 instead of a 500. */
function receiveDeliverable(req: Request, res: Response, next: () => void) {
  deliverableUpload.single('file')(req as any, res as any, (err: any) => {
    if (!err) return next()
    if (err.code === 'LIMIT_FILE_SIZE') return res.status(400).json({ error: `File too large (max ${MAX_DELIVERABLE_BYTES / 1024 / 1024} MB)`, code: 'FILE_TOO_LARGE' })
    return res.status(400).json({ error: 'Upload failed', code: 'BAD_UPLOAD' })
  })
}

const canDeliver = (order: any) => ['in_progress', 'awaiting_client'].includes(order.doc_status)
const notDeliverable = (res: Response, order: any) =>
  res.status(409).json({ error: `Cannot deliver an order that is ${order.doc_status}`, code: 'ORDER_NOT_ACTIVE' })

interface StoredFile { path: string; name: string; mime: string; size: number }

/** Checks one finished document and stores it, or sends the refusal. */
async function storeDeliverable(order: any, file: Express.Multer.File | undefined, res: Response): Promise<StoredFile | null> {
  const refuseFile = (error: string, code: string) => { res.status(400).json({ error, code }); return null }
  if (!file) return refuseFile('Attach the deliverable file', 'NO_FILE')
  const { deliverable_max_mb: maxMb } = await getSettings()
  if (file.size > maxMb * 1024 * 1024) return refuseFile(`File too large (max ${maxMb} MB)`, 'FILE_TOO_LARGE')
  // By its content: the declared type is only the sender's word.
  const mime = sniffFile(file.buffer)?.mime ?? ''
  if (!isAllowedDeliverable(mime, file.size)) return refuseFile('The finished document must be a PDF', 'FILE_TYPE')
  if (await scanFile({ buffer: file.buffer, mime }) === 'infected') return refuseFile('This file did not pass our virus check', 'FILE_REFUSED')
  const path = `orders/${order.id}/deliverable-${randomUUID()}.pdf`
  const { error } = await storageClient.storage.from(DELIVERABLE_BUCKET).upload(path, file.buffer, { contentType: mime, upsert: false })
  if (error) {
    logger.error({ ...errorInfo(error), orderId: order.id }, '[orders] deliverable upload failed')
    res.status(500).json({ error: 'Upload failed. Please try again.' })
    return null
  }
  return { path, name: maskFileName(file.originalname ?? '', 'document.pdf').slice(0, 255), mime, size: file.size }
}

async function announceDelivery(order: any, deliverableId: string): Promise<void> {
  const until = order.auto_accept_at ? ` If we do not hear from you by ${whenIst(order.auto_accept_at)}, it is accepted automatically.` : ''
  await notifyOrder({
    to: order.account_id, toRole: 'client', orderId: order.id, event: 'order_delivered', occurrence: deliverableId, email: true,
    title: 'Your document is ready', pushBody: order.service_slug,
    message: `Your ${order.service_slug} has been delivered. Accept it, or ask for a revision.${until}`,
  })
}

/** Uploads that never became part of a delivery. Best effort: they are only clutter. */
async function dropUnusedUploads(orderId: string): Promise<void> {
  const { data, error } = await supabase.from('order_deliverable_uploads').delete()
    .eq('order_id', orderId).is('used_at', null).select('storage_path')
  if (error) { logger.warn({ ...errorInfo(error), orderId }, '[orders] unused uploads not removed'); return }
  if (data.length > 0) await storageClient.storage.from(DELIVERABLE_BUCKET).remove(data.map(u => u.storage_path))
}

// One file, uploaded and delivered in one step. Delivering writes the lawyer's
// earning — price snapshot + paid add-ons, the gross; the fee and TDS come off at
// payout. One transaction, so an add-on paid at this very moment is either counted
// or refused.
router.post('/:id/deliver', receiveDeliverable, async (req: Request, res: Response) => {
  try {
    const ctx = await lawyerOnOrder(req, res, String(req.params.id))
    if (!ctx) return
    if (!canDeliver(ctx.order)) return notDeliverable(res, ctx.order)
    const file = await storeDeliverable(ctx.order, req.file, res)
    if (!file) return
    const delivered = await orderRpc('order_deliver', {
      p_order_id: ctx.order.id, p_lawyer_id: ctx.user.id, p_path: file.path, p_name: file.name, p_mime: file.mime, p_size: file.size,
    })
    if (!delivered.ok) {
      await storageClient.storage.from(DELIVERABLE_BUCKET).remove([file.path])
      return refuse(res, delivered)
    }
    await announceDelivery(delivered.order, delivered.deliverable_id)
    return res.json({ order: publicOrder(delivered.order), version: delivered.version })
  } catch (err) {
    logger.error(errorInfo(err), '[orders] deliver failed')
    return res.status(500).json({ error: 'Could not deliver the order' })
  }
})

// Several files: each is uploaded here, then all are delivered together, below. The
// client sees nothing until then.
router.post('/:id/deliverables/files', validateParams(uuidParamSchema), receiveDeliverable, async (req: Request, res: Response) => {
  try {
    const ctx = await lawyerOnOrder(req, res, String(req.params.id))
    if (!ctx) return
    if (!canDeliver(ctx.order)) return notDeliverable(res, ctx.order)
    const { count, error: countErr } = await supabase.from('order_deliverable_uploads').select('id', { count: 'exact', head: true })
      .eq('order_id', ctx.order.id).is('used_at', null)
    if (countErr) throw countErr
    if ((count ?? 0) >= MAX_WAITING_UPLOADS) {
      return res.status(409).json({ error: 'Too many files are waiting. Deliver the ones you have uploaded.', code: 'TOO_MANY_FILES' })
    }
    const file = await storeDeliverable(ctx.order, req.file, res)
    if (!file) return
    const { data, error } = await supabase.from('order_deliverable_uploads').insert({
      order_id: ctx.order.id, uploaded_by: ctx.user.id, storage_path: file.path, file_name: file.name, mime_type: file.mime, size_bytes: file.size,
    }).select('id').single()
    if (error) {
      await storageClient.storage.from(DELIVERABLE_BUCKET).remove([file.path])
      throw error
    }
    return res.status(201).json({ fileId: data.id, name: file.name, size: file.size })
  } catch (err) {
    logger.error(errorInfo(err), '[orders] deliverable file failed')
    return res.status(500).json({ error: 'Could not upload the file' })
  }
})

router.post('/:id/deliverables', validateParams(uuidParamSchema), validateBody(orderDeliverSchema), async (req: Request, res: Response) => {
  try {
    const ctx = await lawyerOnOrder(req, res, String(req.params.id))
    if (!ctx) return
    const delivered = await orderRpc('order_deliver_version', {
      p_order_id: ctx.order.id, p_lawyer_id: ctx.user.id, p_file_ids: (req.body as { fileIds: string[] }).fileIds, p_file: null,
    })
    if (!delivered.ok) return refuse(res, delivered)
    // On a repeat too: the first attempt may have stopped before this.
    await announceDelivery(delivered.order, delivered.deliverable_id)
    await dropUnusedUploads(ctx.order.id)
    return res.json({ order: publicOrder(delivered.order), version: delivered.version, duplicate: delivered.duplicate })
  } catch (err) {
    logger.error(errorInfo(err), '[orders] deliver failed')
    return res.status(500).json({ error: 'Could not deliver the order' })
  }
})

// ── Deliverables (download) ───────────────────────────────────────────────────
// Every version, newest first. The links are short-lived: ask again when one is opened.
router.get('/:id/deliverables', async (req: Request, res: Response) => {
  try {
    const ctx = await participantOnOrder(req, res, String(req.params.id))
    if (!ctx) return
    const { data, error } = await supabase.from('order_deliverables')
      .select('id, version, file_name, mime_type, size_bytes, storage_path, created_at')
      .eq('order_id', ctx.order.id).order('version', { ascending: false }).order('file_name', { ascending: true })
    if (error) throw error
    const urls = await signFiles(data.map(d => d.storage_path), DELIVERABLE_LINK_SECONDS)
    return res.json({
      latestVersion: data[0]?.version ?? null,
      linkSeconds: DELIVERABLE_LINK_SECONDS,
      deliverables: data.map(d => ({
        id: d.id, version: d.version, fileName: d.file_name, mimeType: d.mime_type, sizeBytes: d.size_bytes,
        url: urls.get(d.storage_path) ?? null, createdAt: d.created_at,
      })),
    })
  } catch (err) {
    logger.error(errorInfo(err), '[orders] deliverables read failed')
    return res.status(500).json({ error: 'Could not load deliverables' })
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
// Paid by card or bank, the client chooses where the money goes back: the wallet
// (instant, the default) or the original payment. Paid from the wallet, it always
// goes back there, whatever is asked: the wallet is one-way.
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
    await notifyOrder({
      to: updated.assigned_lawyer_id, toRole: 'lawyer', orderId: updated.id, event: 'order_cancelled', title: 'Order cancelled',
      message: `A ${updated.service_slug} order was cancelled before acceptance.`,
    })
    return res.json({
      order: publicOrder(updated),
      refund: refund.ok
        ? { ok: true, method: refund.method, amountPaise: refund.amountPaise, bonusPaise: 0 } // older apps read bonusPaise
        : { ok: false, pending: true, message: 'Your order is cancelled. Your refund is being processed and will reach you shortly.' },
    })
  } catch (err) {
    logger.error({ err }, '[orders] client cancel failed')
    return res.status(500).json({ error: 'Could not cancel the order' })
  }
})

// Where card money goes after an order no lawyer took was cancelled. Fixed the moment
// it is chosen, so a refund that has to be tried again goes the same way.
router.post('/:id/refund-choice', validateBody(orderRefundChoiceSchema), async (req: Request, res: Response) => {
  try {
    const ctx = await clientOnOrder(req, res, String(req.params.id))
    if (!ctx) return
    const { refundMethod } = req.body as { refundMethod: 'coins' | 'razorpay' }
    const { data: order, error } = await supabase.from('service_orders')
      .update({ refund_method: refundMethod, refund_choice_until: null }).eq('id', ctx.order.id).eq('doc_status', 'cancelled')
      .not('refund_choice_until', 'is', null).is('refund_method', null).is('refunded_at', null).select('*').maybeSingle()
    if (error) throw error
    if (!order) return refuse(res, { ok: false, code: 'REFUND_CHOSEN' })
    const refund = await refundOrder(order, { actorId: ctx.user.id, reason: 'No lawyer took the order' })
    if (!refund.ok) logger.error({ orderId: order.id, error: refund.error }, '[orders] a chosen refund failed — the sweep will retry')
    return res.json({
      order: publicOrder(order),
      refund: refund.ok ? { ok: true, method: refund.method, amountPaise: refund.amountPaise }
        : { ok: false, pending: true, message: 'Your refund is being processed and will reach you shortly.' },
    })
  } catch (err) {
    logger.error(errorInfo(err), '[orders] refund choice failed')
    return res.status(500).json({ error: 'Could not save your choice. Please try again.' })
  }
})

// Request a revision of a delivered document, saying what to change.
// The free ones go straight back to work. Past them the lawyer chooses: do it free, or
// quote for it (routes/orderRoom.ts, revision-choice), and until then it stays delivered.
router.post('/:id/request-revision', validateBody(orderRevisionSchema), async (req: Request, res: Response) => {
  try {
    const ctx = await clientOnOrder(req, res, String(req.params.id))
    if (!ctx) return
    // The lawyer reads this, so it is masked like anything else the client writes.
    const note = maskContent((req.body as { note: string }).note).masked
    const cfg = await getSettings()
    const r = await orderRpc('order_revision_request', {
      p_order_id: ctx.order.id, p_client_id: ctx.user.id, p_note: note, p_max_revisions: cfg.max_revisions,
    })
    if (!r.ok) return refuse(res, r)
    const updated = r.order
    const said = ` Note: ${note}`
    await notifyOrder({
      to: updated.assigned_lawyer_id, toRole: 'lawyer', orderId: updated.id, event: 'revision_requested', occurrence: r.revision_id,
      screen: 'order_revision', extra: { revisionId: r.revision_id }, title: r.extra ? 'Further revision requested' : 'Revision requested', pushBody: updated.service_slug,
      message: r.extra
        ? `The client has used their free revisions on ${updated.service_slug} and asks for another. Do it free, or send a price.${said}`
        : `The client asked for a revision on their ${updated.service_slug} order (${updated.revision_count} of ${cfg.max_revisions}).${said}`,
    })
    return res.json({ order: publicOrder(updated), awaitingLawyerChoice: Boolean(r.extra) })
  } catch (err) {
    logger.error({ err }, '[orders] request-revision failed')
    return res.status(500).json({ error: 'Could not request a revision' })
  }
})

// Accept the delivered document. The order completes for good, and only now does the
// lawyer's earning become payable (trg_order_clocks dates it).
router.post('/:id/approve', async (req: Request, res: Response) => {
  try {
    const ctx = await clientOnOrder(req, res, String(req.params.id))
    if (!ctx) return
    const updated = await advance(ctx.order.id, ['delivered'], 'completed', { completed_at: new Date().toISOString() })
    if (!updated && ctx.order.review_open) return refuse(res, { ok: false, code: 'UNDER_REVIEW' })
    if (!updated) return res.status(409).json({ error: `Cannot approve an order that is ${ctx.order.doc_status}` })
    await recordStatus(updated.id, 'completed', ctx.user.id, 'Client approved the document')
    await notifyOrder({
      to: updated.assigned_lawyer_id, toRole: 'lawyer', orderId: updated.id, event: 'order_completed', title: 'Order completed',
      message: `The client approved their ${updated.service_slug} order.`, pushBody: updated.service_slug,
    })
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

// Report a problem — holds the earning out of payouts and opens a dispute. Either side
// may: the client about the work, the lawyer when the two cannot agree on more of it.
router.post('/:id/report-problem', validateBody(orderReportProblemSchema), async (req: Request, res: Response) => {
  try {
    const ctx = await participantOnOrder(req, res, String(req.params.id))
    if (!ctx) return
    if (ctx.role === 'admin') return res.status(403).json({ error: 'Not your order' })
    const order = ctx.order
    if (['cancelled', 'refunded'].includes(order.doc_status)) {
      return res.status(409).json({ error: 'This order is already closed.' })
    }
    const { reason } = req.body as { reason: string }

    const { data: dispute, error: disputeErr } = await supabase.from('disputes').insert({
      service_order_id: order.id, client_id: order.account_id, lawyer_id: order.assigned_lawyer_id,
      reason, status: 'open', opened_by: ctx.user.id,
    }).select('id').single()
    if (disputeErr) throw disputeErr
    // Hold the earning if it has not yet been paid into a batch. After the dispute
    // exists: a review decided in between then sees it, and leaves the hold on.
    if (!order.earning_settled) {
      const { error: holdErr } = await supabase.from('service_orders')
        .update({ earning_hold: true, updated_at: new Date().toISOString() }).eq('id', order.id)
      if (holdErr) throw holdErr
    }
    await notifyAdminsOfOrder({
      orderId: order.id, event: 'problem_reported', occurrence: dispute.id, link: '/admin/disputes',
      title: 'Problem reported on a document order',
      message: `The ${ctx.role} reported a problem with ${order.service_slug} (order ${order.order_number}).`,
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
    const work = await workStatuses(visible)
    return res.json({ orders: visible.map(o => ({ ...publicOrder(o), ...work.get(o.id), revisionCount: o.revision_count ?? 0 })) })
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

    const [{ data: history }, cfg, work, earning] = await Promise.all([
      supabase.from('order_status_history').select('status, note, created_at')
        .eq('order_id', order.id).order('created_at', { ascending: true }),
      getSettings(), workStatuses([order]),
      // Theirs alone: the client is never shown the split.
      ctx.role === 'lawyer' ? documentEarningsForLawyer(order.id, ctx.user.id) : null,
    ])

    // The other party's display name only — never contact details.
    const otherId = ctx.role === 'lawyer' ? order.account_id : order.assigned_lawyer_id
    let counterpartyName: string | null = null
    if (otherId) {
      const { data: acct } = await supabase.from('accounts').select('first_name, last_name').eq('id', otherId).maybeSingle()
      if (acct) counterpartyName = [acct.first_name, acct.last_name].filter(Boolean).join(' ').trim() || null
    }

    // Lawyers asking for the difference, while the client can still pay one.
    const requests = ctx.role !== 'lawyer' && order.doc_status === 'new' && !order.assigned_lawyer_id && order.open_offer_expires_at
      ? (await offerRequests(order.id)).filter(r => r.state === 'open') : []
    const preview = ctx.role !== 'lawyer' && canClientCancel(order.doc_status) ? await refundPreview(order, orderChargeKey(order.id)) : null
    return res.json({
      order: {
        ...publicOrder(order),
        ...work.get(order.id),
        ...(ctx.role === 'lawyer' ? { earning } : {}),
        // Written before any room existed, so masked here on its way to the lawyer.
        customerNotes: order.customer_notes && ctx.role === 'lawyer' ? maskContent(order.customer_notes).masked : order.customer_notes ?? null,
        underReview: order.review_open ?? false,
        revisionCount: order.revision_count ?? 0,
        maxRevisions: cfg.max_revisions,
        rating: order.rating ?? null,
        ratingComment: order.rating_comment ?? null,
        deliveredAt: order.delivered_at ?? null,
        completedAt: order.completed_at ?? null,
        cancelledAt: order.cancelled_at ?? null,
        counterpartyName,
        // The client's side of a change of lawyer: the new one's price is in pricePaise.
        ...(ctx.role === 'lawyer' ? {} : {
          // Without the platform fee: apps quote this as what a cancellation returns.
          paidPaise: order.paid_price_paise ?? order.price_snapshot_paise,
          offerCreditPaise: order.offer_credit_paise ?? 0,
          offerExtraPaise: order.offer_extra_paise ?? 0,
          offerRequests: requests,
          declineReason: order.decline_reason ?? null,
          // Set while the client can still cancel.
          refundPreview: preview,
        }),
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
