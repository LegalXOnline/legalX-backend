import { Router, Request, Response } from 'express'
import { supabase } from '../lib/supabase'
import { generateAgoraToken, userIdToUid } from '../lib/agoraToken'
import { validateBody, messageSendSchema } from '../lib/validation'
import { createNotifications } from '../lib/notify'
import { logger } from '../lib/logger'
import { notifyAllDevices } from '../lib/push'
import { getAuthUser } from '../lib/auth'
import { isLive } from '../lib/presence'
import {
  decidePresence, fundingOf, isPaidForLawyer, LAWYER_UNPAID_MINUTES,
  agoraTokenTtlSeconds, canContinueConsultation, canAcceptConsultation,
  consultationBudget, consultationCharge, PLATFORM_FEE_PAISE, type ChargeRow, EXHAUSTION_GRACE_SECONDS, MAX_HELD_MINUTES,
  type ClockRow, type ConsultationBudget,
} from '../lib/consultation'
import { extendConsultation } from '../lib/holdExtension'
import { errorInfo } from '../lib/errorInfo'
import { z } from 'zod'

const router = Router()

// Re-exported: orders.ts mints its in-order call tokens through here.
export { generateAgoraToken, userIdToUid }

// ── Zod schemas ───────────────────────────────────────────────────────────────
const initiateSchema = z.object({
  lawyerId: z.string().uuid(),
  type: z.enum(['chat', 'voice', 'video']),
  maxMinutes: z.number().int().min(5).max(120).default(30),
})

// ── POST /api/consultations/initiate ─────────────────────────────────────────
// Reserves the minutes from the client's LX coins and rings the advocate. Coins
// are the only way to pay for a consultation; a card only ever tops them up.
router.post('/initiate', validateBody(initiateSchema), async (req: Request, res: Response) => {
  try {
    const user = await getAuthUser(req)
    if (!user) { res.status(401).json({ error: 'Not authenticated' }); return }
    if (user.role !== 'client') {
      res.status(403).json({ error: 'Only clients can initiate consultations' }); return
    }

    const { lawyerId, type, maxMinutes } = req.body

    // Verify lawyer exists, is verified, and has a live availability lease
    const { data: lawyer, error: lErr } = await supabase
      .from('lawyer_profiles')
      .select('account_id, first_name, last_name, verification_status, is_online, last_seen_at, consultation_fee_chat, consultation_fee_voice, consultation_fee_video')
      .eq('account_id', lawyerId)
      .single()

    if (lErr || !lawyer) { res.status(404).json({ error: 'Lawyer not found' }); return }
    if (lawyer.verification_status !== 'verified') { res.status(400).json({ error: 'Lawyer is not verified' }); return }

    // The lease, not the flag. is_online alone let calls through to advocates
    // who had never signed in — the client joined a real channel and waited
    // forever for someone who was not there, with no error anywhere.
    if (!isLive(lawyer.is_online, lawyer.last_seen_at)) {
      const name = `${lawyer.first_name ?? ''} ${lawyer.last_name ?? ''}`.trim() || 'This advocate'
      logger.info(
        { lawyerId, isOnline: lawyer.is_online, lastSeenAt: lawyer.last_seen_at },
        '[initiate] refused — advocate availability lease has lapsed',
      )
      res.status(409).json({
        error: `${name} is not available right now. Please choose an advocate showing as online.`,
        code: 'LAWYER_UNAVAILABLE',
      })
      return
    }

    const feeMap: Record<string, number> = {
      chat: Number(lawyer.consultation_fee_chat) || 20,
      voice: Number(lawyer.consultation_fee_voice) || 30,
      video: Number(lawyer.consultation_fee_video) || 40,
    }
    const feePerMinute = feeMap[type]
    const lawyerName = `${lawyer.first_name ?? ''} ${lawyer.last_name ?? ''}`.trim()

    // ── From the balance ─────────────────────────────────────────────────────
    // Checked before any gateway is touched: a call the balance covers needs no
    // payment at all. The database decides and reserves in one step, because a
    // balance read here and spent later is one two calls can both be promised.
    await closeExhaustedConsultations(user.id)
    const perMinutePaise = feePerMinute * 100
    const { data: reserved, error: reserveErr } = await supabase.rpc('reserve_consultation', {
      p_client_id: user.id,
      p_lawyer_id: lawyerId,
      p_type: type,
      p_fee_per_minute: feePerMinute,
      p_max_minutes: maxMinutes,
    })
    if (reserveErr || !reserved) {
      logger.error(errorInfo(reserveErr), '[consultations/initiate] could not reserve')
      res.status(500).json({ error: 'Failed to create consultation' }); return
    }
    const creditPaise = Number(reserved.spendable_paise)

    // An earlier ring this one replaced. The advocate is told, as for any call
    // they missed; the client knows, having just rung somebody else.
    const superseded = (reserved.superseded ?? []) as Array<{ id: string; lawyer_id: string }>
    if (superseded.length > 0) {
      await createNotifications(superseded.map(c => ({
        accountId: c.lawyer_id,
        title: 'Missed consultation',
        message: 'A client called and the consultation went unanswered.',
        type: 'consultation',
        link: `/consultation/${c.id}`,
      })))
    }

    if (reserved.ok) {
      const consultation = { id: String(reserved.consultation_id) }
      const heldPaise = Number(reserved.held_paise)
      const grantedMinutes = Number(reserved.minutes)

      // Ring the lawyer. The insert is what Supabase Realtime picks up and the
      // SSE stream relays to their dashboard; 20 seconds is the window they
      // have to answer before it lapses.
      await supabase.from('consultation_notifications').insert({
        consultation_id: consultation.id,
        lawyer_id: lawyerId,
        client_id: user.id,
        type,
        expires_at: new Date(Date.now() + 20_000).toISOString(),
      })

      // And push it to their devices. The row above only reaches a lawyer with
      // a tab open; this is what reaches a phone in a pocket. Deliberately not
      // awaited — a push that is slow, or a device that has gone away, must not
      // delay the response the caller is waiting on.
      void notifyAllDevices(lawyerId, {
        title: `Incoming ${type} consultation`,
        body: 'A client is calling now. Tap to answer.',
        url: `/consultation/${consultation.id}`,
        tag: `call-${consultation.id}`,
        kind: 'call',
      }).catch(err => logger.warn(errorInfo(err), '[initiate] call push failed'))

      res.status(201).json({
        consultationId: consultation.id,
        fundedBy: 'balance',
        channelName: consultation.id,
        agoraAppId: process.env.AGORA_APP_ID!,
        authToken: generateAgoraToken(consultation.id, user.id, 'client', agoraTokenTtlSeconds(
          consultationBudget({ payment_status: 'credits', credits_held_paise: heldPaise, fee_per_minute: feePerMinute }), false)),
        uid: userIdToUid(user.id),
        creditHeldPaise: heldPaise,
        // Taken at the end, on top of the time, if any of it is on their own money.
        platformFeePaise: Number(reserved.platform_fee_held_paise),
        creditBalancePaise: creditPaise,
        lawyerName,
        type,
        feePerMinute,
        maxMinutes: grantedMinutes,
      })
      return
    }

    // Enough money, but another consultation is using it. Not
    // something a top-up is the obvious answer to.
    if (reserved.in_use) {
      res.status(409).json({
        error: 'Your balance is reserved for another consultation. End it first, or top up to start a second one.',
        code: 'BALANCE_IN_USE',
        creditBalancePaise: creditPaise,
        availablePaise: Number(reserved.available_paise),
        feePerMinute,
      })
      return
    }

    // ── Not enough for one minute ────────────────────────────────────────────
    // 402, not 503: the client maps 5xx to "Service temporarily unavailable",
    // which told the caller their connection had failed when in fact their
    // balance had simply run out — two very different things, and only one of
    // them is worth retrying.
    const rupees = (paise: number) => `₹${(paise / 100).toFixed(2).replace(/\.00$/, '')}`
    res.status(402).json({
      error: creditPaise > 0
        ? `Your balance is ${rupees(creditPaise)}. One minute costs ${rupees(perMinutePaise + PLATFORM_FEE_PAISE)}: ${rupees(perMinutePaise)} and a ${rupees(PLATFORM_FEE_PAISE)} platform fee. Top up your wallet to continue.`
        : 'Your balance is empty. Top up your wallet to start a consultation.',
      code: 'OUT_OF_CREDIT',
      creditBalancePaise: creditPaise,
      feePerMinute,
      platformFeePaise: PLATFORM_FEE_PAISE,
    })
  } catch (err) {
    logger.error(errorInfo(err), '[consultations/initiate]')
    res.status(500).json({ error: 'Internal server error' })
  }
})

