import crypto from 'crypto'
import { isIP } from 'net'
import type { Request } from 'express'
import { ipKeyGenerator, rateLimit } from 'express-rate-limit'
import { isProduction } from './env'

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
 * Keyed on the session cookie instead, a signed-in browser gets its own bucket.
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

/** One entry of X-Forwarded-For as a bare address, or null if it is not one. */
function parseAddress(entry: string): string | null {
  const bare = entry.trim()
    .replace(/^\[(.+)\](:\d+)?$/, '$1')           // [v6]:port
    .replace(/^(\d+(?:\.\d+){3}):\d+$/, '$1')    // v4:port
    .replace(/^::ffff:(?=\d+\.)/i, '')           // v4 written as v6
  return isIP(bare) ? bare : null
}

/**
 * The visitor's own address, for keying a limit. [BUG-002]
 *
 * `trust proxy: 1` makes req.ip the last hop, which behind Cloudflare, Render
 * and Vercel is one of their addresses — so every visitor shared a bucket. The
 * visitor is the first entry of X-Forwarded-For.
 *
 * That entry is trustworthy only for traffic through the website: proxies
 * append to the header, so someone calling this service directly can write
 * whatever they like there. Good for telling honest visitors apart, never
 * proof of who is calling — anything guarding one account also needs
 * emailCeiling().
 *
 * An IPv6 address counts as its /56, since one household holds all of it.
 */
export function clientIp(req: Request): string {
  const header = req.headers['x-forwarded-for']
  const entries = (Array.isArray(header) ? header.join(',') : header ?? '').split(',')
  for (const entry of entries) {
    const address = parseAddress(entry)
    if (address) return ipKeyGenerator(address)
  }
  return req.ip ? ipKeyGenerator(req.ip) : 'unknown'
}

/** The email a request is about, spelled the way validation will spell it. */
function bodyEmail(req: Request): string {
  return typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : ''
}

/** One address acting on one email; the address alone when no email is given. */
export function emailIpKey(prefix: string) {
  return (req: Request): string => {
    const email = bodyEmail(req)
    return email ? `${prefix}:${email}:${clientIp(req)}` : `${prefix}-ip:${clientIp(req)}`
  }
}

/**
 * A second, looser limit on one email across every address.
 *
 * emailIpKey on its own would let a caller who invents a new X-Forwarded-For
 * each time guess passwords, or send mail to one inbox, without limit. Set
 * well above the per-address limit, so that one address on its own can never
 * reach it and lock the real owner out.
 */
export function emailCeiling(prefix: string, max: number, message: { error: string }, skipSuccessfulRequests = false) {
  return rateLimit({
    windowMs: WINDOW_MS,
    max,
    // The per-address limiter already writes the RateLimit headers.
    standardHeaders: false,
    legacyHeaders: false,
    skipSuccessfulRequests,
    validate: { xForwardedForHeader: isProduction, keyGeneratorIpFallback: false },
    keyGenerator: (req) => {
      const email = bodyEmail(req)
      return email ? `${prefix}:${email}` : `${prefix}-ip:${clientIp(req)}`
    },
    message,
  })
}

/**
 * The bucket this request belongs in.
 *
 * `u:` is a session cookie, `ip:` everyone else. The prefix keeps the two
 * namespaces from ever colliding.
 *
 * A Bearer token is not looked at. [BUG-010] Nothing has verified it yet, so
 * a made-up one per request used to buy a fresh allowance every time.
 */
export function callerKey(req: Request): string {
  const cookie = (req as Request & { cookies?: Record<string, string> }).cookies?.lx_access_token
  if (typeof cookie === 'string' && cookie.length > 0) return `u:${hashCredential(cookie)}`

  // By address, which an office or a mobile network can share among many people
  // — so the allowance stays generous.
  return `ip:${clientIp(req)}`
}

/** True when the request carries a session cookie, so it gets the signed-in cap. */
export function isAuthenticatedCaller(req: Request): boolean {
  return callerKey(req).startsWith('u:')
}

/**
 * Per-caller allowances for a fifteen-minute window.
 *
 * A browser session gets a real limit, because it is theirs alone. Everyone
 * else — guests and the mobile apps — keeps a high one, because an address can
 * be shared by many people and a low cap there locks them all out.
 */
export const WINDOW_MS = 15 * 60 * 1000
export const AUTHENTICATED_MAX = 600
export const ANONYMOUS_MAX = 3000

export function maxForRequest(req: Request): number {
  return isAuthenticatedCaller(req) ? AUTHENTICATED_MAX : ANONYMOUS_MAX
}
