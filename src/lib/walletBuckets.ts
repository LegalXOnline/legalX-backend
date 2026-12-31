/**
 * The three parts of a client's wallet, as the API reports them. One balance to the
 * client; what is spent first and where a refund goes is decided in the database
 * (migrations/20261231000010_wallet_buckets.sql):
 *
 *   welcome    given at signup, gone three months after it
 *   bonus      given by an admin, gone 30 days after it ('promo' in the database)
 *   purchased  what the client paid for; never expires
 *
 * Spent in that order. A refund puts each part back where it came from, with the
 * expiry it had, and nothing in the wallet ever goes back to a card or bank.
 */

import { supabase } from './supabase'
import type { PayMethod } from './documentOrders'

export interface CreditBucket { paise: number; /** Null when there is nothing in it. */ expiresAt: string | null }
export interface WalletBuckets {
  purchasedPaise: number
  welcome: CreditBucket
  /** `expiresAt` is the first of it to go, `lastExpiresAt` the last. */
  bonus: CreditBucket & { lastExpiresAt: string | null }
}

export function bucketsFrom(row: any): WalletBuckets {
  const welcome = Number(row?.welcome_paise ?? 0)
  const bonus = Number(row?.promo_paise ?? 0)
  return {
    purchasedPaise: Number(row?.purchased_paise ?? 0),
    welcome: { paise: welcome, expiresAt: welcome > 0 ? row.welcome_expires_at : null },
    bonus: { paise: bonus, expiresAt: bonus > 0 ? row.promo_expires_at : null, lastExpiresAt: bonus > 0 ? row.promo_last_expires_at : null },
  }
}

/** Welcome and bonus credit together: spent before anything the client paid for. */
export const creditPaise = (b: WalletBuckets): number => b.welcome.paise + b.bonus.paise

/** As they stand now, or as they stood for something placed at `at`. */
export async function walletBuckets(accountId: string, at?: string): Promise<WalletBuckets> {
  const { data, error } = await supabase.rpc('wallet_buckets', { p_account_id: accountId, ...(at ? { p_at: at } : {}) })
  if (error) throw error
  return bucketsFrom(data)
}

// ── Refunds ──────────────────────────────────────────────────────────────────

/** What one charge took from each bucket, and what has been given back since. */
export interface CreditSpend {
  credit_paise: number; credit_returned_paise: number
  promo_paise: number; promo_returned_paise: number
  wallet_paise: number; wallet_returned_paise: number
  kept_paise: number
}
export interface RefundSplit { purchasedPaise: number; bonusPaise: number; welcomePaise: number }

/**
 * Where a refund of this much would go. The same steps as refund_order_coins(): the
 * client's own money first, less the platform fee, then bonus, then welcome credit.
 * No spend recorded means no credit was in the charge.
 */
export function refundSplit(amountPaise: number, s: CreditSpend | null): RefundSplit {
  if (!s) return { purchasedPaise: amountPaise, bonusPaise: 0, welcomePaise: 0 }
  const own = Math.min(amountPaise, Math.max(s.wallet_paise - s.kept_paise - s.wallet_returned_paise, 0))
  const bonusPaise = Math.min(amountPaise - own, s.promo_paise - s.promo_returned_paise)
  const welcomePaise = Math.min(amountPaise - own - bonusPaise, s.credit_paise - s.credit_returned_paise)
  return { purchasedPaise: amountPaise - bonusPaise - welcomePaise, bonusPaise, welcomePaise }
}

export interface RefundPreview extends RefundSplit {
  /** Without the platform fee, which is kept. */
  amountPaise: number
  /** True only for money that came straight from a card or bank: the client picks. */
  canChooseBank: boolean
}

/** What cancelling the order would give back, shown before the client confirms. */
export async function refundPreview(order: { id: string; pay_method: PayMethod; price_snapshot_paise: number | null; refund_amount_paise?: number | null }, chargeKey: string): Promise<RefundPreview> {
  const amountPaise = Math.max(0, Number(order.price_snapshot_paise ?? 0) - Number(order.refund_amount_paise ?? 0))
  if (order.pay_method !== 'coins') return { amountPaise, canChooseBank: true, ...refundSplit(amountPaise, null) }
  const { data, error } = await supabase.from('welcome_credit_spends').select('*').eq('charge_key', chargeKey).maybeSingle()
  if (error) throw error
  return { amountPaise, canChooseBank: false, ...refundSplit(amountPaise, data) }
}

const rupees = (paise: number): string => `₹${(paise / 100).toLocaleString('en-IN')}`

/** "₹907 to your purchased balance and ₹93 to your welcome credit". */
export function describeSplit(s: RefundSplit): string {
  const parts = [
    s.purchasedPaise > 0 && `${rupees(s.purchasedPaise)} to your purchased balance`,
    s.bonusPaise > 0 && `${rupees(s.bonusPaise)} to your bonus credit`,
    s.welcomePaise > 0 && `${rupees(s.welcomePaise)} to your welcome credit`,
  ].filter(Boolean) as string[]
  return parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}` : parts[0] ?? ''
}