// ── POST /api/consultations/token ─────────────────────────────────────────────
// Used to turn a card authorisation into a consultation. Razorpay only captures
// the full amount authorised, which a call billed by the minute rarely reaches,
// so consultations are paid from the wallet alone. Kept only to say so to an app
// or a tab from before that.
router.post('/token', async (req: Request, res: Response) => {
  try {
    if (!await getAuthUser(req)) { res.status(401).json({ error: 'Not authenticated' }); return }
    res.status(410).json({
      error: 'Consultations are paid from your wallet, not directly by card. Top up your wallet and start the consultation again.',
      code: 'CARD_NOT_SUPPORTED',
    })
  } catch (err) {
    logger.error(errorInfo(err), '[consultations/token]')
    res.status(500).json({ error: 'Internal server error' })
  }
})

export interface Settlement {
  ok: boolean
  answered: boolean
  durationSeconds: number
  totalAmount: number
  creditsChargedPaise: number | null
  alreadySettled?: boolean
  /** Only when asked to close it if exhausted, and it turned out not to be. */
  stillOpen?: boolean
}

/**
 * Settles a consultation: measures it, charges it, closes it.
 *
 * The only implementation. The call room hanging up, Mark complete, the sweep,
 * running out of money and Agora's channel-destroy webhook all come here, and
 * the database does the whole of it in one transaction — so whichever arrives
 * first records everything, including what the advocate earned.
 *
 * Safe to call twice: a settled consultation is returned untouched, and only
 * the call that settled it sends the receipts.
 */
export async function settleConsultation(
  id: string,
  opts: { onlyIfExhausted?: boolean } = {},
): Promise<Settlement> {
  const { data: consultation, error } = await supabase
    .from('consultations').select('client_id, lawyer_id').eq('id', id).maybeSingle()
  if (error) throw error
  if (!consultation) throw new Error('Consultation not found')

  const { data: s, error: settleErr } = await supabase.rpc('settle_consultation', {
    p_consultation_id: id,
    p_unpaid_minutes: LAWYER_UNPAID_MINUTES,
    p_only_if_exhausted: opts.onlyIfExhausted ?? false,
    p_grace_seconds: EXHAUSTION_GRACE_SECONDS,
  })
  if (settleErr || !s) {
    logger.error({ ...errorInfo(settleErr), consultationId: id }, '[settle] failed')
    throw new Error('Could not settle this consultation.')
  }
  if (!s.settled) {
    return { ok: true, stillOpen: true, answered: true, durationSeconds: 0, totalAmount: 0, creditsChargedPaise: null }
  }

  const durationSeconds = Number(s.duration_seconds)
  const totalAmount = Number(s.total_rupees)
  const result: Settlement = {
    ok: true,
    answered: Boolean(s.answered),
    durationSeconds,
    totalAmount,
    creditsChargedPaise: s.charged_paise == null ? null : Number(s.charged_paise),
    ...(s.already ? { alreadySettled: true } : {}),
  }

  if (s.already) return result

  if (!result.answered) {
    // Both sides get a record. A call nobody answered leaves no trace anywhere
    // else, so without this the client cannot tell a missed consultation from
    // one that never got sent.
    await createNotifications([
      {
        accountId: consultation.client_id,
        title: 'Consultation not answered',
        message: 'The advocate did not join. You have not been charged.',
        type: 'consultation',
        link: `/consultation/${id}`,
      },
      {
        accountId: consultation.lawyer_id,
        title: 'Missed consultation',
        message: 'A client called and the consultation went unanswered.',
        type: 'consultation',
        link: `/consultation/${id}`,
      },
    ])
    return result
  }

  // The receipt. This is the only durable record either side sees of what a
  // call cost, and it is what a billing dispute gets checked against — so it
  // names an amount only when one was taken.
  const spoken = durationSeconds < 60
    ? `${durationSeconds}s`
    : `${Math.floor(durationSeconds / 60)} min ${durationSeconds % 60}s`
  const charged = s.payment_status === 'credits'
  // The advocate has no share in the platform fee, so theirs names only the time.
  const platformFee = Number(s.platform_fee_paise) / 100
  const timeCost = +(totalAmount - platformFee).toFixed(2)

  await createNotifications([
    {
      accountId: consultation.client_id,
      title: 'Consultation completed',
      message: `${spoken} with your advocate.${charged ? ` Charged Rs ${totalAmount}${platformFee ? ` (Rs ${timeCost} + Rs ${platformFee} platform fee)` : ''}.` : ''}`,
      type: 'payment',
      link: `/consultation/${id}`,
    },
    {
      accountId: consultation.lawyer_id,
      title: 'Consultation completed',
      message: `${spoken} consultation ended.${charged ? ` Rs ${timeCost} billed.` : ''}`,
      type: 'consultation',
      link: `/consultation/${id}`,
    },
  ])

  logger.info({
    consultationId: id, durationSeconds, totalAmount,
    creditsChargedPaise: result.creditsChargedPaise,
  }, '[settle] done')

  return result
}

/** Closes one whose paid time and grace are over. The database re-reads the
 *  hold first, so an extension that has just landed keeps it open. */
async function closeIfExhausted(id: string): Promise<boolean> {
  try {
    return !(await settleConsultation(id, { onlyIfExhausted: true })).stillOpen
  } catch (err) {
    logger.error({ ...errorInfo(err), consultationId: id }, '[settle] could not close an exhausted consultation')
    return false
  }
}

/**
 * Settles, unless paid time has run out and the grace is still running.
 *
 * For reports that the room emptied. When the money runs out both tokens expire
 * and the room empties by itself; closing on that would end every call before
 * the top-up the grace exists for could land. The sweep closes what is left.
 */
export async function settleUnlessInGrace(id: string): Promise<Settlement> {
  const { data: row, error } = await supabase.from('consultations')
    .select('payment_status, fee_per_minute, credits_held_paise, started_at')
    .eq('id', id).maybeSingle()
  if (error) throw error
  const budget = row?.started_at && row.payment_status === 'credits' ? consultationBudget(row) : null
  return settleConsultation(id, { onlyIfExhausted: Boolean(budget?.exhausted && !budget.graceOver) })
}

/**
 * Closes this client's consultations that ran out and were never hung up.
 *
 * Their money stays reserved until they are settled, and the sweep only comes
 * after hours. Called before anything new is paid for from the balance. Never
 * throws: at worst the old one is still open and the new spend is refused.
 */
export async function closeExhaustedConsultations(clientId: string): Promise<void> {
  const { data, error } = await supabase
    .from('consultations')
    .select('id, payment_status, fee_per_minute, credits_held_paise, started_at')
    .eq('client_id', clientId)
    .in('status', ['pending', 'in_progress'])
    .not('started_at', 'is', null)
  if (error) { logger.error(errorInfo(error), '[settle] could not look for exhausted consultations'); return }
  for (const row of data ?? []) {
    if (consultationBudget(row).graceOver) await closeIfExhausted(row.id)
  }
}

