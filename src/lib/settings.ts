/**
 * Admin-editable business numbers.
 *
 * These used to be hardcoded. They now live in app_settings and are read
 * through a short cache so a change takes effect within a minute without a
 * deploy. Every read falls back to the code default, so the service works even
 * if the table is empty or unreachable — the defaults in settingsCore ARE the
 * contract, and app_settings only overrides them.
 */

import { supabase } from './supabase'
import { logger } from './logger'
import { BILLING_GRACE_SECONDS, PLATFORM_FEE_PAISE } from './consultation'
import {
  SETTING_DEFAULTS, SETTING_VALIDATORS, DOCUMENT_PRICE_HARD_FLOOR_PAISE, mergeSettings,
  type SettingKey, type Settings,
} from './settingsCore'

export {
  SETTING_DEFAULTS, SETTING_VALIDATORS, DOCUMENT_PRICE_HARD_FLOOR_PAISE, mergeSettings,
}
export type { SettingKey, Settings }

const TTL_MS = 60_000
let cache: { at: number; values: Settings } | null = null

/** Drop the cache so the next read reflects a change immediately (called on PUT). */
export function invalidateSettingsCache(): void {
  cache = null
}

/**
 * All settings, db-over-defaults, cached for 60s. Never throws: on any failure
 * it returns the code defaults, so a settings outage degrades to the shipped
 * numbers rather than breaking orders.
 */
export async function getSettings(): Promise<Settings> {
  if (cache && Date.now() - cache.at < TTL_MS) return cache.values

  let rows: { key: string; value: unknown }[] = []
  try {
    const { data, error } = await supabase.from('app_settings').select('key, value')
    if (error) throw error
    rows = data ?? []
  } catch (err) {
    logger.warn({ err }, '[settings] falling back to defaults')
  }

  const values = mergeSettings(rows)
  cache = { at: Date.now(), values }
  return values
}

export async function getSetting(key: SettingKey): Promise<number> {
  return (await getSettings())[key]
}

/** The client-safe view for GET /api/config — all of these are safe to expose.
 *  With the money rules a screen shows before anything is bought. */
export async function clientConfig() {
  return {
    ...await getSettings(),
    order_platform_fee_paise: PLATFORM_FEE_PAISE,
    consultation_platform_fee_paise: PLATFORM_FEE_PAISE,
    billing_grace_seconds: BILLING_GRACE_SECONDS,
  }
}
