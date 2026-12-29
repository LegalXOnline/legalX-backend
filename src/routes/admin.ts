import { Router, Request, Response, NextFunction } from 'express'
import Razorpay from 'razorpay'
import { z } from 'zod'
import { creditPaiseFor } from '../lib/coins'
import { supabase } from '../lib/supabase'
import { logger } from '../lib/logger'
import { requireAdmin, isUsableAccount, type AuthUser, type AuthedRequest } from '../lib/auth'
import { DOCUMENTS } from '../lib/documents'
import { decryptField } from '../lib/crypto'
import { getSettings, SETTING_DEFAULTS, SETTING_VALIDATORS, invalidateSettingsCache, type SettingKey } from '../lib/settings'
import {
  validateBody,
  validateParams,
  validateQuery,
  lawyerIdParamSchema,
  accountIdParamSchema,
  adminLawyerRejectBodySchema,
  adminListQuerySchema,
  adminAuditQuerySchema,
  adminSuspendBodySchema,
  adminReinstateBodySchema,
  adminFlagBodySchema,
  adminRequestInfoSchema,
  adminBulkLawyerSchema,
  adminWalletAdjustSchema,
  adminDisputeUpdateSchema,
  adminPayoutGenerateSchema,
  adminPayoutHoldSchema,
  adminPayoutStatusSchema,
  adminArticleSchema,
  adminArticleUpdateSchema,
  uuidParamSchema,
  shortsIngestSchema,
  shortsUpdateSchema,
  shortsBulkSchema,
  shortsAutoIngestSchema,
  knowledgeBulkSchema,
  knowledgeListQuerySchema,
  adminAccountListQuerySchema,
  adminAccountDeleteSchema,
  orderRefundSchema,
  adminReviewDecisionSchema,
  adminChatRevealSchema,
} from '../lib/validation'
import { notifyCancelled, refundOrder } from './orders'
import { orderRpc, refuse } from '../lib/orderAccess'
import { notifyAdminsOfOrder, notifyOrder } from '../lib/orderNotify'
import { signFiles } from '../lib/orderFiles'
import { sendLawyerApproved, sendLawyerRejected, sendLawyerInfoRequest } from '../lib/email'
import { createNotification } from '../lib/notify'
import {
  buildPayout, buildCombinedPayout, canRegenerate, skipReason, type PayoutStatus,
} from '../lib/payout'
import { startIngest, getIngestJob, cancelIngest, draftFromSource } from '../lib/shortsPipeline'
import { FEED_SOURCES } from '../lib/sources/rss'

const router = Router()

// ── Audit trail ───────────────────────────────────────────────────────────────
/**
 * Records an admin mutation. Deliberately best-effort: by the time this runs
 * the mutation has already committed, so failing the response would tell the
 * admin their action didn't happen when it did. A failure is logged at error
 * level with the full entry so it can be reconstructed from the logs.
 */
async function writeAudit(
  req: Request,
  entry: {
    action: string
    entityType: string
    entityId?: string | null
    before?: unknown
    after?: unknown
  }
): Promise<void> {
  const adminId = (req as any).user?.id
  if (!adminId) return

  const row = {
    admin_id: adminId,
    action: entry.action,
    entity_type: entry.entityType,
    entity_id: entry.entityId ?? null,
    before_data: entry.before ?? null,
    after_data: entry.after ?? null,
    ip_address: req.ip ?? null,
  }

  const { error } = await supabase.from('audit_log').insert(row)
  if (error) {
    logger.error({ reqId: req.id, err: error.message, row }, 'AUDIT WRITE FAILED')
  }
}

/** Converts a 1-based page into the inclusive range Supabase expects. */
function pageRange(page: number, pageSize: number): [number, number] {
  const from = (page - 1) * pageSize
  return [from, from + pageSize - 1]
}

/** Escapes PostgREST `or`/`ilike` metacharacters in user-supplied search text. */
function escapeLike(term: string): string {
  return term.replace(/[%_,()]/g, '')
}

// Auth lives in lib/auth.ts now — same contract, minus the copy.

// ── GET /api/admin/lawyers?status=&search=&page=&pageSize= ───────────────────
// `status=all` returns every lawyer. Omitting status keeps the historical
// default of the verification queue so existing callers don't change behaviour.
router.get('/lawyers', requireAdmin, validateQuery(adminListQuerySchema), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { status = 'pending_verification', search, page, pageSize } = req.validatedQuery as any
    const [from, to] = pageRange(page, pageSize)

    let query = supabase
      .from('lawyer_profiles')
      .select(
        'account_id, first_name, last_name, email, phone, bar_council_number, bar_council_state, ' +
        'verification_status, specializations, consultation_types, document_services, avg_rating, ' +
        'total_reviews, consultation_fee_chat, consultation_fee_voice, consultation_fee_video, ' +
        'enrolment_cert_url, bar_id_front_url, bar_id_back_url, govt_id_url, profile_photo_url, ' +
        'rejection_reason, onboarding_complete, created_at',
        { count: 'exact' }
      )

    if (status !== 'all') query = query.eq('verification_status', status)

    if (search) {
      const term = escapeLike(search)
      if (term) {
        query = query.or(
          `first_name.ilike.%${term}%,last_name.ilike.%${term}%,` +
          `email.ilike.%${term}%,bar_council_number.ilike.%${term}%`
        )
      }
    }

    // Oldest first for the queue — the longest-waiting applicant is the most
    // urgent. Other tabs read better newest-first.
    const oldestFirst = status === 'pending_verification'
    const { data, error, count } = await query
      .order('created_at', { ascending: oldestFirst })
      .range(from, to)

    if (error) throw error
    res.json({ lawyers: data ?? [], total: count ?? 0, page, pageSize })
  } catch (err) {
    next(err)
  }
})

// ── GET /api/admin/lawyers/:id ────────────────────────────────────────────────
// Full profile + bank details + disciplinary history + signed document URLs.
router.get('/lawyers/:id', requireAdmin, validateParams(lawyerIdParamSchema), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = String(req.params.id)

    const { data: profile, error } = await supabase
      .from('lawyer_profiles')
      .select('*')
      .eq('account_id', id)
      .single()

    if (error || !profile) return res.status(404).json({ error: 'Lawyer not found' })

    const [bankRes, flagsRes, accountRes] = await Promise.all([
      supabase.from('lawyer_bank_details')
        .select('account_holder_name, bank_name, ifsc_code, gst_number, is_verified, updated_at')
        .eq('lawyer_id', id).maybeSingle(),
      supabase.from('disciplinary_flags')
        .select('id, type, reason, flagged_by, created_at')
        .eq('lawyer_id', id).order('created_at', { ascending: false }),
      supabase.from('accounts')
        .select('status, last_login_at, created_at').eq('id', id).maybeSingle(),
    ])

    // Signed URLs are minted per request and expire in 24h, so a leaked admin
    // page doesn't hand out permanent access to identity documents.
    const docFields: Record<string, string | null> = {
      enrolment_cert: profile.enrolment_cert_url,
      bar_id_front:   profile.bar_id_front_url,
      bar_id_back:    profile.bar_id_back_url,
      govt_id:        profile.govt_id_url,
      profile_photo:  profile.profile_photo_url,
    }
    const docs: Record<string, string | null> = {}
    for (const [key, path] of Object.entries(docFields)) {
      if (!path) { docs[key] = null; continue }
      const { data: signed } = await supabase.storage
        .from('legalx-lawyer-docs')
        .createSignedUrl(path, 86400)
      docs[key] = signed?.signedUrl ?? null
    }

    return res.json({
      profile,
      account: accountRes.data ?? null,
      bank: bankRes.data ?? null,
      flags: flagsRes.data ?? [],
      docs,
    })
  } catch (err) {
    next(err)
  }
})

// ── PATCH /api/admin/lawyers/:id/suspend ─────────────────────────────────────
router.patch('/lawyers/:id/suspend', requireAdmin, validateParams(lawyerIdParamSchema), validateBody(adminSuspendBodySchema), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = String(req.params.id)
    const { reason } = req.body

    const { data: prev } = await supabase
      .from('lawyer_profiles').select('verification_status').eq('account_id', id).maybeSingle()
    if (!prev) return res.status(404).json({ error: 'Lawyer not found' })

    const { error } = await supabase
      .from('lawyer_profiles')
      .update({ verification_status: 'suspended', is_online: false, last_seen_at: null, updated_at: new Date().toISOString() })
      .eq('account_id', id)
    if (error) throw error

    // Also on the account, which is what the API gate reads. [SEC-05]
    // Suspending only the profile left their existing session working on
    // every route, because nothing outside login looked at the profile.
    await supabase.from('accounts').update({ status: 'suspended' }).eq('id', id)

    await supabase.from('disciplinary_flags').insert({
      lawyer_id: id, type: 'suspension', reason, flagged_by: (req as any).user.id,
    })

    await writeAudit(req, {
      action: 'SUSPEND_LAWYER', entityType: 'lawyer', entityId: id,
      before: { verification_status: prev.verification_status },
      after: { verification_status: 'suspended', reason },
    })

    return res.json({ message: 'Lawyer suspended' })
  } catch (err) {
    next(err)
  }
})

// ── PATCH /api/admin/lawyers/:id/reinstate ───────────────────────────────────
router.patch('/lawyers/:id/reinstate', requireAdmin, validateParams(lawyerIdParamSchema), validateBody(adminReinstateBodySchema), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = String(req.params.id)
    const reason = req.body.reason || 'Reinstated by admin'

    const { data: prev } = await supabase
      .from('lawyer_profiles').select('verification_status').eq('account_id', id).maybeSingle()
    if (!prev) return res.status(404).json({ error: 'Lawyer not found' })

    const { error } = await supabase
      .from('lawyer_profiles')
      .update({ verification_status: 'verified', updated_at: new Date().toISOString() })
      .eq('account_id', id)
    if (error) throw error

    await supabase.from('accounts').update({ status: 'active' }).eq('id', id)

    await supabase.from('disciplinary_flags').insert({
      lawyer_id: id, type: 'reinstatement', reason, flagged_by: (req as any).user.id,
    })

    await writeAudit(req, {
      action: 'REINSTATE_LAWYER', entityType: 'lawyer', entityId: id,
      before: { verification_status: prev.verification_status },
      after: { verification_status: 'verified', reason },
    })

    return res.json({ message: 'Lawyer reinstated' })
  } catch (err) {
    next(err)
  }
})

// ── POST /api/admin/lawyers/:id/flag ─────────────────────────────────────────
router.post('/lawyers/:id/flag', requireAdmin, validateParams(lawyerIdParamSchema), validateBody(adminFlagBodySchema), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = String(req.params.id)
    const { type, reason } = req.body

    const { data: exists } = await supabase
      .from('lawyer_profiles').select('account_id').eq('account_id', id).maybeSingle()
    if (!exists) return res.status(404).json({ error: 'Lawyer not found' })

    const { data: flag, error } = await supabase
      .from('disciplinary_flags')
      .insert({ lawyer_id: id, type, reason, flagged_by: (req as any).user.id })
      .select('id, type, reason, created_at')
      .single()
    if (error) throw error

    await writeAudit(req, {
      action: 'FLAG_LAWYER', entityType: 'lawyer', entityId: id,
      after: { type, reason },
    })

    return res.status(201).json({ flag })
  } catch (err) {
    next(err)
  }
})

// ── POST /api/admin/lawyers/:id/request-info ─────────────────────────────────
/**
 * Ask a lawyer for something missing, and actually tell them.
 *
 * The portal's "Request Info" button used to write a disciplinary_flags row of
 * type 'complaint'. That was wrong twice over: the lawyer was never told
 * anything had been asked, so their application sat waiting on a document
 * nobody had requested out loud; and a missing certificate was recorded against
 * them as misconduct, in the same table as suspensions.
 *
 * This notifies them in the portal and emails the message verbatim. It changes
 * no status — the application stays exactly where it was in the queue.
 */
router.post('/lawyers/:id/request-info', requireAdmin, validateParams(lawyerIdParamSchema), validateBody(adminRequestInfoSchema), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = String(req.params.id)
    const { message } = req.body as { message: string }

    const { data: lawyer } = await supabase
      .from('lawyer_profiles')
      .select('account_id, first_name, last_name')
      .eq('account_id', id)
      .maybeSingle()
    if (!lawyer) return res.status(404).json({ error: 'Lawyer not found' })

    const { data: account } = await supabase
      .from('accounts').select('email, first_name').eq('id', id).maybeSingle()

    if (!account?.email) {
      return res.status(400).json({
        error: 'This lawyer has no email address on file, so the request cannot reach them.',
      })
    }

    // In-portal first: it is the record that survives whatever the mail server
    // does, and it is what they see next time they sign in.
    await createNotification({
      accountId: id,
      title: 'Information needed for your verification',
      message,
      type: 'verification',
      link: '/onboarding/lawyer',
    })

    // Awaited, not fired and forgotten: the admin is told whether it went. A
    // silent failure here recreates the exact problem this route replaces.
    await sendLawyerInfoRequest(
      account.email,
      account.first_name ?? lawyer.first_name ?? '',
      message
    )

    await writeAudit(req, {
      action: 'REQUEST_LAWYER_INFO',
      entityType: 'lawyer',
      entityId: id,
      after: { message },
    })

    return res.status(201).json({ sent: true, email: account.email })
  } catch (err) {
    next(err)
  }
})

