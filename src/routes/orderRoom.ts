import { Router, Request, Response, NextFunction } from 'express'
import crypto from 'crypto'
import multer from 'multer'
import { supabase } from '../lib/supabase'
import { logger } from '../lib/logger'
import { errorInfo } from '../lib/errorInfo'
import { decryptField, encryptField } from '../lib/crypto'
import { generateAgoraToken, userIdToUid } from '../lib/agoraToken'
import { maskContent, maskFileName } from '../lib/masking'
import { orderBasePaise, addonSlots, revisionCapPaise } from '../lib/addonRules'
import { isTestKey, isValidPaymentSignature } from '../lib/razorpay'
import { razorpay } from '../lib/razorpayClient'
import { getSettings } from '../lib/settings'
import { isRoomClosed, isUuid, orderRpc, refuse, roomAccess, type OrderResult, type OrderRole } from '../lib/orderAccess'
import { announceAddonPaid, settleAddonCard } from '../lib/orderAddons'
import { notifyAdminsOfOrder, notifyOrder } from '../lib/orderNotify'
import { CALL_RING_SECONDS, CALL_TOKEN_SECONDS, freeCallSeconds, sniffFile } from '../lib/orderRoom'
import { DELIVERABLE_BUCKET, signFiles, storageClient } from '../lib/orderFiles'
import {
  validateBody, validateQuery, orderAddonDeclineSchema, orderAddonPaySchema, orderAddonQuoteSchema, orderCallTokenSchema,
  orderFilingDetailsSchema, orderMessageSchema, orderMessagesQuerySchema, orderReadSchema,
  orderReviewRequestSchema, orderRevisionChoiceSchema, orderRevisionReplySchema, razorpayVerifySchema,
} from '../lib/validation'
import { releaseUnusedReservations } from './consultations'

/**
 * The Order Room — one per document order, for its client and its lawyer.
 * Mounted at /api/orders ahead of routes/orders.ts, which owns the lifecycle.
 *
 * Contract for the apps: docs/API_ORDER_ROOM.md. Anything that moves money or
 * changes what a lawyer is owed is a single database function
 * (migrations/20261229000001_order_room.sql, add-ons and further revisions in
 * 20261231000011_addon_slots.sql); these handlers decide who may ask
 * and say what happened.
 */
const router = Router()

const PARTIES: OrderRole[] = ['client', 'lawyer']

/** The room's caller and order, or a sent refusal. */
type Room = NonNullable<Awaited<ReturnType<typeof roomAccess>>>

function room(allowed: OrderRole[], name: string, handle: (ctx: Room, req: Request, res: Response) => Promise<unknown>) {
  return async (req: Request, res: Response) => {
    try {
      const ctx = (res.locals.room as Room | undefined) ?? await roomAccess(req, res, allowed)
      if (ctx) await handle(ctx, req, res)
    } catch (err) {
      logger.error(errorInfo(err), `[order-room] ${name} failed`)
      if (!res.headersSent) res.status(500).json({ error: 'Something went wrong. Please try again.', code: 'INTERNAL' })
    }
  }
}

/** The same check as middleware, for a route that must refuse before it reads a
 *  15 MB body. */
function admit(allowed: OrderRole[]) {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      const ctx = await roomAccess(req, res, allowed)
      if (!ctx) return
      if (isRoomClosed(ctx.order.doc_status)) { refuse(res, { ok: false, code: 'ROOM_CLOSED' }); return }
      res.locals.room = ctx
      next()
    } catch (err) {
      logger.error(errorInfo(err), '[order-room] access check failed')
      res.status(500).json({ error: 'Something went wrong. Please try again.', code: 'INTERNAL' })
    }
  }
}

const otherSide = (ctx: Room): { to: string | null; toRole: 'client' | 'lawyer' } => ctx.role === 'client'
  ? { to: ctx.order.assigned_lawyer_id, toRole: 'lawyer' }
  : { to: ctx.order.account_id, toRole: 'client' }

/** Where this person's view of the chat begins: a lawyer who took the order over
 *  does not see what was said to the one before. */
const chatFrom = (ctx: Room): number => ctx.role === 'lawyer' ? Number(ctx.order.lawyer_from_seq ?? 0) : 0

const rupees = (paise: number): string => `₹${(paise / 100).toLocaleString('en-IN')}`

/** One alert per person per order once they keep trying to share contact details. */
async function flagIfRepeated(ctx: Room): Promise<boolean> {
  const { mask_flag_threshold } = await getSettings()
  const { count } = await supabase.from('order_masking_events')
    .select('id', { count: 'exact', head: true }).eq('order_id', ctx.order.id).eq('user_id', ctx.user.id)
  if ((count ?? 0) < mask_flag_threshold) return false
  await notifyAdminsOfOrder({
    orderId: ctx.order.id, event: 'contact_sharing', occurrence: ctx.user.id, link: '/admin/disputes',
    title: 'Repeated contact-sharing on an order',
    message: `The ${ctx.role} on order ${ctx.order.order_number} keeps trying to share contact details.`,
  })
  return true
}

