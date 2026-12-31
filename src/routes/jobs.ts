import { Router, Request, Response } from 'express'
import { logger } from '../lib/logger'
import { errorInfo } from '../lib/errorInfo'
import { razorpay } from '../lib/razorpayClient'
import { supabase } from '../lib/supabase'
import { FEED_SOURCES } from '../lib/sources/rss'
import { requireJobSecret } from '../lib/auth'
import { sweepAction, consultationBudget } from '../lib/consultation'
import { settleConsultation } from './consultations'
import { autoAcceptDelivered, autoCancelExpiredOrders } from './orders'
import { reconcileAddonPayments } from '../lib/orderAddons'
import { markTopupCredited } from './wallet'
import { orderMatches } from '../lib/razorpay'
import { creditPaiseFor } from '../lib/coins'
import { createNotification } from '../lib/notify'
import { chunk } from '../lib/batch'

const router = Router()

/**
 * Machine-to-machine endpoints for the scheduled jobs.
 *
 * Mounted OUTSIDE the CSRF-protected routers on purpose. CSRF defends
 * cookie-authenticated browser requests; these are authenticated solely by a
 * shared secret in a custom header, which a cross-origin page cannot set
 * without a CORS preflight the server never approves. Adding a CSRF exemption
 * to the admin router instead would have let an attacker skip CSRF by sending
 * a bogus secret and falling back to cookie auth.
 *
 * requireJobSecret is in lib/auth.ts. It accepts `x-job-secret` (JOB_SECRET — a
 * secret valid on these routes only, so the scheduler's credential can run jobs
 * and nothing else) or, for older callers, the legacy `x-admin-secret`.
 *
 * Every job here is meant to be safe to run twice, or at the same time as
 * itself — a scheduler can retry, overlap, or fire after a slow cold start. See
 * docs/CRON.md for each job's cadence and why it is safe.
 */

// ── POST /api/jobs/sweep-consultations ───────────────────────────────────────
/**
 * Closes the consultations nobody closed. [PAY-05]
 *
 * A call only settles when someone presses end. Anything else — a killed app,
 * a closed laptop, a ring nobody answered — leaves the row open forever. The
 * live table had six sitting pending for seventy to eighty-five days, one of
 * them still holding credit reserved against a client's balance.
 *
 * settleConsultation already knows both cases: no started_at is a missed call
 * and free, and a started one bills the time actually used. This only decides
 * which rows have waited long enough, and that rule is tested.
 */
// ── POST /api/jobs/auto-cancel-orders ────────────────────────────────────────
// Moves on document orders no lawyer accepted in time, and accepts delivered ones the
// client never answered.
router.post('/auto-cancel-orders', requireJobSecret, async (_req: Request, res: Response) => {
  try {
    const result = await autoCancelExpiredOrders()
    // These two ride on this job because it is already scheduled. Their failures are their own.
    const addonPayments = await reconcileAddonPayments().catch(err => {
      logger.error(errorInfo(err), '[jobs/auto-cancel-orders] add-on payments not reconciled')
      return { error: true }
    })
    const autoAccept = await autoAcceptDelivered().catch(err => {
      logger.error(errorInfo(err), '[jobs/auto-cancel-orders] delivered orders not accepted')
      return { error: true }
    })
    logger.info({ ...result, addonPayments, autoAccept }, '[jobs/auto-cancel-orders] done')
    return res.json({ ok: true, ...result, addonPayments, autoAccept })
  } catch (err) {
    logger.error({ err }, '[jobs/auto-cancel-orders] failed')
    return res.status(500).json({ error: 'auto-cancel failed' })
  }
})

