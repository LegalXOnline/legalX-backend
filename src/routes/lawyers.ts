import { Router, Request, Response, NextFunction } from 'express'
import { supabase } from '../lib/supabase'
import {
  sendLawyerDocsSubmittedAdmin,
  sendLawyerDocsReceivedConfirmation,
} from '../lib/email'
import { validateBody, lawyerSettingsUpdateSchema, lawyerOnboardingSchema, documentOfferingUpdateSchema } from '../lib/validation'
import { getAuthUser } from '../lib/auth'
import { DOCUMENTS, getDocument, govtDutyNote } from '../lib/documents'
import { isValidOfferingPaise, isValidTurnaround, takeHomeDisclosure } from '../lib/documentOrders'
import { getSettings } from '../lib/settings'
import { aggregateLawyerRating } from '../lib/ratings'
import { isLive, presenceCutoffIso, HEARTBEAT_INTERVAL_MS, PRESENCE_WINDOW_MS } from '../lib/presence'
import { validateBankDetails, buildCombinedPayout, type DocumentOrderEarning, type PayoutStatus } from '../lib/payout'
import { encryptField, last4 } from '../lib/crypto'
import { isLawyerFile, type LawyerDocType } from '../lib/lawyerFiles'
import { isPan } from '../lib/validation'
import { logger } from '../lib/logger'
import { errorInfo } from '../lib/errorInfo'

const router = Router()


/**
 * Avatar tile colours.
 *
 * Every lawyer was served the same '#1a3a5c', so a grid of cards was a column
 * of identical blue squares — and that blue belongs to no part of the site's
 * palette. These are deep, desaturated tones that sit on the dark card without
 * competing with the gold, and the index is derived from the account id so a
 * given lawyer keeps the same colour on every render.
 */
const AVATAR_TONES = [
  '#2B3440', // slate
  '#3A2E24', // bronze
  '#23343A', // deep teal
  '#312A3B', // plum
  '#2C3628', // olive
  '#3A2B2B', // oxblood
]

function avatarTone(seed: string): string {
  let hash = 0
  for (let i = 0; i < seed.length; i++) hash = (hash * 31 + seed.charCodeAt(i)) >>> 0
  return AVATAR_TONES[hash % AVATAR_TONES.length]
}

// ── Shared mapper: DB row → public Lawyer card shape ─────────────────────────
function mapRow(d: any) {
  return {
    slug:            d.account_id,
    name:            `${d.first_name ?? ''} ${d.last_name ?? ''}`.trim(),
    initials:        `${d.first_name?.[0] ?? ''}${d.last_name?.[0] ?? ''}`,
    avatarBg:        avatarTone(String(d.account_id ?? d.first_name ?? '')),
    // The endpoint, not the storage path: the bucket is private, so the path
    // itself renders nothing.
    avatarUrl:       d.profile_photo_url ? `/api/lawyers/${d.account_id}/photo` : null,
    barNumber:       d.bar_council_number ?? '',
    barState:        d.bar_council_state ?? '',
    verified:        d.verification_status === 'verified',
    // The lease, not the raw flag — see lib/presence.ts. last_seen_at itself
    // stays out: this is a public directory, and broadcasting when someone was
    // last at their desk is surveillance, not availability.
    online:          isLive(d.is_online, d.last_seen_at),
    specializations: d.specializations ?? [],
    primarySpec:     d.primary_specialization ?? 'General Practice',
    experience:      d.years_experience ?? 0,
    // bar_council_state, not `city` — that column does not exist, so every
    // advocate's location read "India". The bar council is the public,
    // verifiable fact about where they practise; office_address is KYC and
    // stays out of a public directory.
    location:        d.bar_council_state || 'India',
    languages:       d.languages ?? ['English'],
    courts:          d.courts_practiced ?? [],
    rating:          Number(d.avg_rating) || 0,
    reviewCount:     d.total_reviews || 0,
    casesHandled:    d.cases_handled || 0,
    bio:             d.bio ?? '',
    firmName:        d.firm_name ?? null,
    linkedin:        d.linkedin_url ?? null,
    website:         d.website_url ?? null,
    education:       d.education ?? [],
    expertise:       d.expertise ?? [],
    achievements:    d.achievements ?? [],
    consultationTypes: d.consultation_types ?? ['chat', 'voice', 'video'],
    fees: {
      // Matches the ₹25/min floor the settings form enforces, so a lawyer who
      // never set a rate is not advertised below the platform minimum.
      chat:  Number(d.consultation_fee_chat)  || 25,
      voice: Number(d.consultation_fee_voice) || 30,
      video: Number(d.consultation_fee_video) || 40,
    },
    documentServices: d.document_services ?? [],
    availabilitySlots: d.availability_slots ?? {},
    reviews: d.reviews ?? [],
  }
}

/**
 * What clients have said about a lawyer: consultation reviews and document-order
 * ratings together. Both the public profile and the lawyer's own dashboard use
 * this, so they always agree.
 */
async function ratingOf(lawyerId: string) {
  const [{ data: consReviews }, { data: orderRatings }] = await Promise.all([
    supabase.from('reviews').select('rating, comment, created_at').eq('target_type', 'lawyer').eq('target_id', lawyerId),
    supabase.from('service_orders').select('rating, rating_comment, rated_at').eq('assigned_lawyer_id', lawyerId).not('rating', 'is', null),
  ])
  return aggregateLawyerRating([
    ...(consReviews ?? []).map(r => ({ rating: Number(r.rating), comment: r.comment, source: 'consultation' as const, createdAt: r.created_at })),
    ...(orderRatings ?? []).map(r => ({ rating: Number(r.rating), comment: r.rating_comment, source: 'order' as const, createdAt: r.rated_at })),
  ])
}

/** Whether money is on its way to this lawyer at this moment. What the payment was
 *  worked out from must not change underneath it. */
async function payoutInFlight(lawyerId: string): Promise<boolean> {
  const { data, error } = await supabase
    .from('payouts').select('id').eq('lawyer_id', lawyerId).eq('status', 'processing').limit(1)
  if (error) throw error
  return (data ?? []).length > 0
}