/**
 * Frees what a client's dead consultations still reserve, before a coin order.
 *
 * Someone placing an order is not waiting on a ring from minutes ago; without
 * this, an app killed while ringing would refuse their order for half an hour.
 * The conditions are in the write, so one being answered right now is kept.
 */
export async function releaseUnusedReservations(clientId: string): Promise<void> {
  await closeExhaustedConsultations(clientId)
  const { error } = await supabase.from('consultations').update({
    status: 'cancelled', ended_at: new Date().toISOString(),
    duration_seconds: 0, total_amount: 0, credits_charged_paise: 0,
  }).eq('client_id', clientId).eq('payment_status', 'credits').eq('status', 'pending')
    .is('started_at', null).is('lawyer_joined_at', null)
    .lt('created_at', new Date(Date.now() - 2 * 60_000).toISOString())
  if (error) logger.error(errorInfo(error), '[settle] could not release unanswered rings')
}

/**
 * Says no to a consultation with no paid time left, closing it if its grace is
 * over. Until then the client can still extend it, and is told for how long.
 */
async function refuseExhausted(
  res: Response,
  row: { id: string; payment_status?: string | null },
  budget: ConsultationBudget,
): Promise<void> {
  if (fundingOf(row.payment_status) !== 'credits' && budget.heldMinutes === 0) {
    res.status(402).json({ error: 'This consultation has not been paid for.', code: 'PAYMENT_REQUIRED' })
    return
  }
  const closed = budget.graceOver && await closeIfExhausted(row.id)
  res.status(402).json({
    error: closed
      ? 'This consultation has ended because its paid time ran out.'
      : 'This consultation has used all its paid time. Top up to continue.',
    code: 'BALANCE_EXHAUSTED',
    secondsRemaining: 0,
    closed,
    graceSecondsRemaining: closed ? 0 : budget.graceSecondsRemaining,
  })
}

/** What consultationCharge() reads, beside the clock and the rate. */
const CHARGE_COLUMNS = 'credits_held_paise, platform_fee_held_paise, credits_charged_paise, credits_from_grant_paise, platform_fee_paise'

/** Running, or running with nothing left to spend. Before it starts and after it
 *  ends (no budget is passed), what the row says. */
const shownStatus = (status: string, budget: ConsultationBudget | null) =>
  budget ? (budget.exhausted ? 'exhausted' : 'active') : status

/** What it has cost, for a response: the time, the platform fee, and the two
 *  together; then how much of that was welcome credit and how much real money. */
async function costFields(row: ChargeRow & { client_id: string }) {
  let grantPaise = 0
  if (row.started_at && (row.status === 'pending' || row.status === 'in_progress')) {
    const { data, error } = await supabase.from('accounts').select('free_credit_paise').eq('id', row.client_id).maybeSingle()
    if (error) throw error
    grantPaise = Number(data?.free_credit_paise ?? 0)
  }
  const c = consultationCharge(row, grantPaise)
  return {
    base_charge_paise: c.baseChargePaise,
    platform_fee_paise: c.platformFeePaise,
    total_charged_paise: c.totalChargedPaise,
    grant_used_paise: c.grantUsedPaise,
    charged_paise: c.chargedPaise,
  }
}

// ── GET /api/consultations/lawyer?status= ────────────────────────────────────
/**
 * The lawyer's own consultations, for the portal list.
 *
 * The portal has been calling this since it was written and it did not exist —
 * apiGetPortalConsultations caught the 404 and returned an empty array, so the
 * Consultations page and "Today's consultations" were permanently empty no
 * matter how many calls had happened.
 *
 * The portal's tabs and the database do not use the same words, and that gap is
 * the whole reason this needs a mapping rather than a passthrough:
 *
 *   pending   → pending      waiting for this lawyer to answer
 *   upcoming  → in_progress  answered and running now
 *   completed → completed
 *   cancelled → cancelled    declined, missed, or hung up before anyone joined
 *
 * MUST be registered before GET /:id-shaped routes.
 */
router.get('/lawyer', async (req: Request, res: Response) => {
  try {
    const user = await getAuthUser(req)
    if (!user) { res.status(401).json({ error: 'Not authenticated' }); return }
    if (user.role !== 'lawyer') { res.status(403).json({ error: 'Not a lawyer account' }); return }

    const TAB_TO_STATUS: Record<string, string[]> = {
      pending:   ['pending'],
      upcoming:  ['in_progress'],
      active:    ['in_progress'],
      completed: ['completed'],
      cancelled: ['cancelled'],
    }

    const tab = String(req.query.status ?? '')
    const statuses = TAB_TO_STATUS[tab]

    let query = supabase
      .from('consultations')
      .select('id, type, status, client_id, started_at, ended_at, duration_seconds, fee_per_minute, total_amount, platform_fee_paise, hms_room_id, created_at, post_call_note')
      .eq('lawyer_id', user.id)
      .order('created_at', { ascending: false })
      .limit(100)

    if (statuses) query = query.in('status', statuses)

    const { data, error } = await query
    if (error) throw error
    const rows = data ?? []

    // Client names in one round trip rather than one per row.
    const clientIds = [...new Set(rows.map(r => r.client_id).filter(Boolean))]
    const names = new Map<string, string>()
    if (clientIds.length) {
      const { data: accounts } = await supabase
        .from('accounts')
        .select('id, first_name, last_name')
        .in('id', clientIds)
      for (const a of accounts ?? []) {
        names.set(a.id, [a.first_name, a.last_name].filter(Boolean).join(' ').trim() || 'Client')
      }
    }

    res.json(rows.map(r => ({
      id: r.id,
      type: r.type,
      // Reported in the portal's own vocabulary, so the tab a row arrives in
      // matches the badge printed on it.
      status: r.status === 'in_progress' ? 'active' : r.status,
      scheduledAt: r.started_at ?? r.created_at,
      clientName: names.get(r.client_id) ?? 'Client',
      clientId: r.client_id,
      caseNote: null,
      postCallNote: r.post_call_note ?? null,
      durationMin: r.duration_seconds != null ? Math.round(r.duration_seconds / 60) : null,
      // For the time alone: the platform fee is between the client and us.
      fee: +(Number(r.total_amount ?? 0) - Number(r.platform_fee_paise ?? 0) / 100).toFixed(2) || Number(r.fee_per_minute ?? 0),
      agoraChannel: r.hms_room_id ?? r.id,
    })))
  } catch (err) {
    logger.error(errorInfo(err), '[consultations/lawyer]')
    res.status(500).json({ error: 'Internal server error' })
  }
})

const noteSchema = z.object({ note: z.string().trim().max(2000) })

async function saveNote(consultationId: string, note: string): Promise<void> {
  const { error } = await supabase.from('consultations').update({ post_call_note: note || null }).eq('id', consultationId)
  if (error) throw error
}

// ── PATCH /api/consultations/:id/note ────────────────────────────────────────
/** The advocate's note after a call. An empty one clears it. Both sides can read it. */
router.patch('/:id/note', validateBody(noteSchema), async (req: Request, res: Response) => {
  try {
    const user = await getAuthUser(req)
    if (!user) { res.status(401).json({ error: 'Not authenticated' }); return }

    const id = String(req.params.id)
    if (!z.string().uuid().safeParse(id).success) { res.status(404).json({ error: 'Consultation not found' }); return }
    const { data: consultation, error } = await supabase
      .from('consultations').select('lawyer_id').eq('id', id).maybeSingle()
    if (error) throw error
    if (!consultation) { res.status(404).json({ error: 'Consultation not found' }); return }
    if (consultation.lawyer_id !== user.id) { res.status(403).json({ error: 'Not your consultation' }); return }

    await saveNote(id, req.body.note)
    res.json({ ok: true, postCallNote: req.body.note || null })
  } catch (err) {
    logger.error(errorInfo(err), '[consultations/note]')
    res.status(500).json({ error: 'Internal server error' })
  }
})

