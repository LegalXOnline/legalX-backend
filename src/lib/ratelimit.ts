import { isIP } from 'net'
import type { Request } from 'express'
import { ipKeyGenerator, rateLimit } from 'express-rate-limit'
import { isProduction } from './env'

/**
 * Who a rate limit should count against: the visitor's address. [BE-01]
 *
 * Limits run before authentication, so a cookie or a Bearer token here is only
 * a claim. Each used to buy its own bucket, which meant a made-up one per
 * request was never limited at all. [BUG-010]
 */

export const WINDOW_MS = 15 * 60 * 1000

/**
 * Requests one address may make per window. Generous, because an office or a
 * mobile network can put many people behind one address, and a low cap locks
 * them all out together.
 */
export const REQUESTS_MAX = 3000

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

/** One address, whatever the request is about. For caps an email key cannot give. */
export function ipCeiling(prefix: string, max: number, windowMs: number, message: { error: string }) {
  return rateLimit({
    windowMs,
    max,
    standardHeaders: false,
    legacyHeaders: false,
    validate: { xForwardedForHeader: isProduction, keyGeneratorIpFallback: false },
    keyGenerator: (req) => `${prefix}:${clientIp(req)}`,
    message,
  })
}

/** The bucket this request belongs in. */
export function callerKey(req: Request): string {
  return `ip:${clientIp(req)}`
}