// ── GET /api/lawyers/me ───────────────────────────────────────────────────────
// Returns the logged-in lawyer's full profile including onboarding + verification status.
// Used by frontend to: (1) gate onboarding redirect, (2) show dashboard status banner.
router.get('/me', async (req: Request, res: Response) => {
  try {
    const user = await getAuthUser(req)
    if (!user) return res.status(401).json({ error: 'Not authenticated' })
    if (user.role !== 'lawyer') {
      return res.status(403).json({ error: 'Not a lawyer account' })
    }

    const { data, error } = await supabase
      .from('lawyer_profiles')
      .select('*')
      .eq('account_id', user.id)
      .single()

    if (error || !data) {
      // Profile row may not exist yet (signup just completed)
      return res.json({
        onboarding_complete: false,
        verification_status: 'pending_signup',
        is_online: false,
        profile: null,
      })
    }
    // Two different questions, so both are sent: `is_online` is what the
    // advocate chose and what the switch shows; `online` is whether a client
    // can reach them right now. Seeding the switch from the lease would stop
    // the heartbeat ever running after a crashed tab.
    return res.json({
      onboarding_complete:  data.onboarding_complete ?? false,
      verification_status:  data.verification_status ?? 'pending_signup',
      rejection_reason:     data.rejection_reason ?? null,
      is_online: data.is_online ?? false,
      online:    isLive(data.is_online, data.last_seen_at),
      profile: mapRow(data),
    })
  } catch (err) {
    console.error('[lawyers/me] error:', err)
    return res.status(500).json({ error: 'Internal server error' })
  }
})

// ── GET /api/lawyers/me/stats ────────────────────────────────────────────────
/**
 * Real figures for the portal's headline cards.
 *
 * They were showing lawyer_profiles.cases_handled — a static profile field
 * nothing increments — and two literal em dashes. So a lawyer who had just
 * finished three consultations was told they had handled none, which reads as
 * the platform losing their work rather than as a stale placeholder.
 *
 * Everything here is counted at request time. Nothing is
 * cached and nothing is denormalised onto the profile, because a counter that
 * has to be kept in step is a counter that eventually is not.
 *
 * MUST be registered before GET /:slug.
 */
router.get('/me/stats', async (req: Request, res: Response) => {
  try {
    const user = await getAuthUser(req)
    if (!user) return res.status(401).json({ error: 'Not authenticated' })
    if (user.role !== 'lawyer') return res.status(403).json({ error: 'Not a lawyer account' })

    // Only completed ones count. A call nobody answered is not work done, and
    // billing already treats it that way.
    const [monthRes, docsRes, allRes, rating, profileRes] = await Promise.all([
      // Earnings here are the advocate's GROSS (lib/payout.ts) — welcome-credit time
      // already removed — not the client's bill.
      supabase.rpc('lawyer_month_totals', { p_lawyer_id: user.id }),
      // Documents the client accepted this month.
      supabase.rpc('lawyer_month_documents', { p_lawyer_id: user.id }),
      supabase
        .from('consultations')
        .select('id', { count: 'exact', head: true })
        .eq('lawyer_id', user.id)
        .eq('status', 'completed'),
      ratingOf(user.id),
      supabase
        .from('lawyer_profiles')
        .select('pan_number')
        .eq('account_id', user.id)
        .maybeSingle(),
    ])
    if (monthRes.error) throw monthRes.error
    if (docsRes.error) throw docsRes.error
    const month = monthRes.data as { consultations: number; seconds: number; by_commission: { percent: number; earnings: number }[] }

    // Gross is what the advocate earned; net is what reaches them after the
    // commission and TDS. Run it through buildCombinedPayout — the same arithmetic as
    // a payout cycle, from the one module that owns it — so the dashboard card
    // and the payout statement can never disagree.
    const hasPan = isPan(profileRes.data?.pan_number)
    const consultations = {
      lawyerId: user.id,
      consultations: month.by_commission.map(c => ({ earningsRupees: Number(c.earnings), commissionPercent: Number(c.percent) })),
      documentOrders: [] as DocumentOrderEarning[],
      consultationCount: month.consultations,
      hasPan,
      hasBankDetails: true, // irrelevant to the figures; only affects payout status
    }
    const payout = buildCombinedPayout(consultations)
    const documentOrders = (docsRes.data as { amount_paise: number; fee_rate: number }[])
      .map(d => ({ priceRupees: d.amount_paise / 100, feeRate: Number(d.fee_rate) }))
    const all = buildCombinedPayout({ ...consultations, documentOrders })

    return res.json({
      consultationsThisMonth: month.consultations,
      totalHandled: allRes.count ?? 0,
      minutesThisMonth: Math.round(month.seconds / 60),
      // What reaches the advocate from everything this month: consultations and
      // accepted documents, after commission and TDS.
      earnedThisMonth: all.netAmount,
      documentsThisMonth: documentOrders.length,
      documentNetThisMonth: Math.round((all.netAmount - payout.netAmount) * 100) / 100,
      // The rest are consultations only, as the apps label them.
      grossThisMonth: payout.grossAmount,
      netThisMonth: payout.netAmount,
      platformFeeThisMonth: payout.platformFee,
      tdsThisMonth: payout.tdsAmount,
      tdsRate: hasPan ? 10 : 20,
      avgRating: rating.avgRating,
      reviewCount: rating.reviewCount,
    })
  } catch (err) {
    console.error('[lawyers/me/stats]', err)
    return res.status(500).json({ error: 'Internal server error' })
  }
})

// ── GET /api/lawyers/settings ────────────────────────────────────────────────
/**
 * What the lawyer can edit about themselves.
 *
 * The settings page has been calling this and PATCH /settings since it was
 * written, and neither existed: the GET 404'd into a catch that returned null,
 * so the form rendered empty, and Save 404'd silently. This is that endpoint.
 *
 * Everything here is read straight from lawyer_profiles and accounts — the same
 * rows the public directory and the admin portal read — so a change made here
 * shows up in both without anything needing to be copied across.
 *
 * MUST be registered before GET /:slug, or "settings" is read as a slug.
 */
