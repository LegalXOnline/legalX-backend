import { Router, Request, Response, NextFunction } from 'express'
import { DOCUMENTS, getDocument, govtDutyNote } from '../lib/documents'
import { supabase } from '../lib/supabase'
import { isUsableAccount } from '../lib/auth'
import { logger } from '../lib/logger'

const router = Router()

/**
 * The service catalogue and the lawyers who offer each service.
 *
 * Public and unauthenticated — the same data the website and the app render
 * before anyone signs in. The service COPY (title, tag, checklist, FAQ) is
 * static, from documents.ts; the PRICE is not: LegalX no longer sets one. Each
 * card shows "from ₹X", the lowest price among the verified lawyers currently
 * offering it, and how many there are. Zero → the service is "currently
 * unavailable" and the client is steered to talk to a lawyer instead.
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
router.get('/', async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const { data: offerings, error } = await supabase
      .from('lawyer_document_offerings')
      .select('lawyer_id, service_slug, price_paise')
      .eq('enabled', true)
    if (error) throw error

    const rows = offerings ?? []
    const publicIds = await publicLawyerIds([...new Set(rows.map(o => o.lawyer_id))])

    // Per slug: how many public lawyers offer it, and the lowest price.
    const agg = new Map<string, { count: number; minPaise: number | null }>()
    for (const o of rows) {
      if (!publicIds.has(o.lawyer_id) || o.price_paise == null) continue
      const cur = agg.get(o.service_slug) ?? { count: 0, minPaise: null }
      cur.count += 1
      cur.minPaise = cur.minPaise == null ? o.price_paise : Math.min(cur.minPaise, o.price_paise)
      agg.set(o.service_slug, cur)
    }

    res.json({
      services: DOCUMENTS.map(d => {
        const a = agg.get(d.slug) ?? { count: 0, minPaise: null }
        return {
          id: d.slug,
          slug: d.slug,
          title: d.title,
          tag: d.tag,
          tagline: d.tagline,
          description: d.shortDesc,
          shortDesc: d.shortDesc,
          duration: d.duration,
          estimatedTime: d.estimatedTime,
          legalAct: d.legalAct,
          // Lawyer-priced now: a floor, not a fixed price. Government fee stays
          // separate — it is never part of the lawyer's charge.
          fromPricePaise: a.minPaise,
          fromPriceRupees: a.minPaise != null ? a.minPaise / 100 : null,
          lawyerCount: a.count,
          available: a.count > 0,
          govtDuty: govtDutyNote(d.slug),
        }
      }),
    })
  } catch (err) {
    next(err)
  }
})

function howItWorks() {
  return [
    { n: '01', title: 'Choose a lawyer', description: 'Compare verified advocates offering this service and pick one.' },
    { n: '02', title: 'Your details', description: 'Share the information and documents the filing needs.' },
    { n: '03', title: 'Review', description: 'The advocate prepares your document; you review it.' },
    { n: '04', title: 'Payment', description: 'Pay the advocate’s price securely — government fees, if any, are shown separately.' },
  ]
}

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
router.get('/:slug', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const doc = getDocument(String(req.params.slug ?? '').slice(0, 120))
    if (!doc) return res.status(404).json({ error: 'Service not found' })

    const { data: offerings, error } = await supabase
      .from('lawyer_document_offerings')
      .select('lawyer_id, price_paise')
      .eq('service_slug', doc.slug)
      .eq('enabled', true)
    if (error) throw error

    const rows = (offerings ?? []).filter(o => o.price_paise != null)
    const publicIds = await publicLawyerIds([...new Set(rows.map(o => o.lawyer_id))])
    const prices = rows.filter(o => publicIds.has(o.lawyer_id)).map(o => o.price_paise as number)
    const minPaise = prices.length ? Math.min(...prices) : null

    return res.json({
      service: {
        ...doc,
        id: doc.slug,
        description: doc.shortDesc,
        fromPricePaise: minPaise,
        fromPriceRupees: minPaise != null ? minPaise / 100 : null,
        lawyerCount: prices.length,
        available: prices.length > 0,
        govtDuty: govtDutyNote(doc.slug),
        breadcrumb: `Services / ${doc.tag}`,
        howItWorks: howItWorks(),
      },
    })
  } catch (err) {
    logger.error({ err }, '[services/:slug] failed')
    next(err)
  }
})

export default router
