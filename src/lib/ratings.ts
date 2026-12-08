/**
 * Combining a lawyer's ratings from both sources — consultation reviews and
 * document-order ratings — into one figure for the public profile. Pure, so the
 * aggregation is tested without a database.
 */

export interface RatingItem {
  rating: number
  comment?: string | null
  source: 'consultation' | 'order'
  createdAt?: string | null
}

export interface AggregatedRating {
  avgRating: number | null
  reviewCount: number
  reviews: RatingItem[]
}

/** Mean rating (1 decimal), count, and the reviews newest-first. Invalid
 * ratings (outside 1–5 or non-finite) are ignored. */
export function aggregateLawyerRating(items: RatingItem[]): AggregatedRating {
  const valid = items.filter(i => Number.isFinite(i.rating) && i.rating >= 1 && i.rating <= 5)
  if (valid.length === 0) return { avgRating: null, reviewCount: 0, reviews: [] }
  const sum = valid.reduce((s, i) => s + i.rating, 0)
  const avgRating = Math.round((sum / valid.length) * 10) / 10
  const reviews = [...valid].sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? ''))
  return { avgRating, reviewCount: valid.length, reviews }
}