/** Free text one side writes for the other, outside the chat. */
async function maskNote(ctx: Room, text: string | undefined): Promise<string | null> {
  if (!text) return null
  const m = maskContent(text)
  if (m.hadContactInfo) {
    await supabase.from('order_masking_events').insert({ order_id: ctx.order.id, user_id: ctx.user.id, categories: m.categories })
    await flagIfRepeated(ctx)
  }
  return m.masked
}

// ── The room at a glance ─────────────────────────────────────────────────────

function publicRevision(r: any) {
  return r && {
    id: r.id, status: r.status, orderedByAdmin: r.ordered_by_admin, note: r.note,
    reply: r.reply, documentCorrect: r.document_correct, repliedAt: r.replied_at,
    reviewNote: r.review_note, reviewRequestedAt: r.review_requested_at,
    agreedAs: r.agreed_as ?? null, // 'free' or 'paid', for one past the free revisions
    outcome: r.outcome, decisionNote: r.decision_note, resolvedAt: r.resolved_at, createdAt: r.created_at,
  }
}

async function readState(ctx: Room): Promise<{ mine: number; other: number; unread: number }> {
  const { data, error } = await supabase.from('order_room_reads').select('user_id, last_read_seq').eq('order_id', ctx.order.id)
  if (error) throw error
  const of = (id: string | null) => Number(data?.find(r => r.user_id === id)?.last_read_seq ?? 0)
  const mine = of(ctx.user.id)
  const { count, error: countErr } = await supabase.from('order_room_messages').select('id', { count: 'exact', head: true })
    .eq('order_id', ctx.order.id).neq('sender_id', ctx.user.id).gt('seq', Math.max(mine, chatFrom(ctx)))
  if (countErr) throw countErr
  return { mine, other: of(otherSide(ctx).to), unread: count ?? 0 }
}

async function callState(ctx: Room) {
  const { order_call_free_minutes } = await getSettings()
  const s = await orderRpc('order_call_state', {
    p_order_id: ctx.order.id, p_free_seconds: freeCallSeconds(ctx.order, order_call_free_minutes), p_ring_seconds: CALL_RING_SECONDS,
  })
  return {
    remainingSeconds: s.remaining_seconds as number,
    call: s.call ? {
      id: s.call.id, status: s.call.started_at ? 'active' : 'ringing', startedByMe: s.call.started_by === ctx.user.id,
      startedAt: s.call.started_at, expiresAt: s.call.expires_at,
    } : null,
  }
}

router.get('/:id/room', room(PARTIES, 'room read', async (ctx, _req, res) => {
  const { order, role } = ctx
  const [cfg, read, call, revisions, addons] = await Promise.all([
    getSettings(), readState(ctx), callState(ctx),
    supabase.from('order_revisions').select('*').eq('order_id', order.id).order('created_at', { ascending: false }).limit(20),
    supabase.from('order_addon_quotes').select('*').eq('order_id', order.id).neq('kind', 'offer'),
  ])
  if (revisions.error) throw revisions.error
  if (addons.error) throw addons.error
  const status = order.doc_status
  const closed = isRoomClosed(status)
  const awaitingLawyer = !closed && !order.assigned_lawyer_id
  const free = !closed && !order.review_open
  const working = ['accepted', 'in_progress', 'awaiting_client'].includes(status)
  const open = (revisions.data ?? []).find(r => r.status !== 'resolved')
  const reopened = ['in_progress', 'awaiting_client'].includes(status)
  const all = addons.data ?? []
  const quoted = all.filter(a => a.status === 'quoted')
  const slots = addonSlots(orderBasePaise(order), all)
  // A revision past the free ones, waiting for the lawyer's choice or the client's yes.
  const further = status === 'delivered' && open?.status === 'extra_requested' ? open : null
  const quote = further && all.find(a => a.revision_id === further.id && a.status !== 'cancelled')
  const settled = order.earning_settled // no price can be added to it any more
  return res.json({
    room: {
      orderId: order.id, orderStatus: status, role, readOnly: closed || awaitingLawyer, awaitingLawyer, underReview: order.review_open,
      chat: { lastReadSeq: read.mine, otherLastReadSeq: read.other, unread: read.unread },
      call: { ...call, available: !closed && !awaitingLawyer && (call.call !== null || call.remainingSeconds > 0) },
      openAddons: quoted.filter(a => a.kind === 'addon').length,
      addonSlots: slots,
      revisionsUsed: order.revision_count ?? 0, maxRevisions: cfg.max_revisions,
      freeRevisionsLeft: Math.max(0, cfg.max_revisions - (order.revision_count ?? 0)),
      furtherRevision: further && {
        id: further.id, note: further.note, maxPaise: revisionCapPaise(orderBasePaise(order)), quote: quote ? publicAddon(quote) : null,
      },
      revisions: (revisions.data ?? []).map(publicRevision),
      actions: role === 'client' ? {
        approve: free && status === 'delivered',
        requestRevision: free && status === 'delivered' && !further,
        requestReview: free && open?.status === 'replied' && !open.ordered_by_admin && (status === 'delivered' || reopened),
        payAddon: free && quoted.some(a => (a.kind === 'revision' ? Boolean(further) : working)),
        reportProblem: !['cancelled', 'refunded'].includes(status),
      } : {
        deliver: free && reopened,
        quoteAddon: free && working && !settled && slots.some(s => s.state === 'open'),
        replyToRevision: free && reopened && Boolean(open),
        reviseFree: free && Boolean(further),
        quoteRevision: free && Boolean(further) && !quote && !settled,
        refuseRevision: free && Boolean(further) && (quote?.status === 'declined' || settled),
        reportProblem: !['cancelled', 'refunded'].includes(status),
        editFilingDetails: !closed && status !== 'new',
      },
    },
  })
}))