// ── POST /api/jobs/purge-order-originals ─────────────────────────────────────
// Deletes the admin-only original text of masked order messages after 90 days,
// unless the order still has an open dispute.
//
// Built to cope with a backlog (a scheduler that was off for weeks) and to be
// harmless to repeat or overlap: deleting a row that is already gone is a no-op.
//  - It PAGES through the candidates, so originals kept for an open dispute at
//    the front of the queue cannot hide the purgeable ones behind them.
//  - It deletes in small batches. The ids ride in the request URL, and one
//    request carrying thousands is refused by gateways — which, since each run
//    would pick the same oldest rows, would fail the job forever.
const PURGE_PAGE = 500          // rows read per page
const PURGE_MAX_EXAMINED = 5000 // rows examined per run; the next run continues
const PURGE_DELETE_BATCH = 100  // ids per DELETE (≈4 KB of URL)

router.post('/purge-order-originals', requireJobSecret, async (_req: Request, res: Response) => {
  try {
    const cutoff = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString()
    const { data: openDisputes, error: disputeErr } = await supabase
      .from('disputes').select('service_order_id')
      .in('status', ['open', 'investigating', 'escalated'])
      .not('service_order_id', 'is', null)
    // Without knowing which orders are disputed we must not purge anything.
    if (disputeErr) throw disputeErr
    // An admin review is a dispute by another name, and may need the originals.
    const { data: reviews, error: reviewErr } = await supabase
      .from('service_orders').select('id').eq('review_open', true)
    if (reviewErr) throw reviewErr
    const kept = new Set([...(openDisputes ?? []).map(d => d.service_order_id), ...(reviews ?? []).map(o => o.id)])

    // Read first, delete after: reading does not shift the pages under us.
    const purgeable: string[] = []
    let examined = 0
    for (let from = 0; examined < PURGE_MAX_EXAMINED; from += PURGE_PAGE) {
      const { data: rows, error } = await supabase
        .from('order_message_originals').select('message_id, order_id')
        .lt('created_at', cutoff)
        // A second key makes the order total, so pages never overlap or skip.
        .order('created_at', { ascending: true }).order('message_id', { ascending: true })
        .range(from, from + PURGE_PAGE - 1)
      if (error) throw error
      if (!rows || rows.length === 0) break
      examined += rows.length
      for (const r of rows) if (!kept.has(r.order_id)) purgeable.push(r.message_id)
      if (rows.length < PURGE_PAGE) break
    }

    let purged = 0
    for (const ids of chunk(purgeable, PURGE_DELETE_BATCH)) {
      const { error } = await supabase.from('order_message_originals').delete().in('message_id', ids)
      if (error) throw error   // earlier batches are already gone; the next run carries on
      purged += ids.length
    }

    logger.info({ examined, purged, keptForDispute: examined - purgeable.length }, '[jobs/purge-order-originals] done')
    return res.json({ ok: true, examined, purged, keptForDispute: examined - purgeable.length })
  } catch (err) {
    logger.error({ err }, '[jobs/purge-order-originals] failed')
    return res.status(500).json({ error: 'purge failed' })
  }
})

router.post('/sweep-consultations', requireJobSecret, async (_req: Request, res: Response) => {
  try {
    const { data, error } = await supabase
      .from('consultations')
      .select('id, status, started_at, created_at, payment_status, fee_per_minute, credits_held_paise')
      .in('status', ['pending', 'in_progress'])
      .limit(500)

    if (error) throw error

    const now = Date.now()
    let cancelled = 0
    let settled = 0
    const failures: string[] = []

    for (const row of data ?? []) {
      // One that ran out of paid time has nothing left to wait for once its
      // grace is over, and its money stays reserved until it is closed.
      const stale = sweepAction(row, now)
      const ranOut = !stale && Boolean(row.started_at) && consultationBudget(row).graceOver
      const action = stale ?? (ranOut ? 'settle' : null)
      if (!action) continue
      try {
        // One failure must not abandon the rest of the sweep.
        // Re-judged under the lock: the client may be extending it right now.
        const done = await settleConsultation(row.id, { onlyIfExhausted: ranOut })
        if (done.stillOpen) continue
        if (action === 'settle') settled++
        else cancelled++
      } catch (err) {
        failures.push(row.id)
        logger.error({ ...errorInfo(err), consultationId: row.id }, '[sweep] could not settle')
      }
    }

    logger.info({ examined: data?.length ?? 0, cancelled, settled, failed: failures.length }, '[sweep] done')
    res.json({ ok: true, examined: data?.length ?? 0, cancelled, settled, failed: failures.length })
  } catch (err) {
    logger.error({ err }, '[sweep] failed')
    res.status(500).json({ error: 'Sweep failed' })
  }
})

