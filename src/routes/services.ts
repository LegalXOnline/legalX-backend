import { Router, Request, Response, NextFunction } from 'express'
import { DOCUMENTS, getDocument, govtDutyNote } from '../lib/documents'
import { serviceListItem, serviceDetail, UNKNOWN_AGGREGATE, type LawyerAggregate } from '../lib/servicesCompat'
import { supabase } from '../lib/supabase'
import { isUsableAccount } from '../lib/auth'
import { logger } from '../lib/logger'

const router = Router()

/**
 * The service catalogue and the lawyers who offer each service.
 *
 * Public and unauthenticated — the same data the website and the app render
 * before anyone signs in. The service COPY (title, tag, checklist, FAQ) is
 * static, from documents.ts; the PRICE is lawyer-set: each card carries
 * "from ₹X" (the lowest price among verified lawyers offering it) and how many
 * there are. Zero → "currently unavailable", and the client is steered to talk
 * to a lawyer instead.
 *
 * Backward compatibility (see lib/servicesCompat.ts): the installed app still
 * reads `priceLine` / `priceNumeric` and its old payment flow still charges the
 * static price, so those two fields are unchanged. The lawyer-priced fields are
 * additive. The catalogue also used to be static and could not fail, so a
 * failure of the lawyer lookup degrades to "unknown" rather than a 500.
 *
 * Bar Council rules: these are informational listings. No "best"/"top" labels,
 * no ranking claims — sorting is a neutral convenience the client chooses.
 */

const VALID_SLUGS = new Set(DOCUMENTS.map(d => d.slug))

/**
 * The lawyer_ids that may appear publicly: verified, and the account itself
 * usable (not suspended/banned/pending-deletion). One place, so the catalogue
 * counts and the per-service list cannot disagree.
 */
async function publicLawyerIds(candidateIds: string[]): Promise<Set<string>> {
  if (candidateIds.length === 0) return new Set()
  const [{ data: profiles }, { data: accounts }] = await Promise.all([
    supabase.from('lawyer_profiles')
      .select('account_id, verification_status')
      .in('account_id', candidateIds)
      .eq('verification_status', 'verified'),
    supabase.from('accounts').select('id, status').in('id', candidateIds),
  ])
  const usable = new Set((accounts ?? []).filter(a => isUsableAccount(a.status)).map(a => a.id))
  return new Set((profiles ?? []).map(p => p.account_id).filter(id => usable.has(id)))
}

// ── GET /api/services ────────────────────────────────────────────────────────
// The list view: static copy per service plus "from ₹X" and the lawyer count.
router.get('/', async (_req: Request, res: Response) => {
  // Per slug: how many public lawyers offer it, and the lowest price. If the
  // lookup fails the catalogue still renders (legacy fields are static), with
  // the lawyer counts reported as unknown rather than as zero.
  const agg = new Map<string, LawyerAggregate>()
  let lookupFailed = false
  try {
    const { data: offerings, error } = await supabase
      .from('lawyer_document_offerings')
      .select('lawyer_id, service_slug, price_paise')
      .eq('enabled', true)
    if (error) throw error

    const rows = offerings ?? []
    const publicIds = await publicLawyerIds([...new Set(rows.map(o => o.lawyer_id))])
    for (const o of rows) {
      if (!publicIds.has(o.lawyer_id) || o.price_paise == null) continue
      const cur = agg.get(o.service_slug) ?? { count: 0, minPaise: null }
      cur.count = (cur.count ?? 0) + 1
      cur.minPaise = cur.minPaise == null ? o.price_paise : Math.min(cur.minPaise, o.price_paise)
      agg.set(o.service_slug, cur)
    }
  } catch (err) {
    lookupFailed = true
    logger.error({ err }, '[services] lawyer lookup failed — serving the catalogue without lawyer counts')
  }

  res.json({
    services: DOCUMENTS.map(d =>
      serviceListItem(d, lookupFailed ? UNKNOWN_AGGREGATE : (agg.get(d.slug) ?? { count: 0, minPaise: null }))),
  })
})

