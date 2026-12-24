import type { SupabaseClient } from '@supabase/supabase-js'
import { EXHAUSTION_GRACE_SECONDS, MAX_HELD_MINUTES } from './consultation'
import { errorInfo } from './errorInfo'
import { logger } from './logger'

/**
 * Raising a running consultation's hold: the one path, for both ways a client
 * can ask — directly, or together with a top-up.
 */
export type HoldExtension =
  | { ok: true; minutes: number; heldPaise: number; extended: boolean }
  | { ok: false; reason: 'not_found' | 'not_balance_funded' | 'ended' }

type Db = Pick<SupabaseClient, 'rpc' | 'from'>

/** Null means it could not be tried. The client may ask again: it is to a
 *  total, so asking twice is the same as asking once. */
export async function extendConsultation(
  db: Db, consultationId: string, clientId: string, totalMinutes: number,
): Promise<HoldExtension | null> {
  const { data, error } = await db.rpc('extend_consultation_hold', {
    p_consultation_id: consultationId,
    p_client_id: clientId,
    p_total_minutes: totalMinutes,
    p_max_minutes: MAX_HELD_MINUTES,
    p_grace_seconds: EXHAUSTION_GRACE_SECONDS,
  })
  if (error || !data) {
    logger.error({ ...errorInfo(error), consultationId }, '[extend] could not extend the hold')
    return null
  }
  return data.ok
    ? { ok: true, minutes: Number(data.minutes), heldPaise: Number(data.held_paise), extended: Boolean(data.extended) }
    : { ok: false, reason: data.reason }
}

/**
 * Does what the client asked for when they opened this top-up. Null when they
 * asked for nothing — a top-up on its own never changes a consultation.
 *
 * Never throws: the money is already in the wallet, and that is what the caller
 * has to report whatever happens here.
 */
export async function extendForTopup(db: Db, razorpayOrderId: string): Promise<HoldExtension | null> {
  try {
    const { data, error } = await db.from('wallet_topups')
      .select('account_id, extend_consultation_id, extend_to_minutes')
      .eq('razorpay_order_id', razorpayOrderId).maybeSingle()
    if (error) throw error
    if (!data?.extend_consultation_id || !data.extend_to_minutes) return null
    return await extendConsultation(db, data.extend_consultation_id, data.account_id, data.extend_to_minutes)
  } catch (err) {
    logger.error(errorInfo(err), '[extend] could not extend after a top-up')
    return null
  }
}