// ── POST /api/jobs/retention ─────────────────────────────────────────────────
// Housekeeping. Supabase's free tier is 500 MB and three tables grow without
// bound: notifications, audit_log, and the short-lived call-ring table. Left
// alone they would quietly consume the allowance the actual content needs.
//
// Deliberately conservative: audit records are a compliance artefact, so they
// are kept for two years, and only *read* notifications are pruned.
router.post('/retention', requireJobSecret, async (_req: Request, res: Response) => {
  const now = Date.now()
  const daysAgo = (n: number) => new Date(now - n * 86_400_000).toISOString()

  const results: Record<string, number | string> = {}

  const prune = async (
    label: string,
    run: () => Promise<{ count: number | null; error: any }>
  ) => {
    try {
      const { count, error } = await run()
      results[label] = error ? `error: ${error.message}` : (count ?? 0)
    } catch (err: any) {
      results[label] = `error: ${err?.message ?? 'unknown'}`
    }
  }

  // Read notifications older than 60 days: the user has seen them.
  await prune('notifications_read', async () =>
    supabase.from('notifications').delete({ count: 'exact' })
      .eq('is_read', true).lt('created_at', daysAgo(60)))

  // Unread ones linger longer — but a year-old unread notice helps nobody.
  await prune('notifications_unread', async () =>
    supabase.from('notifications').delete({ count: 'exact' })
      .eq('is_read', false).lt('created_at', daysAgo(365)))

  // A signup code is good for ten minutes. An hour is generous, and keeps the
  // table from growing on abandoned signups.
  await prune('pending_signups', async () =>
    supabase.from('pending_signups').delete({ count: 'exact' })
      .lt('created_at', new Date(now - 3_600_000).toISOString()))

  // Checkouts nobody paid for, and the details of ones that became orders. Kept a
  // month, well past the last moment Razorpay reports a payment.
  await prune('order_checkouts', async () =>
    supabase.from('order_checkouts').delete({ count: 'exact' }).lt('created_at', daysAgo(30)))

  // Ring signals expire in seconds; anything from yesterday is dead weight.
  await prune('call_rings', async () =>
    supabase.from('consultation_notifications').delete({ count: 'exact' })
      .lt('created_at', daysAgo(1)))

  // Rejected shorts keep their decision record but not their source text.
  await prune('rejected_source_text', async () =>
    supabase.from('shorts_cards').update({ raw_source: null }, { count: 'exact' })
      .eq('review_status', 'rejected').not('raw_source', 'is', null))

  await prune('audit_log', async () =>
    supabase.from('audit_log').delete({ count: 'exact' }).lt('created_at', daysAgo(730)))

  logger.info({ results }, '[jobs] retention sweep complete')
  res.json({ ok: true, results })
})

// ── POST /api/jobs/reconcile-topups ──────────────────────────────────────────
/**
 * Finishes the wallet credits the browser never confirmed. [P1]
 *
 * For each wallet_topups row that has been 'pending' for more than two minutes
 * (long enough that the user has clearly left the checkout page), re-fetch the
 * Razorpay order's payments and credit if any is captured. If none is, the
 * order is either still waiting on the gateway or genuinely lost — rows older
 * than an hour are marked 'expired' so the status poller stops.
 *
 * Idempotent on every path: the credit is keyed on wallet_transactions
 * .gateway_ref (unique), so running this job back-to-back, or at the same time
 * as the webhook or /topup/verify, never credits twice. If the status row has
 * been marked credited by another caller between our SELECT and UPDATE, the
 * .neq('status','credited') in markTopupCredited makes it a no-op.
 */
