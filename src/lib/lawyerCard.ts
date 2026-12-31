/** A lawyer as a client choosing one sees them. One shape, wherever they are listed. */

export const LAWYER_CARD_COLUMNS = 'account_id, first_name, last_name, years_experience, avg_rating, total_reviews, languages, profile_photo_url'

export function lawyerCard(id: string, p: any, pricePaise: number, turnaroundDays: number | null) {
  const first = p?.first_name ?? ''
  const last = p?.last_name ?? ''
  return {
    slug: id,
    name: `${first} ${last}`.trim(),
    initials: `${first[0] ?? ''}${last[0] ?? ''}`,
    photoUrl: p?.profile_photo_url ? `/api/lawyers/${id}/photo` : null,
    experience: p?.years_experience ?? 0,
    rating: Number(p?.avg_rating) || 0,
    reviewCount: p?.total_reviews ?? 0,
    languages: p?.languages ?? ['English'],
    pricePaise,
    priceRupees: pricePaise / 100,
    turnaroundDays,
  }
}