router.get('/settings', async (req: Request, res: Response) => {
  try {
    const user = await getAuthUser(req)
    if (!user) return res.status(401).json({ error: 'Not authenticated' })
    if (user.role !== 'lawyer') return res.status(403).json({ error: 'Not a lawyer account' })

    const { data, error } = await supabase
      .from('lawyer_profiles').select('*').eq('account_id', user.id).maybeSingle()
    if (error) throw error
    if (!data) return res.status(404).json({ error: 'Complete onboarding first' })

    const { data: bank } = await supabase
      .from('lawyer_bank_details')
      .select('account_holder_name, ifsc_code, bank_name, account_number_last4')
      .eq('lawyer_id', user.id)
      .maybeSingle()

    return res.json({
      firstName:            data.first_name ?? '',
      lastName:             data.last_name ?? '',
      bio:                  data.bio ?? null,
      firmName:             data.firm_name ?? null,
      profilePhotoUrl:      data.profile_photo_url ?? null,
      languages:            data.languages ?? [],
      courtsPracticed:      data.courts_practiced ?? [],
      linkedinUrl:          data.linkedin_url ?? null,
      websiteUrl:           data.website_url ?? null,
      draftingEnabled:      (data.document_services ?? []).includes('drafting'),
      verificationEnabled:  (data.document_services ?? []).includes('verification'),
      consultationEnabled:  (data.consultation_types ?? []).length > 0,
      consultationTypes:    data.consultation_types ?? [],
      // Three rates, because the client pays a different price per channel and
      // the booking widget has always shown them separately.
      // 25, not 20: the settings form enforces a ₹25/min floor, so a fallback
      // of 20 produced a value the form immediately rejected — disabling Save
      // for any lawyer who had never set a rate, with nothing on screen to
      // explain why the button did nothing.
      feeChat:              Number(data.consultation_fee_chat)  || 25,
      feeVoice:             Number(data.consultation_fee_voice) || 30,
      feeVideo:             Number(data.consultation_fee_video) || 40,
      bankAccountName:      bank?.account_holder_name ?? null,
      bankIfsc:             bank?.ifsc_code ?? null,
      bankName:             bank?.bank_name ?? null,
      bankAccountNumberMasked: bank?.account_number_last4 ? `••••${bank.account_number_last4}` : null,
      upiId:                data.upi_id ?? null,
      gstNumber:            data.gst_number ?? null,
      panNumber:            data.pan_number ?? null,
    })
  } catch (err) {
    console.error('[lawyers/settings GET]', err)
    return res.status(500).json({ error: 'Internal server error' })
  }
})

// ── PATCH /api/lawyers/settings ──────────────────────────────────────────────
/**
 * Only the fields present in the body are written, so the form can send a
 * partial update without blanking everything it did not include.
 *
 * verification_status is deliberately untouched: a lawyer editing their own
 * rate or photo is not re-applying, and must not be able to move themselves
 * through the approval queue.
 */
router.patch('/settings', validateBody(lawyerSettingsUpdateSchema), async (req: Request, res: Response) => {
  try {
    const user = await getAuthUser(req)
    if (!user) return res.status(401).json({ error: 'Not authenticated' })
    if (user.role !== 'lawyer') return res.status(403).json({ error: 'Not a lawyer account' })

    const b = req.body as Record<string, unknown>
    const update: Record<string, unknown> = { updated_at: new Date().toISOString() }

    const { data: current, error: currentErr } = await supabase
      .from('lawyer_profiles').select('profile_photo_url, pan_number').eq('account_id', user.id).maybeSingle()
    if (currentErr) throw currentErr

    // The form sends back everything it was given, so what is already stored is
    // let through whatever it is; only a new value has to earn its place.
    if (b.profilePhotoUrl && b.profilePhotoUrl !== current?.profile_photo_url
        && !isLawyerFile(b.profilePhotoUrl, user.id, 'profile_photo')) {
      return res.status(400).json({ error: 'Upload your profile photo again.', code: 'INVALID_FILE' })
    }

    // The PAN decides whether tax is deducted at 10% or 20%.
    if (b.panNumber !== undefined && (b.panNumber || null) !== (current?.pan_number?.trim().toUpperCase() || null)) {
      if (b.panNumber && !isPan(b.panNumber)) {
        return res.status(400).json({ error: 'Enter a valid PAN like ABCDE1234F', code: 'INVALID_PAN' })
      }
      if (await payoutInFlight(user.id)) {
        return res.status(409).json({
          error: 'A payout is being sent right now. Your PAN can be changed once it completes.', code: 'PAYOUT_IN_PROGRESS',
        })
      }
    }

    // Where payouts go is changed as a whole or not at all, with the account
    // number, in PUT /me/bank-details. Said out loud rather than ignored: a
    // lawyer must not leave this form believing their account was changed.
    if (b.bankAccountName !== undefined || b.bankIfsc !== undefined) {
      const { data: bank, error: bankErr } = await supabase
        .from('lawyer_bank_details').select('account_holder_name, ifsc_code').eq('lawyer_id', user.id).maybeSingle()
      if (bankErr) throw bankErr
      const differs = (sent: unknown, stored: string | null | undefined) =>
        sent !== undefined && String(sent ?? '').toUpperCase() !== (stored ?? '').trim().toUpperCase()
      if (differs(b.bankAccountName, bank?.account_holder_name) || differs(b.bankIfsc, bank?.ifsc_code)) {
        return res.status(400).json({
          error: 'Bank details cannot be changed here. Update them, with the full account number, under payout details.',
          code: 'USE_BANK_DETAILS',
        })
      }
    }

    const map: [string, string][] = [
      ['firstName', 'first_name'], ['lastName', 'last_name'],
      ['bio', 'bio'], ['firmName', 'firm_name'],
      ['profilePhotoUrl', 'profile_photo_url'],
      ['languages', 'languages'], ['courtsPracticed', 'courts_practiced'],
      ['linkedinUrl', 'linkedin_url'], ['websiteUrl', 'website_url'],
      ['consultationTypes', 'consultation_types'],
      ['feeChat', 'consultation_fee_chat'],
      ['feeVoice', 'consultation_fee_voice'],
      ['feeVideo', 'consultation_fee_video'],
      ['upiId', 'upi_id'], ['gstNumber', 'gst_number'], ['panNumber', 'pan_number'],
    ]
    for (const [from, to] of map) {
      if (b[from] !== undefined) update[to] = b[from]
    }
    // An emptied box is no PAN, not a blank one.
    if (update.pan_number === '') update.pan_number = null

    if (b.draftingEnabled !== undefined || b.verificationEnabled !== undefined) {
      const services: string[] = []
      if (b.draftingEnabled) services.push('drafting')
      if (b.verificationEnabled) services.push('verification')
      update.document_services = services
    }

    const { error } = await supabase
      .from('lawyer_profiles').update(update).eq('account_id', user.id)
    if (error) throw error

    // The display name lives in two places — the profile row the directory
    // reads and the account row the portal greets them by. Leaving one behind
    // renames them on the public site but not in their own header.
    if (b.firstName !== undefined || b.lastName !== undefined) {
      const nameUpdate: Record<string, unknown> = {}
      if (b.firstName !== undefined) nameUpdate.first_name = b.firstName
      if (b.lastName !== undefined) nameUpdate.last_name = b.lastName
      await supabase.from('accounts').update(nameUpdate).eq('id', user.id)
    }

    return res.json({ ok: true })
  } catch (err) {
    console.error('[lawyers/settings PATCH]', err)
    return res.status(500).json({ error: 'Internal server error' })
  }
})

