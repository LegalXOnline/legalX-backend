import { Router, Request, Response } from 'express'
import crypto from 'crypto'
import { supabase } from '../lib/supabase'
import { logger } from '../lib/logger'
import { errorInfo } from '../lib/errorInfo'
import { razorpay } from '../lib/razorpayClient'
import { isValidWebhookSignature } from '../lib/razorpay'
import { createNotification } from '../lib/notify'
import { settleRazorpayDocOrder } from './orders'
import { settleAddonCard } from '../lib/orderAddons'
import { isUuid, orderRpc } from '../lib/orderAccess'
import { markTopupCredited } from './wallet'
import { settleUnlessInGrace } from './consultations'
import { creditPaiseFor } from '../lib/coins'

const router = Router()

// ── POST /api/webhooks/razorpay ───────────────────────────────────────────────
// Razorpay signs every delivery with HMAC-SHA256 over the *raw* request body
// using RAZORPAY_WEBHOOK_SECRET. index.ts stashes those bytes on req.rawBody,
// because re-serialising the parsed object would change key order and
// whitespace and break the signature.
//
// IMPORTANT: No CSRF / auth middleware — secured by HMAC signature only.
router.post('/razorpay', async (req: Request, res: Response) => {
  try {
    const secret = process.env.RAZORPAY_WEBHOOK_SECRET
    if (!secret) {
      logger.error({}, '[webhook/razorpay] RAZORPAY_WEBHOOK_SECRET not configured')
      // 500, not 200: Razorpay should retry once the secret is set rather than
      // treat an unverifiable delivery as successfully processed.
      res.status(500).json({ error: 'Webhook not configured' })
      return
    }

    const signature = req.headers['x-razorpay-signature'] as string | undefined
    const raw: Buffer | undefined = (req as any).rawBody
    if (!signature || !raw) {
      res.status(400).json({ error: 'Missing signature or body' })
      return
    }

    if (!isValidWebhookSignature(raw, signature, secret)) {
      logger.warn({ reqId: req.id }, '[webhook/razorpay] signature mismatch')
      res.status(401).json({ error: 'Invalid signature' })
      return
    }

    const event = req.body?.event as string | undefined
    const payment = req.body?.payload?.payment?.entity
    logger.info({ reqId: req.id, event, paymentId: payment?.id }, '[webhook/razorpay] received')

    // Acknowledge anything we don't act on, so Razorpay stops retrying it.
    if (!payment || (event !== 'payment.captured' && event !== 'payment.failed')) {
      res.json({ ok: true, ignored: event })
      return
    }

    // Three kinds of payment carry their purpose on the Razorpay order. Anything
    // that cannot be read or applied right now answers 500, and Razorpay delivers
    // again: acknowledging it would be money taken for nothing. Every step is
    // idempotent, so a repeat changes nothing.
    if (event === 'payment.captured' && payment.order_id) {
      const gatewayOrder = await razorpay.orders.fetch(payment.order_id) as unknown as
        { status: string; notes?: Record<string, string> }
      const purpose = gatewayOrder.notes?.purpose

      if (purpose === 'document_order') {
        const doc = await settleRazorpayDocOrder(payment.order_id)
        if (!('error' in doc)) {
          res.json({ ok: true, documentOrder: doc.order.id })
          return
        }
        // 404 is Razorpay out of reach; an order not marked paid yet will be.
        if (doc.status === 404 || gatewayOrder.status !== 'paid') throw new Error(`document order: ${doc.error}`)
        logger.error({ gatewayOrderId: payment.order_id, reason: doc.error },
          '[webhook/razorpay] a captured document payment cannot be turned into an order')
      } else if (purpose === 'document_addon') {
        const addon = await settleAddonCard(payment.order_id)
        if (addon.status === 'unpaid') throw new Error('add-on order not marked paid yet')
        if (addon.status !== 'not_addon') {
          res.json({ ok: true, documentAddon: true })
          return
        }
      } else if (purpose === 'wallet_topup') {
        // The browser credits this through /topup/verify; if it closed first,
        // nothing does unless it happens here.
        const accountId = await settleRazorpayTopup(payment, gatewayOrder.notes ?? {})
        if (accountId) {
          res.json({ ok: true, walletTopup: accountId })
          return
        }
      }
    }

    // payment.failed on a known top-up — mark it failed so the poller stops.
    if (event === 'payment.failed' && payment.order_id) {
      await markTopupFailed(payment.order_id, payment.error_description ?? payment.error_code ?? 'payment failed')
    }

    // Idempotency: Razorpay retries until it gets a 2xx, so the same payment
    // can arrive several times. The unique gateway_transaction_id is the guard.
    const { data: seen } = await supabase
      .from('transactions').select('id').eq('gateway_transaction_id', payment.id).maybeSingle()
    if (seen) {
      res.json({ ok: true, duplicate: true })
      return
    }

    // Prefer the explicit column; fall back to Razorpay `notes`, which is where
    // the checkout can stash our own order id if the column was not populated.
    let order: any = null
    if (payment.order_id) {
      const { data } = await supabase
        .from('orders')
        .select('id, account_id, order_type, reference_id, amount, status')
        .eq('gateway_order_id', payment.order_id)
        .maybeSingle()
      order = data
    }
    if (!order && payment.notes?.order_id) {
      const { data } = await supabase
        .from('orders')
        .select('id, account_id, order_type, reference_id, amount, status')
        .eq('id', payment.notes.order_id)
        .maybeSingle()
      order = data
    }

    const failed = event === 'payment.failed'
    // Razorpay amounts are in paise.
    const rupees = Number(payment.amount ?? 0) / 100

    if (order) {
      // Insert first: the unique index on gateway_transaction_id is the real
      // idempotency guard, closing the race where two retries arrive together
      // and both pass the SELECT above.
      const { error: txnErr } = await supabase.from('transactions').insert({
        order_id: order.id,
        gateway: 'razorpay',
        gateway_transaction_id: payment.id,
        amount: rupees,
        status: failed ? 'failed' : 'captured',
        payment_method: payment.method ?? null,
        paid_at: failed ? null : new Date().toISOString(),
      })

      if (txnErr) {
        // 23505 = unique violation → a concurrent delivery already handled this.
        if ((txnErr as any).code === '23505') {
          res.json({ ok: true, duplicate: true })
          return
        }
        throw txnErr
      }

      const { error: orderErr } = await supabase.from('orders')
        .update({ status: failed ? 'failed' : 'captured', updated_at: new Date().toISOString() })
        .eq('id', order.id)
      if (orderErr) {
        // Never silent: the money has moved, so an order left in the wrong
        // state has to be visible in the logs to be reconciled by hand.
        logger.error({ reqId: req.id, orderId: order.id, err: orderErr.message },
          '[webhook/razorpay] order status update FAILED')
      }
    } else {
      logger.warn({ reqId: req.id, orderId: payment.order_id, paymentId: payment.id },
        '[webhook/razorpay] no matching order row — payment recorded nowhere')
    }

    if (failed) {
      if (order?.account_id) {
        await createNotification({
          accountId: order.account_id,
          title: 'Payment failed',
          message: `Your payment of ₹${rupees.toLocaleString('en-IN')} could not be completed. No amount has been deducted.`,
          type: 'payment',
          link: '/',
        })
      }
      res.json({ ok: true, handled: 'payment.failed' })
      return
    }

    // ── payment.captured ──────────────────────────────────────────────────────
    switch (order?.order_type) {
      case 'wallet_topup': {
        // Credit XCoins and write the ledger entry in the same pass.
        let { data: wallet } = await supabase
          .from('wallets').select('id, balance').eq('account_id', order.account_id).maybeSingle()
        if (!wallet) {
          const { data: created } = await supabase
            .from('wallets').insert({ account_id: order.account_id, balance: 0 }).select('id, balance').single()
          wallet = created
        }
        if (wallet) {
          const next = Number(wallet.balance ?? 0) + rupees
          await supabase.from('wallets')
            .update({ balance: next, updated_at: new Date().toISOString() }).eq('id', wallet.id)
          await supabase.from('wallet_transactions').insert({
            wallet_id: wallet.id,
            type: 'credit',
            amount: rupees,
            balance_after: next,
            reference_type: 'razorpay_payment',
            reference_id: order.id,
            note: `Wallet top-up · ${payment.id}`,
          })
        }
        await createNotification({
          accountId: order.account_id,
          title: 'Wallet topped up',
          message: `₹${rupees.toLocaleString('en-IN')} has been added to your XCoins balance.`,
          type: 'wallet',
          link: '/',
        })
        break
      }

      case 'service': {
        if (order.reference_id) {
          await supabase.from('service_orders')
            .update({ status: 'in_progress', updated_at: new Date().toISOString() })
            .eq('id', order.reference_id)
        }
        await createNotification({
          accountId: order.account_id,
          title: 'Payment successful',
          message: `We've received ₹${rupees.toLocaleString('en-IN')}. Our team has started work on your document.`,
          type: 'payment',
          link: '/',
        })
        break
      }

      default: {
        // Unlinked payment — recorded above where possible, but a human should
        // look at it rather than it silently disappearing.
        logger.warn({ reqId: req.id, paymentId: payment.id, orderType: order?.order_type },
          '[webhook/razorpay] captured payment with no recognised order type')
      }
    }

    res.json({ ok: true, handled: 'payment.captured' })
  } catch (err) {
    logger.error({ reqId: req.id, err }, '[webhook/razorpay] handler failed')
    // 500 so Razorpay retries rather than dropping a real payment.
    res.status(500).json({ error: 'Webhook processing failed' })
  }
})

