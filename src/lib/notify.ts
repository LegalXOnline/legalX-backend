import { supabase } from './supabase'
import { logger } from './logger'

export type NotificationType =
  | 'consultation'
  | 'payment'
  | 'document'
  | 'verification'
  | 'wallet'
  | 'dispute'
  | 'info'

export interface NotificationInput {
  accountId: string
  title: string
  message: string
  type?: NotificationType
  /** In-app path the bell should link to, e.g. `/lawyer-dashboard/consultations`. */
  link?: string | null
  /**
   * Optional structured payload so a native/web client can deep-link exactly,
   * e.g. `{ orderId: '...' }`. Backward compatible: nothing breaks if a reader
   * ignores it, and the row writes with `data = null` if omitted.
   */
  data?: Record<string, unknown> | null
  /** Names the event this is about. A second notification to the same account
   *  with the same key is not written. */
  dedupeKey?: string
}

/**
 * Writes an in-app notification.
 *
 * Deliberately best-effort: notifications are a side-effect of an action that
 * has already committed (a payment captured, a lawyer approved). Throwing here
 * would roll back nothing and would turn a successful operation into an error
 * response, so failures are logged loudly instead.
 */
/** Build one notification row. `data` is included only when non-null so an
 *  insert still works on a DB where the P1 migration hasn't yet added the
 *  `data` column (code ships before the DBA applies migrations manually —
 *  without this guard every bell write would 23503-ish fail silently and, with
 *  persist:false on the push side, no notification would reach the user). */
function row(input: NotificationInput) {
  const base: Record<string, unknown> = {
    account_id: input.accountId,
    title: input.title,
    message: input.message,
    type: input.type ?? 'info',
    link: input.link ?? null,
  }
  if (input.data != null) base.data = input.data
  if (input.dedupeKey) base.dedupe_key = input.dedupeKey
  return base
}

/**
 * Writes a notification unless this account already has one for the same event.
 * False only when it is certain they do: if the write fails for another reason
 * the caller should still reach them by push.
 */
export async function createNotificationOnce(input: NotificationInput & { dedupeKey: string }): Promise<boolean> {
  if (!input.accountId) return false
  const { data, error } = await supabase.from('notifications')
    .upsert(row(input), { onConflict: 'account_id,dedupe_key', ignoreDuplicates: true }).select('id')
  if (!error) return (data?.length ?? 0) > 0
  logger.error({ message: error.message }, 'NOTIFICATION WRITE FAILED')
  return true
}

export async function createNotification(input: NotificationInput): Promise<void> {
  if (!input.accountId) return

  const { error } = await supabase.from('notifications').insert(row(input))

  if (error) {
    // If this is a brand-new deploy and the P1 migration hasn't run yet, the
    // only field that could be rejected is `data`. Retry once without it so
    // the user still sees a bell notification; ops still gets the loud log.
    if (input.data != null && /column.*data/i.test(error.message)) {
      const { error: retryErr } = await supabase.from('notifications').insert(row({ ...input, data: null }))
      if (!retryErr) {
        logger.warn({ message: error.message }, 'NOTIFICATIONS.DATA MISSING — apply the P1 migration')
        return
      }
    }
    // Message only — the input carries account-scoped content.
    logger.error({ message: error.message }, 'NOTIFICATION WRITE FAILED')
  }
}

/** Fan-out helper for the same message to several accounts. */
export async function createNotifications(inputs: NotificationInput[]): Promise<void> {
  const rows = inputs.filter(i => i.accountId).map(row)
  if (!rows.length) return

  const table = supabase.from('notifications')
  const { error } = inputs.some(i => i.dedupeKey)
    ? await table.upsert(rows, { onConflict: 'account_id,dedupe_key', ignoreDuplicates: true })
    : await table.insert(rows)
  if (error) {
    if (/column.*data/i.test(error.message)) {
      // Retry stripped of data.
      const stripped = inputs.filter(i => i.accountId).map(i => row({ ...i, data: null }))
      const { error: retryErr } = await supabase.from('notifications').insert(stripped)
      if (!retryErr) {
        logger.warn({ message: error.message }, 'NOTIFICATIONS.DATA MISSING — apply the P1 migration')
        return
      }
    }
    logger.error({ message: error.message, count: rows.length }, 'BULK NOTIFICATION WRITE FAILED')
  }
}

/**
 * Every admin account id.
 *
 * In-app alerts for client activity have no single recipient the way a
 * consultation does, so they fan out to whoever is staffing the panel.
 */
export async function adminAccountIds(): Promise<string[]> {
  const { data, error } = await supabase
    .from('accounts')
    .select('id')
    .eq('role', 'admin')
    .eq('status', 'active')

  if (error) {
    logger.error({ err: error.message }, 'ADMIN LOOKUP FAILED')
    return []
  }
  return (data ?? []).map(row => row.id as string)
}

/** Writes one notification to every admin. Best-effort, like the rest of this file. */
export async function notifyAdmins(input: Omit<NotificationInput, 'accountId'>): Promise<void> {
  const ids = await adminAccountIds()
  if (!ids.length) return
  await createNotifications(ids.map(accountId => ({ ...input, accountId })))
}