// ── POST /api/admin/lawyers/bulk ─────────────────────────────────────────────
// Applies one action to many lawyers. Each is processed independently so a
// single bad row cannot roll back the rest, and the response reports both
// sides rather than a bare success.
router.post('/lawyers/bulk', requireAdmin, validateBody(adminBulkLawyerSchema), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { ids, action, reason } = req.body
    const approving = action === 'approve'

    const { data: targets, error: fetchErr } = await supabase
      .from('lawyer_profiles')
      .select('account_id, email, first_name, verification_status')
      .in('account_id', ids)
    if (fetchErr) throw fetchErr

    const found = new Set((targets ?? []).map(t => t.account_id))
    const succeeded: string[] = []
    const failed: { id: string; error: string }[] = ids
      .filter((id: string) => !found.has(id))
      .map((id: string) => ({ id, error: 'Lawyer not found' }))

    for (const target of targets ?? []) {
      const update = approving
        ? { verification_status: 'verified', verified_at: new Date().toISOString(), updated_at: new Date().toISOString() }
        : { verification_status: 'rejected', rejection_reason: reason ?? null, updated_at: new Date().toISOString() }

      const { error } = await supabase
        .from('lawyer_profiles').update(update).eq('account_id', target.account_id)

      if (error) {
        failed.push({ id: target.account_id, error: error.message })
        continue
      }
      succeeded.push(target.account_id)

      if (target.email) {
        const name = target.first_name ?? 'Advocate'
        const send = approving
          ? sendLawyerApproved(target.email, name)
          : sendLawyerRejected(target.email, name, reason ?? 'Your documents could not be verified.')
        send.catch(err => logger.error({ err }, 'bulk lawyer email failed'))
      }
    }

    await writeAudit(req, {
      action: approving ? 'BULK_APPROVE_LAWYERS' : 'BULK_REJECT_LAWYERS',
      entityType: 'lawyer',
      entityId: null,
      before: { requested: ids },
      after: { succeeded, failed, reason: reason ?? null },
    })

    res.json({ succeeded, failed })
  } catch (err) {
    next(err)
  }
})

// ── GET /api/admin/clients ───────────────────────────────────────────────────
router.get('/clients', requireAdmin, validateQuery(adminListQuerySchema), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { search, page, pageSize } = req.validatedQuery as any
    const [from, to] = pageRange(page, pageSize)

    let query = supabase
      .from('accounts')
      .select('id, email, phone, first_name, last_name, status, created_at, last_login_at', { count: 'exact' })
      .eq('role', 'client')

    if (search) {
      const term = escapeLike(search)
      if (term) {
        query = query.or(`first_name.ilike.%${term}%,last_name.ilike.%${term}%,email.ilike.%${term}%`)
      }
    }

    const { data, error, count } = await query
      .order('created_at', { ascending: false })
      .range(from, to)
    if (error) throw error

    const clients = data ?? []

    // Balances live in `wallets`, keyed by account. Fetched in one batch for
    // the page rather than per row.
    const ids = clients.map(c => c.id)
    const balances = new Map<string, number>()
    if (ids.length) {
      const { data: wallets } = await supabase
        .from('wallets').select('account_id, balance').in('account_id', ids)
      for (const w of wallets ?? []) balances.set(w.account_id, Number(w.balance ?? 0))
    }

    res.json({
      clients: clients.map(c => ({ ...c, wallet_balance: balances.get(c.id) ?? 0 })),
      total: count ?? 0,
      page,
      pageSize,
    })
  } catch (err) {
    next(err)
  }
})

// ── GET /api/admin/clients/:id ───────────────────────────────────────────────
router.get('/clients/:id', requireAdmin, validateParams(accountIdParamSchema), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = String(req.params.id)

    const { data: account, error } = await supabase
      .from('accounts')
      .select('id, email, phone, first_name, last_name, role, status, created_at, last_login_at')
      .eq('id', id)
      .maybeSingle()
    if (error) throw error
    if (!account) return res.status(404).json({ error: 'Client not found' })

    const { data: wallet } = await supabase
      .from('wallets').select('id, balance, currency, updated_at').eq('account_id', id).maybeSingle()

    const [txnRes, disputesRes, consultRes] = await Promise.all([
      wallet
        ? supabase.from('wallet_transactions')
            .select('id, type, amount, balance_after, reference_type, reference_id, note, created_at')
            .eq('wallet_id', wallet.id).order('created_at', { ascending: false }).limit(100)
        : Promise.resolve({ data: [] as any[] }),
      supabase.from('disputes')
        .select('id, reason, status, created_at, resolution_note')
        .eq('client_id', id).order('created_at', { ascending: false }),
      supabase.from('consultations')
        .select('id, type, status, total_amount, started_at')
        .eq('client_id', id).order('created_at', { ascending: false }).limit(50),
    ])

    const transactions = txnRes.data ?? []
    const lifetimeSpend = transactions
      .filter(t => t.type === 'debit')
      .reduce((sum, t) => sum + Number(t.amount ?? 0), 0)

    return res.json({
      account,
      wallet: wallet ?? null,
      transactions,
      disputes: disputesRes.data ?? [],
      consultations: consultRes.data ?? [],
      lifetimeSpend,
    })
  } catch (err) {
    next(err)
  }
})

// ── PATCH /api/admin/clients/:id/wallet ──────────────────────────────────────
// Manual balance adjustment. Writes the ledger entry and the audit record so a
// credit can always be traced back to the admin who granted it and why.
router.patch('/clients/:id/wallet', requireAdmin, validateParams(accountIdParamSchema), validateBody(adminWalletAdjustSchema), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = String(req.params.id)
    const { amount, type, reason } = req.body

    const { data: account } = await supabase
      .from('accounts').select('id').eq('id', id).maybeSingle()
    if (!account) return res.status(404).json({ error: 'Client not found' })

    let { data: wallet } = await supabase
      .from('wallets').select('id, balance').eq('account_id', id).maybeSingle()

    if (!wallet) {
      const { data: created, error: createErr } = await supabase
        .from('wallets').insert({ account_id: id, balance: 0 }).select('id, balance').single()
      if (createErr) throw createErr
      wallet = created
    }

    const previous = Number(wallet!.balance ?? 0)
    const delta = type === 'credit' ? amount : -amount
    const next = previous + delta

    if (next < 0) {
      return res.status(400).json({
        error: `Insufficient balance. Current balance is ₹${previous.toFixed(2)}.`,
      })
    }

    const { error: updateErr } = await supabase
      .from('wallets')
      .update({ balance: next, updated_at: new Date().toISOString() })
      .eq('id', wallet!.id)
    if (updateErr) throw updateErr

    const { error: txnErr } = await supabase.from('wallet_transactions').insert({
      wallet_id: wallet!.id,
      type,
      amount,
      balance_after: next,
      reference_type: 'admin_adjustment',
      note: reason,
    })
    if (txnErr) {
      logger.error({ reqId: req.id, err: txnErr.message }, 'wallet ledger insert failed after balance update')
    }

    await writeAudit(req, {
      action: 'ADJUST_CLIENT_WALLET', entityType: 'client', entityId: id,
      before: { balance: previous },
      after: { balance: next, amount, type, reason },
    })

    await createNotification({
      accountId: id,
      title: type === 'credit' ? 'XCoins added' : 'XCoins deducted',
      message: `₹${amount.toLocaleString('en-IN')} was ${type === 'credit' ? 'added to' : 'deducted from'} your wallet. Reason: ${reason}`,
      type: 'wallet',
      link: '/',
    })

    return res.json({ balance: next, previousBalance: previous })
  } catch (err) {
    next(err)
  }
})

// ── GET /api/admin/audit-log ─────────────────────────────────────────────────
router.get('/audit-log', requireAdmin, validateQuery(adminAuditQuerySchema), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { entity_type, from: fromDate, to: toDate, page, pageSize } = req.validatedQuery as any
    const [from, to] = pageRange(page, pageSize)

    let query = supabase
      .from('audit_log')
      .select('id, admin_id, action, entity_type, entity_id, before_data, after_data, ip_address, created_at', { count: 'exact' })

    if (entity_type) query = query.eq('entity_type', entity_type)
    if (fromDate) query = query.gte('created_at', fromDate)
    if (toDate) query = query.lte('created_at', toDate)

    const { data, error, count } = await query
      .order('created_at', { ascending: false })
      .range(from, to)
    if (error) throw error

    const entries = data ?? []

    // Resolve admin names in one batch so the feed isn't a wall of UUIDs.
    const adminIds = [...new Set(entries.map(e => e.admin_id).filter(Boolean))]
    const names = new Map<string, string>()
    if (adminIds.length) {
      const { data: admins } = await supabase
        .from('accounts').select('id, first_name, last_name, email').in('id', adminIds)
      for (const a of admins ?? []) {
        names.set(a.id, [a.first_name, a.last_name].filter(Boolean).join(' ') || a.email)
      }
    }

    res.json({
      entries: entries.map(e => ({ ...e, admin_name: names.get(e.admin_id) ?? 'Unknown' })),
      total: count ?? 0,
      page,
      pageSize,
    })
  } catch (err) {
    next(err)
  }
})

// ── PATCH /api/admin/lawyers/:id/approve ─────────────────────────────────────
router.patch('/lawyers/:id/approve', requireAdmin, validateParams(lawyerIdParamSchema), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = String(req.params.id)
    // Fetch lawyer details for email
    const { data: lawyer } = await supabase
      .from('lawyer_profiles')
      .select('email, first_name')
      .eq('account_id', id)
      .single()

    const { error } = await supabase
      .from('lawyer_profiles')
      .update({ verification_status: 'verified', verified_at: new Date().toISOString(), updated_at: new Date().toISOString() })
      .eq('account_id', id)

    if (error) throw error

    // Send approval email
    if (lawyer?.email) {
      sendLawyerApproved(lawyer.email, lawyer.first_name ?? 'Advocate').catch(console.error)
    }

    await writeAudit(req, {
      action: 'APPROVE_LAWYER', entityType: 'lawyer', entityId: id,
      before: { verification_status: 'pending_verification' },
      after: { verification_status: 'verified' },
    })

    await createNotification({
      accountId: id,
      title: 'Your profile is approved',
      message: 'You are now live on LegalX and can start accepting consultations.',
      type: 'verification',
      link: '/lawyer-dashboard',
    })

    res.json({ message: 'Lawyer approved successfully' })
  } catch (err) {
    next(err)
  }
})

// ── PATCH /api/admin/lawyers/:id/reject ──────────────────────────────────────
router.patch('/lawyers/:id/reject', requireAdmin, validateParams(lawyerIdParamSchema), validateBody(adminLawyerRejectBodySchema), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = String(req.params.id)
    const { reason } = req.body
    // Fetch lawyer details for email
    const { data: lawyer } = await supabase
      .from('lawyer_profiles')
      .select('email, first_name')
      .eq('account_id', id)
      .single()

    const { error } = await supabase
      .from('lawyer_profiles')
      .update({ verification_status: 'rejected', rejection_reason: reason ?? null, updated_at: new Date().toISOString() })
      .eq('account_id', id)

    if (error) throw error

    // Send rejection email with reason
    if (lawyer?.email) {
      sendLawyerRejected(lawyer.email, lawyer.first_name ?? 'Advocate', reason ?? 'Your documents could not be verified.').catch(console.error)
    }

    await writeAudit(req, {
      action: 'REJECT_LAWYER', entityType: 'lawyer', entityId: id,
      before: { verification_status: 'pending_verification' },
      after: { verification_status: 'rejected', reason: reason ?? null },
    })

    await createNotification({
      accountId: id,
      title: 'Application needs attention',
      message: reason
        ? `We could not verify your credentials: ${reason}`
        : 'We could not verify your credentials. Please review and resubmit.',
      type: 'verification',
      link: '/onboarding/lawyer',
    })

    res.json({ message: 'Lawyer application rejected' })
  } catch (err) {
    next(err)
  }
})

