import { Router, Request, Response } from 'express'
import Razorpay from 'razorpay'
import crypto from 'crypto'
import { supabase } from '../lib/supabase'
import { logger } from '../lib/logger'
import { errorInfo } from '../lib/errorInfo'
import { validateBody, validateParams, walletTopupOrderSchema, walletTopupVerifySchema } from '../lib/validation'
import { z } from 'zod'
import { getAuthUser } from '../lib/auth'
import { isValidPaymentSignature, isTestKey, orderMatches } from '../lib/razorpay'
import { COIN_PACKS, creditPaiseFor, findPack, isTopupAmountAllowed } from '../lib/coins'
import { extendedHeldPaise } from '../lib/consultation'

/**
 * The client's wallet.
 *
 * Until now a client could only consult on the free ₹100 grant, and once it
 * was gone there was nothing to do but wait — there was no way to put money in.
 *
 * Two balances are reported separately and deliberately: the promotional grant
 * is not money and can never be refunded or withdrawn, while a top-up is. One
 * combined figure would lose that distinction at exactly the moment somebody
 * asks for their money back.
 */

const router = Router()

const razorpay = new Razorpay({
  key_id: process.env.RAZORPAY_KEY_ID!,
  key_secret: process.env.RAZORPAY_KEY_SECRET!,
})

/** True while the configured key is a test key. Surfaced so the UI can say so. */
const isTestMode = isTestKey(process.env.RAZORPAY_KEY_ID)

// ── GET /api/wallet ──────────────────────────────────────────────────────────
router.get('/', async (req: Request, res: Response) => {
  try {
    const user = await getAuthUser(req)
    if (!user) { res.status(401).json({ error: 'Not authenticated' }); return }

    const [{ data: account }, { data: wallet }] = await Promise.all([
      supabase.from('accounts').select('free_credit_paise').eq('id', user.id).maybeSingle(),
      supabase.from('wallets').select('id, balance').eq('account_id', user.id).maybeSingle(),
    ])

    let transactions: unknown[] = []
    if (wallet?.id) {
      const { data } = await supabase
        .from('wallet_transactions')
        .select('id, type, amount, balance_after, reference_type, note, created_at')
        .eq('wallet_id', wallet.id)
        .order('created_at', { ascending: false })
        .limit(50)
      transactions = data ?? []
    }

    const freeCreditPaise = Number(account?.free_credit_paise ?? 0)
    const walletPaise = Math.round(Number(wallet?.balance ?? 0) * 100)

    res.json({
      freeCreditPaise,
      walletPaise,
      spendablePaise: freeCreditPaise + walletPaise,
      transactions,
      testMode: isTestMode,
    })
  } catch (err) {
    logger.error({ err }, '[wallet] read failed')
    res.status(500).json({ error: 'Could not load your wallet' })
  }
})

// ── GET /api/wallet/packs ────────────────────────────────────────────────────
/**
 * The top-up packs, from the server that will honour them.
 *
 * The app used to hold its own copy, which advertised bonuses the server knew
 * nothing about — a Rs 500 pack promising 575 coins credited 500. Served from
 * one place so the price shown is the price credited.
 */
router.get('/packs', (_req: Request, res: Response) => {
  res.json({
    packs: COIN_PACKS.map((p) => ({
      id: p.id,
      priceRupees: p.priceRupees,
      coins: p.priceRupees,
      bonusCoins: p.bonusCoins,
      totalCoins: p.priceRupees + p.bonusCoins,
      popular: Boolean(p.popular),
    })),
    testMode: isTestMode,
  })
})

// ── POST /api/wallet/topup/order ─────────────────────────────────────────────
/**
 * Opens a Razorpay order for a top-up.
 *
 * Nothing is credited here. The order only lets the browser open checkout; the
 * balance moves in /verify, after a signature this server computes itself. A
 * client that credited on "the browser said it paid" would be a wallet anybody
 * could fill for free.
 */