// ── GET /api/services/:slug/lawyers ──────────────────────────────────────────
/**
 * The verified lawyers offering one service, as cards the client chooses from.
 * Sort by price (default), turnaround or rating — neutral, no ranking claims.
 */
router.get('/:slug/lawyers', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const slug = String(req.params.slug ?? '').slice(0, 120)
    if (!VALID_SLUGS.has(slug)) return res.status(404).json({ error: 'Service not found' })

    const sortRaw = String((req.query.sort as string) ?? 'price')
    const sort = (['price', 'turnaround', 'rating'] as const).includes(sortRaw as never) ? sortRaw : 'price'

    const { data: offerings, error } = await supabase
      .from('lawyer_document_offerings')
      .select('lawyer_id, price_paise, turnaround_days')
      .eq('service_slug', slug)
      .eq('enabled', true)
    if (error) throw error

    const rows = (offerings ?? []).filter(o => o.price_paise != null)
    const publicIds = await publicLawyerIds([...new Set(rows.map(o => o.lawyer_id))])
    const eligible = rows.filter(o => publicIds.has(o.lawyer_id))

    if (eligible.length === 0) {
      return res.json({ slug, lawyers: [], available: false })
    }

    const { data: profiles } = await supabase
      .from('lawyer_profiles')
      .select('account_id, first_name, last_name, years_experience, avg_rating, total_reviews, languages, profile_photo_url')
      .in('account_id', eligible.map(o => o.lawyer_id))

    const profById = new Map((profiles ?? []).map(p => [p.account_id, p]))

    let lawyers = eligible.map(o => {
      const p = profById.get(o.lawyer_id)
      const first = p?.first_name ?? ''
      const last = p?.last_name ?? ''
      return {
        slug: o.lawyer_id,
        name: `${first} ${last}`.trim(),
        initials: `${first[0] ?? ''}${last[0] ?? ''}`,
        photoUrl: p?.profile_photo_url ? `/api/lawyers/${o.lawyer_id}/photo` : null,
        experience: p?.years_experience ?? 0,
        rating: Number(p?.avg_rating) || 0,
        reviewCount: p?.total_reviews ?? 0,
        languages: p?.languages ?? ['English'],
        pricePaise: o.price_paise as number,
        priceRupees: (o.price_paise as number) / 100,
        turnaroundDays: o.turnaround_days ?? null,
      }
    })

    lawyers = lawyers.sort((a, b) => {
      if (sort === 'turnaround') return (a.turnaroundDays ?? 9e9) - (b.turnaroundDays ?? 9e9)
      if (sort === 'rating') return b.rating - a.rating
      return a.pricePaise - b.pricePaise // default: price ascending
    })

    return res.json({ slug, sort, available: true, lawyers, govtDuty: govtDutyNote(slug) })
  } catch (err) {
    next(err)
  }
})

// ── GET /api/services/:slug ──────────────────────────────────────────────────
router.get('/:slug', async (req: Request, res: Response) => {
  const doc = getDocument(String(req.params.slug ?? '').slice(0, 120))
  if (!doc) return res.status(404).json({ error: 'Service not found' })

  // As in the list: a failed lawyer lookup must not take the service page down.
  let agg: LawyerAggregate = UNKNOWN_AGGREGATE
  try {
    const { data: offerings, error } = await supabase
      .from('lawyer_document_offerings')
      .select('lawyer_id, price_paise')
      .eq('service_slug', doc.slug)
      .eq('enabled', true)
    if (error) throw error

    const rows = (offerings ?? []).filter(o => o.price_paise != null)
    const publicIds = await publicLawyerIds([...new Set(rows.map(o => o.lawyer_id))])
    const prices = rows.filter(o => publicIds.has(o.lawyer_id)).map(o => o.price_paise as number)
    agg = { count: prices.length, minPaise: prices.length ? Math.min(...prices) : null }
  } catch (err) {
    logger.error({ err, slug: doc.slug }, '[services/:slug] lawyer lookup failed — serving without lawyer counts')
  }

  return res.json({ service: serviceDetail(doc, agg) })
})

export default router