// ── GET /api/webhooks/agora ───────────────────────────────────────────────────
// Agora Health Check — sends GET to verify endpoint is alive. Must return 200.
router.get('/agora', (_req: Request, res: Response) => {
  res.json({ ok: true, service: 'legalx-agora-webhook' })
})

// ── POST /api/webhooks/agora ──────────────────────────────────────────────────
// Called by Agora Message Notification Service when a channel event fires.
// Security: Agora signs the payload with HMAC-SHA256 using AGORA_WEBHOOK_SECRET.
// We listen for 'channel destroy' event (all users left = session ended).
//
// IMPORTANT: No CSRF / auth middleware — secured by HMAC signature only.
router.post('/agora', async (req: Request, res: Response) => {
  try {
    const webhookSecret = process.env.AGORA_WEBHOOK_SECRET
    if (!webhookSecret) {
      logger.error({}, '[webhook/agora] AGORA_WEBHOOK_SECRET not configured')
      res.status(500).json({ error: 'Webhook not configured' })
      return
    }

    // ── Verify Agora HMAC signature ───────────────────────────────────────────
    // Agora v2: header 'agora-signature-v2', HMAC-SHA256
    // Agora v1: header 'agora-signature',    HMAC-SHA1 (legacy fallback)
    const sigV2 = req.headers['agora-signature-v2'] as string
    const sigV1 = req.headers['agora-signature'] as string

    // The bytes that were signed. Re-stringifying the parsed body can differ from
    // them (escapes, number formats), and then a real event is refused.
    const rawBody: Buffer = (req as any).rawBody ?? Buffer.from('')

    if (sigV2) {
      // V2: HMAC-SHA256
      const expected = crypto.createHmac('sha256', webhookSecret).update(rawBody).digest('hex')
      const sigBuf = Buffer.from(sigV2.padEnd(expected.length, '\x00'))
      const expBuf = Buffer.from(expected)
      if (sigV2.length !== expected.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
        logger.warn({},  '[webhook/agora] Invalid v2 signature')
        res.status(401).json({ error: 'Invalid signature' }); return
      }
    } else if (sigV1) {
      // V1: HMAC-SHA1
      const expected = crypto.createHmac('sha1', webhookSecret).update(rawBody).digest('hex')
      const sigBuf = Buffer.from(sigV1.padEnd(expected.length, '\x00'))
      const expBuf = Buffer.from(expected)
      if (sigV1.length !== expected.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
        logger.warn({},  '[webhook/agora] Invalid v1 signature')
        res.status(401).json({ error: 'Invalid signature' }); return
      }
    } else {
      // No signature — health check ping or unknown request
      // Agora health check POST has no signature body; return 200 to pass the check
      logger.info({},  '[webhook/agora] No signature — treating as health check ping')
      res.json({ ok: true }); return
    }

    // ── Process event ─────────────────────────────────────────────────────────
    const event = req.body
    logger.info({},  '[webhook/agora] Event:', event.eventType, event.payload?.channelName)

    // Agora RTC Channel event types:
    // 101 = channel create, 102 = channel destroy (all users left)
    // 103 = broadcaster join, 104 = broadcaster leave
    if (event.eventType !== 102) { // 102 = channel destroy (all users left)
      // Not a channel destroy event — acknowledge and ignore
      res.json({ received: true })
      return
    }

    const channelName: string = event.payload?.channelName
    if (!channelName) {
      res.status(400).json({ error: 'Missing channelName in webhook payload' })
      return
    }

    // An Order Room call. The channel emptying is the true end of the call, even
    // if one side had already hung up in the app.
    if (channelName.startsWith('order_call_')) {
      const callId = channelName.slice('order_call_'.length)
      const ts = Number(event.payload?.ts)
      if (isUuid(callId)) {
        await orderRpc('order_call_finish', {
          p_call_id: callId,
          p_channel_closed_at: Number.isFinite(ts) && ts > 0 ? new Date(ts * 1000).toISOString() : null,
        })
      }
      res.json({ received: true, orderCallId: callId })
      return
    }

    // Agora doesn't report duration directly in the channel destroy event.
    // We compute it from started_at in our DB.
    // Channel name = consultationId (set during initiate flow).
    const { data: consultation, error: findErr } = await supabase
      .from('consultations')
      .select('id')
      .or(`hms_room_id.eq.${channelName},id.eq.${channelName}`)
      .single()

    if (findErr || !consultation) {
      logger.warn({},  '[webhook/agora] No consultation found for channel:', channelName)
      res.json({ received: true })
      return
    }

    // Settled by the same code as hanging up, so it costs and earns the same
    // whichever gets here first. Agora redelivers until it gets a 2xx; a repeat
    // changes nothing.
    const settled = await settleUnlessInGrace(consultation.id)

    res.json({
      received: true,
      consultationId: consultation.id,
      skipped: settled.alreadySettled ?? settled.stillOpen ?? false,
      answered: settled.answered,
      durationSeconds: settled.durationSeconds,
      totalAmount: settled.totalAmount,
    })
  } catch (err) {
    logger.error(errorInfo(err), '[webhook/agora] could not settle')
    res.status(500).json({ error: 'Internal server error' })
  }
})