// ── PATCH /api/consultations/:id/complete ────────────────────────────────────
/**
 * Marks a consultation finished from the portal list.
 *
 * The button existed and the route did not. Settlement is the same path a
 * hang-up takes, so a call closed from here is billed and recorded identically
 * to one closed from the room — there is no second way to end a consultation,
 * only a second place to press it.
 */
router.patch('/:id/complete', async (req: Request, res: Response) => {
  try {
    const user = await getAuthUser(req)
    if (!user) { res.status(401).json({ error: 'Not authenticated' }); return }

    const { data: consultation } = await supabase
      .from('consultations')
      .select('lawyer_id')
      .eq('id', String(req.params.id))
      .maybeSingle()

    if (!consultation) { res.status(404).json({ error: 'Consultation not found' }); return }
    if (consultation.lawyer_id !== user.id) { res.status(403).json({ error: 'Not your consultation' }); return }

    await settleConsultation(String(req.params.id))

    // The portal sends the note along with this. Ending the call matters more
    // than the note, so one that cannot be kept does not fail it.
    const note = noteSchema.safeParse({ note: req.body?.postCallNote })
    if (note.success && note.data.note) await saveNote(String(req.params.id), note.data.note)
      .catch(err => logger.error(errorInfo(err), '[consultations/complete] note not saved'))
    res.json({ ok: true })
  } catch (err) {
    logger.error(errorInfo(err), '[consultations/complete]')
    res.status(500).json({ error: 'Internal server error' })
  }
})

// ── GET /api/consultations/incoming ──────────────────────────────────────────
/**
 * The call ringing for this lawyer right now, if any.
 *
 * A fallback for the Server-Sent Events stream, which has proved fragile in
 * ways that are invisible from the browser: a rewrite that buffers the body, an
 * ad blocker, a proxy that closes idle connections. In every one of those the
 * connection looks healthy and simply never delivers, and a lawyer marked
 * Available silently misses every call.
 *
 * Polling this is unglamorous and cannot fail the same way. SSE stays as the
 * fast path; this is what makes the feature work when it does not arrive.
 *
 * Only unexpired rings, and only ones addressed to the caller.
 */
router.get('/incoming', async (req: Request, res: Response) => {
  try {
    const user = await getAuthUser(req)
    if (!user) { res.status(401).json({ error: 'Not authenticated' }); return }
    if (user.role !== 'lawyer') { res.json({ call: null }); return }

    const { data, error } = await supabase
      .from('consultation_notifications')
      .select('consultation_id, client_id, type, expires_at')
      .eq('lawyer_id', user.id)
      .gt('expires_at', new Date().toISOString())
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle()

    if (error) throw error
    if (!data) { res.json({ call: null }); return }

    // The ring row outlives the consultation's pending state — a caller who
    // hung up leaves the row behind for its full twenty seconds. Ringing for a
    // call nobody is waiting on is worse than not ringing at all.
    const { data: consultation } = await supabase
      .from('consultations')
      .select('status, payment_status, fee_per_minute')
      .eq('id', data.consultation_id)
      .maybeSingle()

    if (!consultation || consultation.status !== 'pending') {
      res.json({ call: null }); return
    }

    // Whether this pays, said before they answer. An advocate accepting a call
    // deserves to know it is pro bono up front rather than discovering it in a
    // payout statement.
    const funding = fundingOf(consultation.payment_status)

    res.json({
      call: {
        consultationId: data.consultation_id,
        clientId: data.client_id,
        type: data.type,
        expiresAt: data.expires_at,
        funding,
        paidForLawyer: isPaidForLawyer(funding),
        feePerMinute: Number(consultation.fee_per_minute) || null,
        unpaidMinutes: LAWYER_UNPAID_MINUTES,
      },
    })
  } catch (err) {
    logger.error(errorInfo(err), '[consultations/incoming]')
    res.status(500).json({ error: 'Internal server error' })
  }
})

// ── PATCH /api/consultations/:id/accept ──────────────────────────────────────
// Phase 3.3: Lawyer accepts → gets their room token, and is marked present.
router.patch('/:id/accept', async (req: Request, res: Response) => {
  try {
    const user = await getAuthUser(req)
    if (!user) { res.status(401).json({ error: 'Not authenticated' }); return }
    if (user.role !== 'lawyer') { res.status(403).json({ error: 'Only lawyers can accept' }); return }

    const { data: consultation, error } = await supabase
      .from('consultations').select('*').eq('id', req.params.id).single()

    if (error || !consultation) { res.status(404).json({ error: 'Consultation not found' }); return }
    if (consultation.lawyer_id !== user.id) { res.status(403).json({ error: 'Not your consultation' }); return }
    if (!consultation.hms_room_id) { res.status(400).json({ error: 'Room not ready' }); return }

    if (!canAcceptConsultation(consultation)) {
      res.status(409).json({ error: 'This consultation has ended.', code: 'CONSULTATION_ENDED' }); return
    }
    const budget = consultationBudget(consultation)
    if (!canContinueConsultation(budget)) { await refuseExhausted(res, consultation, budget); return }

    // Presence, not the billing clock. The clock starts in /agora-token once
    // the client is in the room too. The conditions are repeated in the write:
    // it may have been cancelled or settled since it was read.
    const { data: accepted, error: acceptErr } = await supabase.from('consultations')
      .update({
        lawyer_joined_at: consultation.lawyer_joined_at ?? new Date().toISOString(),
        status: 'in_progress',
      })
      .eq('id', consultation.id)
      .in('status', ['pending', 'in_progress'])
      .is('ended_at', null)
      .select('id').maybeSingle()
    if (acceptErr) throw acceptErr
    if (!accepted) {
      res.status(409).json({ error: 'This consultation has ended.', code: 'CONSULTATION_ENDED' }); return
    }

    const channelName = consultation.hms_room_id // stored as consultationId
    const lawyerToken = generateAgoraToken(channelName, user.id, 'host',
      agoraTokenTtlSeconds(budget, Boolean(consultation.started_at)))

    // Pushed, not just filed. This is the moment the client has to be in the
    // room, and a bell entry only reaches somebody already looking at the app.
    // notifyAllDevices stores its own copy, so there is no second write here.
    void notifyAllDevices(consultation.client_id, {
      title: 'Your lawyer has joined',
      body: 'The consultation is starting now. Tap to join.',
      url: `/consultation/${req.params.id}`,
      tag: `call-${req.params.id}`,
      kind: 'call',
      type: 'consultation',
    }).catch(err => logger.warn(errorInfo(err), '[accept] join push failed'))

    res.json({
      consultationId: req.params.id,
      channelName,
      agoraAppId: process.env.AGORA_APP_ID!,
      authToken: lawyerToken,
      uid: userIdToUid(user.id),
    })
  } catch (err) {
    logger.error(errorInfo(err), '[consultations/accept]')
    res.status(500).json({ error: 'Internal server error' })
  }
})