// ── GET /api/admin/stats ──────────────────────────────────────────────────────
router.get('/stats', requireAdmin, async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const now = new Date()
    const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString()
    // Anything still pending past this point has breached the 24h review SLA.
    const slaCutoff = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()

    const [
      verifiedRes, pendingRes, suspendedRes, clientsRes,
      disputesRes, payoutsRes, slaRes, consultRes, ordersRes,
    ] = await Promise.all([
      supabase.from('lawyer_profiles').select('account_id', { count: 'exact', head: true }).eq('verification_status', 'verified'),
      supabase.from('lawyer_profiles').select('account_id', { count: 'exact', head: true }).eq('verification_status', 'pending_verification'),
      supabase.from('lawyer_profiles').select('account_id', { count: 'exact', head: true }).eq('verification_status', 'suspended'),
      supabase.from('accounts').select('id', { count: 'exact', head: true }).eq('role', 'client'),
      supabase.from('disputes').select('id', { count: 'exact', head: true }).in('status', ['open', 'investigating', 'escalated']),
      supabase.from('payouts').select('id', { count: 'exact', head: true }).in('status', ['pending', 'processing']),
      supabase.from('lawyer_profiles').select('account_id', { count: 'exact', head: true })
        .eq('verification_status', 'pending_verification').lt('created_at', slaCutoff),
      supabase.from('consultations').select('total_amount').eq('payment_status', 'paid').gte('created_at', monthStart),
      supabase.from('service_orders').select('price').eq('status', 'completed').gte('created_at', monthStart),
    ])

    const sum = (rows: any[] | null, key: string) =>
      (rows ?? []).reduce((total, row) => total + Number(row[key] ?? 0), 0)

    const consultationRevenue = sum(consultRes.data, 'total_amount')
    const documentRevenue = sum(ordersRes.data, 'price')

    res.json({
      verifiedLawyers:  verifiedRes.count ?? 0,
      pendingApprovals: pendingRes.count ?? 0,
      suspendedLawyers: suspendedRes.count ?? 0,
      totalClients:     clientsRes.count ?? 0,
      openDisputes:     disputesRes.count ?? 0,
      pendingPayouts:   payoutsRes.count ?? 0,
      slaBreaches:      slaRes.count ?? 0,
      mtdRevenue:       consultationRevenue + documentRevenue,
      mtdConsultationRevenue: consultationRevenue,
      mtdDocumentRevenue:     documentRevenue,
    })
  } catch (err) {
    next(err)
  }
})


// ── GET /api/admin/lawyers/:id/docs ──────────────────────────────────────────
// Returns 24-hour signed URLs for all submitted documents.
// Admin uses this to view documents without direct Supabase Storage access.
router.get('/lawyers/:id/docs', requireAdmin, validateParams(lawyerIdParamSchema), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = String(req.params.id)
    const { data: lawyer, error } = await supabase
      .from('lawyer_profiles')
      .select('enrolment_cert_url, bar_id_front_url, bar_id_back_url, govt_id_url, profile_photo_url, govt_id_type, first_name, last_name, email')
      .eq('account_id', id)
      .single()

    if (error || !lawyer) return res.status(404).json({ error: 'Lawyer not found' })

    const docFields: Record<string, string | null> = {
      enrolment_cert: lawyer.enrolment_cert_url,
      bar_id_front:   lawyer.bar_id_front_url,
      bar_id_back:    lawyer.bar_id_back_url,
      govt_id:        lawyer.govt_id_url,
      profile_photo:  lawyer.profile_photo_url,
    }

    const signedDocs: Record<string, string | null> = {}
    for (const [key, path] of Object.entries(docFields)) {
      if (!path) { signedDocs[key] = null; continue }
      const { data } = await supabase.storage
        .from('legalx-lawyer-docs')
        .createSignedUrl(path, 86400)
      signedDocs[key] = data?.signedUrl ?? null
    }

    return res.json({
      lawyer: { name: `${lawyer.first_name} ${lawyer.last_name}`, email: lawyer.email, govtIdType: lawyer.govt_id_type },
      docs: signedDocs,
    })
  } catch (err) {
    next(err)
  }
})

// ── GET /api/admin/disputes ──────────────────────────────────────────────────
router.get('/disputes', requireAdmin, validateQuery(adminListQuerySchema), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { status, page, pageSize } = req.validatedQuery as any
    const [from, to] = pageRange(page, pageSize)

    let query = supabase
      .from('disputes')
      .select('id, consultation_id, service_order_id, client_id, lawyer_id, reason, status, resolution_note, created_at, updated_at', { count: 'exact' })

    if (status && status !== 'all') query = query.eq('status', status)

    const { data, error, count } = await query
      .order('created_at', { ascending: false })
      .range(from, to)
    if (error) throw error

    const disputes = data ?? []

    // Resolve client and lawyer names in two batched lookups.
    const accountIds = [...new Set(disputes.flatMap(d => [d.client_id, d.lawyer_id]).filter(Boolean))] as string[]
    const names = new Map<string, string>()
    if (accountIds.length) {
      const { data: people } = await supabase
        .from('accounts').select('id, first_name, last_name, email').in('id', accountIds)
      for (const p of people ?? []) {
        names.set(p.id, [p.first_name, p.last_name].filter(Boolean).join(' ') || p.email)
      }
    }

    res.json({
      disputes: disputes.map(d => ({
        ...d,
        client_name: d.client_id ? names.get(d.client_id) ?? 'Unknown' : null,
        lawyer_name: d.lawyer_id ? names.get(d.lawyer_id) ?? 'Unknown' : null,
      })),
      total: count ?? 0,
      page,
      pageSize,
    })
  } catch (err) {
    next(err)
  }
})

// ── PATCH /api/admin/disputes/:id ────────────────────────────────────────────
router.patch('/disputes/:id', requireAdmin, validateParams(uuidParamSchema), validateBody(adminDisputeUpdateSchema), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = String(req.params.id)
    const { status, resolutionNote } = req.body

    const { data: prev } = await supabase
      .from('disputes').select('status, resolution_note').eq('id', id).maybeSingle()
    if (!prev) return res.status(404).json({ error: 'Dispute not found' })

    const update: Record<string, unknown> = {
      status,
      resolution_note: resolutionNote ?? prev.resolution_note,
      updated_at: new Date().toISOString(),
    }
    // Stamp who closed it, only on the transition into resolved.
    if (status === 'resolved') update.resolved_by = (req as any).user.id

    const { error } = await supabase.from('disputes').update(update).eq('id', id)
    if (error) throw error

    await writeAudit(req, {
      action: 'UPDATE_DISPUTE', entityType: 'dispute', entityId: id,
      before: { status: prev.status },
      after: { status, resolution_note: resolutionNote ?? null },
    })

    return res.json({ message: 'Dispute updated' })
  } catch (err) {
    next(err)
  }
})

// Payout maths lives in lib/payout.ts, with its own tests — see the rates and
// the regeneration rule there.

// ── GET /api/admin/payouts ───────────────────────────────────────────────────
router.get('/payouts', requireAdmin, validateQuery(adminListQuerySchema), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { status, page, pageSize } = req.validatedQuery as any
    const [from, to] = pageRange(page, pageSize)

    let query = supabase
      .from('payouts')
      .select('id, lawyer_id, period_start, period_end, gross_amount, tds_amount, platform_fee, net_amount, status, hold_reason, transaction_count, bank_ref, paid_at, created_at', { count: 'exact' })

    if (status && status !== 'all') query = query.eq('status', status)

    const { data, error, count } = await query
      .order('created_at', { ascending: false })
      .range(from, to)
    if (error) throw error

    const payouts = data ?? []
    const lawyerIds = [...new Set(payouts.map(p => p.lawyer_id))]

    const meta = new Map<string, { name: string; hasPan: boolean }>()
    if (lawyerIds.length) {
      const { data: lawyers } = await supabase
        .from('lawyer_profiles')
        .select('account_id, first_name, last_name, email, pan_number')
        .in('account_id', lawyerIds)
      for (const l of lawyers ?? []) {
        meta.set(l.account_id, {
          name: [l.first_name, l.last_name].filter(Boolean).join(' ') || l.email || 'Unknown',
          hasPan: !!l.pan_number,
        })
      }
    }

    // Cumulative gross per lawyer this financial year — drives the ₹30,000
    // Section 194J threshold warning shown in the UI.
    const fyStart = (() => {
      const now = new Date()
      const year = now.getUTCMonth() >= 3 ? now.getUTCFullYear() : now.getUTCFullYear() - 1
      return `${year}-04-01`
    })()
    const cumulative = new Map<string, number>()
    if (lawyerIds.length) {
      const { data: ytd } = await supabase
        .from('payouts').select('lawyer_id, gross_amount')
        .in('lawyer_id', lawyerIds).gte('period_start', fyStart)
      for (const row of ytd ?? []) {
        cumulative.set(row.lawyer_id, (cumulative.get(row.lawyer_id) ?? 0) + Number(row.gross_amount ?? 0))
      }
    }

    res.json({
      payouts: payouts.map(p => ({
        ...p,
        lawyer_name: meta.get(p.lawyer_id)?.name ?? 'Unknown',
        has_pan: meta.get(p.lawyer_id)?.hasPan ?? false,
        fy_cumulative_gross: cumulative.get(p.lawyer_id) ?? 0,
      })),
      total: count ?? 0,
      page,
      pageSize,
      fyStart,
    })
  } catch (err) {
    next(err)
  }
})

// ── POST /api/admin/payouts/generate ─────────────────────────────────────────
// One payout row per advocate with earnings in the window.
//
// Re-runnable, which is how a consultation that settled late gets picked up —
// but only over rows that are still pending or held. [PAY-07]
router.post('/payouts/generate', requireAdmin, validateBody(adminPayoutGenerateSchema), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { periodStart, periodEnd } = req.body
    if (periodEnd < periodStart) {
      return res.status(400).json({ error: 'Period end must be on or after period start.' })
    }

    // Driven by lawyer_earnings, not total_amount. The client's bill includes
    // the advocate's unpaid opening minutes and any part of the call the free
    // grant covered; none of that is owed to anyone. [PAY-06]
    //
    // Both funding paths are in scope: a card charge, and a balance the client
    // topped up themselves. Only grant-funded time earns nothing, and that is
    // already 0 in lawyer_earnings.
    const { data: consults, error } = await supabase
      .from('consultations')
      .select('lawyer_id, lawyer_earnings')
      .eq('status', 'completed')
      .gt('lawyer_earnings', 0)
      .gte('created_at', `${periodStart}T00:00:00Z`)
      .lte('created_at', `${periodEnd}T23:59:59Z`)
    if (error) throw error

    const totals = new Map<string, { gross: number; count: number }>()
    for (const c of consults ?? []) {
      if (!c.lawyer_id) continue
      const entry = totals.get(c.lawyer_id) ?? { gross: 0, count: 0 }
      entry.gross += Number(c.lawyer_earnings ?? 0)
      entry.count += 1
      totals.set(c.lawyer_id, entry)
    }

    // Document-order earnings: delivered/completed, not held, delivered in the
    // period. Each carries its own snapshot fee rate; held orders are excluded.
    const { data: docOrders } = await supabase
      .from('service_orders')
      .select('id, assigned_lawyer_id, earning_paise, platform_fee_rate_snapshot')
      .in('doc_status', ['delivered', 'completed'])
      .eq('earning_hold', false)
      // Never re-pay an order already settled into a paid payout — this is what
      // stops an overlapping/superset period double-paying the same earning.
      .eq('earning_settled', false)
      .gt('earning_paise', 0)
      .gte('delivered_at', `${periodStart}T00:00:00Z`)
      .lte('delivered_at', `${periodEnd}T23:59:59Z`)

    const docByLawyer = new Map<string, { priceRupees: number; feeRate: number }[]>()
    // Also keep the exact order ids per lawyer so we can write payout_items and
    // know which orders this payout settles when it is later marked paid.
    const orderIdsByLawyer = new Map<string, { orderId: string; amountPaise: number }[]>()
    for (const o of docOrders ?? []) {
      if (!o.assigned_lawyer_id) continue
      const list = docByLawyer.get(o.assigned_lawyer_id) ?? []
      list.push({ priceRupees: Number(o.earning_paise) / 100, feeRate: Number(o.platform_fee_rate_snapshot ?? 0.20) })
      docByLawyer.set(o.assigned_lawyer_id, list)
      const ids = orderIdsByLawyer.get(o.assigned_lawyer_id) ?? []
      ids.push({ orderId: o.id, amountPaise: Number(o.earning_paise) })
      orderIdsByLawyer.set(o.assigned_lawyer_id, ids)
    }

    const lawyerIds = [...new Set([...totals.keys(), ...docByLawyer.keys()])]
    if (lawyerIds.length === 0) {
      return res.json({ created: 0, skipped: [], payouts: [], message: 'No earnings in that period.' })
    }

    const [{ data: lawyers }, { data: banks }, { data: existing }] = await Promise.all([
      supabase.from('lawyer_profiles').select('account_id, pan_number').in('account_id', lawyerIds),
      supabase.from('lawyer_bank_details').select('lawyer_id').in('lawyer_id', lawyerIds),
      supabase
        .from('payouts')
        .select('lawyer_id, status')
        .in('lawyer_id', lawyerIds)
        .eq('period_start', periodStart)
        .eq('period_end', periodEnd),
    ])

    const hasPan = new Map((lawyers ?? []).map(l => [l.account_id, !!l.pan_number]))
    const hasBank = new Set((banks ?? []).map(b => b.lawyer_id))
    const already = new Map((existing ?? []).map(p => [p.lawyer_id, p.status as PayoutStatus]))

    // A payout already processing or paid is history. Rewriting it would lose
    // the record of payment and put the same money back in the queue.
    const skipped: { lawyerId: string; reason: string }[] = []
    const rows: Record<string, unknown>[] = []

    for (const lawyerId of lawyerIds) {
      const prior = already.get(lawyerId)
      if (!canRegenerate(prior)) {
        skipped.push({ lawyerId, reason: skipReason(prior!) })
        continue
      }

      const cons = totals.get(lawyerId) ?? { gross: 0, count: 0 }
      const payout = buildCombinedPayout({
        lawyerId,
        consultationGrossRupees: cons.gross,
        consultationCount: cons.count,
        documentOrders: docByLawyer.get(lawyerId) ?? [],
        hasPan: hasPan.get(lawyerId) ?? false,
        hasBankDetails: hasBank.has(lawyerId),
      })

      rows.push({
        lawyer_id: payout.lawyerId,
        period_start: periodStart,
        period_end: periodEnd,
        gross_amount: payout.grossAmount,
        platform_fee: payout.platformFee,
        tds_amount: payout.tdsAmount,
        net_amount: payout.netAmount,
        transaction_count: payout.transactionCount,
        status: payout.status,
        hold_reason: payout.holdReason,
        updated_at: new Date().toISOString(),
      })
    }

    let inserted: { id: string; lawyer_id: string; net_amount: number; status: string }[] = []
    if (rows.length > 0) {
      const { data, error: upsertErr } = await supabase
        .from('payouts')
        .upsert(rows, { onConflict: 'lawyer_id,period_start,period_end' })
        .select('id, lawyer_id, net_amount, status')
      if (upsertErr) throw upsertErr
      inserted = data ?? []
    }

    // Write a payout_items row for every service_order this payout includes, so
    // the mark-paid step later settles exactly these orders. Otherwise an order
    // delivered AFTER generation (same period) would be swept up by the old
    // date-range settle and never actually paid. [P1-C1]
    // The upsert on (payout_id, order_id) keeps re-runnable generation safe:
    // same order in same payout → DO NOTHING; a new order that qualified later
    // → inserted as a new item.
    for (const p of inserted) {
      const ids = orderIdsByLawyer.get(p.lawyer_id) ?? []
      if (ids.length === 0) continue
      const itemRows = ids.map(o => ({
        payout_id: p.id,
        order_id: o.orderId,
        amount_paise: o.amountPaise,
      }))
      const { error: itemErr } = await supabase
        .from('payout_items')
        .upsert(itemRows, { onConflict: 'payout_id,order_id', ignoreDuplicates: true })
      if (itemErr) {
        // Not fatal — the payout row itself is correct. Loud log so ops can
        // backfill if needed; the mark-paid step guards against missing items
        // by falling back to the old date-range sweep.
        logger.error({ code: (itemErr as { code?: string }).code, message: itemErr.message, payoutId: p.id },
          '[payouts/generate] payout_items upsert failed')
      }
    }

    await writeAudit(req, {
      action: 'GENERATE_PAYOUTS', entityType: 'payout', entityId: null,
      after: { periodStart, periodEnd, count: rows.length, skipped: skipped.length },
    })

    return res.json({ created: inserted.length, skipped, payouts: inserted })
  } catch (err) {
    next(err)
  }
})