// ── Chat ─────────────────────────────────────────────────────────────────────

async function publicMessages(rows: any[], userId: string) {
  const urls = await signFiles(rows.map(m => m.attachment_path))
  return rows.map(m => ({
    id: m.id, seq: Number(m.seq), mine: m.sender_id === userId, senderRole: m.sender_role,
    body: m.body_masked, maskCategories: m.mask_categories ?? [],
    attachment: m.attachment_path
      ? { name: m.attachment_name, mime: m.attachment_mime, url: urls.get(m.attachment_path) ?? null } : null,
    createdAt: m.created_at,
  }))
}

router.get('/:id/messages', validateQuery(orderMessagesQuerySchema), room(PARTIES, 'messages read', async (ctx, req, res) => {
  const { after, before, limit } = (req as any).validatedQuery as { after?: number; before?: number; limit: number }
  let q = supabase.from('order_room_messages').select('*').eq('order_id', ctx.order.id).gt('seq', chatFrom(ctx))
  if (after !== undefined) q = q.gt('seq', after)
  if (before !== undefined) q = q.lt('seq', before)
  // One more than asked for says whether there are more.
  const { data, error } = await q.order('seq', { ascending: after !== undefined }).limit(limit + 1)
  if (error) throw error
  const page = (data ?? []).slice(0, limit)
  if (after === undefined) page.reverse()
  const read = await readState(ctx)
  return res.json({
    messages: await publicMessages(page, ctx.user.id), hasMore: (data ?? []).length > limit,
    lastReadSeq: read.mine, otherLastReadSeq: read.other, unread: read.unread,
    readOnly: isRoomClosed(ctx.order.doc_status) || !ctx.order.assigned_lawyer_id,
  })
}))

router.post('/:id/messages', validateBody(orderMessageSchema), room(PARTIES, 'message send', async (ctx, req, res) => {
  const { content, fileId, clientMessageId } = req.body as { content?: string; fileId?: string; clientMessageId?: string }
  const cfg = await getSettings()
  const m = content ? maskContent(content) : null
  const r = await orderRpc('order_room_send', {
    p_order_id: ctx.order.id, p_sender_id: ctx.user.id,
    p_body_masked: m?.masked ?? null, p_body_original: m?.hadContactInfo ? content : null, p_categories: m?.categories ?? [],
    p_file_id: fileId ?? null, p_client_message_id: clientMessageId ?? null, p_max_per_minute: cfg.chat_max_per_minute,
  })
  if (!r.ok) return refuse(res, r)

  let flagged = false
  if (!r.duplicate) {
    if (m?.hadContactInfo) flagged = await flagIfRepeated(ctx)
    const { to, toRole } = otherSide(ctx)
    const { data: seen } = await supabase.from('order_room_reads').select('last_read_seq')
      .eq('order_id', ctx.order.id).eq('user_id', to ?? '').maybeSingle()
    await notifyOrder({
      to, toRole, orderId: ctx.order.id, event: 'chat_message', occurrence: seen?.last_read_seq ?? 0,
      screen: 'order_chat', kind: 'message', pushEvenIfSeen: true, title: 'New message',
      message: `You have a new message about your ${ctx.order.service_slug} order.`,
    })
  }
  const [message] = await publicMessages([r.message], ctx.user.id)
  return res.status(r.duplicate ? 200 : 201).json({
    message, flagged,
    warning: m?.hadContactInfo ? 'Contact details are hidden to keep the conversation on-platform. Sharing them repeatedly may be flagged.' : null,
  })
}))

router.post('/:id/messages/read', validateBody(orderReadSchema), room(PARTIES, 'mark read', async (ctx, req, res) => {
  const { data, error } = await supabase.rpc('order_room_mark_read', {
    p_order_id: ctx.order.id, p_user_id: ctx.user.id, p_seq: (req.body as { seq: number }).seq,
  })
  if (error) throw error
  return res.json({ lastReadSeq: Number(data) })
}))