// ── GET /api/consultations/:id/agora-token ───────────────────────────────────
// Issues a fresh RTC token for a session already in progress. This exists so
// the call page can fetch its own credentials instead of receiving them in the
// URL, where they would leak through history, Referer headers and server logs.
//
// The App Certificate never leaves the server; only the derived token is sent,
// and only to the two accounts attached to this consultation.
router.get('/:id/agora-token', async (req: Request, res: Response) => {
  try {
    const user = await getAuthUser(req)
    if (!user) { res.status(401).json({ error: 'Not authenticated' }); return }

    const consultationId = String(req.params.id)
    const { data: consultation, error } = await supabase
      .from('consultations')
      .select('id, client_id, lawyer_id, status, type, hms_room_id, started_at, ended_at, fee_per_minute, payment_status, credits_held_paise, lawyer_joined_at, client_joined_at')
      .eq('id', consultationId)
      .single()

    if (error || !consultation) { res.status(404).json({ error: 'Consultation not found' }); return }

    const isClient = consultation.client_id === user.id
    const isLawyer = consultation.lawyer_id === user.id
    if (!isClient && !isLawyer) {
      res.status(403).json({ error: 'You are not a participant in this consultation' })
      return
    }

    if (consultation.status === 'cancelled' || consultation.status === 'completed') {
      res.status(400).json({ error: 'This consultation has ended.' })
      return
    }

    // Fetching credentials opens the room; it is not yet being in the call.
    // For voice and video the clock waits for media to connect, so a caller
    // stuck on "Connecting…" is not billed for the attempt.
    const hadLawyer = consultation.lawyer_joined_at
    const presenceResult = await markPresence(consultation as any, user.id)
    // It may have been settled between being read and being written to.
    if (presenceResult.status === 'cancelled' || presenceResult.status === 'completed') {
      res.status(400).json({ error: 'This consultation has ended.' })
      return
    }

    // What the money behind it still buys, from here. It decides whether a
    // token is minted at all, and for how long, which is what makes the budget
    // real rather than a number shown in the chat UI and ignored elsewhere.
    const budget = consultationBudget({ ...consultation, started_at: presenceResult.startedAt })
    if (!canContinueConsultation(budget)) { await refuseExhausted(res, consultation, budget); return }

    // Ring the client once the lawyer is in, whether or not the clock started.
    // This is what brings a phone in a pocket back to the room.
    if (isLawyer && !hadLawyer && consultation.lawyer_joined_at) {
      void notifyAllDevices(consultation.client_id, {
        title: 'Your lawyer has joined',
        body: 'The consultation is starting now. Tap to join.',
        url: `/consultation/${consultationId}`,
        tag: `call-${consultationId}`,
        kind: 'call',
        type: 'consultation',
      }).catch(() => { /* the client is already in the room */ })
    }

    // The lawyer is the host; the client joins as an audience-capable publisher.
    // Bounded to what the balance affords right now rather than a flat hour —
    // see lib/consultation.ts for why a fixed grant was the actual billing
    // bypass. The app re-fetches on a short cycle to keep a live call's token
    // tracking the balance as it runs down, or extended straight back up the
    // moment a mid-call top-up raises the hold.
    const ttlSeconds = agoraTokenTtlSeconds(budget, Boolean(presenceResult.startedAt))
    const channelName = consultation.hms_room_id || consultation.id
    const token = generateAgoraToken(channelName, user.id, isLawyer ? 'host' : 'client', ttlSeconds)

    // Who the other person is, so the room can name them instead of saying
    // "Your lawyer" over a real consultation.
    const counterpartId = isLawyer ? consultation.client_id : consultation.lawyer_id
    const { data: counterpart } = await supabase
      .from('accounts')
      .select('first_name, last_name')
      .eq('id', counterpartId)
      .maybeSingle()

    const counterpartName =
      [counterpart?.first_name, counterpart?.last_name].filter(Boolean).join(' ').trim() || null

    res.json({
      consultationId,
      channelName,
      agoraAppId: process.env.AGORA_APP_ID!,
      token,
      uid: userIdToUid(user.id),
      role: isLawyer ? 'lawyer' : 'client',
      type: consultation.type,
      status: consultation.status,
      counterpartId,
      counterpartName,
      feePerMinute: Number(consultation.fee_per_minute) || null,
      // The billing clock, from the server. started_at is stamped only once
      // both sides are in the room, so a client whose own join is still running
      // — or never completes — has nothing to count from and pays nothing. A
      // device clock would disagree between the two sides and bill for time
      // nobody spent talking.
      startedAt: presenceResult.startedAt,
      endedAt: consultation.ended_at ?? null,
      // So the call screen can show the same "running low" warning the chat
      // room already does, and knows to stop polling once settled.
      secondsRemaining: budget.secondsRemaining,
      lowBalance: budget.lowBalance,
      heldMinutes: budget.heldMinutes,
      // How soon this same token needs replacing, so a reconnect does not
      // outlive it by accident.
      tokenTtlSeconds: ttlSeconds,
    })
  } catch (err) {
    logger.error(errorInfo(err), '[consultations/agora-token]')
    res.status(500).json({ error: 'Internal server error' })
  }
})

// ── POST /api/consultations/:id/media-connected ──────────────────────────────
/**
 * Says the caller is in the media session with the other side present.
 *
 * This, not the credential fetch, is what starts the billing clock. A client
 * whose join never completes reports nothing and is charged nothing, however
 * long they sat on the connecting screen.
 *
 * Idempotent: the call screen may report more than once across a reconnect,
 * and the first report is the one that counts.
 */
router.post('/:id/media-connected', async (req: Request, res: Response) => {
  try {
    const user = await getAuthUser(req)
    if (!user) { res.status(401).json({ error: 'Not authenticated' }); return }

    const id = String(req.params.id)
    const { data: consultation } = await supabase
      .from('consultations')
      .select('id, type, client_id, lawyer_id, status, started_at, lawyer_joined_at, client_joined_at')
      .eq('id', id)
      .maybeSingle()

    if (!consultation) { res.status(404).json({ error: 'Consultation not found' }); return }

    const isClient = consultation.client_id === user.id
    const isLawyer = consultation.lawyer_id === user.id
    if (!isClient && !isLawyer) {
      res.status(403).json({ error: 'You are not a participant in this consultation' }); return
    }

    // Both sides are in the channel together, so this starts the clock; see
    // decidePresence for why the two sides' reports are not equal.
    const presence = await markPresence(consultation as any, user.id, { mediaConnected: true })
    res.json({ startedAt: presence.startedAt })
  } catch (err) {
    logger.error(errorInfo(err), '[consultations/media-connected]')
    res.status(500).json({ error: 'Internal server error' })
  }
})

// ── POST /api/consultations/:id/end ──────────────────────────────────────────
/**
 * Ends a consultation from the call screen.
 *
 * The room has been calling this since it was written, behind a catch that
 * shrugged if it 404'd — and it did, because the route never existed. Nothing
 * recorded the call: no duration, no completion, no charge, and nothing in the
 * lawyer's Completed tab.
 *
 * Settlement was left entirely to Agora's channel-destroy webhook, which is a
 * poor sole owner of the record. It arrives late, only when the last person
 * leaves, and only if the console is still pointed at us. Hanging up is the
 * moment we actually know about, so it is the moment we write.
 *
 * Both paths are safe together: charge_consultation_credits() refuses to
 * charge a consultation twice, and the guards below skip one already
 * completed, so whichever arrives second changes nothing.
 *
 * `reason: 'peer_left'` says the app is reporting that the other side went,
 * not that anybody hung up. When paid time has just run out that is only the
 * tokens expiring, so the consultation is left open for its grace. The bill is
 * the same either way: time past the hold is never charged.
 */
router.post('/:id/end', async (req: Request, res: Response) => {
  try {
    const user = await getAuthUser(req)
    if (!user) { res.status(401).json({ error: 'Not authenticated' }); return }

    const id = String(req.params.id)
    const { data: consultation } = await supabase
      .from('consultations').select('client_id, lawyer_id').eq('id', id).maybeSingle()

    if (!consultation) { res.status(404).json({ error: 'Consultation not found' }); return }
    if (consultation.client_id !== user.id && consultation.lawyer_id !== user.id) {
      res.status(403).json({ error: 'You are not a participant in this consultation' }); return
    }

    const dropped = (req.body as { reason?: unknown } | undefined)?.reason === 'peer_left'
    res.json(dropped ? await settleUnlessInGrace(id) : await settleConsultation(id))
  } catch (err) {
    logger.error(errorInfo(err), '[consultations/end]')
    res.status(500).json({ error: 'Internal server error' })
  }
})

// ── POST /api/consultations/:id/extend ───────────────────────────────────────
/**
 * The client asks for more time, out of balance they already have.
 *
 * To a total, not "add N": a retried request then asks for the same thing. This
 * and an extension requested with a top-up are the only two ways a hold rises —
 * it is the client's agreed limit, so nothing raises it on their behalf.
 */
