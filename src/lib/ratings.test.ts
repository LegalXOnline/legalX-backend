import { test } from 'node:test'
import assert from 'node:assert/strict'
import { aggregateLawyerRating } from './ratings'

test('no ratings yields a null average and an empty list', () => {
  assert.deepEqual(aggregateLawyerRating([]), { avgRating: null, reviewCount: 0, reviews: [] })
})

test('consultation and order ratings are averaged together and counted', () => {
  const agg = aggregateLawyerRating([
    { rating: 5, source: 'consultation', createdAt: '2026-12-01T00:00:00Z' },
    { rating: 4, source: 'consultation', createdAt: '2026-12-02T00:00:00Z' },
    { rating: 3, source: 'order', createdAt: '2026-12-03T00:00:00Z' },
  ])
  assert.equal(agg.avgRating, 4)       // (5+4+3)/3
  assert.equal(agg.reviewCount, 3)
  assert.equal(agg.reviews.length, 3)
})

test('reviews come back newest first, across both sources', () => {
  const agg = aggregateLawyerRating([
    { rating: 5, source: 'consultation', createdAt: '2026-11-01T00:00:00Z' },
    { rating: 3, source: 'order', createdAt: '2026-12-05T00:00:00Z' },
    { rating: 4, source: 'order', createdAt: '2026-12-03T00:00:00Z' },
  ])
  assert.deepEqual(agg.reviews.map(r => r.createdAt), [
    '2026-12-05T00:00:00Z', '2026-12-03T00:00:00Z', '2026-11-01T00:00:00Z',
  ])
})

test('the average is rounded to one decimal', () => {
  const agg = aggregateLawyerRating([
    { rating: 5, source: 'order' }, { rating: 4, source: 'order' }, { rating: 4, source: 'consultation' },
  ])
  assert.equal(agg.avgRating, 4.3) // 13/3 = 4.333 → 4.3
})

test('invalid ratings are ignored', () => {
  const agg = aggregateLawyerRating([
    { rating: 5, source: 'order' }, { rating: 0, source: 'order' }, { rating: 9, source: 'consultation' },
    { rating: NaN, source: 'order' },
  ])
  assert.equal(agg.reviewCount, 1)
  assert.equal(agg.avgRating, 5)
})