// Every file the client has sent, newest first, without paging through the chat.
router.get('/:id/files', room(PARTIES, 'files read', async (ctx, _req, res) => {
  const { data, error } = await supabase.from('order_room_messages')
    .select('id, seq, attachment_path, attachment_name, attachment_mime, created_at')
    .eq('order_id', ctx.order.id).eq('sender_role', 'client').not('attachment_path', 'is', null)
    .gt('seq', chatFrom(ctx)).order('seq', { ascending: false }).limit(200)
  if (error) throw error
  const urls = await signFiles(data.map(m => m.attachment_path))
  return res.json({
    files: data.map(m => ({
      messageId: m.id, seq: Number(m.seq), name: m.attachment_name, mime: m.attachment_mime,
      url: urls.get(m.attachment_path) ?? null, createdAt: m.created_at,
    })),
  })
}))

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 15 * 1024 * 1024, files: 1 } })

function receiveFile(req: Request, res: Response, next: NextFunction) {
  upload.single('file')(req as any, res as any, (err: any) => {
    if (!err) return next()
    const tooBig = err.code === 'LIMIT_FILE_SIZE'
    res.status(tooBig ? 413 : 400).json({ error: tooBig ? 'File too large (max 15 MB)' : 'Upload failed', code: tooBig ? 'FILE_TOO_LARGE' : 'BAD_UPLOAD' })
  })
}

router.post('/:id/attachment', admit(PARTIES), receiveFile, room(PARTIES, 'attachment', async (ctx, req, res) => {
  if (!ctx.order.assigned_lawyer_id) return refuse(res, { ok: false, code: 'NO_LAWYER_YET' })
  if (!req.file) return res.status(400).json({ error: 'No file provided', code: 'NO_FILE' })
  const cfg = await getSettings()
  if (req.file.size > cfg.deliverable_max_mb * 1024 * 1024) {
    return res.status(413).json({ error: `File too large (max ${cfg.deliverable_max_mb} MB)`, code: 'FILE_TOO_LARGE' })
  }
  const kind = sniffFile(req.file.buffer)
  if (!kind) return res.status(415).json({ error: 'Only PDF, JPG and PNG files are accepted', code: 'FILE_TYPE' })
  const { count, error: countErr } = await supabase.from('order_room_files').select('id', { count: 'exact', head: true })
    .eq('order_id', ctx.order.id).eq('uploaded_by', ctx.user.id).gt('created_at', new Date(Date.now() - 60_000).toISOString())
  if (countErr) throw countErr
  if ((count ?? 0) >= cfg.chat_max_per_minute) return refuse(res, { ok: false, code: 'RATE_LIMITED' })

  const path = `orders/${ctx.order.id}/chat/${crypto.randomUUID()}.${kind.ext}`
  const { error: upErr } = await storageClient.storage.from(DELIVERABLE_BUCKET)
    .upload(path, req.file.buffer, { contentType: kind.mime, upsert: false })
  if (upErr) throw upErr
  const name = maskFileName(req.file.originalname ?? '', `file.${kind.ext}`)
  const { data, error } = await supabase.from('order_room_files').insert({
    order_id: ctx.order.id, uploaded_by: ctx.user.id, storage_path: path, file_name: name, mime_type: kind.mime, size_bytes: req.file.size,
  }).select('id').single()
  if (error) throw error
  return res.status(201).json({ fileId: data.id, name, mime: kind.mime, size: req.file.size })
}))

// ── Voice ────────────────────────────────────────────────────────────────────

router.get('/:id/call', room(PARTIES, 'call read', async (ctx, _req, res) => res.json(await callState(ctx))))

router.post('/:id/call/token', validateBody(orderCallTokenSchema), room(PARTIES, 'call token', async (ctx, req, res) => {
  const appId = process.env.AGORA_APP_ID
  if (!appId || !process.env.AGORA_APP_CERTIFICATE) {
    return res.status(503).json({ error: 'Calls are not available right now', code: 'CALLS_UNAVAILABLE' })
  }
  const { order_call_free_minutes } = await getSettings()
  const r = await orderRpc('order_call_join', {
    p_order_id: ctx.order.id, p_user_id: ctx.user.id, p_free_seconds: freeCallSeconds(ctx.order, order_call_free_minutes),
    p_token_seconds: CALL_TOKEN_SECONDS, p_ring_seconds: CALL_RING_SECONDS,
    p_call_id: (req.body as { callId?: string }).callId ?? null,
  })
  if (!r.ok) return refuse(res, r)
  if (r.created) {
    await notifyOrder({
      ...otherSide(ctx), orderId: ctx.order.id, event: 'call_incoming', occurrence: r.call_id, screen: 'order_call', kind: 'call',
      title: 'Incoming call', message: `Your ${ctx.role} is calling about the ${ctx.order.service_slug} order.`, extra: { callId: r.call_id },
    })
  }
  return res.json({
    callId: r.call_id, channel: r.channel, agoraAppId: appId, uid: userIdToUid(ctx.user.id),
    token: generateAgoraToken(r.channel, ctx.user.id, ctx.role === 'lawyer' ? 'host' : 'client', r.token_seconds),
    tokenExpiresInSeconds: r.token_seconds, status: r.started_at ? 'active' : 'ringing',
    startedAt: r.started_at, expiresAt: r.expires_at, remainingSeconds: r.remaining_seconds,
  })
}))