router.post('/topup/order', validateBody(walletTopupOrderSchema), async (req: Request, res: Response) => {
  try {
    const user = await getAuthUser(req)
    if (!user) { res.status(401).json({ error: 'Not authenticated' }); return }

    const { amountPaise, packId } = req.body as { amountPaise: number; packId?: string }

    if (!isTopupAmountAllowed(amountPaise)) {
      res.status(400).json({ error: 'That top-up amount is not allowed.' }); return
    }

    // A pack id that does not match its price buys no bonus, so it is refused
    // here rather than silently paying out nothing after the money is taken.
    const pack = findPack(packId)
    if (packId && (!pack || pack.priceRupees * 100 !== amountPaise)) {
      res.status(400).json({ error: 'That pack does not match the amount.' }); return
    }

    const order = await razorpay.orders.create({
      amount: amountPaise,
      currency: 'INR',
      receipt: `wallet_${user.id.slice(0, 8)}_${Date.now()}`,
      // packId rides on the order, not the verify call: the client cannot
      // change what it asked for between paying and being credited.
      notes: { accountId: user.id, purpose: 'wallet_topup', ...(pack ? { packId: pack.id } : {}) },
    })

    // Record the pending top-up BEFORE we return. The webhook and the
    // reconcile job both read this to finish a credit the browser never
    // confirmed — without this row they have no way to know whose top-up a
    // captured payment belonged to. ON CONFLICT DO NOTHING because the same
    // Razorpay order id can never collide with another account's row; it is
    // only there to make a retried /topup/order a no-op.
    const { error: insertErr } = await supabase.from('wallet_topups').upsert({
      account_id: user.id,
      razorpay_order_id: order.id,
      amount_paise: amountPaise,
      pack_id: pack?.id ?? null,
      status: 'pending',
    }, { onConflict: 'razorpay_order_id', ignoreDuplicates: true })
    if (insertErr) {
      // Do not fail the top-up here — Razorpay already opened the order, and
      // the row only helps reconciliation. The webhook still credits via the
      // signed Razorpay notes if the row is missing. Logged for ops.
      logger.error(errorInfo(insertErr), '[wallet] could not record pending top-up')
    }

    res.status(201).json({
      orderId: order.id,
      amount: order.amount,
      currency: order.currency,
      keyId: process.env.RAZORPAY_KEY_ID,
      testMode: isTestMode,
    })
  } catch (err) {
    logger.error(errorInfo(err), '[wallet] could not open a top-up order')
    res.status(502).json({ error: 'Could not reach the payment provider. Please try again.' })
  }
})

// ── POST /api/wallet/topup/verify ────────────────────────────────────────────
/**
 * Credits the wallet once the payment is proven.
 *
 * The signature is HMAC-SHA256 over "order_id|payment_id" with the key secret,
 * compared in constant time — the only thing that distinguishes a real payment
 * from a browser claiming one. The amount is read back from Razorpay rather
 * than taken from the request, because a client that could name its own
 * top-up amount could name any of them.
 */