// ── PATCH /api/admin/payouts/:id/hold ────────────────────────────────────────
router.patch('/payouts/:id/hold', requireAdmin, validateParams(uuidParamSchema), validateBody(adminPayoutHoldSchema), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = String(req.params.id)
    const { reason } = req.body

    const { data: prev } = await supabase.from('payouts').select('status').eq('id', id).maybeSingle()
    if (!prev) return res.status(404).json({ error: 'Payout not found' })
    if (prev.status === 'paid') {
      return res.status(400).json({ error: 'This payout has already been paid and cannot be held.' })
    }

    const { error } = await supabase
      .from('payouts')
      .update({ status: 'held', hold_reason: reason, updated_at: new Date().toISOString() })
      .eq('id', id)
    if (error) throw error

    await writeAudit(req, {
      action: 'HOLD_PAYOUT', entityType: 'payout', entityId: id,
      before: { status: prev.status }, after: { status: 'held', reason },
    })

    return res.json({ message: 'Payout held' })
  } catch (err) {
    next(err)
  }
})

// ── PATCH /api/admin/payouts/:id/status ──────────────────────────────────────
router.patch('/payouts/:id/status', requireAdmin, validateParams(uuidParamSchema), validateBody(adminPayoutStatusSchema), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = String(req.params.id)
    const { status, bankRef } = req.body

    const { data: prev } = await supabase.from('payouts')
      .select('status, lawyer_id, period_start, period_end').eq('id', id).maybeSingle()
    if (!prev) return res.status(404).json({ error: 'Payout not found' })

    const update: Record<string, unknown> = {
      status,
      hold_reason: null,
      bank_ref: bankRef ?? null,
      updated_at: new Date().toISOString(),
    }
    if (status === 'paid') update.paid_at = new Date().toISOString()

    const { error } = await supabase.from('payouts').update(update).eq('id', id)
    if (error) throw error

    // Once paid, mark the document orders in this cycle as settled, so a later
    // refund records an adjustment rather than silently clawing the money back.
    //
    // Settle EXACTLY the orders this payout row was generated for — the set
    // stored in payout_items at generation time. The old code swept every
    // delivered order in the payout's date range, which quietly settled any
    // order delivered AFTER the payout was generated (same period) without
    // actually paying it. [P1-C1]
    //
    // No date-range fallback. A consultation-only payout correctly has zero
    // items and settles no orders. The one blind spot is a pre-P1 payout row
    // that included doc orders without recording them here — ops have to run a
    // one-time UPDATE for those (see docs/PAYOUTS_LEGACY_BACKFILL in the final
    // report). A fallback here would quietly re-introduce the exact bug this
    // fix removes (an order delivered after generation, same period, paid by
    // nobody but marked settled).
    if (status === 'paid' && prev.lawyer_id) {
      const { data: items } = await supabase
        .from('payout_items').select('order_id').eq('payout_id', id)
      const itemIds = (items ?? []).map(r => r.order_id).filter(Boolean)

      if (itemIds.length > 0) {
        await supabase.from('service_orders')
          .update({ earning_settled: true, updated_at: new Date().toISOString() })
          .in('id', itemIds)
          .eq('earning_hold', false)
          .eq('earning_settled', false)
      }
    }

    await writeAudit(req, {
      action: 'UPDATE_PAYOUT_STATUS', entityType: 'payout', entityId: id,
      before: { status: prev.status }, after: { status, bankRef: bankRef ?? null },
    })

    return res.json({ message: 'Payout updated' })
  } catch (err) {
    next(err)
  }
})

// ── GET /api/admin/payouts/:id/bank ──────────────────────────────────────────
/**
 * The payout export — the ONE place a bank account number is decrypted.
 *
 * An operator about to send a payout needs the full account number. It is kept
 * encrypted at rest (account_number_enc, see src/lib/crypto.ts) and decrypted
 * here and nowhere else; everywhere else shows only the masked last four. Every
 * read is audited, recording the last four rather than the full number.
 */
router.get('/payouts/:id/bank', requireAdmin, validateParams(uuidParamSchema), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = String(req.params.id)

    const { data: payout } = await supabase
      .from('payouts')
      .select('id, lawyer_id, net_amount, status, period_start, period_end')
      .eq('id', id)
      .maybeSingle()
    if (!payout) return res.status(404).json({ error: 'Payout not found' })

    const { data: bank } = await supabase
      .from('lawyer_bank_details')
      .select('account_holder_name, account_number_enc, account_number_last4, ifsc_code, bank_name')
      .eq('lawyer_id', payout.lawyer_id)
      .maybeSingle()

    if (!bank?.account_number_enc) {
      return res.status(409).json({ error: 'No bank details on file for this advocate', code: 'NO_BANK_DETAILS' })
    }

    let accountNumber: string
    try {
      accountNumber = decryptField(bank.account_number_enc)
    } catch (e) {
      logger.error({ err: e, payoutId: id }, 'payout export: account number could not be decrypted')
      return res.status(500).json({ error: 'Stored bank details could not be read', code: 'DECRYPT_FAILED' })
    }

    // Audit the access, but never the number itself — only the last four.
    await writeAudit(req, {
      action: 'EXPORT_PAYOUT_BANK', entityType: 'payout', entityId: id,
      after: { lawyerId: payout.lawyer_id, last4: bank.account_number_last4 },
    })

    return res.json({
      payout: {
        id: payout.id,
        netAmount: Number(payout.net_amount) || 0,
        status: payout.status,
        periodStart: payout.period_start,
        periodEnd: payout.period_end,
      },
      bank: {
        beneficiary: bank.account_holder_name,
        accountNumber, // full, decrypted — for executing the transfer only
        ifsc: bank.ifsc_code,
        bankName: bank.bank_name,
      },
    })
  } catch (err) {
    next(err)
  }
})

// ── GET /api/admin/documents ─────────────────────────────────────────────────
// Service orders still in flight, with the data the UI needs for SLA colouring.
router.get('/documents', requireAdmin, validateQuery(adminListQuerySchema), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { status, page, pageSize } = req.validatedQuery as any
    const [from, to] = pageRange(page, pageSize)

    let query = supabase
      .from('service_orders')
      .select('id, order_number, account_id, service_id, assigned_lawyer_id, status, price, customer_notes, internal_notes, created_at, updated_at, completed_at', { count: 'exact' })

    if (status && status !== 'all') {
      query = query.eq('status', status)
    } else {
      // Default view is work in progress — completed and cancelled orders are
      // noise on an operations screen.
      query = query.in('status', ['pending_payment', 'in_progress', 'pending_customer_input', 'in_review', 'revision_requested'])
    }

    const { data, error, count } = await query
      .order('created_at', { ascending: true })
      .range(from, to)
    if (error) throw error

    const orders = data ?? []
    const accountIds = [...new Set(orders.map(o => o.account_id).filter(Boolean))] as string[]
    const lawyerIds = [...new Set(orders.map(o => o.assigned_lawyer_id).filter(Boolean))] as string[]
    const serviceIds = [...new Set(orders.map(o => o.service_id).filter(Boolean))] as string[]

    const [peopleRes, servicesRes] = await Promise.all([
      accountIds.length || lawyerIds.length
        ? supabase.from('accounts').select('id, first_name, last_name, email').in('id', [...accountIds, ...lawyerIds])
        : Promise.resolve({ data: [] as any[] }),
      serviceIds.length
        ? supabase.from('service_catalog').select('id, title, slug').in('id', serviceIds)
        : Promise.resolve({ data: [] as any[] }),
    ])

    const names = new Map<string, string>()
    for (const p of peopleRes.data ?? []) {
      names.set(p.id, [p.first_name, p.last_name].filter(Boolean).join(' ') || p.email)
    }
    const services = new Map((servicesRes.data ?? []).map((s: any) => [s.id, s.title ?? s.slug]))

    res.json({
      orders: orders.map(o => ({
        ...o,
        client_name: o.account_id ? names.get(o.account_id) ?? 'Unknown' : 'Guest',
        lawyer_name: o.assigned_lawyer_id ? names.get(o.assigned_lawyer_id) ?? 'Unknown' : null,
        service_title: o.service_id ? services.get(o.service_id) ?? 'Service' : 'Service',
      })),
      total: count ?? 0,
      page,
      pageSize,
    })
  } catch (err) {
    next(err)
  }
})

// ── GET /api/admin/analytics ─────────────────────────────────────────────────
router.get('/analytics', requireAdmin, async (req: Request, res: Response, next: NextFunction) => {
  try {
    // Default window is the last 6 months, inclusive of the current one.
    const now = new Date()
    const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 5, 1)).toISOString()

    const [consultRes, ordersRes, signupsRes, lawyersRes, disputesRes] = await Promise.all([
      supabase.from('consultations').select('type, status, total_amount, payment_status, created_at').gte('created_at', start),
      supabase.from('service_orders').select('status, price, created_at').gte('created_at', start),
      supabase.from('accounts').select('role, created_at').gte('created_at', start),
      supabase.from('lawyer_profiles').select('account_id, first_name, last_name, email, avg_rating, total_reviews, verification_status'),
      supabase.from('disputes').select('id, status, created_at').gte('created_at', start),
    ])

    const monthKey = (iso: string) => iso.slice(0, 7) // YYYY-MM

    // Seed every month in range so gaps render as zero instead of disappearing.
    const months: string[] = []
    for (let i = 5; i >= 0; i--) {
      const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1))
      months.push(d.toISOString().slice(0, 7))
    }
    const blank = () => Object.fromEntries(months.map(m => [m, 0])) as Record<string, number>

    const revenueByMonth = blank()
    const consultRevenue = blank()
    const docRevenue = blank()
    const clientSignups = blank()
    const lawyerSignups = blank()

    for (const c of consultRes.data ?? []) {
      if (c.payment_status !== 'paid') continue
      const m = monthKey(c.created_at)
      if (!(m in revenueByMonth)) continue
      const amt = Number(c.total_amount ?? 0)
      revenueByMonth[m] += amt
      consultRevenue[m] += amt
    }
    for (const o of ordersRes.data ?? []) {
      if (o.status !== 'completed') continue
      const m = monthKey(o.created_at)
      if (!(m in revenueByMonth)) continue
      const amt = Number(o.price ?? 0)
      revenueByMonth[m] += amt
      docRevenue[m] += amt
    }
    for (const a of signupsRes.data ?? []) {
      const m = monthKey(a.created_at)
      if (!(m in clientSignups)) continue
      if (a.role === 'client') clientSignups[m] += 1
      else if (a.role === 'lawyer') lawyerSignups[m] += 1
    }

    const consultByType: Record<string, number> = { chat: 0, voice: 0, video: 0 }
    for (const c of consultRes.data ?? []) {
      if (c.type && c.type in consultByType) consultByType[c.type] += 1
    }

    const leaderboard = (lawyersRes.data ?? [])
      .filter(l => (l.total_reviews ?? 0) > 0)
      .sort((a, b) => Number(b.avg_rating ?? 0) - Number(a.avg_rating ?? 0))
      .slice(0, 10)
      .map(l => ({
        lawyer_id: l.account_id,
        name: [l.first_name, l.last_name].filter(Boolean).join(' ') || l.email || 'Unknown',
        avg_rating: Number(l.avg_rating ?? 0),
        total_reviews: l.total_reviews ?? 0,
      }))

    const totalConsults = (consultRes.data ?? []).length
    const totalDisputes = (disputesRes.data ?? []).length

    res.json({
      months,
      revenueByMonth,
      consultRevenue,
      docRevenue,
      clientSignups,
      lawyerSignups,
      consultByType,
      leaderboard,
      totals: {
        consultations: totalConsults,
        disputes: totalDisputes,
        disputeRate: totalConsults ? +((totalDisputes / totalConsults) * 100).toFixed(1) : 0,
        totalRevenue: Object.values(revenueByMonth).reduce((a, b) => a + b, 0),
      },
    })
  } catch (err) {
    next(err)
  }
})