router.post('/:id/call/:callId/end', room(PARTIES, 'call end', async (ctx, req, res) => {
  const callId = String(req.params.callId)
  const { data: call, error } = isUuid(callId)
    ? await supabase.from('order_calls').select('id').eq('id', callId).eq('order_id', ctx.order.id).maybeSingle()
    : { data: null, error: null }
  if (error) throw error
  if (!call) return refuse(res, { ok: false, code: 'CALL_NOT_FOUND' })
  const r = await orderRpc('order_call_finish', { p_call_id: callId })
  return res.json({ ok: true, durationSeconds: r.duration_seconds })
}))

// ── Paid add-ons ─────────────────────────────────────────────────────────────
// Asking for documents or details is free, in the chat, as often as needed. This is for
// extra paid work: two requests an order, each answered yes or no.

const publicAddon = (a: any) => ({
  id: a.id, kind: a.kind, slot: a.slot ?? null, title: a.title ?? null, turnaroundDays: a.turnaround_days ?? null,
  amountPaise: a.amount_paise, note: a.note, status: a.status, declineReason: a.decline_reason ?? null, payMethod: a.pay_method,
  returnedPaise: a.returned_paise ?? null, refundedAt: a.refunded_at ?? null, refundMethod: a.refunded_at ? a.refund_method : null, createdAt: a.created_at, paidAt: a.paid_at, closedAt: a.closed_at ?? null,
})

/** The two refusals that name an amount. */
function refusePrice(res: Response, r: OrderResult, minPaise: number, what: string): Response {
  if (r.code === 'BELOW_MINIMUM') return res.status(400).json({ error: `${what} must be at least ${rupees(minPaise)}`, code: r.code, minPaise })
  if (r.code === 'ABOVE_CAP') return res.status(400).json({ error: `${what} can be at most ${rupees(r.max_paise)} on this order`, code: r.code, maxPaise: r.max_paise })
  return refuse(res, r)
}

router.get('/:id/addons', room([...PARTIES, 'admin'], 'add-ons read', async (ctx, _req, res) => {
  const { data, error } = await supabase.from('order_addon_quotes').select('*')
    .eq('order_id', ctx.order.id).neq('kind', 'offer').order('created_at', { ascending: false })
  if (error) throw error
  return res.json({ addons: (data ?? []).map(publicAddon) })
}))

router.post('/:id/addons', validateBody(orderAddonQuoteSchema), room(['lawyer'], 'add-on quote', async (ctx, req, res) => {
  const { amountPaise, title, note, turnaroundDays, clientRequestId } = req.body as { amountPaise: number; title?: string; note: string; turnaroundDays?: number; clientRequestId?: string }
  const { addon_min_paise } = await getSettings()
  const r = await orderRpc('order_addon_request', {
    p_order_id: ctx.order.id, p_lawyer_id: ctx.user.id, p_amount_paise: amountPaise, p_title: await maskNote(ctx, title), p_note: await maskNote(ctx, note),
    p_turnaround_days: turnaroundDays ?? null, p_client_request_id: clientRequestId ?? null, p_min_paise: addon_min_paise,
  })
  if (!r.ok) return refusePrice(res, r, addon_min_paise, `Add-on ${r.slot ?? 'price'}`.trim())
  await notifyOrder({
    to: ctx.order.account_id, toRole: 'client', orderId: ctx.order.id, event: 'addon_quoted', occurrence: r.addon.id,
    screen: 'order_addons', type: 'payment', title: 'Payment request for extra work', extra: { addonId: r.addon.id },
    message: `Your lawyer asks ${rupees(r.addon.amount_paise)} for extra work on your ${ctx.order.service_slug} order${r.addon.title ? `: ${r.addon.title}` : ''}. Accept or decline it.`,
  })
  return res.status(r.duplicate ? 200 : 201).json({ addon: publicAddon(r.addon) })
}))

/** The add-on named in the path, as an id the database will accept. */
const addonIdOf = (req: Request): string | null => isUuid(req.params.addonId) ? req.params.addonId : null
const INSUFFICIENT = { code: 'INSUFFICIENT_FUNDS' }

