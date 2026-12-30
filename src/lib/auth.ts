/**
 * All auth in one place. This used to be copy-pasted across seven routes, and
 * the copies had drifted — which is how GET /api/applications/:id ended up
 * with no check at all.
 *
 * Accepts either credential: the website's HttpOnly cookie, or the Bearer
 * token the Android app gets from Supabase.
 */

import type { Request, Response, NextFunction } from 'express'
import { isAuthRetryableFetchError } from '@supabase/supabase-js'
import { supabase, supabaseAuthValidator } from './supabase'
import { logger } from './logger'
import { isUsableAccount } from './consultation'
import {
  constantTimeEqual, matchJobCredential, presentedJobCredential, jobSecretWarnings,
} from './jobAuth'

export type Role = 'client' | 'lawyer' | 'admin'

export interface AuthUser {
  id: string
  email: string | undefined
  role: Role
  /** Display name for admin audit bylines. accounts first, JWT metadata second. */
  name: string | null
  /** From accounts.status. Always usable: getAuthUser refuses the rest. */
  status: string | null
}

export interface AuthedRequest extends Request {
  user?: AuthUser
}

const ROLES: readonly string[] = ['client', 'lawyer', 'admin']

/** Narrows an untrusted value to a Role, or null. Keeps a stray JWT claim out. */
function asRole(value: unknown): Role | null {
  return typeof value === 'string' && ROLES.includes(value) ? (value as Role) : null
}

/** The caller's token, from the cookie the browser sends or the header a device does. */
export function readToken(req: Request): string | null {
  const cookie = req.cookies?.lx_access_token
  if (typeof cookie === 'string' && cookie.length > 0) return cookie

  const header = req.headers.authorization
  if (typeof header === 'string' && header.startsWith('Bearer ')) {
    const token = header.slice('Bearer '.length).trim()
    if (token.length > 0) return token
  }

  return null
}

// ── When we cannot tell who is calling ───────────────────────────────────────

/**
 * The lookup itself failed, so the caller is neither signed in nor signed out.
 * Kept apart from null because the apps drop their session on a 401: one
 * database blip would sign everybody out.
 */
export class AuthUnavailableError extends Error {
  constructor(readonly code?: string) {
    super('Could not look up the caller')
    this.name = 'AuthUnavailableError'
  }
}

/**
 * Sends the 503 for an AuthUnavailableError and says whether it did. First line
 * of the catch in any handler that calls getAuthUser.
 */
export function answerUnavailable(err: unknown, res: Response): boolean {
  if (!(err instanceof AuthUnavailableError)) return false
  if (!res.headersSent) {
    res.status(503).json({ error: 'Service temporarily unavailable', code: 'SERVICE_UNAVAILABLE' })
  }
  return true
}

/** True when Supabase sign-in could not be reached, as opposed to refusing the token. */
export function isSignInFault(error: unknown): boolean {
  return isAuthRetryableFetchError(error)
}

// A route asks for the caller two or three times. Each resolve is a Supabase
// round trip plus a row read, so cache it per request.
const RESOLVED = Symbol('legalx.authUser')

/** Why a valid token was still refused, so a guard can say more than "sign in". */
type Resolved = AuthUser | 'inactive' | null

async function resolveOnce(req: Request): Promise<Resolved> {
  const memo = req as Request & { [RESOLVED]?: Resolved }
  if (RESOLVED in memo) return memo[RESOLVED] ?? null

  const resolved = await resolveAuthUser(req)
  memo[RESOLVED] = resolved
  return resolved
}

/**
 * The caller, or null. Use where "not signed in" is a case the handler
 * handles; use requireAuth where it should end the request.
 *
 * A suspended or deleted account is null too, so a route that forgets to check
 * the status is still safe. [BUG-005]
 *
 * Throws AuthUnavailableError when the lookup fails; see answerUnavailable.
 */
export async function getAuthUser(req: Request): Promise<AuthUser | null> {
  const resolved = await resolveOnce(req)
  return resolved === 'inactive' ? null : resolved
}

/** True when getAuthUser refused a genuine token because of the account's status. */
export async function isInactiveCaller(req: Request): Promise<boolean> {
  return await resolveOnce(req) === 'inactive'
}

