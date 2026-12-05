/**
 * The shape of /api/services, kept compatible with the apps already in users'
 * hands.
 *
 * The installed Android app reads `priceLine` (a display string) and
 * `priceNumeric` (a number it SORTS by and builds its billing order from), and
 * the old in-app payment flow still charges the static documents.ts price
 * server-side. So those two fields stay EXACTLY what they were — what the old
 * flow actually charges — rather than becoming the cheapest lawyer's price,
 * which would show one number and charge another.
 *
 * Lawyer-priced discovery is purely additive alongside them: fromPricePaise,
 * lawyerCount, available. The old fields can be retired once the app ships the
 * lawyer-choice flow.
 *
 * Pure and database-free, so the contract the app depends on is unit-tested.
 */

import { govtDutyNote, servicePriceInRupees, type LegalDocument } from './documents'

/**
 * How many lawyers offer a service, and the lowest price.
 * `count: null` means "unknown" — the offerings lookup failed. The catalogue
 * still has to render then, so the legacy fields do not depend on it.
 */
export interface LawyerAggregate {
  count: number | null
  minPaise: number | null
}

export const UNKNOWN_AGGREGATE: LawyerAggregate = { count: null, minPaise: null }

/** What the legacy flow charges and shows. Never null, never NaN. */
export function legacyPriceFields(doc: LegalDocument): { priceLine: string; priceNumeric: number } {
  return {
    priceLine: doc.pricing.total,
    priceNumeric: servicePriceInRupees(doc.slug) ?? doc.pricing.drafting,
  }
}

/** The additive lawyer-priced fields. */
function lawyerPricedFields(agg: LawyerAggregate) {
  return {
    fromPricePaise: agg.minPaise,
    fromPriceRupees: agg.minPaise != null ? agg.minPaise / 100 : null,
    lawyerCount: agg.count,
    // null = unknown (lookup failed), distinct from false = confirmed none.
    available: agg.count == null ? null : agg.count > 0,
  }
}

/** One catalogue card — every field the app's ServiceCard type reads. */
export function serviceListItem(d: LegalDocument, agg: LawyerAggregate) {
  return {
    id: d.slug,
    slug: d.slug,
    title: d.title,
    tag: d.tag,
    tagline: d.tagline,
    description: d.shortDesc,
    shortDesc: d.shortDesc,
    ...legacyPriceFields(d),
    govtDuty: govtDutyNote(d.slug),
    duration: d.duration,
    estimatedTime: d.estimatedTime,
    legalAct: d.legalAct,
    ...lawyerPricedFields(agg),
  }
}

/** The steps the installed app renders today (it has no lawyer-choice step). */
export function legacyHowItWorks(total: string) {
  return [
    { n: '01', title: 'Requirements', description: 'Answer a short questionnaire about your specific needs.' },
    { n: '02', title: 'Your Details', description: 'Provide the names, addresses, and relevant party information.' },
    { n: '03', title: 'Review', description: 'Preview the draft before proceeding.' },
    { n: '04', title: 'Payment', description: `Pay securely. ${total} — no hidden charges.` },
  ]
}

/** The steps for the lawyer-priced flow, for clients that have it. */
export function lawyerPricedHowItWorks() {
  return [
    { n: '01', title: 'Choose a lawyer', description: 'Compare verified advocates offering this service and pick one.' },
    { n: '02', title: 'Your details', description: 'Share the information and documents the filing needs.' },
    { n: '03', title: 'Review', description: 'The advocate prepares your document; you review it.' },
    { n: '04', title: 'Payment', description: 'Pay the advocate’s price securely — government fees, if any, are shown separately.' },
  ]
}

/** One service's detail — the full registry entry plus the compatible fields. */
export function serviceDetail(doc: LegalDocument, agg: LawyerAggregate) {
  return {
    ...doc,
    id: doc.slug,
    description: doc.shortDesc,
    ...legacyPriceFields(doc),
    govtDuty: govtDutyNote(doc.slug),
    breadcrumb: `Services / ${doc.tag}`,
    howItWorks: legacyHowItWorks(doc.pricing.total),
    howItWorksLawyerPriced: lawyerPricedHowItWorks(),
    ...lawyerPricedFields(agg),
  }
}