router.post('/:id/addons/:addonId/pay', validateBody(orderAddonPaySchema), room(['client'], 'add-on pay', async (ctx, req, res) => {
  const addonId = addonIdOf(req)
  if (!addonId) return refuse(res, { ok: false, code: 'ADDON_NOT_FOUND' })
  const { payMethod, expectedAmountPaise } = req.body as { payMethod: 'coins' | 'razorpay'; expectedAmountPaise: number }
  const args = { p_addon_id: addonId, p_order_id: ctx.order.id, p_client_id: ctx.user.id, p_expected_paise: expectedAmountPaise }
  const refused = (r: any) => refuse(res, r, r.code === 'PRICE_CHANGED' ? { amountPaise: r.amount_paise } : {})

  if (payMethod === 'coins') {
    await releaseUnusedReservations(ctx.user.id)
    let r
    try {
      r = await orderRpc('order_addon_pay_coins', args)
    } catch (err) {
      const message = errorInfo(err).message
      if (!message.includes('INSUFFICIENT_FUNDS')) throw err
      return res.status(402).json({
        ...INSUFFICIENT, error: message.includes('reserved for a consultation')
          ? 'Your coins are reserved for a consultation that is still open. End it, or pay with Razorpay.'
          : 'Not enough coins. Top up or pay with Razorpay.',
      })
    }
    if (!r.ok) return refused(r)
    await announceAddonPaid(ctx.order, r.addon)
    return res.json({ paid: true, addon: publicAddon(r.addon) })
  }

  let r = await orderRpc('order_addon_checkout', args)
  if (!r.ok) return refused(r)
  if (r.paid) return res.json({ paid: true, addon: publicAddon(r.addon) })
  if (r.addon.gateway_order_id) {
    // They have been here before, and may have paid without us hearing of it.
    const settled = await settleAddonCard(r.addon.gateway_order_id)
    if (settled.status === 'paid') return res.json({ paid: true, addon: publicAddon(settled.addon) })
    if (settled.status !== 'unpaid') {
      const again = await orderRpc('order_addon_checkout', args)
      return refused(again.ok ? { ok: false, code: 'ADDON_NOT_PAYABLE' } : again)
    }
  } else {
    const created = await razorpay.orders.create({
      amount: r.addon.amount_paise, currency: 'INR', receipt: `addon_${addonId.slice(0, 8)}`,
      notes: { purpose: 'document_addon', accountId: ctx.user.id, orderId: ctx.order.id, addonId },
    })
    // Two taps at once: whichever is recorded first is the one both are given.
    r = await orderRpc('order_addon_checkout', { ...args, p_gateway_order_id: created.id })
    if (!r.ok) return refused(r)
    if (r.paid) return res.json({ paid: true, addon: publicAddon(r.addon) })
  }
  return res.json({
    paid: false,
    razorpay: {
      orderId: r.addon.gateway_order_id, amount: r.addon.amount_paise, currency: 'INR',
      keyId: process.env.RAZORPAY_KEY_ID, testMode: isTestKey(process.env.RAZORPAY_KEY_ID),
    },
  })
}))

router.post('/:id/addons/:addonId/pay/verify', validateBody(razorpayVerifySchema), room(['client'], 'add-on verify', async (ctx, req, res) => {
  const addonId = addonIdOf(req)
  if (!addonId) return refuse(res, { ok: false, code: 'ADDON_NOT_FOUND' })
  const { razorpayOrderId, razorpayPaymentId, razorpaySignature } = req.body as Record<string, string>
  if (!isValidPaymentSignature(razorpayOrderId, razorpayPaymentId, razorpaySignature, process.env.RAZORPAY_KEY_SECRET!)) {
    return res.status(400).json({ error: 'Invalid payment signature', code: 'BAD_SIGNATURE' })
  }
  const { data: addon, error } = await supabase.from('order_addon_quotes').select('id')
    .eq('id', addonId).eq('order_id', ctx.order.id).eq('gateway_order_id', razorpayOrderId).maybeSingle()
  if (error) throw error
  if (!addon) return refuse(res, { ok: false, code: 'PAYMENT_MISMATCH' })
  const s = await settleAddonCard(razorpayOrderId)
  if (s.status === 'unpaid') return res.status(409).json({ error: 'That payment has not completed yet', code: 'PAYMENT_PENDING' })
  if (s.status !== 'paid' && s.status !== 'returned') return refuse(res, { ok: false, code: 'PAYMENT_MISMATCH' })
  return res.json({ paid: s.status === 'paid', returnedAsCoins: s.status === 'returned', addon: publicAddon(s.addon) })
}))