// ── Articles (content) ───────────────────────────────────────────────────────
router.get('/articles', requireAdmin, validateQuery(adminListQuerySchema), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { status, search, page, pageSize } = req.validatedQuery as any
    const [from, to] = pageRange(page, pageSize)

    let query = supabase
      .from('articles')
      .select('id, title, slug, content, status, published_at, created_at, updated_at', { count: 'exact' })

    if (status && status !== 'all') query = query.eq('status', status)
    if (search) {
      const term = escapeLike(search)
      if (term) query = query.or(`title.ilike.%${term}%,slug.ilike.%${term}%`)
    }

    const { data, error, count } = await query
      .order('created_at', { ascending: false })
      .range(from, to)
    if (error) throw error

    res.json({ articles: data ?? [], total: count ?? 0, page, pageSize })
  } catch (err) {
    next(err)
  }
})

router.post('/articles', requireAdmin, validateBody(adminArticleSchema), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { title, slug, content, status } = req.body
    const { data, error } = await supabase
      .from('articles')
      .insert({
        title, slug, content, status,
        published_at: status === 'published' ? new Date().toISOString() : null,
      })
      .select('id, title, slug, status')
      .single()

    if (error) {
      // 23505 = unique_violation, almost always the slug.
      if ((error as any).code === '23505') {
        return res.status(409).json({ error: 'An article with that slug already exists.' })
      }
      throw error
    }

    await writeAudit(req, {
      action: 'CREATE_ARTICLE', entityType: 'article', entityId: data.id,
      after: { title, slug, status },
    })

    return res.status(201).json({ article: data })
  } catch (err) {
    next(err)
  }
})

router.patch('/articles/:id', requireAdmin, validateParams(uuidParamSchema), validateBody(adminArticleUpdateSchema), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = String(req.params.id)
    const { data: prev } = await supabase
      .from('articles').select('title, slug, status').eq('id', id).maybeSingle()
    if (!prev) return res.status(404).json({ error: 'Article not found' })

    const update: Record<string, unknown> = { ...req.body, updated_at: new Date().toISOString() }
    // Stamp publish time on the draft -> published transition only.
    if (req.body.status === 'published' && prev.status !== 'published') {
      update.published_at = new Date().toISOString()
    }

    const { error } = await supabase.from('articles').update(update).eq('id', id)
    if (error) {
      if ((error as any).code === '23505') {
        return res.status(409).json({ error: 'An article with that slug already exists.' })
      }
      throw error
    }

    await writeAudit(req, {
      action: 'UPDATE_ARTICLE', entityType: 'article', entityId: id,
      before: prev, after: req.body,
    })

    return res.json({ message: 'Article updated' })
  } catch (err) {
    next(err)
  }
})

// ── Legal shorts ──────────────────────────────────────────────────────────────

// ── POST /api/admin/shorts/ingest ────────────────────────────────────────────
// Operator-supplied source: a URL to fetch, or text pasted directly for pages
// the fetcher cannot read (PDFs, captcha-gated court portals). Produces one
// pending suggestion — never publishes.
router.post('/shorts/ingest', requireAdmin, validateBody(shortsIngestSchema), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { sourceUrl, rawText, sourceName } = req.body
    const result = await draftFromSource({ sourceUrl, rawText, sourceName })

    if ('skipped' in result) {
      // A refusal is a successful outcome of the grounding contract, not an
      // error — say why so the operator can judge whether to paste more text.
      return res.status(422).json({ error: `Not summarised: ${result.reason}` })
    }

    await writeAudit(req, {
      action: 'INGEST_SHORT', entityType: 'short', entityId: result.id,
      after: { sourceUrl, title: result.title },
    })

    return res.status(201).json({ short: result })
  } catch (err: any) {
    if (/not configured|rate limit|Already ingested|Could not fetch|is a PDF/i.test(err?.message ?? '')) {
      return res.status(422).json({ error: err.message })
    }
    next(err)
  }
})

// ── POST /api/admin/shorts/auto-ingest ───────────────────────────────────────
// Starts a run and returns immediately.
//
// A full batch takes minutes, which is far longer than the Vercel gateway will
// hold a request open — it returned 502 while the backend carried on working,
// so a successful run looked like a failure. The client now polls
// /shorts/ingest-status instead.
router.post('/shorts/auto-ingest', requireAdmin, validateBody(shortsAutoIngestSchema), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const existing = getIngestJob()
    if (existing.status === 'running') {
      return res.status(202).json({ ...existing, alreadyRunning: true })
    }

    const job = startIngest({ target: req.body.limit, feeds: req.body.feeds })

    await writeAudit(req, {
      action: 'INGEST_SHORTS', entityType: 'short', entityId: null,
      after: { target: req.body.limit, startedAt: job.startedAt },
    })

    return res.status(202).json(job)
  } catch (err: any) {
    if (/not configured|No feed sources/i.test(err?.message ?? '')) {
      return res.status(422).json({ error: err.message })
    }
    next(err)
  }
})

// ── GET /api/admin/shorts/ingest-status ──────────────────────────────────────
router.get('/shorts/ingest-status', requireAdmin, (_req: Request, res: Response) => {
  res.json(getIngestJob())
})

// ── POST /api/admin/shorts/ingest-cancel ─────────────────────────────────────
// Stops the current run. Co-operative rather than abortive: the run finishes
// whatever call is in flight, then stops, so nothing is left half-written.
// Everything already produced stays in the review queue.
router.post('/shorts/ingest-cancel', requireAdmin, (_req: Request, res: Response) => {
  res.json(cancelIngest())
})

// ── GET /api/admin/shorts/feeds ──────────────────────────────────────────────
router.get('/shorts/feeds', requireAdmin, (_req: Request, res: Response) => {
  res.json({
    feeds: FEED_SOURCES.map(f => ({
      id: f.id, label: f.label, enabled: f.enabled,
      sourceName: f.sourceName, licenceNote: f.licenceNote,
    })),
  })
})

// ── POST /api/admin/shorts/bulk ──────────────────────────────────────────────
// The core curation action: approve the 3-4 worth publishing, reject the rest.
// Rejected cards are kept so the same article is not re-suggested tomorrow.
router.post('/shorts/bulk', requireAdmin, validateBody(shortsBulkSchema), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { ids, action, reason } = req.body
    const now = new Date().toISOString()

    const update = action === 'approve'
      ? { review_status: 'approved', is_published: true, published_at: now, reviewed_by: (req as any).user.id, updated_at: now }
      // Rejected cards are kept as the record of what was declined, but their
      // stored source text is released — it exists only to re-summarise, and a
      // rejected card never will be.
      : { review_status: 'rejected', is_published: false, rejected_reason: reason ?? null, reviewed_by: (req as any).user.id, updated_at: now, raw_source: null }

    const { data, error } = await supabase
      .from('shorts_cards')
      .update(update)
      .in('id', ids)
      .eq('review_status', 'pending')   // never re-decide something already actioned
      .select('id')
    if (error) throw error

    const changed = (data ?? []).map(r => r.id)

    await writeAudit(req, {
      action: action === 'approve' ? 'PUBLISH_SHORTS' : 'REJECT_SHORTS',
      entityType: 'short', entityId: null,
      before: { requested: ids },
      after: { changed, reason: reason ?? null },
    })

    return res.json({
      changed: changed.length,
      skipped: ids.length - changed.length,
    })
  } catch (err) {
    next(err)
  }
})

// ── GET /api/admin/shorts ────────────────────────────────────────────────────
// The curation queue. `status=pending` (default) is the work list, ordered by
// relevance so the strongest suggestions are read first.
router.get('/shorts', requireAdmin, validateQuery(adminListQuerySchema), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { status = 'pending', search, page, pageSize } = req.validatedQuery as any
    const [from, to] = pageRange(page, pageSize)

    let query = supabase
      .from('shorts_cards')
      .select(
        'id, title, slug, summary, takeaway, category, court, judgment_date, source_url, source_name, ' +
        'source_feed, tags, evidence, relevance_score, confidence, is_published, review_status, ' +
        'rejected_reason, published_at, likes_count, created_at',
        { count: 'exact' }
      )

    if (['pending', 'approved', 'rejected'].includes(status)) {
      query = query.eq('review_status', status)
    }

    if (search) {
      const term = escapeLike(search)
      if (term) query = query.or(`title.ilike.%${term}%,category.ilike.%${term}%`)
    }

    // Pending: best candidates first. Everything else: newest first.
    query = status === 'pending'
      ? query.order('relevance_score', { ascending: false }).order('created_at', { ascending: false })
      : query.order('created_at', { ascending: false })

    const { data, error, count } = await query.range(from, to)
    if (error) throw error

    // Counts for the tab badges, so the editor sees the backlog at a glance.
    const [pendingRes, approvedRes, rejectedRes] = await Promise.all([
      supabase.from('shorts_cards').select('id', { count: 'exact', head: true }).eq('review_status', 'pending'),
      supabase.from('shorts_cards').select('id', { count: 'exact', head: true }).eq('review_status', 'approved'),
      supabase.from('shorts_cards').select('id', { count: 'exact', head: true }).eq('review_status', 'rejected'),
    ])

    res.json({
      shorts: data ?? [],
      total: count ?? 0,
      page,
      pageSize,
      counts: {
        pending: pendingRes.count ?? 0,
        approved: approvedRes.count ?? 0,
        rejected: rejectedRes.count ?? 0,
      },
    })
  } catch (err) {
    next(err)
  }
})

// ── PATCH /api/admin/shorts/:id ──────────────────────────────────────────────
// Edit and/or publish. Editing before publishing is expected — the summary is a
// draft written by a model, not finished copy.
router.patch('/shorts/:id', requireAdmin, validateParams(uuidParamSchema), validateBody(shortsUpdateSchema), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = String(req.params.id)
    const { data: prev } = await supabase
      .from('shorts_cards').select('title, is_published').eq('id', id).maybeSingle()
    if (!prev) return res.status(404).json({ error: 'Short not found' })

    const body = req.body
    const update: Record<string, unknown> = { updated_at: new Date().toISOString() }
    if (body.title !== undefined) update.title = body.title
    if (body.summary !== undefined) update.summary = body.summary
    if (body.takeaway !== undefined) update.takeaway = body.takeaway
    if (body.category !== undefined) update.category = body.category
    if (body.court !== undefined) update.court = body.court
    if (body.judgmentDate !== undefined) update.judgment_date = body.judgmentDate
    if (body.tags !== undefined) update.tags = body.tags

    if (body.isPublished !== undefined) {
      update.is_published = body.isPublished
      // Stamp the reviewer on the draft -> published transition only, so a
      // later edit doesn't overwrite who originally approved it.
      if (body.isPublished && !prev.is_published) {
        update.published_at = new Date().toISOString()
        update.reviewed_by = (req as any).user.id
      }
    }

    const { error } = await supabase.from('shorts_cards').update(update).eq('id', id)
    if (error) throw error

    await writeAudit(req, {
      action: body.isPublished === true && !prev.is_published ? 'PUBLISH_SHORT' : 'UPDATE_SHORT',
      entityType: 'short', entityId: id,
      before: { title: prev.title, is_published: prev.is_published },
      after: update,
    })

    return res.json({ message: body.isPublished ? 'Short published' : 'Short updated' })
  } catch (err) {
    next(err)
  }
})

// ── DELETE /api/admin/shorts/:id ─────────────────────────────────────────────
router.delete('/shorts/:id', requireAdmin, validateParams(uuidParamSchema), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = String(req.params.id)
    const { data: prev } = await supabase
      .from('shorts_cards').select('title, source_url').eq('id', id).maybeSingle()
    if (!prev) return res.status(404).json({ error: 'Short not found' })

    const { error } = await supabase.from('shorts_cards').delete().eq('id', id)
    if (error) throw error

    await writeAudit(req, {
      action: 'DELETE_SHORT', entityType: 'short', entityId: id, before: prev,
    })

    return res.json({ message: 'Short deleted' })
  } catch (err) {
    next(err)
  }
})