router.post('/topup/verify', validateBody(walletTopupVerifySchema), async (req: Request, res: Response) => {
  try {
    const user = await getAuthUser(req)
    if (!user) { res.status(401).json({ error: 'Not authenticated' }); return }

    const { razorpayOrderId, razorpayPaymentId, razorpaySignature } = req.body as {
      razorpayOrderId: string; razorpayPaymentId: string; razorpaySignature: string
    }

    if (!isValidPaymentSignature(razorpayOrderId, razorpayPaymentId, razorpaySignature, process.env.RAZORPAY_KEY_SECRET!)) {
      logger.warn({ razorpayOrderId }, '[wallet] signature mismatch on top-up')
      res.status(400).json({ error: 'That payment could not be verified.' })
      return
    }

    // Straight from the provider: the amount, and who the order was for.
    const payment = await razorpay.payments.fetch(razorpayPaymentId) as unknown as {
      status: string; amount: number; order_id: string
    }

    if (payment.order_id !== razorpayOrderId) {
      res.status(400).json({ error: 'That payment does not match the order.' }); return
    }
    if (payment.status !== 'captured' && payment.status !== 'authorized') {
      res.status(400).json({ error: 'That payment has not completed.' }); return
    }

    const order = await razorpay.orders.fetch(razorpayOrderId) as unknown as {
      notes?: { accountId?: string; purpose?: string; packId?: string }
    }

    /**
     * This must be an order we opened as a top-up, for this account. [PAY-03]
     *
     * The old check only refused when notes.accountId was present and wrong.
     * A document-service order carries `userId`, not `accountId`, so it had no
     * accountId at all and sailed through — meaning a Rs 1,499 service payment
     * could be replayed here and credited to the wallet as Rs 1,499. One
     * payment, spent twice.
     */
    if (!orderMatches(order.notes as Record<string, unknown> | undefined,
                      { purpose: 'wallet_topup', accountId: user.id })) {
      logger.warn({ razorpayOrderId, user: user.id, purpose: order.notes?.purpose },
                  '[wallet] order is not this account\'s top-up')
      res.status(400).json({ error: 'That payment was not a wallet top-up for this account.' })
      return
    }

    // Razorpay's payment id is unique per payment, so a replayed verify finds
    // the ledger entry already there and credits nothing further.
    // Keyed on gateway_ref, which is text. reference_id is uuid and a
    // Razorpay id is not one — querying it here raised a type error that was
    // being swallowed, so the guard never actually guarded anything.
    const { data: existing } = await supabase
      .from('wallet_transactions')
      .select('id')
      .eq('gateway_ref', razorpayPaymentId)
      .maybeSingle()

    if (existing) {
      // The webhook or the reconcile job already credited; make sure the
      // wallet_topups row shows it so the status poller stops.
      await markTopupCredited(razorpayOrderId, razorpayPaymentId, Number(payment.amount), order.notes?.packId)
      await extendHeldConsultations(user.id)
      const { data: wallet } = await supabase
        .from('wallets').select('balance').eq('account_id', user.id).maybeSingle()
      res.json({
        ok: true,
        alreadyCredited: true,
        walletPaise: Math.round(Number(wallet?.balance ?? 0) * 100),
      })
      return
    }

    // What was paid, plus the bonus the pack advertised. The pack comes from
    // the order's notes, so it is whatever the client asked for when the
    // money was quoted — not what they claim now.
    const paidPaise = Number(payment.amount)
    const creditPaise = creditPaiseFor(order.notes?.packId, paidPaise)
    const bonusPaise = creditPaise - paidPaise

    const { data: balance, error } = await supabase.rpc('credit_wallet', {
      p_account_id: user.id,
      p_amount_paise: creditPaise,
      p_reference: razorpayPaymentId,
      p_note: bonusPaise > 0
        ? `Wallet top-up (incl. ${bonusPaise / 100} bonus)${isTestMode ? ' — test mode' : ''}`
        : (isTestMode ? 'Top-up (test mode)' : 'Wallet top-up'),
    })

    if (error) {
      // A concurrent caller (webhook, job) may have landed the credit between
      // our SELECT above and the RPC. 23505 on wallet_transactions.gateway_ref
      // means exactly that — safe to treat as success.
      if ((error as { code?: string }).code === '23505') {
        await markTopupCredited(razorpayOrderId, razorpayPaymentId, paidPaise, order.notes?.packId)
        await extendHeldConsultations(user.id)
        const { data: wallet } = await supabase
          .from('wallets').select('balance').eq('account_id', user.id).maybeSingle()
        res.json({
          ok: true, alreadyCredited: true,
          walletPaise: Math.round(Number(wallet?.balance ?? 0) * 100),
        })
        return
      }
      logger.error({ ...errorInfo(error), user: user.id }, '[wallet] credit failed after a verified payment')
      res.status(500).json({
        error: 'Your payment went through but the balance did not update. Contact support with this payment id: ' + razorpayPaymentId,
      })
      return
    }

    await markTopupCredited(razorpayOrderId, razorpayPaymentId, paidPaise, order.notes?.packId)
    await extendHeldConsultations(user.id)

    res.json({
      ok: true,
      walletPaise: Math.round(Number(balance ?? 0) * 100),
      creditedPaise: creditPaise,
      bonusPaise,
    })
  } catch (err) {
    logger.error(errorInfo(err), '[wallet] verify failed')
    res.status(500).json({ error: 'Could not confirm that payment.' })
  }
})

// ── GET /api/wallet/topup/status/:orderId ────────────────────────────────────
/**
 * Lets the browser poll one top-up's state so the user sees "crediting…" rather
 * than a blank page while the webhook or the reconcile job finishes the credit
 * their verify call didn't.
 *
 * Only ever returns the caller's own top-up — a filter on account_id prevents
 * one client reading another's payment history by guessing Razorpay order ids.
 */