const extendSchema = z.object({ totalMinutes: z.number().int().min(1).max(MAX_HELD_MINUTES) })

router.post('/:id/extend', validateBody(extendSchema), async (req: Request, res: Response) => {
  try {
    const user = await getAuthUser(req)
    if (!user) { res.status(401).json({ error: 'Not authenticated' }); return }

    const id = String(req.params.id)
    if (!z.string().uuid().safeParse(id).success) { res.status(404).json({ error: 'Consultation not found' }); return }

    const { totalMinutes } = req.body as { totalMinutes: number }
    const ext = await extendConsultation(supabase, id, user.id, totalMinutes)
    if (!ext) { res.status(500).json({ error: 'Could not extend this consultation.' }); return }
    if (!ext.ok) {
      if (ext.reason === 'not_found') { res.status(404).json({ error: 'Consultation not found' }); return }
      if (ext.reason === 'not_balance_funded') {
        res.status(409).json({ error: 'Only a consultation paid from your balance can be extended.', code: 'NOT_EXTENDABLE' }); return
      }
      res.status(409).json({ error: 'This consultation has ended.', code: 'CONSULTATION_ENDED' }); return
    }
    if (ext.minutes < totalMinutes && !ext.extended) {
      res.status(402).json({
        error: 'Your balance does not cover more time. Top up to continue.',
        code: 'OUT_OF_CREDIT', heldMinutes: ext.minutes,
      })
      return
    }
    // May be fewer minutes than asked for: as many as the balance covers.
    res.json({ ok: true, heldMinutes: ext.minutes, heldPaise: ext.heldPaise })
  } catch (err) {
    logger.error(errorInfo(err), '[consultations/extend]')
    res.status(500).json({ error: 'Internal server error' })
  }
})

// ── Chat ─────────────────────────────────────────────────────────────────────

/**
 * The conversation for a consultation, created on first use.
 *
 * Lazily rather than at accept time: whoever opens the room first creates it,
 * so a conversation exists only once somebody has looked, and there is no
 * ordering to get wrong between the two participants arriving.
 *
 * Returns an error marker when the caller is not a participant — the check
 * belongs here, once, rather than in each route that reads or writes messages.
 */
/**
 * Records that a side reached the room and starts the clock once both are
 * actually there. The rule itself is in lib/consultation.ts and is tested;
 * this only persists what it decides.
 */
async function markPresence(
  consultation: ClockRow & { id: string },
  userId: string,
  opts: { mediaConnected?: boolean } = {},
): Promise<{ startedAt: string | null; status: string }> {
  const decision = decidePresence(consultation, userId, new Date().toISOString(), opts)

  if (Object.keys(decision).length === 0) {
    return { startedAt: consultation.started_at, status: consultation.status }
  }

  // Guarded in the write as well as the read: a consultation settled in between
  // must not be reopened, and a clock already started must not be restarted.
  let write = supabase.from('consultations').update(decision)
    .eq('id', consultation.id).in('status', ['pending', 'in_progress'])
  if (decision.started_at) write = write.is('started_at', null)
  const { data: written, error } = await write.select('id').maybeSingle()
  if (error) {
    // Not fatal to the conversation, but it decides what gets billed.
    logger.error({ ...errorInfo(error), consultationId: consultation.id }, '[presence] could not record join')
    return { startedAt: consultation.started_at, status: consultation.status }
  }
  if (!written) {
    // Somebody got there first. What they wrote is what is true.
    const { data: current } = await supabase.from('consultations')
      .select('status, started_at, ended_at, lawyer_joined_at, client_joined_at').eq('id', consultation.id).maybeSingle()
    if (current) Object.assign(consultation, current)
    return { startedAt: consultation.started_at, status: consultation.status }
  }

  Object.assign(consultation, decision)
  return {
    startedAt: consultation.started_at ?? decision.started_at ?? null,
    status: decision.status ?? consultation.status,
  }
}

async function conversationFor(consultationId: string, userId: string) {
  const { data: consultation } = await supabase
    .from('consultations')
    .select(`id, type, client_id, lawyer_id, status, started_at, ended_at, lawyer_joined_at, client_joined_at, payment_status, fee_per_minute, ${CHARGE_COLUMNS}`)
    .eq('id', consultationId)
    .maybeSingle()

  if (!consultation) return { error: 'not_found' as const }
  if (consultation.client_id !== userId && consultation.lawyer_id !== userId) {
    return { error: 'forbidden' as const }
  }

  // One thread per client and advocate, carried across every consultation they
  // have. Keyed per consultation it started empty every time, so a client
  // returning to the same advocate lost everything said before.
  const { data: existing } = await supabase
    .from('conversations')
    .select('id')
    .eq('type', 'consultation')
    .eq('client_id', consultation.client_id)
    .eq('lawyer_id', consultation.lawyer_id)
    .maybeSingle()

  if (existing) return { conversationId: existing.id, consultation }

  const { data: created, error: createErr } = await supabase
    .from('conversations')
    .insert({
      type: 'consultation',
      consultation_id: consultationId,
      client_id: consultation.client_id,
      lawyer_id: consultation.lawyer_id,
    })
    .select('id')
    .single()

  if (createErr || !created) {
    // Two participants opening the room at once both insert; the unique index
    // on consultation_id lets exactly one win. The loser reads the winner's row
    // rather than failing, which is the whole point of the index.
    const { data: raced } = await supabase
      .from('conversations')
      .select('id')
      .eq('type', 'consultation')
      .eq('client_id', consultation.client_id)
      .eq('lawyer_id', consultation.lawyer_id)
      .maybeSingle()
    if (raced) return { conversationId: raced.id, consultation }

    logger.error({ ...errorInfo(createErr), consultationId }, '[chat] could not open conversation')
    return { error: 'failed' as const }
  }

  await supabase.from('conversation_participants').insert([
    { conversation_id: created.id, account_id: consultation.client_id },
    { conversation_id: created.id, account_id: consultation.lawyer_id },
  ])

  return { conversationId: created.id, consultation }
}

// ── GET /api/consultations/:id/messages ──────────────────────────────────────
const CHAT_PAGE = 100

/**
 * The newest messages, oldest first — a transcript is read in the order it
 * happened. `before` is the id of the oldest message the caller has, and gets the
 * page before it; `hasMore` says whether there is one.
 */
