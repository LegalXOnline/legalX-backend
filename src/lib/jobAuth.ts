/**
 * Credentials for the scheduled-job endpoints (/api/jobs/*).
 *
 * The scheduler (cron-job.org) is a third party that stores whatever secret it
 * is given. ADMIN_SECRET also unlocks the internal leads endpoints, so handing
 * it over would let a leaked scheduler account do more than run jobs. A
 * dedicated JOB_SECRET fixes that: it is accepted ONLY here, so it can trigger
 * the jobs and nothing else.
 *
 * Two credentials are accepted, so nothing already calling the jobs breaks:
 *   - `x-job-secret: <JOB_SECRET>`     — the dedicated, job-only secret.
 *   - `x-admin-secret: <ADMIN_SECRET>` — the legacy credential. Still honoured;
 *     retire it once nothing sends it (it is logged when used).
 *
 * Pure and database-free so it is unit-tested; the Express middleware in
 * auth.ts only adapts it to a request.
 */

import crypto from 'crypto'

/**
 * Constant-time compare. A plain === stops at the first wrong byte, and that
 * timing difference is enough to recover a secret one character at a time.
 */
export function constantTimeEqual(given: string, expected: string): boolean {
  const a = Buffer.from(given)
  const b = Buffer.from(expected)
  return a.length === b.length && crypto.timingSafeEqual(a, b)
}

export type JobCredential = 'job-secret' | 'legacy-admin-secret'

/** True when `given` is a non-empty string equal to a non-empty `expected`. */
function matches(given: unknown, expected: string | undefined): boolean {
  return typeof given === 'string'
    && given.length > 0
    && typeof expected === 'string'
    && expected.length > 0
    && constantTimeEqual(given, expected)
}

/**
 * Which credential, if any, authenticates this request. The dedicated secret is
 * checked first. A header holding an array (the header sent twice) is never a
 * match — only a single string can be.
 */
export function matchJobCredential(input: {
  jobHeader: unknown
  adminHeader: unknown
  jobSecret: string | undefined
  adminSecret: string | undefined
}): JobCredential | null {
  if (matches(input.jobHeader, input.jobSecret)) return 'job-secret'
  if (matches(input.adminHeader, input.adminSecret)) return 'legacy-admin-secret'
  return null
}

/** True when the request carried either credential header at all. */
export function presentedJobCredential(jobHeader: unknown, adminHeader: unknown): boolean {
  const has = (v: unknown) => typeof v === 'string' && v.length > 0
  return has(jobHeader) || has(adminHeader)
}

/** Shortest JOB_SECRET we consider acceptable (e.g. 24 random characters). */
export const MIN_JOB_SECRET_LENGTH = 24

/**
 * Problems with the job-secret configuration, for a startup warning. Nothing
 * here refuses to start — a weak or shared secret still works, it just defeats
 * the point of having a separate one, and the operator should be told.
 */
export function jobSecretWarnings(jobSecret: string | undefined, adminSecret: string | undefined): string[] {
  if (!jobSecret) {
    return ['JOB_SECRET is not set: scheduled jobs can only be triggered with the legacy ADMIN_SECRET header']
  }
  const warnings: string[] = []
  if (jobSecret === adminSecret) {
    warnings.push('JOB_SECRET equals ADMIN_SECRET: the scheduler secret is not isolated from admin access')
  }
  if (jobSecret.length < MIN_JOB_SECRET_LENGTH) {
    warnings.push(`JOB_SECRET is shorter than ${MIN_JOB_SECRET_LENGTH} characters: use a long random value`)
  }
  return warnings
}
