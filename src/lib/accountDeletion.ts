import { supabase } from './supabase'
import { logger } from './logger'

/** What stops a deletion, as account_deletion_blocker() names it. */
export type DeletionBlocker =
  | 'OPEN_ORDERS' | 'LIVE_CONSULTATION' | 'REFUND_DUE' | 'PAYMENT_IN_PROGRESS' | 'WALLET_NOT_EMPTY' | 'EARNINGS_DUE'

export type AnonymizeResult =
  | { ok: true; removed: Record<string, number> }
  | { ok: false; blocker: DeletionBlocker }
  | { ok: false; unavailable: true }

/**
 * Forgets a person and keeps the books, in one transaction (account_anonymize).
 * Refused while an order, a payment or an earning is unfinished. The login is
 * separate: removeLogin(), afterwards.
 */
export async function anonymizeAccount(a: {
  id: string; email: string; reason: string; deletedBy: string; deletedByEmail: string | null
}): Promise<AnonymizeResult> {
  const { data, error } = await supabase.rpc('account_anonymize', {
    p_account_id: a.id, p_email: a.email, p_reason: a.reason, p_deleted_by: a.deletedBy, p_deleted_by_email: a.deletedByEmail,
  })
  if (error) {
    logger.error({ accountId: a.id, err: error.message }, 'account_anonymize failed')
    return { ok: false, unavailable: true }
  }
  const outcome = data as { ok: boolean; code?: DeletionBlocker; removed?: Record<string, number> }
  return outcome.ok ? { ok: true, removed: outcome.removed ?? {} } : { ok: false, blocker: outcome.code! }
}

/** Removes the sign-in. False if it is still there; an admin can delete the account again to finish. */
export async function removeLogin(accountId: string): Promise<boolean> {
  const { error } = await supabase.auth.admin.deleteUser(accountId)
  if (error) logger.error({ accountId, err: error.message }, 'auth deleteUser failed')
  return !error
}
