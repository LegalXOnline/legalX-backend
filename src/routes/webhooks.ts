import { Router, Request, Response } from 'express'
import crypto from 'crypto'
import Razorpay from 'razorpay'
import { supabase } from '../lib/supabase'
import { logger } from '../lib/logger'
import { errorInfo } from '../lib/errorInfo'
import { isValidWebhookSignature, orderMatches } from '../lib/razorpay'
import { createNotification } from '../lib/notify'
import { settleRazorpayDocOrder, settleRazorpayAddon } from './orders'
import { markTopupCredited } from './wallet'
import { creditPaiseFor } from '../lib/coins'

const router = Router()

const razorpay = new Razorpay({
  key_id: process.env.RAZORPAY_KEY_ID!,
  key_secret: process.env.RAZORPAY_KEY_SECRET!,
})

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

    // Document orders settle via service_orders, not the orders table, so try
    // that first. settleRazorpayDocOrder reads the Razorpay order's notes and is
    // idempotent (unique gateway_order_id), so a retried delivery is a no-op.
    // A non-document order returns an error here and falls through untouched.
    if (event === 'payment.captured' && payment.order_id) {
      const doc = await settleRazorpayDocOrder(payment.order_id)
      if (!('error' in doc)) {
        res.json({ ok: true, documentOrder: doc.order.id })
        return
      }
      // Not a document order — maybe a document add-on.
      const addon = await settleRazorpayAddon(payment.order_id)
      if (addon.ok) {
        res.json({ ok: true, documentAddon: true })
        return
      }
      // Wallet top-up: /api/wallet/topup/order inserted a wallet_topups row
      // when the browser opened checkout. If the browser never called
      // /topup/verify (closed tab, lost connection, crash), the money is
      // captured at Razorpay and nothing credits unless we do it here.
      // Idempotent via wallet_transactions.gateway_ref — the unique index means
      // a verify that lands after this is a no-op.
      const topup = await settleRazorpayTopup(payment)
      if (topup.ok) {
        res.json({ ok: true, walletTopup: topup.accountId })
        return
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

      case 'consultation': {
        if (order.reference_id) {
          await supabase.from('consultations')
            .update({ payment_status: 'paid', updated_at: new Date().toISOString() })
            .eq('id', order.reference_id)
        }
        await createNotification({
          accountId: order.account_id,
          title: 'Payment successful',
          message: `Your consultation payment of ₹${rupees.toLocaleString('en-IN')} was received.`,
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

    // Raw body for HMAC — must stringify consistently
    const rawBody = JSON.stringify(req.body)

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

    // Agora doesn't report duration directly in the channel destroy event.
    // We compute it from started_at in our DB.
    // Channel name = consultationId (set during initiate flow).
    const { data: consultation, error: findErr } = await supabase
      .from('consultations')
      .select('*')
      .or(`hms_room_id.eq.${channelName},id.eq.${channelName}`)
      .single()

    if (findErr || !consultation) {
      logger.warn({},  '[webhook/agora] No consultation found for channel:', channelName)
      res.json({ received: true })
      return
    }

    // ── Idempotency guard ─────────────────────────────────────────────────────
    if (
      consultation.payment_status === 'paid' ||
      consultation.status === 'completed' ||
      consultation.credits_charged_paise !== null
    ) {
      logger.info({},  '[webhook/agora] Already processed — skip:', consultation.id)
      res.json({ received: true, skipped: true })
      return
    }

    // ── Compute duration from DB timestamps ───────────────────────────────────
    const startedAt = consultation.started_at ? new Date(consultation.started_at) : null
    const endedAt = new Date()
    const durationSeconds = startedAt
      ? Math.floor((endedAt.getTime() - startedAt.getTime()) / 1000)
      : 0

    // ── Compute exact capture amount ──────────────────────────────────────────
    // started_at is stamped when the lawyer accepts, so a null means nobody ever
    // answered: the client sat alone in the channel and left. That is a missed
    // call, not a one-minute consultation, and it costs nothing.
    //
    // The minimum-minute floor below would otherwise bill it in full. That was
    // harmless while the only settlement path was a Razorpay capture that never
    // ran without a payment id, but free credit debits directly — an unanswered
    // call would have quietly taken a minute's credit off the client.
    const answered = startedAt !== null
    const feePerMinute = Number(consultation.fee_per_minute)
    const durationMinutes = durationSeconds / 60
    const totalAmount = answered
      ? Math.max(
          Math.ceil(durationMinutes * feePerMinute),
          feePerMinute, // minimum 1 minute charge, once the call actually began
        )
      : 0
    const totalAmountPaise = totalAmount * 100

    if (!answered) {
      logger.info(
        { consultationId: consultation.id, channelName },
        '[webhook/agora] channel closed before the lawyer joined — no charge'
      )
      await supabase.from('consultations').update({
        status: 'cancelled',
        ended_at: endedAt.toISOString(),
        duration_seconds: 0,
        total_amount: 0,
        credits_charged_paise: consultation.payment_status === 'credits' ? 0 : null,
      }).eq('id', consultation.id)

      res.json({ received: true, consultationId: consultation.id, answered: false, totalAmount: 0 })
      return
    }

    // ── Settle from free credit ───────────────────────────────────────────────
    // A credit-funded call never touched a gateway, so there is nothing to
    // capture — the balance is debited by the measured duration instead. The
    // RPC caps the debit at the hold and refuses to charge twice, which matters
    // because Agora retries this delivery until it gets a 2xx.
    let creditsChargedPaise: number | null = null

    if (consultation.payment_status === 'credits') {
      const { data: charged, error: creditErr } = await supabase.rpc('charge_consultation_credits', {
        p_consultation_id: consultation.id,
        p_amount_paise: totalAmountPaise,
      })

      if (creditErr) {
        // Answer non-2xx so Agora redelivers: the call is over either way, but
        // an unbilled consultation should not be silently written off.
        logger.error({ err: creditErr.message, consultationId: consultation.id }, '[webhook/agora] credit debit failed')
        res.status(500).json({ error: 'Could not settle consultation credit' })
        return
      }

      creditsChargedPaise = Number(charged ?? 0)
      logger.info(
        { consultationId: consultation.id, creditsChargedPaise, durationSeconds },
        '[webhook/agora] settled from free credit'
      )

      await supabase.from('consultations').update({
        status: 'completed',
        ended_at: endedAt.toISOString(),
        duration_seconds: durationSeconds,
        total_amount: totalAmount,
      }).eq('id', consultation.id)

      res.json({
        received: true,
        consultationId: consultation.id,
        durationSeconds,
        totalAmount,
        fundedBy: 'credits',
        creditsChargedPaise,
      })
      return
    }

    // ── Capture Razorpay payment ──────────────────────────────────────────────
    let paymentCaptured = false

    if (consultation.razorpay_payment_id && consultation.payment_status === 'authorized') {
      try {
        await razorpay.payments.capture(
          consultation.razorpay_payment_id,
          totalAmountPaise,
          'INR',
        )
        paymentCaptured = true
        logger.info({},  '[webhook/agora] Payment captured:', {
          consultationId: consultation.id,
          paymentId: consultation.razorpay_payment_id,
          totalAmountPaise,
          durationSeconds,
        })
      } catch (rpErr: any) {
        logger.error({}, '[webhook/agora] Razorpay capture failed:', rpErr?.error ?? rpErr)
        await supabase.from('consultations').update({
          status: 'completed',
          payment_status: 'failed',
          ended_at: endedAt.toISOString(),
          duration_seconds: durationSeconds,
          total_amount: totalAmount,
        }).eq('id', consultation.id)
        res.status(500).json({ error: 'Payment capture failed' })
        return
      }
    }

    // ── Mark consultation complete ────────────────────────────────────────────
    await supabase.from('consultations').update({
      status: 'completed',
      payment_status: paymentCaptured ? 'paid' : consultation.payment_status,
      ended_at: endedAt.toISOString(),
      duration_seconds: durationSeconds,
      total_amount: totalAmount,
    }).eq('id', consultation.id)

    logger.info({},  '[webhook/agora] Consultation completed:', {
      consultationId: consultation.id,
      durationSeconds,
      totalAmount,
      paymentCaptured,
    })

    res.json({ received: true, consultationId: consultation.id, durationSeconds, totalAmount, paymentCaptured })
  } catch (err) {
    logger.error({}, '[webhook/agora] Unhandled error:', err)
    res.status(500).json({ error: 'Internal server error' })
  }
})

/**
 * Credit a captured wallet top-up when the browser never confirmed it.
 *
 * Driven by the row /topup/order wrote into wallet_topups at open time (we know
 * whose account the money was for, and the pack). The second guard is the
 * Razorpay order's own notes — the signature on this webhook proves the
 * payload, but the top-up rule (`purpose === 'wallet_topup'`) lives on the
 * order, so we re-check it rather than trust the row alone. Returns `{ok:
 * false}` and leaves the webhook to carry on if this is not a top-up.
 */
async function settleRazorpayTopup(payment: {
  id: string; order_id?: string; amount?: number; status?: string
}): Promise<{ ok: true; accountId: string } | { ok: false; reason: string }> {
  if (!payment.order_id) return { ok: false, reason: 'no order id' }

  const { data: topup } = await supabase
    .from('wallet_topups')
    .select('account_id, razorpay_order_id, pack_id, amount_paise, status')
    .eq('razorpay_order_id', payment.order_id)
    .maybeSingle()
  if (!topup) return { ok: false, reason: 'no wallet_topup row' }

  // Re-read from Razorpay so the amount and notes are server-sourced. A client
  // may not fabricate notes; the webhook signature proves the payload came from
  // Razorpay, but the TOP-UP rule (purpose === 'wallet_topup') lives on the
  // order, so we re-check it.
  let order: { notes?: { accountId?: string; purpose?: string; packId?: string } }
  try {
    order = await razorpay.orders.fetch(payment.order_id) as unknown as {
      notes?: { accountId?: string; purpose?: string; packId?: string }
    }
  } catch (err) {
    logger.error({ ...errorInfo(err), orderId: payment.order_id }, '[webhook/topup] could not fetch order')
    return { ok: false, reason: 'razorpay fetch failed' }
  }
  if (!orderMatches(order.notes as Record<string, unknown> | undefined,
                    { purpose: 'wallet_topup', accountId: topup.account_id })) {
    logger.warn({ orderId: payment.order_id }, '[webhook/topup] order notes do not match')
    return { ok: false, reason: 'notes mismatch' }
  }

  // Already credited? The unique gateway_ref makes the RPC error on dup; shorter
  // path: check first and update the status row.
  const { data: existing } = await supabase
    .from('wallet_transactions')
    .select('id').eq('gateway_ref', payment.id).maybeSingle()
  if (existing) {
    await markTopupCredited(payment.order_id, payment.id, Number(payment.amount ?? topup.amount_paise), topup.pack_id ?? order.notes?.packId)
    return { ok: true, accountId: topup.account_id }
  }

  const paidPaise = Number(payment.amount ?? topup.amount_paise)
  const creditPaise = creditPaiseFor(topup.pack_id ?? order.notes?.packId, paidPaise)

  const { error } = await supabase.rpc('credit_wallet', {
    p_account_id: topup.account_id,
    p_amount_paise: creditPaise,
    p_reference: payment.id,
    p_note: `Wallet top-up (webhook) · ${payment.id}`,
  })

  if (error) {
    // 23505: another caller (verify, job) credited between our SELECT and RPC.
    // Treat as success; the credit is there and the gateway_ref is unique.
    if ((error as { code?: string }).code === '23505') {
      await markTopupCredited(payment.order_id, payment.id, paidPaise, topup.pack_id ?? order.notes?.packId)
      return { ok: true, accountId: topup.account_id }
    }
    logger.error({ ...errorInfo(error), orderId: payment.order_id }, '[webhook/topup] credit_wallet failed')
    return { ok: false, reason: 'credit failed' }
  }

  await markTopupCredited(payment.order_id, payment.id, paidPaise, topup.pack_id ?? order.notes?.packId)

  const rupees = paidPaise / 100
  await createNotification({
    accountId: topup.account_id,
    title: 'Wallet topped up',
    message: `₹${rupees.toLocaleString('en-IN')} added to your balance.`,
    type: 'wallet',
    link: '/',
  })

  return { ok: true, accountId: topup.account_id }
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
