/** What a lawyer earns on one order, read from the database (the rule is in payout.ts). */

import { supabase } from './supabase'
import { documentEarnings, type DocumentEarningLine } from './payout'

export type EarningState = 'after_acceptance' | 'on_hold' | 'payable' | 'paid'

export interface OrderEarning { lines: DocumentEarningLine[]; grossPaise: number; netPaise: number; state: EarningState }

/** Null unless the order is this lawyer's and is, or was, being worked on. */
export async function documentEarningsForLawyer(orderId: string, lawyerId: string): Promise<OrderEarning | null> {
  const [{ data: o, error }, { data: paid, error: paidErr }] = await Promise.all([
    supabase.from('service_orders')
      .select('assigned_lawyer_id, doc_status, price_snapshot_paise, refund_amount_paise, platform_fee_rate_snapshot, earning_hold, earning_settled')
      .eq('id', orderId).maybeSingle(),
    supabase.from('order_addon_quotes').select('kind, title, amount_paise')
      .eq('order_id', orderId).eq('status', 'paid').is('refunded_at', null).order('paid_at', { ascending: true }),
  ])
  if (error) throw error
  if (paidErr) throw paidErr
  if (!o || o.assigned_lawyer_id !== lawyerId || ['new', 'cancelled', 'refunded'].includes(o.doc_status)) return null
  const earned = documentEarnings({
    pricePaise: Number(o.price_snapshot_paise ?? 0), refundedPaise: Number(o.refund_amount_paise ?? 0), feeRate: Number(o.platform_fee_rate_snapshot ?? NaN),
    extras: (paid ?? []).map(a => ({
      kind: a.kind === 'revision' ? 'revision' : 'addon', title: a.title ?? (a.kind === 'revision' ? 'Further revision' : 'Add-on'), amountPaise: a.amount_paise,
    })),
  })
  const state = o.earning_settled ? 'paid' : o.earning_hold ? 'on_hold' : o.doc_status === 'completed' ? 'payable' : 'after_acceptance'
  return { ...earned, state }
}