// The client's no. It needs a reason, which the lawyer sees; the order goes on as it was.
router.post('/:id/addons/:addonId/decline', validateBody(orderAddonDeclineSchema), room(['client'], 'add-on decline', async (ctx, req, res) => {
  const addonId = addonIdOf(req)
  if (!addonId) return refuse(res, { ok: false, code: 'ADDON_NOT_FOUND' })
  const r = await orderRpc('order_addon_decline', {
    p_addon_id: addonId, p_order_id: ctx.order.id, p_client_id: ctx.user.id, p_reason: await maskNote(ctx, (req.body as { reason: string }).reason),
  })
  if (!r.ok) return refuse(res, r)
  const revision = r.addon.kind === 'revision'
  await notifyOrder({
    to: ctx.order.assigned_lawyer_id, toRole: 'lawyer', orderId: ctx.order.id, event: 'addon_declined', occurrence: addonId,
    screen: revision ? 'order_revision' : 'order_addons', type: 'payment', extra: { addonId },
    title: revision ? 'Revision price declined' : 'Add-on declined',
    message: `Client declined. Reason: ${r.addon.decline_reason}${revision ? ' You can still do the revision free, or refuse it.' : ''}`,
  })
  return res.json({ addon: publicAddon(r.addon) })
}))

// Taken back before the client answers, which frees its slot.
router.post('/:id/addons/:addonId/withdraw', room(['lawyer'], 'add-on withdraw', async (ctx, req, res) => {
  const addonId = addonIdOf(req)
  if (!addonId) return refuse(res, { ok: false, code: 'ADDON_NOT_FOUND' })
  const r = await orderRpc('order_addon_close', { p_addon_id: addonId, p_order_id: ctx.order.id, p_actor_id: ctx.user.id })
  if (!r.ok) return refuse(res, r)
  await notifyOrder({
    to: ctx.order.account_id, toRole: 'client', orderId: ctx.order.id, event: 'addon_withdrawn', occurrence: addonId,
    screen: 'order_addons', type: 'payment', extra: { addonId }, title: 'Payment request withdrawn',
    message: `Your lawyer withdrew the ${rupees(r.addon.amount_paise)} request on your ${ctx.order.service_slug} order.`,
  })
  return res.json({ addon: publicAddon(r.addon) })
}))

// ── Filing details — the lawyer and admins only, encrypted at rest ───────────

/** Every look is on record, or it does not happen. */
async function auditFiling(ctx: Room, req: Request, action: string): Promise<void> {
  const { error } = await supabase.from('audit_log').insert({
    admin_id: ctx.user.id, action, entity_type: 'service_order', entity_id: ctx.order.id,
    after_data: { role: ctx.role }, ip_address: req.ip ?? null,
  })
  if (error) throw error
}

/** A lawyer needs them only while the order is theirs to work on. */
function filingClosed(ctx: Room, res: Response): boolean {
  if (ctx.role === 'admin') return false
  if (ctx.order.doc_status !== 'new' && !isRoomClosed(ctx.order.doc_status)) return false
  res.status(409).json({ error: 'Filing details are available only while you are working on the order', code: 'ORDER_NOT_ACTIVE' })
  return true
}

router.get('/:id/filing-details', room(['lawyer', 'admin'], 'filing details read', async (ctx, req, res) => {
  if (filingClosed(ctx, res)) return
  await auditFiling(ctx, req, 'VIEW_FILING_DETAILS')
  const { data, error } = await supabase.from('order_filing_details')
    .select('data, data_enc, updated_at').eq('order_id', ctx.order.id).maybeSingle()
  if (error) throw error
  const legacy = data?.data && Object.keys(data.data).length > 0 ? data.data : null
  return res.json({
    filingDetails: data?.data_enc ? JSON.parse(decryptField(data.data_enc)) : legacy,
    updatedAt: data?.updated_at ?? null,
  })
}))

router.put('/:id/filing-details', validateBody(orderFilingDetailsSchema), room(['lawyer', 'admin'], 'filing details write', async (ctx, req, res) => {
  if (filingClosed(ctx, res)) return
  const details = (req.body as { data: Record<string, unknown> }).data
  // Encrypt first: with no key this throws, and nothing is stored in the clear.
  const data_enc = encryptField(JSON.stringify(details))
  await auditFiling(ctx, req, 'UPDATE_FILING_DETAILS')
  const updated_at = new Date().toISOString()
  const { error } = await supabase.from('order_filing_details')
    .upsert({ order_id: ctx.order.id, data: {}, data_enc, updated_by: ctx.user.id, updated_at }, { onConflict: 'order_id' })
  if (error) throw error
  return res.json({ ok: true, updatedAt: updated_at })
}))

// ── Answering a revision, and the admin review ───────────────────────────────