// ── GET /api/lawyers/:slug/photo ─────────────────────────────────────────────
/**
 * Redirects to a freshly signed URL for the lawyer's profile photo.
 *
 * profile_photo_url holds a storage path, not a link: uploads go to the private
 * legalx-lawyer-docs bucket, which a browser cannot read. Handing that path to
 * an <img> is why an uploaded photo never appeared and the page kept showing
 * initials.
 *
 * Signed on demand rather than stored, because a signed URL expires and a
 * profile photo has to keep working. Public by design — this is the picture the
 * directory shows — so no auth, but it only ever resolves the photo column and
 * nothing else in the bucket.
 */
router.get('/:slug/photo', async (req: Request, res: Response) => {
  try {
    const { data } = await supabase
      .from('lawyer_profiles')
      .select('profile_photo_url')
      .eq('account_id', String(req.params.slug))
      .maybeSingle()

    const path = data?.profile_photo_url
    if (!path) return res.status(404).json({ error: 'No photo' })

    // Already a full URL (an older record, or an external avatar) — pass it on.
    if (/^https?:\/\//i.test(path)) return res.redirect(302, path)

    // Anyone can ask for this, and the bucket also holds identity documents.
    if (!isLawyerFile(path, String(req.params.slug).toLowerCase(), 'profile_photo')) {
      return res.status(404).json({ error: 'No photo' })
    }

    const { data: signed, error } = await supabase.storage
      .from('legalx-lawyer-docs')
      .createSignedUrl(path, 3600)

    if (error || !signed?.signedUrl) {
      console.error('[lawyers/photo] sign failed', error)
      return res.status(404).json({ error: 'No photo' })
    }

    // Shorter than the signature's own life, so a cached redirect can never
    // outlive the URL it points at.
    res.set('Cache-Control', 'public, max-age=1800')
    return res.redirect(302, signed.signedUrl)
  } catch (err) {
    console.error('[lawyers/photo]', err)
    return res.status(404).json({ error: 'No photo' })
  }
})

// ── PATCH /api/lawyers/me/status ─────────────────────────────────────────────
// Lawyer toggles online / offline availability. MUST be before GET /:slug.
router.patch('/me/status', async (req: Request, res: Response) => {
  try {
    const user = await getAuthUser(req)
    if (!user) return res.status(401).json({ error: 'Not authenticated' })
    if (user.role !== 'lawyer') {
      return res.status(403).json({ error: 'Only lawyers can update availability status' })
    }

    // Accept either spelling. The portal used to send `is_online` while this
    // route only read `isOnline`, so every toggle 400'd and the UI rolled the
    // switch straight back to offline. Tolerating both means an older cached
    // bundle keeps working after deploy.
    const raw = req.body?.isOnline ?? req.body?.is_online
    if (typeof raw !== 'boolean') {
      return res.status(400).json({ error: 'isOnline must be a boolean' })
    }
    const isOnline = raw

    // Going offline ends the lease now rather than letting it lapse.
    const now = new Date().toISOString()
    const { error: updateError } = await supabase
      .from('lawyer_profiles')
      .update({
        is_online: isOnline,
        last_seen_at: isOnline ? now : null,
        updated_at: now,
      })
      .eq('account_id', user.id)

    if (updateError) {
      console.error('[lawyers/me/status] DB error:', updateError.message)
      return res.status(500).json({ error: 'Failed to update availability status' })
    }

    return res.json({
      isOnline,
      message: `Status set to ${isOnline ? 'online' : 'offline'}`,
      // Sent, not hardcoded, so the window can be retuned without a new bundle.
      heartbeatIntervalMs: HEARTBEAT_INTERVAL_MS,
      presenceWindowMs: PRESENCE_WINDOW_MS,
    })
  } catch (err) {
    console.error('[lawyers/me/status] Unexpected error:', err)
    return res.status(500).json({ error: 'Internal server error' })
  }
})

// ── GET /api/lawyers/payouts ─────────────────────────────────────────────────
/**
 * The advocate's own payout history. The portal has called this since it was
 * built; it never existed, so every dashboard load spent a round trip on a 404
 * that `/:slug` answered by looking up a lawyer named "payouts".
 *
 * MUST stay above GET /:slug, which would otherwise swallow it.
 */
router.get('/payouts', async (req: Request, res: Response) => {
  try {
    const user = await getAuthUser(req)
    if (!user) return res.status(401).json({ error: 'Not authenticated' })
    if (user.role !== 'lawyer') return res.status(403).json({ error: 'Not a lawyer account' })

    const [{ data: rows }, { data: profile }] = await Promise.all([
      supabase
        .from('payouts')
        .select('id, period_start, period_end, gross_amount, tds_amount, platform_fee, net_amount, status, hold_reason, transaction_count')
        .eq('lawyer_id', user.id)
        .order('period_start', { ascending: false })
        .limit(24),
      supabase.from('lawyer_profiles').select('pan_number').eq('account_id', user.id).maybeSingle(),
    ])

    const payouts = rows ?? []
    const hasPan = isPan(profile?.pan_number)
    // lawyer_bank_details is keyed on lawyer_id — the writes elsewhere in this
    // file (upsert at .eq('lawyer_id')) only populate that column, so a filter
    // on account_id returns nothing for every record created since the
    // 20260101000000 baseline migrated the two columns together. The payouts
    // card then reported "No bank details on file" for advocates who had added
    // theirs, and they couldn't tell why. [P1-C2]
    const { data: bank } = await supabase
      .from('lawyer_bank_details')
      .select('id')
      .eq('lawyer_id', user.id)
      .limit(1)

    const cycles = payouts.map(p => ({
      id: p.id,
      periodStart: p.period_start,
      periodEnd: p.period_end,
      // Not broken out per source yet — the payout row carries one gross
      // figure. Reported as consultation earnings rather than invented splits.
      consultationEarnings: Number(p.gross_amount) || 0,
      draftingEarnings: 0,
      verificationEarnings: 0,
      platformFee: Number(p.platform_fee) || 0,
      grossAmount: Number(p.gross_amount) || 0,
      tdsAmount: Number(p.tds_amount) || 0,
      netAmount: Number(p.net_amount) || 0,
      // 'held' is a real state an advocate sees — a payout with no bank
      // account to send it to. Narrowing the type hid it and left them
      // looking at a pending payout that would never move.
      status: p.status as PayoutStatus,
      holdReason: p.hold_reason ?? null,
      transactionCount: Number(p.transaction_count) || 0,
    }))

    return res.json({
      currentCyclePending: cycles
        .filter(c => c.status === 'pending' || c.status === 'processing')
        .reduce((sum, c) => sum + c.netAmount, 0),
      heldAmount: cycles
        .filter(c => c.status === 'held')
        .reduce((sum, c) => sum + c.netAmount, 0),
      totalEarned: cycles
        .filter(c => c.status === 'paid')
        .reduce((sum, c) => sum + c.netAmount, 0),
      // Without a PAN on file, TDS is withheld at the higher statutory rate.
      hasPan,
      tdsRate: hasPan ? 10 : 20,
      // Nothing can be sent without an account, so the portal can say so
      // before a cycle closes rather than after it is held.
      hasBankDetails: Boolean(bank && bank.length > 0),
      cycles,
    })
  } catch (err) {
    console.error('[lawyers/payouts] error:', err)
    return res.status(500).json({ error: 'Internal server error' })
  }
})

// ── GET /api/lawyers/me/bank-details ─────────────────────────────────────────
/**
 * Where an advocate's payouts are sent. [PAY-08]
 *
 * The account number comes back masked. It is stored in full because a payout
 * file needs it, but a screen does not — and an account number on a screen is
 * an account number in a screenshot, a support ticket and a log.
 */
router.get('/me/bank-details', async (req: Request, res: Response) => {
  try {
    const user = await getAuthUser(req)
    if (!user) return res.status(401).json({ error: 'Not authenticated' })
    if (user.role !== 'lawyer') return res.status(403).json({ error: 'Not a lawyer account' })

    const { data, error } = await supabase
      .from('lawyer_bank_details')
      .select('id, account_holder_name, account_number_last4, ifsc_code, bank_name, updated_at')
      .eq('lawyer_id', user.id)
      .maybeSingle()
    if (error) throw error

    if (!data) {
      return res.json({ bankDetails: null, payoutsBlocked: true })
    }

    return res.json({
      bankDetails: {
        id: data.id,
        beneficiary: data.account_holder_name,
        // Built from the stored last four, so reading payout details never
        // decrypts the account number — that happens only in the admin export.
        accountNumberMasked: data.account_number_last4 ? `••••${data.account_number_last4}` : null,
        ifsc: data.ifsc_code,
        bankName: data.bank_name,
        addedAt: data.updated_at,
      },
      payoutsBlocked: false,
    })
  } catch (err) {
    logger.error({ err }, '[lawyers/bank-details] read failed')
    return res.status(500).json({ error: 'Internal server error' })
  }
})

// ── PUT /api/lawyers/me/bank-details ─────────────────────────────────────────
/**
 * Replaces the advocate's payout account.
 *
 * Deliberately not editable field by field: a half-applied change — new
 * account number against an old IFSC — is a payment that bounces or, worse,
 * reaches someone else.
 */
router.put('/me/bank-details', async (req: Request, res: Response) => {
  try {
    const user = await getAuthUser(req)
    if (!user) return res.status(401).json({ error: 'Not authenticated' })
    if (user.role !== 'lawyer') return res.status(403).json({ error: 'Not a lawyer account' })

    const input = {
      beneficiary: String(req.body?.beneficiary ?? ''),
      accountNumber: String(req.body?.accountNumber ?? '').replace(/\s/g, ''),
      ifsc: String(req.body?.ifsc ?? '').replace(/\s/g, ''),
      bankName: String(req.body?.bankName ?? ''),
    }

    const errors = validateBankDetails(input)
    if (errors.length > 0) {
      return res.status(400).json({ error: errors[0], errors })
    }

    // A payout already being sent is going to the account on file at the time
    // it was queued. Changing it underneath would not redirect that payment
    // and would make the record disagree with where the money went.
    if (await payoutInFlight(user.id)) {
      return res.status(409).json({
        error: 'A payout is being sent right now. Bank details can be changed once it completes.',
      })
    }

    // One row per advocate — lawyer_bank_details.lawyer_id is unique — so this
    // upserts rather than accumulating. The account number is encrypted into
    // account_number_enc and only its last four digits are kept in the clear,
    // for display. The plaintext is neither stored nor logged.
    const { data, error } = await supabase
      .from('lawyer_bank_details')
      .upsert({
        lawyer_id: user.id,
        account_holder_name: input.beneficiary.trim(),
        account_number_enc: encryptField(input.accountNumber),
        account_number_last4: last4(input.accountNumber),
        ifsc_code: input.ifsc.toUpperCase(),
        bank_name: input.bankName.trim(),
        updated_at: new Date().toISOString(),
      }, { onConflict: 'lawyer_id' })
      .select('id, account_holder_name, account_number_last4, ifsc_code, bank_name, updated_at')
      .single()
    if (error) throw error

    // Anything held only for want of an account can now be queued.
    const { error: releaseErr } = await supabase
      .from('payouts')
      .update({ status: 'pending', hold_reason: null, updated_at: new Date().toISOString() })
      .eq('lawyer_id', user.id)
      .eq('status', 'held')
      .eq('hold_reason', 'No bank details on file')
    if (releaseErr) {
      logger.error({ err: releaseErr, lawyerId: user.id }, '[lawyers/bank-details] could not release held payouts')
    }

    logger.info({ lawyerId: user.id }, '[lawyers/bank-details] updated')

    return res.json({
      bankDetails: {
        id: data.id,
        beneficiary: data.account_holder_name,
        accountNumberMasked: data.account_number_last4 ? `••••${data.account_number_last4}` : null,
        ifsc: data.ifsc_code,
        bankName: data.bank_name,
        addedAt: data.updated_at,
      },
      payoutsBlocked: false,
    })
  } catch (err) {
    logger.error({ err }, '[lawyers/bank-details] write failed')
    return res.status(500).json({ error: 'Internal server error' })
  }
})

/** One service as the advocate's settings screen shows it, set up or not. */
function publicOffering(doc: { slug: string; title: string }, o: any, feeRate: number) {
  const pricePaise = o?.price_paise ?? null
  return {
    slug: doc.slug,
    title: doc.title,
    govtDutyNote: govtDutyNote(doc.slug),
    enabled: o?.enabled ?? false,
    pricePaise,
    priceRupees: pricePaise != null ? pricePaise / 100 : null,
    turnaroundDays: o?.turnaround_days ?? null,
    takeHome: pricePaise != null ? takeHomeDisclosure(pricePaise, feeRate) : null,
    updatedAt: o?.updated_at ?? null,
  }
}

// ── GET /api/lawyers/me/document-offerings ───────────────────────────────────
/**
 * The advocate's pricing for all 8 document services — every service listed,
 * whether or not they have set it up, so the settings screen can show the full
 * menu. "You will receive ₹X" is the 80% take-home; the government fee note is
 * carried separately (it is never part of the lawyer's price).
 * MUST be registered before GET /:slug.
 */
router.get('/me/document-offerings', async (req: Request, res: Response) => {
  try {
    const user = await getAuthUser(req)
    if (!user) return res.status(401).json({ error: 'Not authenticated' })
    if (user.role !== 'lawyer') return res.status(403).json({ error: 'Not a lawyer account' })

    const { data, error } = await supabase
      .from('lawyer_document_offerings')
      .select('service_slug, enabled, price_paise, turnaround_days, updated_at')
      .eq('lawyer_id', user.id)
    if (error) throw error

    const cfg = await getSettings()
    const bySlug = new Map((data ?? []).map(o => [o.service_slug, o]))
    return res.json({ offerings: DOCUMENTS.map(doc => publicOffering(doc, bySlug.get(doc.slug), cfg.platform_fee_rate)) })
  } catch (err) {
    logger.error({ err }, '[lawyers/document-offerings GET] failed')
    return res.status(500).json({ error: 'Internal server error' })
  }
})

// ── PUT /api/lawyers/me/document-offerings/:slug ──────────────────────────────
/**
 * Enable/disable a service and set its price (≥ ₹99) and turnaround. Enabling
 * requires both — a half-filled offering must never reach a public list. Merges
 * with any existing row so toggling does not wipe the price. MUST be before
 * GET /:slug.
 */
router.put('/me/document-offerings/:slug', validateBody(documentOfferingUpdateSchema), async (req: Request, res: Response) => {
  try {
    const user = await getAuthUser(req)
    if (!user) return res.status(401).json({ error: 'Not authenticated' })
    if (user.role !== 'lawyer') return res.status(403).json({ error: 'Not a lawyer account' })

    const slug = String(req.params.slug)
    const doc = getDocument(slug)
    if (!doc) return res.status(404).json({ error: 'Unknown service' })

    const body = req.body as { enabled: boolean; pricePaise?: number | null; turnaroundDays?: number | null }

    // Merge with any existing row so a partial update keeps the other fields.
    const { data: existing } = await supabase
      .from('lawyer_document_offerings')
      .select('price_paise, turnaround_days')
      .eq('lawyer_id', user.id).eq('service_slug', slug).maybeSingle()

    const pricePaise = body.pricePaise ?? existing?.price_paise ?? null
    const turnaroundDays = body.turnaroundDays ?? existing?.turnaround_days ?? null

    const cfg = await getSettings()
    if (pricePaise != null && !isValidOfferingPaise(pricePaise, cfg.document_min_price_paise)) {
      return res.status(400).json({ error: `Price must be a whole number of paise, at least ₹${cfg.document_min_price_paise / 100}` })
    }
    if (turnaroundDays != null && !isValidTurnaround(turnaroundDays)) {
      return res.status(400).json({ error: 'Turnaround must be between 1 and 60 days' })
    }
    if (body.enabled && pricePaise == null) {
      return res.status(400).json({ error: 'Set a price before enabling this service', code: 'PRICE_REQUIRED' })
    }
    if (body.enabled && turnaroundDays == null) {
      return res.status(400).json({ error: 'Set a turnaround before enabling this service', code: 'TURNAROUND_REQUIRED' })
    }

    const { data, error } = await supabase
      .from('lawyer_document_offerings')
      .upsert({
        lawyer_id: user.id,
        service_slug: slug,
        enabled: body.enabled,
        price_paise: pricePaise,
        turnaround_days: turnaroundDays,
        updated_at: new Date().toISOString(),
      }, { onConflict: 'lawyer_id,service_slug' })
      .select('service_slug, enabled, price_paise, turnaround_days, updated_at')
      .single()
    if (error) throw error

    return res.json({ offering: publicOffering(doc, data, cfg.platform_fee_rate) })
  } catch (err) {
    logger.error({ err }, '[lawyers/document-offerings PUT] failed')
    return res.status(500).json({ error: 'Internal server error' })
  }
})

// ── POST /api/lawyers/me/heartbeat ───────────────────────────────────────────
/**
 * Renews the lease while the portal is open. Stop calling it and the lease
 * lapses on its own — the absence of a renewal is the signal.
 *
 * It will not bring back an advocate who went offline deliberately: that would
 * re-list someone who left a tab open after clocking off.
 */
router.post('/me/heartbeat', async (req: Request, res: Response) => {
  try {
    const user = await getAuthUser(req)
    if (!user) return res.status(401).json({ error: 'Not authenticated' })
    if (user.role !== 'lawyer') {
      return res.status(403).json({ error: 'Only lawyers have an availability lease' })
    }

    const { data, error } = await supabase
      .from('lawyer_profiles')
      .update({ last_seen_at: new Date().toISOString() })
      .eq('account_id', user.id)
      // Intent only. Also requiring a fresh last_seen_at would mean a lease
      // can only be renewed while still valid, so one sleep longer than the
      // window would make it permanently unrenewable.
      .eq('is_online', true)
      .select('account_id')

    if (error) {
      console.error('[lawyers/me/heartbeat] DB error:', error.message)
      return res.status(500).json({ error: 'Could not renew availability' })
    }

    // Zero rows means they are marked offline, so there is no lease to renew.
    // The portal uses this to correct a switch the server disagrees with.
    const renewed = (data?.length ?? 0) > 0

    return res.json({
      renewed,
      isOnline: renewed,
      heartbeatIntervalMs: HEARTBEAT_INTERVAL_MS,
    })
  } catch (err) {
    console.error('[lawyers/me/heartbeat] Unexpected error:', err)
    return res.status(500).json({ error: 'Internal server error' })
  }
})

// ── POST /api/lawyers/onboarding ─────────────────────────────────────────────
// Saves all 4 pages of onboarding data. Fires two emails:
//   1. Admin: document links for review
//   2. Lawyer: confirmation that documents are under review
router.post('/onboarding', validateBody(lawyerOnboardingSchema), async (req: Request, res: Response) => {
  try {
    const user = await getAuthUser(req)
    if (!user) return res.status(401).json({ error: 'Not authenticated' })
    if (user.role !== 'lawyer') {
      return res.status(403).json({ error: 'Only lawyers can submit onboarding' })
    }

    const {
      // Page 1 — Credentials
      firstName, lastName, phone,
      barCouncilState, barCouncilNumber, enrolmentYear,
      profilePhotoPath, enrolmentCertPath, barIdFrontPath, barIdBackPath,
      govtIdType, govtIdPath,
      // Page 2 — Profile
      bio, firmName, linkedinUrl, websiteUrl,
      languages, courtsPracticed, specializations, primarySpecialization, yearsExperience,
      // Page 3 — Services & Pricing
      consultationTypes, feeChat, feeVoice, feeVideo,
      documentServices, availabilitySlots,
      // Page 4 — Payout & Trust
      bankAccountNumber, bankIfsc, bankName, upiId, panNumber, gstNumber,
      notableAchievements, certifications,
    } = req.body

    // Before anything is signed or saved: these paths came from the browser.
    const files: [LawyerDocType, unknown][] = [
      ['profile_photo', profilePhotoPath], ['enrolment_cert', enrolmentCertPath],
      ['bar_id_front', barIdFrontPath], ['bar_id_back', barIdBackPath], ['govt_id', govtIdPath],
    ]
    const wrong = files.find(([type, path]) => path && !isLawyerFile(path, user.id, type))
    if (wrong) {
      return res.status(400).json({ error: `Upload your ${wrong[0].replace(/_/g, ' ')} again.`, code: 'INVALID_FILE' })
    }

    // Build signed URLs for admin email — non-fatal if storage fails
    const signedUrls: Record<string, string> = {}
    try {
      const docPaths: Record<string, string | undefined> = {
        enrolment_cert: enrolmentCertPath,
        bar_id_front:   barIdFrontPath,
        bar_id_back:    barIdBackPath,
        govt_id:        govtIdPath,
        ...(profilePhotoPath ? { profile_photo: profilePhotoPath } : {}),
      }
      for (const [key, path] of Object.entries(docPaths)) {
        if (!path) continue
        const { data } = await supabase.storage
          .from('legalx-lawyer-docs')
          .createSignedUrl(path, 86400)
        if (data?.signedUrl) signedUrls[key] = data.signedUrl
      }
    } catch (storageErr) {
      // Non-fatal — onboarding still saves; admin gets doc paths in email
      logger.warn({ err: storageErr }, 'onboarding: signed URL generation failed (non-fatal)')
    }

    // ── Step 1: Upsert lawyer_profiles (no bank cols — those go to lawyer_bank_details) ──
    const { error: upsertError } = await supabase
      .from('lawyer_profiles')
      .upsert({
        account_id:          user.id,
        // email & phone may not exist in older schema — spread conditionally
        ...(user.email   ? { email: user.email } : {}),
        ...(firstName    ? { first_name: firstName } : {}),
        ...(lastName     ? { last_name: lastName }   : {}),
        ...(phone        ? { phone }                 : {}),
        // Page 1 — Credentials
        bar_council_state:   barCouncilState,
        bar_council_number:  barCouncilNumber,
        enrolment_year:      enrolmentYear ? Number(enrolmentYear) : null,
        profile_photo_url:   profilePhotoPath ?? null,
        // Note: enrolment_cert_url / bar_id_*_url / govt_id_url columns are added
        // via migration. If not yet applied, they are skipped gracefully here and
        // stored in signedUrls for admin review via email only.
        ...(enrolmentCertPath ? { enrolment_cert_url: enrolmentCertPath } : {}),
        ...(barIdFrontPath    ? { bar_id_front_url:   barIdFrontPath }    : {}),
        ...(barIdBackPath     ? { bar_id_back_url:    barIdBackPath }     : {}),
        ...(govtIdPath        ? { govt_id_url:        govtIdPath }        : {}),
        govt_id_type:        govtIdType ?? null,
        // Page 2 — Profile
        bio:                 bio ?? null,
        firm_name:           firmName ?? null,
        linkedin_url:        linkedinUrl ?? null,
        website_url:         websiteUrl ?? null,
        courts_practiced:    Array.isArray(courtsPracticed) ? courtsPracticed : [],
        years_experience:    yearsExperience ? Number(yearsExperience) : 0,
        // languages/specializations/primary_specialization may be missing in older schema
        ...(languages      ? { languages }                                                            : {}),
        ...(specializations ? { specializations }                                                    : {}),
        ...(specializations ? { primary_specialization: primarySpecialization ?? specializations?.[0] ?? 'General Practice' } : {}),
        // Page 3 — Services
        consultation_types:     Array.isArray(consultationTypes) ? consultationTypes : ['chat', 'voice', 'video'],
        consultation_fee_chat:  feeChat  ? Number(feeChat)  : 20,
        consultation_fee_voice: feeVoice ? Number(feeVoice) : 30,
        consultation_fee_video: feeVideo ? Number(feeVideo) : 40,
        document_services:   Array.isArray(documentServices) ? documentServices : [],
        availability_slots:  (availabilitySlots && typeof availabilitySlots === 'object') ? availabilitySlots : {},
        // Page 4 — Payout (upi_id, pan, gst live on lawyer_profiles; bank rows go to lawyer_bank_details)
        upi_id:              upiId ?? null,
        pan_number:          panNumber ?? null,
        gst_number:          gstNumber ?? null,
        notable_achievements: notableAchievements ?? null,
        certifications:      certifications ?? null,
        // Status
        onboarding_complete: true,
        verification_status: 'pending_verification',
        updated_at:          new Date().toISOString(),
      }, { onConflict: 'account_id' })

    if (upsertError) {
      logger.error({ err: upsertError }, 'onboarding: profile upsert failed')
      return res.status(500).json({ error: 'Failed to save onboarding data. Please try again.' })
    }

    // ── Step 2: Upsert bank details into lawyer_bank_details ──
    // Real schema: lawyer_id, account_holder_name, ifsc_code, bank_name
    // account_number_enc is NOT NULL, so a bank row can only be created once an
    // account number is supplied. Encrypt it; keep only the last four in clear.
    if (bankAccountNumber?.trim()) {
      try {
        const acct = bankAccountNumber.trim()
        const { error: bankError } = await supabase
          .from('lawyer_bank_details')
          .upsert({
            lawyer_id:            user.id,
            account_holder_name:  bankName?.trim() || `${firstName ?? ''} ${lastName ?? ''}`.trim() || 'Unknown',
            account_number_enc:   encryptField(acct),
            account_number_last4: last4(acct),
            ifsc_code:            bankIfsc?.trim().toUpperCase() ?? null,
            bank_name:            bankName?.trim() ?? null,
            updated_at:           new Date().toISOString(),
          }, { onConflict: 'lawyer_id' })

        if (bankError) {
          logger.warn({ err: bankError }, 'onboarding: bank details upsert failed (non-fatal)')
        }
      } catch (bankErr) {
        logger.warn({ err: bankErr }, 'onboarding: bank details step threw (non-fatal)')
      }
    }

    // Fire emails — non-blocking
    const fullName = `${firstName} ${lastName}`.trim()
    sendLawyerDocsSubmittedAdmin({
      name:           fullName,
      email:          user.email!,
      barState:       barCouncilState,
      barNumber:      barCouncilNumber,
      enrolmentYear:  enrolmentYear,
      signedUrls,
      lawyerId:       user.id,
    }).catch(err => logger.error({ err }, 'onboarding: admin notification email failed'))

    sendLawyerDocsReceivedConfirmation(user.email!, firstName).catch(err => logger.error({ err }, 'onboarding: lawyer confirmation email failed'))

    return res.json({ ok: true, message: 'Onboarding complete. Documents submitted for review.' })
  } catch (err) {
    logger.error({ err }, 'onboarding: unexpected error')
    return res.status(500).json({ error: 'Internal server error' })
  }
})

// ── GET /api/lawyers ─────────────────────────────────────────────────────────
/**
 * `?onlineOnly=true` filters in the database rather than fetching every
 * verified row and dropping most of them in JS. Same rule as isLive(), just
 * expressed as a timestamp the planner can use.
 */
router.get('/', async (req: Request, res: Response) => {
  try {
    let query = supabase
      .from('lawyer_profiles')
      .select('*')
      .eq('verification_status', 'verified')

    if (req.query.onlineOnly === 'true') {
      query = query
        .eq('is_online', true)
        .gte('last_seen_at', presenceCutoffIso())
    }

    const { data, error } = await query
      .order('avg_rating', { ascending: false })

    if (error) throw error
    return res.json({ lawyers: (data ?? []).map(mapRow) })
  } catch (err) {
    // An empty list would say that LegalX has no advocates. [BUG-058]
    logger.error(errorInfo(err), '[lawyers] directory failed')
    return res.status(503).json({ error: 'Service temporarily unavailable', code: 'DIRECTORY_UNAVAILABLE' })
  }
})

// ── GET /api/lawyers/:slug ───────────────────────────────────────────────────
// MUST be last — wildcard would otherwise intercept /me and /me/status
router.get('/:slug', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { slug } = req.params
    if (slug === 'me') return res.status(400).json({ error: 'Use /api/lawyers/me' })

    const { data, error } = await supabase
      .from('lawyer_profiles')
      .select('*')
      .eq('account_id', slug)
      .single()

    if (error || !data) return res.status(404).json({ error: 'Lawyer not found' })

    // Only a verified lawyer is public. The same answer as for one who does not
    // exist, so the page does not announce a suspension.
    if (data.verification_status !== 'verified') {
      const viewer = await getAuthUser(req)
      if (viewer?.id !== data.account_id && viewer?.role !== 'admin') {
        return res.status(404).json({ error: 'Lawyer not found' })
      }
    }

    const agg = await ratingOf(data.account_id)

    const lawyer = mapRow(data)
    lawyer.rating = agg.avgRating ?? 0
    lawyer.reviewCount = agg.reviewCount
    lawyer.reviews = agg.reviews
    return res.json({ lawyer })
  } catch (err) {
    next(err)
  }
})

export default router