const RECONCILE_MIN_AGE_MS = 2 * 60 * 1000
const RECONCILE_EXPIRE_AFTER_MS = 60 * 60 * 1000
const RECONCILE_PAGE = 50

router.post('/reconcile-topups', requireJobSecret, async (_req: Request, res: Response) => {
  const now = Date.now()
  const oldest = new Date(now - RECONCILE_MIN_AGE_MS).toISOString()
  const expireBefore = new Date(now - RECONCILE_EXPIRE_AFTER_MS).toISOString()

  try {
    const { data: rows, error } = await supabase
      .from('wallet_topups')
      .select('razorpay_order_id, account_id, amount_paise, pack_id, created_at')
      // A recent failed one too: the payer can still have paid on a second try.
      .or(`status.eq.pending,and(status.eq.failed,created_at.gt.${new Date(now - 2 * RECONCILE_EXPIRE_AFTER_MS).toISOString()})`)
      .lt('created_at', oldest)
      .order('created_at', { ascending: true })
      .limit(RECONCILE_PAGE)
    if (error) throw error

    let credited = 0
    let failed = 0
    let expired = 0
    let stillPending = 0

    for (const row of rows ?? []) {
      // Pull the payments for the order from Razorpay. The webhook may or may
      // not have fired; this is the source of truth.
      let payments: Array<{ id: string; status: string; amount: number; error_description?: string; error_code?: string }> = []
      try {
        const resp = await razorpay.orders.fetchPayments(row.razorpay_order_id)
        payments = (resp as { items?: Array<{ id: string; status: string; amount: number; error_description?: string; error_code?: string }> }).items ?? []
      } catch (err) {
        logger.error({ ...errorInfo(err), orderId: row.razorpay_order_id }, '[jobs/reconcile-topups] fetchPayments failed')
        continue
      }

      const captured = payments.find(p => p.status === 'captured')

      if (captured) {
        // Re-verify the notes on the order — same guard the webhook uses — so a
        // row that somehow got mis-filed cannot credit the wrong account.
        let orderNotes: Record<string, unknown> | undefined
        try {
          const o = await razorpay.orders.fetch(row.razorpay_order_id) as unknown as { notes?: Record<string, unknown> }
          orderNotes = o.notes
        } catch (err) {
          logger.error({ ...errorInfo(err), orderId: row.razorpay_order_id }, '[jobs/reconcile-topups] order fetch failed')
          continue
        }
        if (!orderMatches(orderNotes, { purpose: 'wallet_topup', accountId: row.account_id })) {
          logger.warn({ orderId: row.razorpay_order_id }, '[jobs/reconcile-topups] notes mismatch — leaving row pending')
          continue
        }

        // Already in the ledger? Just update the status row.
        const { data: existing } = await supabase.from('wallet_transactions')
          .select('id').eq('gateway_ref', captured.id).maybeSingle()
        if (existing) {
          await markTopupCredited(row.razorpay_order_id, captured.id, Number(captured.amount), row.pack_id)
          credited++
          continue
        }

        const paidPaise = Number(captured.amount)
        const creditPaise = creditPaiseFor(row.pack_id ?? undefined, paidPaise)
        const { error: rpcErr } = await supabase.rpc('credit_wallet', {
          p_account_id: row.account_id,
          p_amount_paise: creditPaise,
          p_reference: captured.id,
          p_note: `Wallet top-up (reconcile) · ${captured.id}`,
        })
        if (rpcErr) {
          if ((rpcErr as { code?: string }).code === '23505') {
            // A concurrent caller credited it; the status row still needs updating.
            await markTopupCredited(row.razorpay_order_id, captured.id, paidPaise, row.pack_id)
            credited++
          } else {
            logger.error({ ...errorInfo(rpcErr), orderId: row.razorpay_order_id }, '[jobs/reconcile-topups] credit failed')
          }
          continue
        }
        await markTopupCredited(row.razorpay_order_id, captured.id, paidPaise, row.pack_id)
        void createNotification({
          accountId: row.account_id,
          title: 'Wallet topped up',
          message: `₹${(paidPaise / 100).toLocaleString('en-IN')} added to your balance.`,
          type: 'wallet',
          link: '/',
        })
        credited++
        continue
      }

      // Nothing captured. A failed attempt closes the row only once the window is
      // over: the payer can retry on the same order, and a row closed early is
      // never looked at again.
      const old = new Date(row.created_at).getTime() < new Date(expireBefore).getTime()
      const explicitFail = payments.find(p => p.status === 'failed')
      if (explicitFail && old) {
        await supabase.from('wallet_topups').update({
          status: 'failed',
          failure_reason: (explicitFail.error_description ?? explicitFail.error_code ?? 'payment failed').slice(0, 500),
          failed_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        }).eq('razorpay_order_id', row.razorpay_order_id).eq('status', 'pending')
        failed++
        continue
      }

      // Nothing yet. Age the row out if it's been far too long.
      if (old) {
        await supabase.from('wallet_topups').update({
          status: 'expired',
          failure_reason: 'no captured payment within the reconciliation window',
          failed_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        }).eq('razorpay_order_id', row.razorpay_order_id).eq('status', 'pending')
        expired++
      } else {
        stillPending++
      }
    }

    const result = { examined: rows?.length ?? 0, credited, failed, expired, stillPending }
    logger.info(result, '[jobs/reconcile-topups] done')
    res.json({ ok: true, ...result })
  } catch (err) {
    logger.error(errorInfo(err), '[jobs/reconcile-topups] failed')
    res.status(500).json({ error: 'reconcile failed' })
  }
})

