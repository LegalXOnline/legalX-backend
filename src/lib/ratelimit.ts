import crypto from 'crypto'
import type { Request } from 'express'

/**
 * Who a rate limit should count against. [BE-01]
 *
 * By IP it counted against almost nobody usefully. Every browser request
 * reaches this service through the Vercel rewrite, so the backend sees one
 * egress address for the entire site: every visitor shares a single bucket,
 * one heavy user can spend everyone's budget, and the cap has to be set so
 * high — three thousand per fifteen minutes — that it stops being a limit at
 * all. It was set there because anything lower locked the whole site out
 * within minutes of real use.
 *
 * Keyed on the credential instead, a signed-in caller gets their own bucket.
 * The token is hashed rather than used directly: a rate-limit store is not
 * somewhere a bearer token should sit, and the hash is just as unique.
 *
 * This runs before authentication, so it cannot resolve a user id — it does
 * not need to. Two sessions of the same person counting separately is fine;
 * what matters is that they do not count against everyone else.
 */

/** Sessions, not people. Truncated because collisions here cost nothing. */
function hashCredential(token: string): string {
  return crypto.createHash('sha256').update(token).digest('base64url').slice(0, 24)
}

/**
 * The bucket this request belongs in.
 *
 * `u:` is a credential, `ip:` an anonymous caller. The prefix keeps the two
 * namespaces from ever colliding.
 */
export function callerKey(req: Request): string {
  const cookie = (req as Request & { cookies?: Record<string, string> }).cookies?.lx_access_token
  if (typeof cookie === 'string' && cookie.length > 0) return `u:${hashCredential(cookie)}`

  const header = req.headers.authorization
  if (typeof header === 'string' && header.startsWith('Bearer ')) {
    const token = header.slice('Bearer '.length).trim()
    if (token.length > 0) return `u:${hashCredential(token)}`
  }

  // Anonymous. Still shared behind the rewrite, which is why the anonymous
  // allowance stays generous — a real visitor must not be caught by it.
  return `ip:${req.ip ?? 'unknown'}`
}

/** True when the request carries a credential, so it gets the signed-in cap. */
export function isAuthenticatedCaller(req: Request): boolean {
  return callerKey(req).startsWith('u:')
}

/**
 * Per-caller allowances for a fifteen-minute window.
 *
 * A signed-in session gets a real limit, because it is theirs alone. Anonymous
 * traffic keeps a high one, because it is still every visitor sharing a single
 * egress address and a low cap there is the original bug.
 */
export const WINDOW_MS = 15 * 60 * 1000
export const AUTHENTICATED_MAX = 600
export const ANONYMOUS_MAX = 3000

export function maxForRequest(req: Request): number {
  return isAuthenticatedCaller(req) ? AUTHENTICATED_MAX : ANONYMOUS_MAX
}