router.post('/:id/revision-reply', validateBody(orderRevisionReplySchema), room(['lawyer'], 'revision reply', async (ctx, req, res) => {
  const { reply, documentCorrect } = req.body as { reply: string; documentCorrect: boolean }
  if (documentCorrect) {
    // One the lawyer took on past the free ones, perhaps for money: it has to be done.
    const { data: agreed, error } = await supabase.from('order_revisions').select('id')
      .eq('order_id', ctx.order.id).neq('status', 'resolved').not('agreed_as', 'is', null).limit(1)
    if (error) throw error
    if (agreed.length > 0) return refuse(res, { ok: false, code: 'REVISION_AGREED' })
  }
  const r = await orderRpc('order_revision_reply', {
    p_order_id: ctx.order.id, p_lawyer_id: ctx.user.id, p_reply: await maskNote(ctx, reply), p_document_correct: documentCorrect,
  })
  if (!r.ok) return refuse(res, r)
  await notifyOrder({
    to: ctx.order.account_id, toRole: 'client', orderId: ctx.order.id, event: 'revision_replied',
    occurrence: `${r.revision.id}:${r.revision.replied_at}`, screen: 'order_revision', extra: { revisionId: r.revision.id },
    title: 'Your lawyer replied',
    message: documentCorrect
      ? `Your lawyer says your ${ctx.order.service_slug} document is correct. Approve it, or ask an admin to review it.`
      : `Your lawyer replied to your revision request on ${ctx.order.service_slug}.`,
  })
  return res.json({ orderStatus: r.order.doc_status, revision: publicRevision(r.revision) })
}))

// A revision past the free ones: the lawyer does it free, names a price once, or, when
// the client has turned the price down, refuses. Paying the price starts the work.
router.post('/:id/revision-choice', validateBody(orderRevisionChoiceSchema), room(['lawyer'], 'revision choice', async (ctx, req, res) => {
  const { choice, amountPaise, note, turnaroundDays, clientRequestId } = req.body as {
    choice: 'free' | 'quote' | 'refuse'; amountPaise?: number; note?: string; turnaroundDays?: number; clientRequestId?: string
  }
  const { addon_min_paise } = await getSettings()
  const r = await orderRpc('order_revision_choose', {
    p_order_id: ctx.order.id, p_lawyer_id: ctx.user.id, p_choice: choice, p_amount_paise: amountPaise ?? null,
    p_note: await maskNote(ctx, note), p_turnaround_days: turnaroundDays ?? null, p_client_request_id: clientRequestId ?? null, p_min_paise: addon_min_paise,
  })
  if (!r.ok) return refusePrice(res, r, addon_min_paise, 'The price of a revision')
  const slug = ctx.order.service_slug
  if (choice === 'quote') {
    await notifyOrder({
      to: ctx.order.account_id, toRole: 'client', orderId: ctx.order.id, event: 'addon_quoted', occurrence: r.addon.id,
      screen: 'order_addons', type: 'payment', title: 'Price for a further revision', extra: { addonId: r.addon.id },
      message: `Your free revisions on ${slug} are used. Your lawyer asks ${rupees(r.addon.amount_paise)} for this one. Accept or decline it.`,
    })
  } else {
    await notifyOrder({
      to: ctx.order.account_id, toRole: 'client', orderId: ctx.order.id, event: 'revision_replied', occurrence: `${r.revision.id}:${choice}`,
      screen: 'order_revision', extra: { revisionId: r.revision.id }, title: choice === 'free' ? 'Your revision is under way' : 'Further revision refused',
      message: choice === 'free' ? `Your lawyer is doing this revision of ${slug} free.`
        : `Your lawyer will not do a further revision of ${slug}.${r.revision.reply ? ` Note: ${r.revision.reply}` : ''} You can approve the document, or report a problem for an admin to review.`,
    })
  }
  return res.json({ orderStatus: r.order.doc_status, revision: r.revision ? publicRevision(r.revision) : null, addon: r.addon ? publicAddon(r.addon) : null })
}))

router.post('/:id/request-review', validateBody(orderReviewRequestSchema), room(['client'], 'review request', async (ctx, req, res) => {
  const r = await orderRpc('order_review_open', {
    p_order_id: ctx.order.id, p_client_id: ctx.user.id, p_note: await maskNote(ctx, (req.body as { note?: string }).note),
  })
  if (!r.ok) return refuse(res, r)
  const extra = { revisionId: r.revision.id }
  await Promise.all([
    notifyAdminsOfOrder({
      orderId: ctx.order.id, event: 'review_requested', occurrence: r.revision.id, link: '/admin/documents',
      title: 'Document needs an admin review',
      message: `The client asked for a review of ${ctx.order.service_slug} (order ${ctx.order.order_number}).`,
    }),
    notifyOrder({
      to: ctx.order.assigned_lawyer_id, toRole: 'lawyer', orderId: ctx.order.id, event: 'review_requested', occurrence: r.revision.id,
      screen: 'order_revision', extra, title: 'Sent to admin review',
      message: `The client asked an admin to review your ${ctx.order.service_slug} document. Payment is on hold until they decide.`,
    }),
  ])
  return res.json({ orderStatus: r.order.doc_status, underReview: true, revision: publicRevision(r.revision) })
}))

export default router