// ── POST /api/jobs/expire-wallet-credits ─────────────────────────────────────
/**
 * Writes off welcome and bonus credit that has expired, once a day. Nobody could
 * spend it from the moment it expired; this empties the bucket and records how much
 * lapsed. Safe to repeat, and to overlap: each account is done under its own lock.
 */
const EXPIRE_BATCH = 500
const EXPIRE_MAX_BATCHES = 20
router.post('/expire-wallet-credits', requireJobSecret, async (_req: Request, res: Response) => {
  try {
    const total = { accounts: 0, welcomePaise: 0, bonusPaise: 0 }
    for (let i = 0; i < EXPIRE_MAX_BATCHES; i++) {
      const { data, error } = await supabase.rpc('wallet_expire_credits', { p_limit: EXPIRE_BATCH })
      if (error) throw error
      total.accounts += Number(data.accounts); total.welcomePaise += Number(data.welcome_paise); total.bonusPaise += Number(data.promo_paise)
      if (Number(data.accounts) < EXPIRE_BATCH) break
    }
    logger.info(total, '[jobs/expire-wallet-credits] written off')
    res.json({ ok: true, ...total })
  } catch (err) {
    logger.error(errorInfo(err), '[jobs/expire-wallet-credits] failed')
    res.status(500).json({ error: 'expiry failed' })
  }
})

// ── GET /api/jobs/health ─────────────────────────────────────────────────────
// Lets the scheduled workflow confirm credentials and configuration before it
// tries a real run — a 200 here means the secret is right.
router.get('/health', requireJobSecret, (_req: Request, res: Response) => {
  res.json({
    ok: true,
    summariser: !!(process.env.GROQ_API_KEY || process.env.OPENROUTER_API_KEY),
    provider: process.env.SHORTS_LLM_PROVIDER ?? 'groq',
    feeds: FEED_SOURCES.filter(f => f.enabled).map(f => f.id),
  })
})

export default router
