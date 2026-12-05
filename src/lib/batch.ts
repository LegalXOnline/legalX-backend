/**
 * Splits a list into batches of at most `size`.
 *
 * Used to keep a database filter like `id IN (…)` short. PostgREST carries the
 * list in the request URL, and gateways cap URL length (commonly 8–16 KB); a
 * UUID is 37 characters in a list, so a few hundred ids can already be refused.
 */
export function chunk<T>(items: readonly T[], size: number): T[][] {
  if (!Number.isInteger(size) || size < 1) throw new RangeError(`chunk size must be a positive integer, got ${size}`)
  const out: T[][] = []
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
  return out
}