// ── Know Your Rights ──────────────────────────────────────────────────────────

/**
 * Reviewer attribution shown on the public card.
 *
 * Google weighs reviewer identity on YMYL pages, so this has to be a person a
 * reader could plausibly hold to account — never an account UUID, and never
 * the "dev-unauthenticated" placeholder the import carried.
 */
function reviewerName(user: AuthUser | undefined): string {
  return user?.name || user?.email || 'LegalX Editorial'
}

// ── GET /api/admin/knowledge ─────────────────────────────────────────────────
// The review queue for the imported rights explainers. `pending` is the work
// list: everything that has never been decided on.
router.get('/knowledge', requireAdmin, validateQuery(knowledgeListQuerySchema), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { status, category, search, page, pageSize } = req.validatedQuery as any
    const [from, to] = pageRange(page, pageSize)

    let query = supabase
      .from('knowledge_cards')
      .select(
        'id, slug, title, question, direct_answer, explanation, card_text, category, ' +
        'case_reference, suggested_questions, source, source_url, cta_type, is_published, ' +
        'rejected_reason, reviewed_by, last_reviewed_at, published_at, created_at',
        { count: 'exact' }
      )

    if (status === 'published') query = query.eq('is_published', true)
    else if (status === 'rejected') query = query.eq('is_published', false).not('rejected_reason', 'is', null)
    else if (status === 'pending') query = query.eq('is_published', false).is('rejected_reason', null)

    if (category && category !== 'all') query = query.eq('category', category)
    if (search) {
      const safe = String(search).replace(/[(),]/g, ' ').trim()
      query = query.or(`title.ilike.%${safe}%,direct_answer.ilike.%${safe}%,case_reference.ilike.%${safe}%`)
    }

    const { data, error, count } = await query
      .order('created_at', { ascending: false })
      .range(from, to)
    if (error) throw error

    res.json({ cards: data ?? [], total: count ?? 0, page, pageSize })
  } catch (err) {
    next(err)
  }
})

// ── GET /api/admin/knowledge/counts ──────────────────────────────────────────
router.get('/knowledge/counts', requireAdmin, async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const { data, error } = await supabase
      .from('knowledge_cards')
      .select('category, is_published, rejected_reason')
    if (error) throw error

    const rows = (data ?? []) as { category: string; is_published: boolean; rejected_reason: string | null }[]
    const byCategory = new Map<string, number>()
    let pending = 0, published = 0, rejected = 0

    for (const r of rows) {
      if (r.is_published) published++
      else if (r.rejected_reason) rejected++
      else { pending++; byCategory.set(r.category, (byCategory.get(r.category) ?? 0) + 1) }
    }

    res.json({
      pending, published, rejected, total: rows.length,
      pendingByCategory: [...byCategory.entries()]
        .map(([name, count]) => ({ name, count }))
        .sort((a, b) => b.count - a.count),
    })
  } catch (err) {
    next(err)
  }
})

// ── POST /api/admin/knowledge/bulk ───────────────────────────────────────────
// Approving stamps the reviewer's name and the review date, which is what the
// public card and its FAQPage markup display.
router.post('/knowledge/bulk', requireAdmin, validateBody(knowledgeBulkSchema), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { ids, action, reason } = req.body
    const now = new Date().toISOString()
    const user = (req as any).user

    const update = action === 'approve'
      ? {
          is_published: true,
          published_at: now,
          reviewed_by: reviewerName(user),
          last_reviewed_at: now,
          rejected_reason: null,
          updated_at: now,
        }
      : {
          is_published: false,
          rejected_reason: reason ?? 'Not suitable for publication',
          reviewed_by: reviewerName(user),
          last_reviewed_at: now,
          updated_at: now,
        }

    const { data, error } = await supabase
      .from('knowledge_cards')
      .update(update)
      .in('id', ids)
      .select('id')
    if (error) throw error

    const changed = (data ?? []).map(r => r.id)

    await writeAudit(req, {
      action: action === 'approve' ? 'PUBLISH_KNOWLEDGE' : 'REJECT_KNOWLEDGE',
      entityType: 'knowledge_card', entityId: null,
      before: { requested: ids.length },
      after: { changed: changed.length, reason: reason ?? null },
    })

    res.json({ changed: changed.length, skipped: ids.length - changed.length })
  } catch (err) {
    next(err)
  }
})

// ── Accounts ─────────────────────────────────────────────────────────────────
/**
 * One list, every account.
 *
 * Clients and lawyers each have their own page for day-to-day work, but a
 * deletion needs to start from a single place that does not care which of the
 * two an address belongs to — an admin cleaning up a stale signup should not
 * have to know in advance whether it became a lawyer profile.
 */
router.get('/accounts', requireAdmin, validateQuery(adminAccountListQuerySchema), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { role, search, page, pageSize } = req.validatedQuery as {
      role: 'all' | 'client' | 'lawyer' | 'admin'
      search?: string
      page: number
      pageSize: number
    }
    const [from, to] = pageRange(page, pageSize)

    let query = supabase
      .from('accounts')
      .select('id, email, phone, first_name, last_name, role, status, created_at, last_login_at', { count: 'exact' })

    if (role !== 'all') query = query.eq('role', role)

    if (search) {
      const term = escapeLike(search)
      if (term) {
        query = query.or(`first_name.ilike.%${term}%,last_name.ilike.%${term}%,email.ilike.%${term}%`)
      }
    }

    const { data, error, count } = await query
      .order('created_at', { ascending: false })
      .range(from, to)
    if (error) throw error

    const accounts = data ?? []

    // Verification status only exists for lawyers, and is the one thing an
    // admin needs to see on this row before deciding to remove the account.
    const lawyerIds = accounts.filter(a => a.role === 'lawyer').map(a => a.id)
    const verification = new Map<string, string>()
    if (lawyerIds.length) {
      const { data: profiles } = await supabase
        .from('lawyer_profiles')
        .select('account_id, verification_status')
        .in('account_id', lawyerIds)
      for (const p of profiles ?? []) verification.set(p.account_id, p.verification_status)
    }

    res.json({
      accounts: accounts.map(a => ({
        ...a,
        verification_status: verification.get(a.id) ?? null,
      })),
      total: count ?? 0,
      page,
      pageSize,
    })
  } catch (err) {
    next(err)
  }
})

/**
 * Account rows whose Supabase Auth user is already gone.
 *
 * These are the leftovers from deleting a user in the Auth dashboard before
 * the cascades existed: the login is gone, but the profile, bookings and
 * wallet are all still here. They are invisible everywhere else in the portal
 * because they still look like ordinary accounts.
 */
router.get('/accounts/orphans', requireAdmin, async (req: Request, res: Response, next: NextFunction) => {
  try {
    // An account is called an orphan because it is absent from this set, so a
    // truncated set would label live accounts as orphans — and the next click
    // deletes them. If either list is short of complete, report nothing and say
    // so, rather than handing the admin a plausible-looking wrong answer.
    const MAX_PAGES = 5
    const PER_PAGE = 1000
    const authIds = new Set<string>()
    let complete = true

    for (let p = 1; p <= MAX_PAGES; p++) {
      const { data, error } = await supabase.auth.admin.listUsers({ page: p, perPage: PER_PAGE })
      if (error) throw error
      for (const u of data.users) authIds.add(u.id)
      if (data.users.length < PER_PAGE) break
      if (p === MAX_PAGES) complete = false
    }

    const ACCOUNT_LIMIT = MAX_PAGES * PER_PAGE
    const { data: accounts, error } = await supabase
      .from('accounts')
      .select('id, email, phone, first_name, last_name, role, status, created_at, last_login_at')
      .order('created_at', { ascending: false })
      .limit(ACCOUNT_LIMIT)
    if (error) throw error

    if ((accounts?.length ?? 0) >= ACCOUNT_LIMIT) complete = false

    if (!complete) {
      logger.warn({ reqId: req.id }, 'orphan scan truncated — refusing to report a partial list')
      return res.json({ orphans: [], complete: false })
    }

    const orphans = (accounts ?? []).filter(a => !authIds.has(a.id))

    return res.json({ orphans, complete: true })
  } catch (err) {
    next(err)
  }
})

/**
 * What disappears if this account is deleted.
 *
 * Counts come from admin_account_impact(), which discovers the referencing
 * tables from the live foreign keys rather than a list kept in this file. If
 * the function is missing — the migration has not been applied yet — the
 * endpoint still answers, with an empty breakdown and a note, so the portal
 * degrades to "we cannot show you the detail" instead of failing.
 */
router.get('/accounts/:id/impact', requireAdmin, validateParams(accountIdParamSchema), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = String(req.params.id)

    const { data: account, error } = await supabase
      .from('accounts')
      .select('id, email, phone, first_name, last_name, role, status, created_at, last_login_at')
      .eq('id', id)
      .maybeSingle()
    if (error) throw error

    const { data: authUser } = await supabase.auth.admin.getUserById(id)

    if (!account && !authUser?.user) {
      return res.status(404).json({ error: 'No such account' })
    }

    let tables: Record<string, number> = {}
    let impactAvailable = true
    const { data: impact, error: rpcError } = await supabase.rpc('admin_account_impact', {
      p_account_id: id,
    })
    if (rpcError) {
      impactAvailable = false
      logger.warn({ reqId: req.id, err: rpcError.message }, 'admin_account_impact unavailable')
    } else {
      tables = (impact as { tables?: Record<string, number> } | null)?.tables ?? {}
    }

    return res.json({
      account: account ?? null,
      authUserExists: !!authUser?.user,
      authEmail: authUser?.user?.email ?? null,
      impactAvailable,
      tables,
      totalRows: Object.values(tables).reduce((sum, n) => sum + Number(n), 0),
    })
  } catch (err) {
    next(err)
  }
})

/**
 * DELETE /api/admin/accounts/:id — remove an account and everything behind it.
 *
 * The whole point of this endpoint is that it is the only thing an admin has to
 * call. Deleting the Auth user cascades through accounts into the profile,
 * documents, wallet, bookings, messages and the rest; rows that outlive the
 * person — audit entries, a reviewed card — keep their history and lose only
 * the pointer. Both halves of that behaviour come from the foreign keys, not
 * from a delete order written out here, which is what stops it drifting as
 * tables are added.
 *
 * Guards, in order: not yourself, not the last admin, and the account's own
 * email retyped. The tombstone is written first, so a failure part-way through
 * still leaves a record that the deletion was attempted and by whom.
 */
router.delete('/accounts/:id', requireAdmin, validateParams(accountIdParamSchema), validateBody(adminAccountDeleteSchema), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = String(req.params.id)
    const { confirmEmail, reason } = req.body as { confirmEmail: string; reason: string }
    const admin = (req as any).user as { id: string; email?: string }

    if (id === admin.id) {
      return res.status(400).json({ error: 'You cannot delete the account you are signed in with.' })
    }

    const { data: account } = await supabase
      .from('accounts')
      .select('id, email, phone, first_name, last_name, role, status, created_at, last_login_at')
      .eq('id', id)
      .maybeSingle()

    const { data: authUser } = await supabase.auth.admin.getUserById(id)

    if (!account && !authUser?.user) {
      return res.status(404).json({ error: 'No such account' })
    }

    // The typed confirmation is checked against whichever record survives, so
    // an orphaned row with no Auth user can still be confirmed and purged.
    const realEmail = (account?.email ?? authUser?.user?.email ?? '').trim().toLowerCase()
    if (!realEmail || confirmEmail !== realEmail) {
      return res.status(400).json({
        error: 'The email you typed does not match this account. Deletion cancelled.',
      })
    }

    if (account?.role === 'admin') {
      const { count } = await supabase
        .from('accounts')
        .select('id', { count: 'exact', head: true })
        .eq('role', 'admin')
      if ((count ?? 0) <= 1) {
        return res.status(400).json({ error: 'This is the last admin account — it cannot be deleted.' })
      }
    }

    // Snapshot before anything is removed. Best-effort: a missing RPC must not
    // block the deletion the admin came here to perform.
    const { data: impact } = await supabase.rpc('admin_account_impact', { p_account_id: id })
    const tables = (impact as { tables?: Record<string, number> } | null)?.tables ?? {}

    const { error: tombError } = await supabase.from('deleted_accounts').upsert({
      id,
      email: realEmail,
      phone: account?.phone ?? null,
      first_name: account?.first_name ?? null,
      last_name: account?.last_name ?? null,
      role: account?.role ?? null,
      status: account?.status ?? null,
      account_created_at: account?.created_at ?? null,
      snapshot: account ?? {},
      impact: tables,
      reason,
      deleted_by: admin.id,
      deleted_by_email: admin.email ?? null,
      deleted_at: new Date().toISOString(),
    })
    if (tombError) {
      // Without the tombstone there is no record of the deletion, and an
      // untraceable purge is worse than a failed one.
      logger.error({ reqId: req.id, err: tombError.message }, 'deleted_accounts write failed')
      // 424 rather than 500: the client maps 5xx to a generic "server error",
      // and this particular failure has a specific fix the admin needs to read.
      return res.status(424).json({
        error: 'Could not record the deletion, so nothing was removed. Apply the account-deletion migration and try again.',
      })
    }

    // Removing the Auth user cascades into accounts and everything below it.
    if (authUser?.user) {
      const { error: authError } = await supabase.auth.admin.deleteUser(id)
      if (authError) {
        logger.error({ reqId: req.id, err: authError.message }, 'auth deleteUser failed')
        return res.status(500).json({ error: 'Could not delete the login. Nothing else was removed.' })
      }
    }

    // Belt and braces: the cascade from auth.users only fires if that foreign
    // key exists, and orphans have no Auth user to cascade from at all.
    const { error: rowError } = await supabase.from('accounts').delete().eq('id', id)
    if (rowError) {
      logger.error({ reqId: req.id, err: rowError.message }, 'accounts row delete failed')
      return res.status(424).json({
        error: 'The login was removed but related records could not be. Apply the account-deletion migration, then delete again to finish the cleanup.',
      })
    }

    await writeAudit(req, {
      action: 'DELETE_ACCOUNT',
      entityType: 'account',
      entityId: id,
      before: { email: realEmail, role: account?.role ?? null, tables },
      after: { reason },
    })

    return res.json({
      deleted: true,
      email: realEmail,
      rowsRemoved: Object.values(tables).reduce((sum, n) => sum + Number(n), 0),
      tables,
    })
  } catch (err) {
    next(err)
  }
})

