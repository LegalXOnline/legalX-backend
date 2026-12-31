/**
 * The pure half of settings — defaults, validation and the merge rule — with no
 * database import, so it can be unit-tested and reused without pulling in the
 * Supabase client. settings.ts re-exports all of this and adds the cached,
 * DB-backed reader.
 */

/** The keys and their defaults (the fallback when a row is missing). */
export const SETTING_DEFAULTS = {
  order_call_free_minutes:  15,
  accept_window_hours:      48,
  max_revisions:            2,
  document_min_price_paise: 9900,
  platform_fee_rate:        0.20,
  deliverable_max_mb:       20,
  mask_flag_threshold:      3,
  addon_min_paise:          100,
  chat_max_per_minute:      20,
  open_offer_hours:         24,
  auto_accept_days:         7,
  refund_choice_hours:      48,
} as const

export type SettingKey = keyof typeof SETTING_DEFAULTS
export type Settings = Record<SettingKey, number>

/** The hard DB floor for a document price. The config value may only raise it. */
export const DOCUMENT_PRICE_HARD_FLOOR_PAISE = 9900

/** The gateway and the DB both refuse an add-on below ₹1; config may only raise it. */
export const ADDON_HARD_FLOOR_PAISE = 100

/** Validation for a PUT. Returns an error string, or null if the value is ok. */
export const SETTING_VALIDATORS: Record<SettingKey, (v: number) => string | null> = {
  order_call_free_minutes:  v => (Number.isInteger(v) && v >= 0 && v <= 120) ? null : 'free minutes must be a whole number 0–120',
  accept_window_hours:      v => (Number.isInteger(v) && v >= 1 && v <= 720) ? null : 'accept window must be a whole number of hours 1–720',
  max_revisions:            v => (Number.isInteger(v) && v >= 0 && v <= 10) ? null : 'max revisions must be a whole number 0–10',
  // The hard DB floor is ₹99; config may only raise the minimum, never lower it.
  document_min_price_paise: v => (Number.isInteger(v) && v >= DOCUMENT_PRICE_HARD_FLOOR_PAISE && v <= 10_00_00000) ? null : 'minimum price must be a whole number of paise ≥ 9900 (₹99)',
  platform_fee_rate:        v => (Number.isFinite(v) && v >= 0 && v <= 0.5) ? null : 'platform fee rate must be between 0 and 0.5',
  deliverable_max_mb:       v => (Number.isInteger(v) && v >= 1 && v <= 50) ? null : 'deliverable size must be a whole number of MB 1–50',
  mask_flag_threshold:      v => (Number.isInteger(v) && v >= 1 && v <= 20) ? null : 'mask flag threshold must be a whole number 1–20',
  addon_min_paise:          v => (Number.isInteger(v) && v >= ADDON_HARD_FLOOR_PAISE && v <= 10_00_000) ? null : 'minimum add-on must be a whole number of paise 100–10,00,000 (₹1–₹10,000)',
  chat_max_per_minute:      v => (Number.isInteger(v) && v >= 1 && v <= 120) ? null : 'chat messages per minute must be a whole number 1–120',
  open_offer_hours:         v => (Number.isInteger(v) && v >= 1 && v <= 168) ? null : 'open offer time must be a whole number of hours 1–168',
  auto_accept_days:         v => (Number.isInteger(v) && v >= 1 && v <= 60) ? null : 'automatic acceptance must be a whole number of days 1–60',
  refund_choice_hours:      v => (Number.isInteger(v) && v >= 1 && v <= 336) ? null : 'time to choose a refund must be a whole number of hours 1–336',
}

/**
 * Defaults, overlaid with any valid stored rows, with the hard floor enforced.
 * Unknown keys and non-numeric values are ignored, so a bad row can never break
 * a read — the worst case is the default.
 */
export function mergeSettings(rows: { key: string; value: unknown }[]): Settings {
  const values: Settings = { ...SETTING_DEFAULTS }
  for (const row of rows) {
    if (row.key in SETTING_DEFAULTS) {
      const n = typeof row.value === 'number' ? row.value : Number(row.value)
      if (Number.isFinite(n)) values[row.key as SettingKey] = n
    }
  }
  // The config minimum can only raise the ₹99 hard floor, never go below it.
  values.document_min_price_paise = Math.max(DOCUMENT_PRICE_HARD_FLOOR_PAISE, values.document_min_price_paise)
  values.addon_min_paise = Math.max(ADDON_HARD_FLOOR_PAISE, values.addon_min_paise)
  return values
}