async function resolveAuthUser(req: Request): Promise<Resolved> {
  const token = readToken(req)
  if (!token) return null

  // Must be the validator client. getUser() caches the session on whichever
  // client calls it, and on the primary that silently rebinds every later
  // query to this user under RLS.
  const { data, error } = await supabaseAuthValidator.auth.getUser(token)
  if (isSignInFault(error)) throw new AuthUnavailableError()
  if (error || !data.user) return null

  // Role comes from accounts, not the JWT. A token is a snapshot; a demotion
  // has to bite now, not whenever it expires.
  const { data: account, error: accountError } = await supabase
    .from('accounts')
    .select('role, status, first_name, last_name')
    .eq('id', data.user.id)
    .maybeSingle()

  // No row, no access. The role must never fall back to user_metadata: users
  // can edit that themselves, so one failed query made anyone an admin. [BUG-022]
  if (accountError) {
    logger.error({ reqId: req.id, code: accountError.code }, 'accounts lookup failed')
    throw new AuthUnavailableError(accountError.code)
  }
  const role = asRole(account?.role)
  if (!account || !role) return null
  if (!isUsableAccount(account.status)) return 'inactive'

  const meta = (data.user.user_metadata ?? {}) as Record<string, unknown>

  return {
    id: data.user.id,
    email: data.user.email,
    role,
    name: resolveName(account, meta),
    status: typeof account.status === 'string' ? account.status : null,
  }
}

/** accounts first, JWT metadata second, nothing third. Never an empty string. */
function resolveName(
  account: { first_name?: string | null; last_name?: string | null } | null | undefined,
  meta: Record<string, unknown>,
): string | null {
  const fromAccount = [account?.first_name, account?.last_name]
    .filter((part): part is string => typeof part === 'string' && part.trim().length > 0)
    .join(' ')
    .trim()
  if (fromAccount) return fromAccount

  const fromMeta = [meta.first_name, meta.last_name]
    .filter((part): part is string => typeof part === 'string' && part.trim().length > 0)
    .join(' ')
    .trim()
  if (fromMeta) return fromMeta

  if (typeof meta.full_name === 'string' && meta.full_name.trim()) return meta.full_name.trim()

  return null
}

/** Ends the request with 401 unless a valid, usable credential is present. */
export async function requireAuth(req: Request, res: Response, next: NextFunction) {
  try {
    const user = await getAuthUser(req)
    if (!user) {
      if (await isInactiveCaller(req)) res.status(403).json({ error: 'This account is not active.', code: 'ACCOUNT_SUSPENDED' })
      else res.status(401).json({ error: 'Not authenticated' })
      return
    }
    ;(req as AuthedRequest).user = user
    next()
  } catch (err) {
    if (answerUnavailable(err, res)) return
    res.status(401).json({ error: 'Unauthorized' })
  }
}

/**
 * 401 when signed out, 403 when the role is wrong. Kept distinct: a 401 means
 * sign in again, a 403 means this will never work.
 */
export function requireRole(...roles: Role[]) {
  return async function roleGate(req: Request, res: Response, next: NextFunction) {
    try {
      const user = await getAuthUser(req)
      if (!user) {
        if (await isInactiveCaller(req)) res.status(403).json({ error: 'This account is not active.', code: 'ACCOUNT_SUSPENDED' })
        else res.status(401).json({ error: 'Not authenticated' })
        return
      }
      if (!roles.includes(user.role)) {
        res.status(403).json({ error: `Forbidden — ${roles.join(' or ')} access only` })
        return
      }
      ;(req as AuthedRequest).user = user
      next()
    } catch (err) {
      if (answerUnavailable(err, res)) return
      res.status(401).json({ error: 'Unauthorized' })
    }
  }
}

export const requireAdmin = requireRole('admin')
export const requireLawyer = requireRole('lawyer')
export const requireClient = requireRole('client')

/**
 * Attaches the caller if present, never refuses one. For routes open to guests
 * that should still record who acted when someone is signed in.
 */
export async function optionalAuth(req: Request, res: Response, next: NextFunction) {
  try {
    const user = await getAuthUser(req)
    if (user) (req as AuthedRequest).user = user
  } catch (err) {
    // As a guest, what a signed-in client is sending would lose its owner.
    if (answerUnavailable(err, res)) return
    // A bad credential on an open route is not an error — carry on as a guest.
  }
  next()
}