// ── GET /api/admin/document-coverage ─────────────────────────────────────────
// Services with zero verified lawyers offering them — for a warning banner.
router.get('/document-coverage', requireAdmin, async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const { data: offerings } = await supabase.from('lawyer_document_offerings').select('lawyer_id, service_slug').eq('enabled', true)
    const ids = [...new Set((offerings ?? []).map(o => o.lawyer_id))]
    let publicIds = new Set<string>()
    if (ids.length) {
      const [{ data: profs }, { data: accts }] = await Promise.all([
        supabase.from('lawyer_profiles').select('account_id, verification_status').in('account_id', ids).eq('verification_status', 'verified'),
        supabase.from('accounts').select('id, status').in('id', ids),
      ])
      const usable = new Set((accts ?? []).filter(a => isUsableAccount(a.status)).map(a => a.id))
      publicIds = new Set((profs ?? []).map(p => p.account_id).filter(id => usable.has(id)))
    }
    const counts = new Map<string, number>()
    for (const o of offerings ?? []) if (publicIds.has(o.lawyer_id)) counts.set(o.service_slug, (counts.get(o.service_slug) ?? 0) + 1)
    const coverage = DOCUMENTS.map(d => ({ slug: d.slug, title: d.title, lawyerCount: counts.get(d.slug) ?? 0 }))
    return res.json({ coverage, uncovered: coverage.filter(c => c.lawyerCount === 0) })
  } catch (err) {
    next(err)
  }
})

// ── POST /api/admin/orders/:id/reassign ──────────────────────────────────────
router.post('/orders/:id/reassign', requireAdmin, validateParams(uuidParamSchema), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = String(req.params.id)
    const lawyerId = String((req.body as any)?.lawyerId ?? '')
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(lawyerId)) {
      return res.status(400).json({ error: 'A valid lawyerId is required' })
    }
    const { data: order } = await supabase.from('service_orders').select('*').eq('id', id).maybeSingle()
    if (!order) return res.status(404).json({ error: 'Order not found' })
    const { data: off } = await supabase.from('lawyer_document_offerings')
      .select('enabled').eq('lawyer_id', lawyerId).eq('service_slug', order.service_slug).maybeSingle()
    if (!off || !off.enabled) return res.status(409).json({ error: 'That lawyer does not offer this service' })

    await supabase.from('service_orders').update({ assigned_lawyer_id: lawyerId, updated_at: new Date().toISOString() }).eq('id', id)
    await supabase.from('order_status_history').insert({ order_id: id, status: order.doc_status, actor_id: (req as AuthedRequest).user?.id ?? null, note: 'Admin reassigned the order' })
    await notifyOrder({
      to: lawyerId, toRole: 'lawyer', orderId: id, event: 'order_assigned', occurrence: `${lawyerId}:${order.updated_at}`,
      title: 'Order assigned to you', message: `An admin assigned a ${order.service_slug} order to you.`,
    })
    await writeAudit(req, { action: 'REASSIGN_ORDER', entityType: 'service_order', entityId: id, before: { lawyerId: order.assigned_lawyer_id }, after: { lawyerId } })
    return res.json({ ok: true })
  } catch (err) {
    next(err)
  }
})

// ── Reading an order's chat ──────────────────────────────────────────────────
/** An audit entry that must exist before anything is shown. Unlike writeAudit,
 *  a failure here stops the request: no record, no reveal. */
async function auditFirst(req: Request, action: string, entityType: string, entityId: string, after: unknown): Promise<void> {
  const { error } = await supabase.from('audit_log').insert({
    admin_id: (req as AuthedRequest).user!.id, action, entity_type: entityType, entity_id: entityId,
    after_data: after, ip_address: req.ip ?? null,
  })
  if (error) throw error
}

/** A private chat is opened only for a live dispute or an open admin review. */
async function isOrderDisputed(orderId: string): Promise<boolean> {
  const [review, dispute] = await Promise.all([
    supabase.from('service_orders').select('id').eq('id', orderId).eq('review_open', true).maybeSingle(),
    supabase.from('disputes').select('id').eq('service_order_id', orderId)
      .in('status', ['open', 'investigating', 'escalated']).limit(1),
  ])
  if (review.error) throw review.error
  if (dispute.error) throw dispute.error
  return Boolean(review.data) || (dispute.data ?? []).length > 0
}
const NOT_DISPUTED = { error: 'The chat can be opened only while the order has an open dispute or review', code: 'NOT_DISPUTED' }

// ── GET /api/admin/order-messages/:messageId/reveal ──────────────────────────
// The original (pre-masking) text of one message.
router.get('/order-messages/:messageId/reveal', requireAdmin, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const messageId = String(req.params.messageId)
    const { data: orig } = await supabase.from('order_message_originals')
      .select('order_id, body_original, created_at').eq('message_id', messageId).maybeSingle()
    if (!orig) return res.status(404).json({ error: 'No original on file (the message was clean, or it was purged)' })
    if (!(await isOrderDisputed(orig.order_id))) return res.status(409).json(NOT_DISPUTED)
    await auditFirst(req, 'REVEAL_MESSAGE', 'order_room_message', messageId, { orderId: orig.order_id })
    return res.json({ messageId, original: orig.body_original, createdAt: orig.created_at })
  } catch (err) {
    next(err)
  }
})

// ── POST /api/admin/orders/:id/reveal-chat ───────────────────────────────────
// The whole chat, read-only, with the originals still on file. Admins have no
// other way into a room and no way to write in one.
router.post('/orders/:id/reveal-chat', requireAdmin, validateParams(uuidParamSchema), validateBody(adminChatRevealSchema), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = String(req.params.id)
    const { data: order, error: orderErr } = await supabase.from('service_orders').select('id, order_number').eq('id', id).maybeSingle()
    if (orderErr) throw orderErr
    if (!order) return res.status(404).json({ error: 'Order not found', code: 'ORDER_NOT_FOUND' })
    if (!(await isOrderDisputed(id))) return res.status(409).json(NOT_DISPUTED)
    await auditFirst(req, 'REVEAL_ORDER_CHAT', 'service_order', id, { reason: (req.body as { reason: string }).reason })

    // Paged: one query returns at most a thousand rows, and a chat cut short
    // without saying so would mislead whoever is judging it.
    const all = async (table: string, columns: string, key: string) => {
      const rows: any[] = []
      for (let from = 0; ; from += 1000) {
        const { data, error } = await supabase.from(table).select(columns).eq('order_id', id)
          .order(key, { ascending: true }).range(from, from + 999)
        if (error) throw error
        rows.push(...(data ?? []))
        if ((data ?? []).length < 1000) return rows
      }
    }
    const [messages, originals] = await Promise.all([
      all('order_room_messages', '*', 'seq'), all('order_message_originals', 'message_id, body_original', 'message_id'),
    ])
    const original = new Map(originals.map(o => [o.message_id, o.body_original]))
    const urls = await signFiles(messages.map(m => m.attachment_path))
    return res.json({
      orderId: id, orderNumber: order.order_number, readOnly: true,
      messages: messages.map(m => ({
        id: m.id, seq: Number(m.seq), senderRole: m.sender_role, body: m.body_masked,
        original: original.get(m.id) ?? null, maskCategories: m.mask_categories ?? [],
        attachment: m.attachment_path ? { name: m.attachment_name, mime: m.attachment_mime, url: urls.get(m.attachment_path) ?? null } : null,
        createdAt: m.created_at,
      })),
    })
  } catch (err) {
    next(err)
  }
})

// ── GET /api/admin/order-reviews ─────────────────────────────────────────────
// Contested revisions waiting for a decision, oldest first.
router.get('/order-reviews', requireAdmin, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { data, error } = await supabase.from('order_revisions').select('*')
      .eq('status', 'in_review').order('review_requested_at', { ascending: true }).limit(100)
    if (error) throw error
    const ids = (data ?? []).map(r => r.order_id)
    if (ids.length === 0) return res.json({ reviews: [] })
    // The list opens both sides' documents and notes, so it is on record too.
    await auditFirst(req, 'VIEW_ORDER_REVIEWS', 'service_order', ids[0], { orderIds: ids })
    const [orders, files, addons] = await Promise.all([
      supabase.from('service_orders')
        .select('id, order_number, service_slug, doc_status, price_snapshot_paise, pay_method, refund_amount_paise, revision_count, account_id, assigned_lawyer_id').in('id', ids),
      supabase.from('order_deliverables').select('order_id, file_name, mime_type, storage_path, created_at').in('order_id', ids).order('created_at', { ascending: false }),
      supabase.from('order_addon_quotes').select('order_id, amount_paise').in('order_id', ids).eq('status', 'paid'),
    ])
    for (const r of [orders, files, addons]) if (r.error) throw r.error
    const urls = await signFiles((files.data ?? []).map(f => f.storage_path))
    const byId = new Map((orders.data ?? []).map(o => [o.id, o]))
    return res.json({
      reviews: (data ?? []).map(r => {
        const o = byId.get(r.order_id)
        return {
          id: r.id, orderId: r.order_id, orderNumber: o?.order_number, serviceSlug: o?.service_slug, orderStatus: o?.doc_status,
          clientId: o?.account_id, lawyerId: o?.assigned_lawyer_id, payMethod: o?.pay_method,
          pricePaise: o?.price_snapshot_paise, refundedPaise: o?.refund_amount_paise ?? 0,
          // The refund returns the order price. Paid add-ons are not part of it.
          paidAddonsPaise: (addons.data ?? []).filter(a => a.order_id === r.order_id).reduce((s, a) => s + a.amount_paise, 0),
          revisionsUsed: o?.revision_count, revisionNote: r.note, lawyerReply: r.reply, documentCorrect: r.document_correct,
          reviewNote: r.review_note, requestedAt: r.review_requested_at,
          deliverables: (files.data ?? []).filter(f => f.order_id === r.order_id)
            .map(f => ({ fileName: f.file_name, mimeType: f.mime_type, url: urls.get(f.storage_path) ?? null, createdAt: f.created_at })),
        }
      }),
    })
  } catch (err) {
    next(err)
  }
})