const topupStatusParams = z.object({ orderId: z.string().min(1).max(120) })

router.get('/topup/status/:orderId',
  validateParams(topupStatusParams),
  async (req: Request, res: Response) => {
    try {
      const user = await getAuthUser(req)
      if (!user) { res.status(401).json({ error: 'Not authenticated' }); return }

      const { data } = await supabase
        .from('wallet_topups')
        .select('razorpay_order_id, razorpay_payment_id, amount_paise, status, credited_paise, bonus_paise, failure_reason, credited_at, failed_at, created_at')
        .eq('razorpay_order_id', String(req.params.orderId))
        .eq('account_id', user.id)
        .maybeSingle()

      if (!data) { res.status(404).json({ error: 'Top-up not found' }); return }

      res.json({
        orderId: data.razorpay_order_id,
        paymentId: data.razorpay_payment_id,
        amountPaise: Number(data.amount_paise),
        status: data.status,
        creditedPaise: data.credited_paise != null ? Number(data.credited_paise) : null,
        bonusPaise: data.bonus_paise != null ? Number(data.bonus_paise) : null,
        failureReason: data.failure_reason,
        createdAt: data.created_at,
        creditedAt: data.credited_at,
        failedAt: data.failed_at,
      })
    } catch (err) {
      logger.error(errorInfo(err), '[wallet] topup status failed')
      res.status(500).json({ error: 'Could not read that top-up.' })
    }
  }
)

/**
 * Marks a wallet_topup credited. Best-effort: the balance has already moved by
 * the time we get here (or will have, because the gateway_ref uniquely binds
 * the credit to this payment id). If the row is missing — the reconcile job
 * created a credit without a /topup/order row, say — nothing is written.
 */
/**
 * Raises the hold on an in-progress consultation after this account tops up.
 *
 * credits_held_paise is set once at initiation and otherwise never revised,
 * so a top-up taken specifically to keep an active call or chat going would
 * otherwise do nothing for the consultation it was meant for — only the next
 * one. Best-effort: a failure here never fails the top-up itself, which has
 * already succeeded by the time this runs.
 */
async function extendHeldConsultations(accountId: string): Promise<void> {
  try {
    const { data: active } = await supabase
      .from('consultations')
      .select('id, fee_per_minute, credits_held_paise')
      .eq('client_id', accountId)
      .eq('status', 'in_progress')

    if (!active || active.length === 0) return

    const [{ data: account }, { data: wallet }] = await Promise.all([
      supabase.from('accounts').select('free_credit_paise').eq('id', accountId).maybeSingle(),
      supabase.from('wallets').select('balance').eq('account_id', accountId).maybeSingle(),
    ])
    const spendablePaise =
      Number(account?.free_credit_paise ?? 0) + Math.round(Number(wallet?.balance ?? 0) * 100)

    for (const row of active) {
      const next = extendedHeldPaise(
        Number(row.credits_held_paise ?? 0),
        spendablePaise,
        Number(row.fee_per_minute ?? 0),
      )
      if (next > Number(row.credits_held_paise ?? 0)) {
        await supabase.from('consultations').update({ credits_held_paise: next }).eq('id', row.id)
      }
    }
  } catch (err) {
    logger.error({ err, accountId }, '[wallet] could not extend an active consultation after top-up')
  }
}

export async function markTopupCredited(
  razorpayOrderId: string,
  razorpayPaymentId: string,
  paidPaise: number,
  packId: string | null | undefined,
): Promise<void> {
  const creditPaise = creditPaiseFor(packId ?? undefined, paidPaise)
  const bonusPaise = creditPaise - paidPaise
  const { error } = await supabase.from('wallet_topups').update({
    razorpay_payment_id: razorpayPaymentId,
    status: 'credited',
    credited_paise: creditPaise,
    bonus_paise: bonusPaise,
    credited_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    // Don't un-fail a row we earlier marked failed — the credit is what counts;
    // the reconcile job overwrites failure_reason via a direct set when it is
    // the one crediting.
    failure_reason: null,
  }).eq('razorpay_order_id', razorpayOrderId).neq('status', 'credited')
  if (error) logger.error(errorInfo(error), '[wallet] could not mark topup credited')
}

export default router