/**
 * Credit a captured wallet top-up when the browser never confirmed it.
 *
 * Whose money it is comes from the notes this server put on the Razorpay order.
 * The wallet_topups row written at the same time must agree when it exists; it
 * can be missing, because a failed insert does not stop a top-up. Returns the
 * account credited, or null when the two disagree. Throws when it should be
 * tried again.
 */
async function settleRazorpayTopup(
  payment: { id: string; order_id: string; amount?: number },
  notes: Record<string, string>,
): Promise<string | null> {
  const { data: topup, error: topupErr } = await supabase
    .from('wallet_topups')
    .select('account_id, pack_id')
    .eq('razorpay_order_id', payment.order_id)
    .maybeSingle()
  if (topupErr) throw topupErr

  const accountId = notes.accountId
  const paidPaise = Number(payment.amount)
  if (!isUuid(accountId) || (topup && topup.account_id !== accountId) || !(paidPaise > 0)) {
    logger.error({ orderId: payment.order_id }, '[webhook/topup] a captured top-up does not match its own order')
    return null
  }

  const packId = topup?.pack_id ?? notes.packId
  const { error } = await supabase.rpc('credit_wallet', {
    p_account_id: accountId,
    p_amount_paise: creditPaiseFor(packId, paidPaise),
    p_reference: payment.id,
    p_note: `Wallet top-up (webhook) · ${payment.id}`,
  })
  // Unique on the payment id: the browser or the job got there first.
  const already = (error as { code?: string } | null)?.code === '23505'
  if (error && !already) throw error
  await markTopupCredited(payment.order_id, payment.id, paidPaise, packId)

  if (!already) {
    await createNotification({
      accountId,
      title: 'Wallet topped up',
      message: `₹${(paidPaise / 100).toLocaleString('en-IN')} added to your balance.`,
      type: 'wallet',
      link: '/',
    })
  }
  return accountId
}

/** Mark a known top-up failed when payment.failed fires. No-op if not a top-up. */
async function markTopupFailed(orderId: string, reason: string): Promise<void> {
  const { error } = await supabase.from('wallet_topups').update({
    status: 'failed',
    failure_reason: String(reason).slice(0, 500),
    failed_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  }).eq('razorpay_order_id', orderId).eq('status', 'pending')
  if (error) logger.error({ ...errorInfo(error), orderId }, '[webhook/topup] mark failed')
}

export default router