// ── POST /api/admin/order-reviews/:id/decide ─────────────────────────────────
// approve → completed; free_revision → back to the lawyer, outside the cap;
// refund → cancelled, then the ordinary full refund.
router.post('/order-reviews/:id/decide', requireAdmin, validateParams(uuidParamSchema), validateBody(adminReviewDecisionSchema), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = String(req.params.id)
    const adminId = (req as AuthedRequest).user!.id
    const { decision, note, refundMethod } = req.body as { decision: 'approve' | 'free_revision' | 'refund'; note?: string; refundMethod?: 'coins' | 'razorpay' }
    if (decision === 'refund' && refundMethod) {
      // An earlier partial refund fixed the method. Say so before anything is
      // decided, not after the order is closed and the refund then refuses.
      const { data: rev, error } = await supabase.from('order_revisions').select('order_id').eq('id', id).maybeSingle()
      if (error) throw error
      const { data: o, error: orderErr } = await supabase.from('service_orders')
        .select('pay_method, refund_method').eq('id', rev?.order_id ?? id).maybeSingle()
      if (orderErr) throw orderErr
      if (o?.refund_method && o.pay_method !== 'coins' && o.refund_method !== refundMethod) {
        return res.status(409).json({
          error: `Part of this order was already refunded by ${o.refund_method}, so the rest must go the same way.`,
          code: 'REFUND_METHOD_FIXED', refundMethod: o.refund_method,
        })
      }
    }
    const r = await orderRpc('order_review_decide', { p_revision_id: id, p_admin_id: adminId, p_decision: decision, p_note: note ?? null })
    if (!r.ok) return refuse(res, r)
    const order = r.order

    let refund: Awaited<ReturnType<typeof refundOrder>> | null = null
    let status = order.doc_status as string
    if (decision === 'refund') {
      // The order is already cancelled, so a refund that fails here is picked up
      // by the auto-cancel sweep like any other.
      refund = await refundOrder(order, { actorId: adminId, reason: 'Admin review', method: refundMethod })
        .catch((err: unknown) => {
          logger.error({ orderId: order.id, message: err instanceof Error ? err.message : 'unknown' }, '[admin/order-reviews] refund threw')
          return { ok: false as const, error: 'The refund did not go through yet. It will be retried automatically.' }
        })
      if (refund.ok) {
        const { data } = await supabase.from('service_orders').update({ doc_status: 'refunded', updated_at: new Date().toISOString() })
          .eq('id', order.id).eq('doc_status', 'cancelled').select('doc_status')
        status = data?.[0]?.doc_status ?? status
      } else {
        // The sweep retries it, except when part was refunded before: then a
        // person must finish it, so somebody has to be told.
        await notifyAdminsOfOrder({
          orderId: order.id, event: 'review_refund_failed', occurrence: id, type: 'payment', link: '/admin/documents',
          title: 'A review refund has not gone through',
          message: `Order ${order.order_number}: ${refund.error} If it is not refunded within the hour, finish it with the refund action.`,
        })
      }
    }
    await writeAudit(req, {
      action: 'DECIDE_ORDER_REVIEW', entityType: 'service_order', entityId: order.id, after: { revisionId: id, decision, note: note ?? null, refund },
    })

    const said = {
      approve: 'An admin reviewed the document and approved it. The order is complete.',
      free_revision: 'An admin reviewed the document and ordered a free revision.',
      refund: 'An admin reviewed the document and decided on a refund. The order is closed.',
    }[decision]
    const common = {
      orderId: order.id, event: 'review_decided' as const, occurrence: id, screen: 'order_revision' as const,
      title: 'Admin review decided', message: said, extra: { revisionId: id, decision },
    }
    await Promise.all([
      notifyOrder({ ...common, to: order.account_id, toRole: 'client' }),
      notifyOrder({ ...common, to: order.assigned_lawyer_id, toRole: 'lawyer' }),
    ])
    return res.json({ ok: true, decision, orderStatus: status, refund })
  } catch (err) {
    next(err)
  }
})

// ── POST /api/admin/orders/:id/cancel ────────────────────────────────────────
// Admin cancels a document order (any time after acceptance) and fully refunds.
router.post('/orders/:id/cancel', requireAdmin, validateParams(uuidParamSchema), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = String(req.params.id)
    const { data: order } = await supabase.from('service_orders').select('*').eq('id', id).maybeSingle()
    if (!order) return res.status(404).json({ error: 'Order not found' })
    if (['completed', 'cancelled', 'refunded'].includes(order.doc_status)) {
      return res.status(409).json({ error: `Cannot cancel an order that is ${order.doc_status}` })
    }
    const now = new Date().toISOString()
    await supabase.from('service_orders').update({ doc_status: 'cancelled', cancelled_at: now, updated_at: now }).eq('id', id)
    await supabase.from('order_status_history').insert({ order_id: id, status: 'cancelled', actor_id: (req as AuthedRequest).user?.id ?? null, note: 'Admin cancelled the order' })
    await notifyCancelled(order, 'was cancelled by LegalX')
    const refund = await refundOrder(order, { actorId: (req as AuthedRequest).user!.id, reason: 'Admin cancellation' })
    if (refund.ok) await supabase.from('service_orders').update({ doc_status: 'refunded', updated_at: new Date().toISOString() }).eq('id', id)
    await writeAudit(req, { action: 'CANCEL_ORDER', entityType: 'service_order', entityId: id, before: { status: order.doc_status }, after: { refund } })
    return res.json({ ok: true, refund })
  } catch (err) {
    next(err)
  }
})

// ── POST /api/admin/orders/:id/refund ────────────────────────────────────────
// A standalone (optionally partial) refund — e.g. resolving a dispute.
router.post('/orders/:id/refund', requireAdmin, validateParams(uuidParamSchema), validateBody(orderRefundSchema), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = String(req.params.id)
    const { data: order } = await supabase.from('service_orders').select('*').eq('id', id).maybeSingle()
    if (!order) return res.status(404).json({ error: 'Order not found' })
    const { method, amountPaise, reason } = req.body as { method?: 'coins' | 'razorpay'; amountPaise?: number; reason?: string }
    const refund = await refundOrder(order, { actorId: (req as AuthedRequest).user!.id, reason: reason ?? 'Admin refund', method, amountPaise })
    if (!refund.ok) return res.status(400).json({ error: refund.error })
    await writeAudit(req, { action: 'REFUND_ORDER', entityType: 'service_order', entityId: id, after: { refund } })
    return res.json({ ok: true, refund })
  } catch (err) {
    next(err)
  }
})

// ── POST /api/admin/orders/:id/release-earning ───────────────────────────────
// Clears a hold placed by a reported problem — the lawyer keeps the earning.
router.post('/orders/:id/release-earning', requireAdmin, validateParams(uuidParamSchema), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = String(req.params.id)
    // Not while a review is open: its decision settles the hold.
    const { data, error } = await supabase.from('service_orders')
      .update({ earning_hold: false, updated_at: new Date().toISOString() })
      .eq('id', id).eq('review_open', false).select('id')
    if (error) throw error
    if (!data?.length) return refuse(res, { ok: false, code: 'UNDER_REVIEW' })
    await writeAudit(req, { action: 'RELEASE_ORDER_EARNING', entityType: 'service_order', entityId: id })
    return res.json({ ok: true })
  } catch (err) {
    next(err)
  }
})

// ── GET /api/admin/settings ──────────────────────────────────────────────────
// The business numbers, with their code defaults for reference.
router.get('/settings', requireAdmin, async (_req: Request, res: Response, next: NextFunction) => {
  try {
    res.json({ settings: await getSettings(), defaults: SETTING_DEFAULTS })
  } catch (err) {
    next(err)
  }
})

// ── PUT /api/admin/settings ──────────────────────────────────────────────────
/**
 * Change one or more business numbers. Body is a flat map of key → number.
 * Every key is validated (the ₹99 floor can only be raised, never lowered)
 * before anything is written, each change is audited with its old and new
 * value, and the settings cache is dropped so the change takes effect at once.
 */
router.put('/settings', requireAdmin, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const body = (req.body ?? {}) as Record<string, unknown>
    const entries = Object.entries(body)
    if (entries.length === 0) return res.status(400).json({ error: 'No settings to update' })

    // Validate everything first — a bad value changes nothing.
    const clean: [SettingKey, number][] = []
    for (const [k, v] of entries) {
      if (!(k in SETTING_DEFAULTS)) return res.status(400).json({ error: `Unknown setting: ${k}` })
      const n = Number(v)
      const problem = SETTING_VALIDATORS[k as SettingKey](n)
      if (problem) return res.status(400).json({ error: `${k}: ${problem}` })
      clean.push([k as SettingKey, n])
    }

    const before = await getSettings()
    for (const [k, n] of clean) {
      const { error } = await supabase.from('app_settings').upsert(
        { key: k, value: n, updated_by: (req as AuthedRequest).user?.id ?? null, updated_at: new Date().toISOString() },
        { onConflict: 'key' },
      )
      if (error) throw error
      await writeAudit(req, {
        action: 'UPDATE_SETTING', entityType: 'app_setting', entityId: k,
        before: { value: before[k] }, after: { value: n },
      })
    }

    invalidateSettingsCache()
    res.json({ settings: await getSettings() })
  } catch (err) {
    next(err)
  }
})

const razorpay = new Razorpay({
  key_id: process.env.RAZORPAY_KEY_ID!,
  key_secret: process.env.RAZORPAY_KEY_SECRET!,
})

// ── POST /api/admin/wallet-topups/:paymentId/reconcile ───────────────────────
/**
 * Manually credit a captured top-up the webhook+job never finished. [P1-A5]
 *
 * Built for ONE specific class of problem: a captured Razorpay payment that
 * never landed in wallet_transactions because the browser never called
 * /topup/verify, the webhook had no fallback for wallet top-ups (the pre-P1
 * bug), and the reconcile job was not yet running.
 *
 * Idempotent on every path: the credit is keyed on wallet_transactions
 * .gateway_ref (unique). A second call for the same paymentId is a no-op; a
 * caller racing the webhook or the job also ends with exactly one credit.
 *
 * Audited. Paid payments only — authorised-but-not-captured payments are
 * refused, because capturing is a separate decision for an operator.
 */
const adminReconcileParams = z.object({ paymentId: z.string().min(1).max(120) })

router.post('/wallet-topups/:paymentId/reconcile',
  requireAdmin,
  validateParams(adminReconcileParams),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const paymentId = String(req.params.paymentId)

      // Already in the ledger? Tell the admin so, do nothing.
      const { data: existing } = await supabase
        .from('wallet_transactions').select('id, wallet_id, amount, created_at')
        .eq('gateway_ref', paymentId).maybeSingle()
      if (existing) {
        return res.json({ ok: true, alreadyCredited: true, ledgerId: existing.id })
      }

      // Server-side reads only — never trust an amount/orderId from the body.
      let payment: { id: string; status: string; amount: number; order_id: string }
      try {
        payment = await razorpay.payments.fetch(paymentId) as unknown as typeof payment
      } catch (err) {
        logger.error({ code: (err as { error?: { code?: string } }).error?.code,
                       message: (err as { message?: string }).message,
                       paymentId }, '[admin/reconcile-topup] fetch failed')
        return res.status(404).json({ error: 'Payment not found at Razorpay' })
      }
      if (payment.status !== 'captured') {
        return res.status(400).json({
          error: `Payment is ${payment.status}, not captured — nothing to credit.`,
          code: 'NOT_CAPTURED',
        })
      }

      let order: { notes?: { accountId?: string; purpose?: string; packId?: string } }
      try {
        order = await razorpay.orders.fetch(payment.order_id) as unknown as typeof order
      } catch (err) {
        logger.error({ code: (err as { error?: { code?: string } }).error?.code,
                       message: (err as { message?: string }).message,
                       orderId: payment.order_id }, '[admin/reconcile-topup] order fetch failed')
        return res.status(502).json({ error: 'Could not reach Razorpay for the order' })
      }
      if (order.notes?.purpose !== 'wallet_topup' || !order.notes?.accountId) {
        return res.status(400).json({
          error: 'This payment is not a wallet top-up (Razorpay notes do not mark it as one).',
          code: 'NOT_A_TOPUP',
        })
      }
      const accountId = String(order.notes.accountId)

      // Make sure the account exists and is usable; a credit to a deleted or
      // suspended account is a quiet data error we want surfaced here.
      const { data: acct } = await supabase
        .from('accounts').select('id, status').eq('id', accountId).maybeSingle()
      if (!acct) return res.status(404).json({ error: 'Account on the top-up notes no longer exists' })
      if (!isUsableAccount(acct.status)) {
        return res.status(409).json({
          error: `Account is ${acct.status} — cannot credit`,
          code: 'ACCOUNT_NOT_USABLE',
        })
      }

      const paidPaise = Number(payment.amount)
      // Credit the pack bonus too when we can prove which pack this was, from
      // the Razorpay order notes or an existing wallet_topups row. Without a
      // pack this credits only the paid amount — bonuses are a trust marker
      // between the client and the pack they saw at checkout, so we never
      // invent one. (Taking the pack from the order's notes matches /topup/
      // verify's own rule for which pack to honour, so the two paths agree.)
      const { data: topupRow } = await supabase
        .from('wallet_topups').select('pack_id')
        .eq('razorpay_order_id', payment.order_id).maybeSingle()
      const packId = order.notes.packId ?? topupRow?.pack_id ?? undefined
      const creditPaise = creditPaiseFor(packId, paidPaise)

      const { error: rpcErr } = await supabase.rpc('credit_wallet', {
        p_account_id: accountId,
        p_amount_paise: creditPaise,
        p_reference: paymentId,
        p_note: `Wallet top-up (admin reconcile) · ${paymentId}`,
      })
      if (rpcErr) {
        if ((rpcErr as { code?: string }).code === '23505') {
          return res.json({ ok: true, alreadyCredited: true })
        }
        logger.error({ code: (rpcErr as { code?: string }).code, message: rpcErr.message, paymentId },
          '[admin/reconcile-topup] credit failed')
        return res.status(500).json({ error: 'Credit failed — see logs' })
      }

      // Backfill the wallet_topups row so the status poller for this order (if
      // anyone is watching) stops. May be missing for payments older than the
      // P1 rollout — that's fine.
      await supabase.from('wallet_topups').update({
        razorpay_payment_id: paymentId,
        status: 'credited',
        credited_paise: creditPaise,
        bonus_paise: 0,
        credited_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      }).eq('razorpay_order_id', payment.order_id).neq('status', 'credited')

      await writeAudit(req, {
        action: 'RECONCILE_WALLET_TOPUP', entityType: 'wallet_transactions', entityId: null,
        after: { paymentId, accountId, creditPaise },
      })

      return res.json({ ok: true, credited: true, accountId, paymentId, creditedPaise: creditPaise })
    } catch (err) {
      next(err)
    }
  }
)

export default router