router.get('/:id/messages', async (req: Request, res: Response) => {
  try {
    const user = await getAuthUser(req)
    if (!user) { res.status(401).json({ error: 'Not authenticated' }); return }

    const found = await conversationFor(String(req.params.id), user.id)
    if ('error' in found) {
      const status = found.error === 'not_found' ? 404 : found.error === 'forbidden' ? 403 : 500
      res.status(status).json({ error: found.error === 'forbidden' ? 'Not your consultation' : 'Conversation unavailable' })
      return
    }

    let query = supabase
      .from('messages')
      .select('id, sender_id, content, attachment_url, attachment_name, attachment_size, created_at, consultation_id')
      .eq('conversation_id', found.conversationId)

    if (req.query.before !== undefined) {
      const before = z.string().uuid().safeParse(req.query.before)
      const { data: cursor, error: cursorErr } = before.success
        ? await supabase.from('messages').select('id, created_at')
          .eq('id', before.data).eq('conversation_id', found.conversationId).maybeSingle()
        : { data: null, error: null }
      if (cursorErr) throw cursorErr
      if (!cursor) { res.status(400).json({ error: 'No such message in this chat', code: 'INVALID_CURSOR' }); return }
      // The id settles messages sent at the same instant: none skipped, none twice.
      query = query.or(`created_at.lt."${cursor.created_at}",and(created_at.eq."${cursor.created_at}",id.lt.${cursor.id})`)
    }

    // One more than a page says whether there are more.
    const { data, error } = await query
      .order('created_at', { ascending: false }).order('id', { ascending: false }).limit(CHAT_PAGE + 1)

    if (error) throw error
    const messages = (data ?? []).slice(0, CHAT_PAGE).reverse()

    // Opening the room is how a chat says "I am here". Nothing else reports it
    // — there is no media session — so without this the clock never started,
    // and both sides sat on "Waiting for the client" while messages flowed.
    const presence = await markPresence(found.consultation as any, user.id)

    // What is left to spend, so the room can warn before the money runs out
    // rather than cutting someone off mid-sentence.
    const budget = consultationBudget({ ...found.consultation, started_at: presence.startedAt })

    // A chat has no call to drop, so this poll is what notices one is over. It
    // is closed here once its grace has passed, and its money released.
    let { status } = presence
    let endedAt = found.consultation.ended_at
    if (presence.startedAt && budget.graceOver && (status === 'pending' || status === 'in_progress')
        && await closeIfExhausted(String(req.params.id))) {
      status = 'completed'
      endedAt = new Date().toISOString()
    }

    // Closed a moment ago, the row read at the top does not have the receipt yet.
    let costRow = { ...found.consultation, started_at: presence.startedAt }
    if (status !== found.consultation.status && status === 'completed') {
      const { data: settled, error: settledErr } = await supabase.from('consultations')
        .select(`client_id, status, payment_status, fee_per_minute, started_at, ${CHARGE_COLUMNS}`).eq('id', String(req.params.id)).single()
      if (settledErr) throw settledErr
      costRow = { ...costRow, ...settled }
    }
    const running = presence.startedAt && (status === 'pending' || status === 'in_progress')

    res.json({
      conversationId: found.conversationId,
      messages,
      hasMore: (data ?? []).length > CHAT_PAGE,
      selfId: user.id,
      status: shownStatus(status, running ? budget : null),
      ...await costFields(costRow),
      startedAt: presence.startedAt,
      endedAt,
      consultationId: String(req.params.id),
      ...budget,
    })
  } catch (err) {
    logger.error(errorInfo(err), '[consultations/messages GET]')
    res.status(500).json({ error: 'Internal server error' })
  }
})

// ── POST /api/consultations/:id/messages ─────────────────────────────────────
/**
 * Persist first, deliver second.
 *
 * The row is the record; realtime delivery is a consequence of it. Written this
 * way round, a message survives a reload, a dropped connection and a browser
 * closing mid-sentence — none of which is true of anything that only ever
 * existed in transit.
 */
router.post('/:id/messages', validateBody(messageSendSchema), async (req: Request, res: Response) => {
  try {
    const user = await getAuthUser(req)
    if (!user) { res.status(401).json({ error: 'Not authenticated' }); return }

    const consultationId = String(req.params.id)
    const found = await conversationFor(consultationId, user.id)
    if ('error' in found) {
      const status = found.error === 'not_found' ? 404 : found.error === 'forbidden' ? 403 : 500
      res.status(status).json({ error: found.error === 'forbidden' ? 'Not your consultation' : 'Conversation unavailable' })
      return
    }

    if (found.consultation.status === 'completed' || found.consultation.status === 'cancelled') {
      res.status(409).json({ error: 'This consultation has ended.' })
      return
    }

    // The same cutoff the call side enforces through the Agora token's own
    // expiry. A chat has no token to bound it, so without this a conversation
    // simply kept accepting messages — and so kept running — past whatever
    // was actually held for it; GET /messages computed `exhausted` and showed
    // it to the chat UI, but nothing stopped the next message from sending.
    const budget = consultationBudget(found.consultation)
    if (!canContinueConsultation(budget)) { await refuseExhausted(res, found.consultation, budget); return }

    const { content, attachmentUrl, attachmentName, attachmentSize } =
      req.body as { content?: string; attachmentUrl?: string; attachmentName?: string; attachmentSize?: number }

    const { data: message, error } = await supabase
      .from('messages')
      .insert({
        conversation_id: found.conversationId,
        // The thread spans sessions; this says where in it the message sits.
        consultation_id: String(req.params.id),
        sender_id: user.id,
        content: content ?? null,
        attachment_url: attachmentUrl ?? null,
        attachment_name: attachmentName ?? null,
        attachment_size: attachmentSize ?? null,
      })
      .select('id, sender_id, content, attachment_url, attachment_name, attachment_size, created_at')
      .single()

    if (error) throw error

    // Tell the other side, for the case where they are not looking at the room.
    const other = found.consultation.client_id === user.id
      ? found.consultation.lawyer_id
      : found.consultation.client_id

    void notifyAllDevices(other, {
      title: 'New message',
      body: content?.slice(0, 120) || (attachmentName ? `Sent ${attachmentName}` : 'Sent a document'),
      url: `/consultation/${consultationId}`,
      tag: `chat-${consultationId}`,
      // Audible. A message that arrives in silence is one the other side finds
      // ten minutes later, which in a paid consultation is the same as lost.
      kind: 'message',
    }).catch(() => { /* the message is saved either way */ })

    res.status(201).json({ message })
  } catch (err) {
    logger.error(errorInfo(err), '[consultations/messages POST]')
    res.status(500).json({ error: 'Internal server error' })
  }
})

// ── GET /api/consultations/:id/attachment ────────────────────────────────────
/**
 * Redirects to a freshly signed URL for one attachment in this consultation.
 *
 * The bucket is private, so the stored path renders nothing on its own. Signed
 * per request rather than stored, because a signed URL expires and a document
 * attached to a legal matter has to keep opening. The path is checked against
 * the consultation so a participant cannot read another matter's files by
 * editing the query string.
 */
router.get('/:id/attachment', async (req: Request, res: Response) => {
  try {
    const user = await getAuthUser(req)
    if (!user) { res.status(401).json({ error: 'Not authenticated' }); return }

    const consultationId = String(req.params.id)
    const path = String(req.query.path ?? '')

    const { data: consultation } = await supabase
      .from('consultations')
      .select('client_id, lawyer_id')
      .eq('id', consultationId)
      .maybeSingle()

    if (!consultation) { res.status(404).json({ error: 'Not found' }); return }
    if (consultation.client_id !== user.id && consultation.lawyer_id !== user.id) {
      res.status(403).json({ error: 'Not your consultation' }); return
    }

    // The prefix is the authorisation: a path outside this consultation's
    // folder is not this consultation's document, whoever is asking.
    if (!path.startsWith(`chat/${consultationId}/`)) {
      res.status(403).json({ error: 'Not a document from this consultation' }); return
    }

    const { data: signed, error } = await supabase.storage
      .from('legalx-lawyer-docs')
      .createSignedUrl(path, 3600)

    if (error || !signed?.signedUrl) { res.status(404).json({ error: 'Not found' }); return }

    res.set('Cache-Control', 'private, max-age=1800')

    // A native client cannot follow this redirect: it needs the signed URL
    // itself to hand to a viewer, and reading a Location header back through
    // the app's networking stack is not something every runtime exposes.
    // The browser keeps the redirect, which is what an <img> or <a> needs.
    if (req.query.format === 'json') {
      res.json({ url: signed.signedUrl })
      return
    }

    res.redirect(302, signed.signedUrl)
  } catch (err) {
    logger.error(errorInfo(err), '[consultations/attachment]')
    res.status(500).json({ error: 'Internal server error' })
  }
})