/** True when the row is the caller's, or the caller is an admin. */
export function ownsOrAdmin(user: AuthUser, ownerId: string | null | undefined): boolean {
  if (user.role === 'admin') return true
  return ownerId != null && ownerId === user.id
}

// ── Machine credentials ───────────────────────────────────────────────────────

// Machine credential for the leads list and the cron. Thrown at load: a
// service that cannot authenticate its own jobs should not start.
const ADMIN_SECRET = process.env.ADMIN_SECRET
if (!ADMIN_SECRET) {
  throw new Error('ADMIN_SECRET must be set in environment')
}

// The comparison lives in jobAuth.ts (database-free, unit-tested) and is
// re-exported here so existing imports keep working.
export { constantTimeEqual }

/**
 * One guard, two headers. The difference is deliberate: /api/jobs reads a
 * custom header, which a cross-origin page cannot set without a preflight we
 * never approve — that is what lets it sit outside CSRF. Accepting either
 * header everywhere would quietly undo that.
 */
function machineSecretGuard(headerName: 'authorization' | 'x-admin-secret') {
  const isBearer = headerName === 'authorization'

  return function secretGate(req: Request, res: Response, next: NextFunction) {
    const expected = process.env.ADMIN_SECRET
    if (!expected) {
      // Unreachable today, but misconfigured is a 503, not a 401.
      res.status(503).json({ error: 'Endpoint is not configured' })
      return
    }

    const raw = req.headers[headerName]
    if (typeof raw !== 'string' || raw.length === 0) {
      res.status(401).json({ error: 'Not authenticated' })
      return
    }

    const provided = isBearer && raw.startsWith('Bearer ')
      ? raw.slice('Bearer '.length).trim()
      : raw

    if (!constantTimeEqual(provided, expected)) {
      logger.warn({ reqId: req.id, ip: req.ip, header: headerName }, 'Bad machine credential')
      res.status(401).json({ error: 'Unauthorized' })
      return
    }

    next()
  }
}

/** `Authorization: Bearer <ADMIN_SECRET>` — the internal leads endpoints. */
export const requireAdminSecret = machineSecretGuard('authorization')

/**
 * The scheduled-job endpoints. Accepts `x-job-secret: <JOB_SECRET>` — a secret
 * that works here and nowhere else, so the one handed to the scheduler can only
 * run jobs — or, for callers that predate it, the legacy
 * `x-admin-secret: <ADMIN_SECRET>`. See lib/jobAuth.ts.
 *
 * Same responses as before: 401 "Not authenticated" with no credential, 401
 * "Unauthorized" (and a warning in the log) with a wrong one.
 */
export function requireJobSecret(req: Request, res: Response, next: NextFunction) {
  const jobSecret = process.env.JOB_SECRET
  const adminSecret = process.env.ADMIN_SECRET
  if (!jobSecret && !adminSecret) {
    // Unreachable today (ADMIN_SECRET is required at load), but misconfigured
    // is a 503, not a 401.
    res.status(503).json({ error: 'Endpoint is not configured' })
    return
  }

  const jobHeader = req.headers['x-job-secret']
  const adminHeader = req.headers['x-admin-secret']

  const matched = matchJobCredential({ jobHeader, adminHeader, jobSecret, adminSecret })
  if (matched) {
    // Worth seeing in the logs: it says whether anything still uses the legacy
    // credential, i.e. whether it is safe to retire.
    if (matched === 'legacy-admin-secret') {
      logger.info({ reqId: req.id, path: req.path }, 'Job authenticated with the legacy ADMIN_SECRET header')
    }
    next()
    return
  }

  if (!presentedJobCredential(jobHeader, adminHeader)) {
    res.status(401).json({ error: 'Not authenticated' })
    return
  }

  logger.warn({ reqId: req.id, ip: req.ip, path: req.path }, 'Bad machine credential')
  res.status(401).json({ error: 'Unauthorized' })
}

// Say so at startup if the job secret is missing, weak, or the same as the
// admin secret — any of which quietly defeats having a separate one.
for (const warning of jobSecretWarnings(process.env.JOB_SECRET, process.env.ADMIN_SECRET)) {
  logger.warn(warning)
}

export { isUsableAccount }