// ── PATCH /api/consultations/:id/cancel ──────────────────────────────────────
// Phase 3.4: Lawyer declines / 20s timeout. Frees the reserved coins.
router.patch('/:id/cancel', async (req: Request, res: Response) => {
  try {
    const user = await getAuthUser(req)
    if (!user) { res.status(401).json({ error: 'Not authenticated' }); return }

    const { data: consultation, error } = await supabase
      .from('consultations').select('*').eq('id', req.params.id).single()

    if (error || !consultation) { res.status(404).json({ error: 'Consultation not found' }); return }

    const isParticipant = consultation.lawyer_id === user.id || consultation.client_id === user.id
    if (!isParticipant) { res.status(403).json({ error: 'Not authorized to cancel' }); return }

    /**
     * Cancel is for a consultation that never started. [PAY-01]
     *
     * It used to mark any consultation cancelled and unpaid, whatever had
     * happened in it — so a client could talk for twenty minutes, call this,
     * and pay nothing. Once the clock has started the only way out is
     * settlement, which bills what was actually used.
     */
    const settle = async () => {
      const settled = await settleConsultation(String(req.params.id))
      res.json({
        message: 'Consultation ended and settled',
        consultationId: req.params.id,
        settled: true,
        durationSeconds: settled.durationSeconds,
        totalAmount: settled.totalAmount,
      })
    }
    if (consultation.started_at) { await settle(); return }

    // Only if it still has not started:
    // the clock may have begun since it was read, and that call is billed.
    const { data: cancelled, error: cancelErr } = await supabase.from('consultations').update({
      status: 'cancelled',
      payment_status: 'unpaid',
      ended_at: new Date().toISOString(),
    }).eq('id', req.params.id).in('status', ['pending', 'in_progress']).is('started_at', null)
      .select('id').maybeSingle()
    if (cancelErr) throw cancelErr
    if (!cancelled) { await settle(); return }

    res.json({ message: 'Consultation cancelled', consultationId: req.params.id })
  } catch (err) {
    logger.error(errorInfo(err), '[consultations/cancel]')
    res.status(500).json({ error: 'Internal server error' })
  }
})

// ── POST /api/consultations/review ───────────────────────────────────────────
// Post-call rating. Only a client who actually held a consultation with this
// lawyer may review them, so ratings cannot be manufactured by outsiders.
const reviewSchema = z.object({
  targetId: z.string().uuid(),
  rating: z.coerce.number().int().min(1).max(5),
  comment: z.string().max(2000).trim().optional().default(''),
  targetType: z.enum(['lawyer', 'consultation']).default('lawyer'),
})

router.post('/review', validateBody(reviewSchema), async (req: Request, res: Response) => {
  try {
    const user = await getAuthUser(req)
    if (!user) { res.status(401).json({ error: 'Not authenticated' }); return }

    const { targetId, rating, comment, targetType } = req.body

    // The lawyer being rated: either the target itself, or the lawyer on the
    // consultation being rated.
    let lawyerId = targetId
    if (targetType === 'consultation') {
      const { data: consult } = await supabase
        .from('consultations').select('lawyer_id, client_id, status, started_at').eq('id', targetId).maybeSingle()
      if (!consult) { res.status(404).json({ error: 'Consultation not found' }); return }
      if (consult.client_id !== user.id) { res.status(403).json({ error: 'Not your consultation' }); return }
      if (consult.status !== 'completed' || !consult.started_at) {
        res.status(403).json({ error: 'You can review a consultation once it has taken place.' })
        return
      }
      lawyerId = consult.lawyer_id
    } else {
      const { count } = await supabase
        .from('consultations')
        .select('id', { count: 'exact', head: true })
        .eq('lawyer_id', targetId)
        .eq('client_id', user.id)
        // One that was declined, missed or never began is not a consultation.
        .eq('status', 'completed')
        .not('started_at', 'is', null)
      if (!count) {
        res.status(403).json({ error: 'You can only review a lawyer you have consulted.' })
        return
      }
    }

    // One review per client per target, so a second consultation with the same
    // lawyer updates the existing rating rather than colliding with it. The
    // unique key made that a 500 the client was told to retry.
    const { error: insertErr } = await supabase.from('reviews').upsert({
      account_id: user.id,
      target_type: targetType,
      target_id: targetId,
      rating,
      comment: comment || null,
    }, { onConflict: 'account_id,target_type,target_id' })
    if (insertErr) throw insertErr

    // Recompute the lawyer's rating from all their reviews rather than nudging
    // a running average, so a bad write can't skew it permanently.
    if (lawyerId) {
      const { data: all } = await supabase
        .from('reviews').select('rating').eq('target_type', 'lawyer').eq('target_id', lawyerId)
      const ratings = (all ?? []).map(r => Number(r.rating)).filter(Number.isFinite)
      if (ratings.length) {
        const avg = ratings.reduce((a, b) => a + b, 0) / ratings.length
        await supabase.from('lawyer_profiles').update({
          avg_rating: +avg.toFixed(2),
          total_reviews: ratings.length,
        }).eq('account_id', lawyerId)
      }
    }

    res.status(201).json({ message: 'Thanks for your feedback' })
  } catch (err) {
    logger.error(errorInfo(err), '[consultations/review]')
    res.status(500).json({ error: 'Internal server error' })
  }
})

// ── GET /api/consultations/my ─────────────────────────────────────────────────
// Phase 3.5: Paginated history for the authenticated user (client or lawyer).
router.get('/my', async (req: Request, res: Response) => {
  try {
    const user = await getAuthUser(req)
    if (!user) { res.status(401).json({ error: 'Not authenticated' }); return }

    const page = Math.max(1, Number(req.query.page) || 1)
    const limit = 20
    const offset = (page - 1) * limit
    const filterCol = user.role === 'lawyer' ? 'lawyer_id' : 'client_id'

    const { data, error, count } = await supabase
      .from('consultations')
      // Named one by one: the row also holds what the advocate earned and how the
      // client paid, and each side would see the other's.
      .select('id, lawyer_id, type, status, started_at, ended_at, fee_per_minute, credits_charged_paise, platform_fee_paise, created_at', { count: 'exact' })
      .eq(filterCol, user.id)
      .order('created_at', { ascending: false })
      .range(offset, offset + limit - 1)

    if (error) { res.status(500).json({ error: 'Failed to fetch consultations' }); return }

    res.json({ consultations: data ?? [], pagination: { page, limit, total: count ?? 0 } })
  } catch (err) {
    logger.error(errorInfo(err), '[consultations/my]')
    res.status(500).json({ error: 'Internal server error' })
  }
})

// ── GET /api/consultations/:id ───────────────────────────────────────────────
/**
 * One consultation, for either side of it, with what it has cost so far — so no
 * screen has to work the price out for itself.
 *
 * MUST stay below the named routes: /my, /lawyer and /incoming would match it.
 */
router.get('/:id', async (req: Request, res: Response) => {
  try {
    const user = await getAuthUser(req)
    if (!user) { res.status(401).json({ error: 'Not authenticated' }); return }

    const id = String(req.params.id)
    if (!z.string().uuid().safeParse(id).success) { res.status(404).json({ error: 'Consultation not found' }); return }
    const { data: c, error } = await supabase
      .from('consultations')
      .select(`id, client_id, lawyer_id, type, status, payment_status, fee_per_minute, started_at, ended_at, duration_seconds, created_at, post_call_note, ${CHARGE_COLUMNS}`)
      .eq('id', id)
      .maybeSingle()
    if (error) throw error
    if (!c) { res.status(404).json({ error: 'Consultation not found' }); return }
    if (c.client_id !== user.id && c.lawyer_id !== user.id) { res.status(403).json({ error: 'Not your consultation' }); return }

    const open = c.status === 'pending' || c.status === 'in_progress'
    const budget = open && c.started_at ? consultationBudget(c) : null
    const cost = await costFields(c)
    res.json({
      id: c.id,
      clientId: c.client_id,
      lawyerId: c.lawyer_id,
      type: c.type,
      status: shownStatus(c.status, budget),
      ...cost,
      feePerMinute: Number(c.fee_per_minute ?? 0),
      startedAt: c.started_at,
      endedAt: c.ended_at,
      durationSeconds: c.duration_seconds,
      createdAt: c.created_at,
      postCallNote: c.post_call_note ?? null,
      ...(budget ?? {}),
    })
  } catch (err) {
    logger.error(errorInfo(err), '[consultations/:id]')
    res.status(500).json({ error: 'Internal server error' })
  }
})

export default router
