import { Router, Request, Response, NextFunction } from 'express'
import crypto from 'crypto'
import { isProduction, resolveAppOrigin } from '../lib/env'
import { supabase, supabaseAnon, supabaseSignIn, supabaseAuthValidator } from '../lib/supabase'
import { sendWelcomeEmail, sendLawyerOnboardingWelcome, sendPasswordResetEmail, sendSignupOtpEmail } from '../lib/email'
import { logger } from '../lib/logger'
import {
  validateBody,
  authSignupSchema,
  authLoginSchema,
  authForgotPasswordSchema,
  authResetPasswordSchema,
  signupRequestOtpSchema,
  signupVerifyOtpSchema,
} from '../lib/validation'

import { rateLimit } from 'express-rate-limit'
import { answerUnavailable, AuthUnavailableError, isSignInFault } from '../lib/auth'
import { emailCeiling, emailIpKey, ipCeiling } from '../lib/ratelimit'

const router = Router()

/**
 * How long the browser keeps the session cookies, independent of how long the
 * tokens inside them are valid. Matches the refresh token's 30-day life so the
 * client always has something to present, and a stale access token can be
 * exchanged rather than looking like a signed-out user.
 */
const SESSION_COOKIE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000

// Password-recovery endpoints send email and mutate credentials — much tighter
// than the global 100/15min so a stolen inbox can't be brute-forced or spammed.
// Per visitor and email [BUG-002], then per visitor across every email, then per
// email across every visitor. In that order: a request refused by one layer is
// not counted by the next, so a blocked visitor cannot use up the owner's share.
const HOUR_MS = 60 * 60 * 1000
const HOURLY_LIMITED = { error: 'Too many requests from your network. Please wait an hour and try again.' }
const RESET_LIMITED = { error: 'Too many password reset attempts. Please wait 15 minutes and try again.' }
const passwordResetLimiter = [rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  validate: { xForwardedForHeader: isProduction, keyGeneratorIpFallback: false },
  keyGenerator: emailIpKey('reset'),
  message: RESET_LIMITED,
}), ipCeiling('reset-ip', 10, HOUR_MS, HOURLY_LIMITED), emailCeiling('reset', 15, RESET_LIMITED)]

// Signup OTP — the same three layers. Requesting a code and entering it both count.
const OTP_LIMITED = { error: 'Too many OTP requests. Please wait 15 minutes and try again.' }
const signupOtpLimiter = [rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  validate: { xForwardedForHeader: isProduction, keyGeneratorIpFallback: false },
  keyGenerator: emailIpKey('otp'),
  message: OTP_LIMITED,
}), ipCeiling('otp-ip', 20, HOUR_MS, HOURLY_LIMITED), emailCeiling('otp', 30, OTP_LIMITED)]

/**
 * Login brute-force guard. [SEC-04]
 *
 * Keyed on the email and the visitor's address together. [BUG-028] By email
 * alone, eight wrong guesses from anywhere locked the real owner out; by
 * address alone, one office or mobile network would share a single allowance.
 * The looser cap on the email alone is for guesses spread over many addresses,
 * real or invented.
 *
 * Only failures count: `skipSuccessfulRequests` means somebody signing in
 * correctly all day is never throttled, while guesses against one account are.
 */
const LOGIN_LIMITED = { error: 'Too many sign-in attempts for this account. Please wait 15 minutes and try again.' }
const loginLimiter = [rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 8,
  standardHeaders: true,
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  validate: { xForwardedForHeader: isProduction, keyGeneratorIpFallback: false },
  keyGenerator: emailIpKey('login'),
  message: LOGIN_LIMITED,
}), emailCeiling('login', 40, LOGIN_LIMITED, true)]

// ── OTP brute-force guard ─────────────────────────────────────────────────────
// The IP limiter above does not stop an attacker rotating IPs against one
// mailbox, so failures are also counted per email address. In-memory is
// sufficient here: the API runs as a single Render instance. If it is ever
// scaled to multiple instances this must move to a shared store, or each
// instance will keep its own independent (and therefore weaker) count.
const OTP_MAX_ATTEMPTS = 5
const OTP_ATTEMPT_WINDOW_MS = 15 * 60 * 1000
const otpAttempts = new Map<string, { count: number; firstAt: number }>()

function otpAttemptsExceeded(email: string): boolean {
  const entry = otpAttempts.get(email)
  if (!entry) return false
  if (Date.now() - entry.firstAt > OTP_ATTEMPT_WINDOW_MS) {
    otpAttempts.delete(email)
    return false
  }
  return entry.count >= OTP_MAX_ATTEMPTS
}

function recordOtpFailure(email: string): void {
  const entry = otpAttempts.get(email)
  if (!entry || Date.now() - entry.firstAt > OTP_ATTEMPT_WINDOW_MS) {
    otpAttempts.set(email, { count: 1, firstAt: Date.now() })
    return
  }
  entry.count += 1
}

// Prune expired entries so a spray of unique addresses cannot grow the map
// without bound.
setInterval(() => {
  const cutoff = Date.now() - OTP_ATTEMPT_WINDOW_MS
  for (const [email, entry] of otpAttempts) {
    if (entry.firstAt < cutoff) otpAttempts.delete(email)
  }
}, 5 * 60 * 1000).unref()

// ── Signup OTP store ──────────────────────────────────────────────────────────
// In-memory store for signup verification OTPs. Each entry has a 10-minute TTL.
// Keyed by lowercase email.
const SIGNUP_OTP_TTL_MS = 10 * 60 * 1000

/**
 * What a pending signup pins. No password: the client sends it again on
 * verification, so storing one would be a secret at rest that nothing reads.
 */
interface SignupOtpEntry {
  otp: string
  firstName: string
  lastName: string
  role: 'client' | 'lawyer'
  createdAt: number
}

/**
 * Pending signups live in the database, not in this process. [BE-02]
 *
 * A Map meant the code stopped working whenever the service slept — which on
 * the free tier is between almost every signup and its verification. Expired
 * rows are swept by /api/jobs/retention; a stale one is also rejected on read,
 * so the sweep is housekeeping rather than correctness.
 */
async function putPendingSignup(email: string, entry: SignupOtpEntry): Promise<void> {
  const { error } = await supabase.from('pending_signups').upsert({
    email,
    otp: entry.otp,
    first_name: entry.firstName,
    last_name: entry.lastName,
    role: entry.role,
    created_at: new Date().toISOString(),
  }, { onConflict: 'email' })
  if (error) throw error
}

async function takePendingSignup(email: string): Promise<SignupOtpEntry | null> {
  const { data } = await supabase
    .from('pending_signups')
    .select('otp, first_name, last_name, role, created_at')
    .eq('email', email)
    .maybeSingle()

  if (!data) return null

  const createdAt = Date.parse(data.created_at)
  if (!Number.isFinite(createdAt) || Date.now() - createdAt > SIGNUP_OTP_TTL_MS) return null

  return {
    otp: data.otp,
    firstName: data.first_name,
    lastName: data.last_name,
    role: data.role as 'client' | 'lawyer',
    createdAt,
  }
}

function generateOtp(): string {
  // Cryptographically random 6-digit code
  return String(crypto.randomInt(100000, 999999))
}

// ── POST /api/auth/signup/request-otp ─────────────────────────────────────────
// Step 1: Validate all fields, check email uniqueness, send OTP
router.post(
  '/signup/request-otp',
  signupOtpLimiter,
  validateBody(signupRequestOtpSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { email, password, firstName, lastName, role = 'client' } = req.body

      // Check if email already exists in the accounts table (source of truth).
      // The handle_new_auth_user trigger creates an accounts row on every
      // admin.createUser, so this catches all existing accounts.
      const { data: userLookup } = await supabase
        .from('accounts')
        .select('id')
        .eq('email', email)
        .limit(1)

      if (userLookup && userLookup.length > 0) {
        // Constant-time response to prevent email enumeration
        await new Promise(r => setTimeout(r, 200 + Math.random() * 100))
        res.status(409).json({ error: 'An account with this email already exists.' })
        return
      }


      const otp = generateOtp()

      // Overwrites any previous code for this email, so requesting a new one
      // invalidates the old.
      await putPendingSignup(email, { otp, firstName, lastName, role, createdAt: Date.now() })

      // Send OTP email (fire-and-forget)
      sendSignupOtpEmail(email, otp, firstName).catch(err =>
        logger.error({ reqId: req.id, err }, 'signup OTP email failed')
      )

      // Reset brute-force counter for this email (new code issued)
      otpAttempts.delete(`signup:${email}`)

      res.json({ message: 'Verification code sent to your email.' })
    } catch (err) {
      next(err)
    }
  }
)

// ── POST /api/auth/signup/verify-otp ──────────────────────────────────────────
// Step 2: Verify OTP, create the account
router.post(
  '/signup/verify-otp',
  signupOtpLimiter,
  validateBody(signupVerifyOtpSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      // firstName, lastName and role are deliberately not read from the body —
      // the pending row pins them. See the createUser call below.
      const { email, otp, password } = req.body

      const otpKey = `signup:${email}`

      if (otpAttemptsExceeded(otpKey)) {
        res.status(429).json({
          error: 'Too many incorrect codes. Please request a new code and try again.',
        })
        return
      }

      const entry = await takePendingSignup(email)

      // Check if OTP exists and hasn't expired
      if (!entry || Date.now() - entry.createdAt > SIGNUP_OTP_TTL_MS) {
        recordOtpFailure(otpKey)
        res.status(400).json({ error: 'Verification code has expired. Please request a new one.' })
        return
      }

      // Constant-time comparison to prevent timing attacks
      const otpMatch =
        otp.length === entry.otp.length &&
        crypto.timingSafeEqual(Buffer.from(otp), Buffer.from(entry.otp))

      if (!otpMatch) {
        recordOtpFailure(otpKey)
        res.status(400).json({ error: 'Incorrect verification code. Please try again.' })
        return
      }

      /**
       * Name and role come from the stored request, not this one.
       *
       * They were read from the body, so someone could ask for a code as a
       * client and verify as a lawyer — handing themselves an advocate
       * account. The pending row exists to pin exactly this.
       *
       * The password still comes from the body: the code proves the email is
       * theirs, and the password is theirs to choose or correct.
       */
      const { data, error } = await supabase.auth.admin.createUser({
        email,
        password,
        user_metadata: {
          first_name: entry.firstName,
          last_name: entry.lastName,
          role: entry.role,
        },
        email_confirm: true, // Email is verified — OTP proves ownership
      })

      if (error) {
        console.error('[SIGNUP VERIFY] supabase.auth.admin.createUser failed:', {
          message: error.message,
          name: error.name,
          status: error.status,
        })

        const isDuplicate = error.message.toLowerCase().includes('already') ||
                            error.message.toLowerCase().includes('exists') ||
                            error.code === 'email_exists'
        res.status(isDuplicate ? 409 : 400).json({
          error: isDuplicate
            ? 'An account with this email already exists.'
            : 'Account creation failed. Please try again.',
        })
        return
      }

      // Spent. Deleting it is what stops one code creating two accounts.
      await supabase.from('pending_signups').delete().eq('email', email)
      otpAttempts.delete(otpKey)

      // Send welcome email
      if (data.user?.email) {
        if (entry.role === 'lawyer') {
          sendLawyerOnboardingWelcome(data.user.email, entry.firstName).catch(console.error)
        } else {
          sendWelcomeEmail(data.user.email, entry.firstName, entry.role).catch(console.error)
        }
      }

      res.status(201).json({ message: 'Account created. Please sign in.' })
    } catch (err) {
      next(err)
    }
  }
)

// ── POST /api/auth/signup ─────────────────────────────────────────────────────
// Legacy endpoint — kept for backward compatibility but redirects to the OTP flow.
// Returns an error telling the client to use the two-step flow.
router.post('/signup', validateBody(authSignupSchema), async (_req: Request, res: Response) => {
  res.status(400).json({
    error: 'Please use the two-step signup flow. Request an OTP first via /api/auth/signup/request-otp.',
  })
})

// ── POST /api/auth/login ──────────────────────────────────────────────────────
router.post('/login', loginLimiter, validateBody(authLoginSchema), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { email, password } = req.body

    // Dedicated sign-in client — never the service-role one. See the note on
    // supabaseSignIn: signing in on a client rebinds every later query from
    // that client to the user's JWT.
    const { data, error } = await supabaseSignIn.auth.signInWithPassword({
      email,
      password,
    })

    // No signOut here: supabase-js routes even a 'local' signOut through
    // GoTrue's logout endpoint, which would revoke the very tokens we are about
    // to set as cookies. Leaving the session cached on this client is harmless
    // because supabaseSignIn is never used for DB queries.
    if (error || !data.session) {
      // Phase 1.3: Constant-time response to prevent email enumeration via timing
      await new Promise(r => setTimeout(r, 200 + Math.random() * 100))
      res.status(401).json({ error: 'Invalid email or password' })
      return
    }

    const { access_token, refresh_token, expires_in } = data.session
    const user = data.user

    // Set HttpOnly cookies — JS on the browser CANNOT read these
    // The cookie deliberately outlives the token inside it.
    //
    // Tying maxAge to expires_in (1 hour) made the browser delete the cookie at
    // the moment the token expired, so the next request arrived with NO
    // credentials at all — indistinguishable from a signed-out user, and the
    // refresh cookie never got a chance to be spent. Expiry is enforced by
    // validating the JWT server-side, not by how long the browser keeps it.
    res.cookie('lx_access_token', access_token, {
      httpOnly: true,
      secure: isProduction,
      sameSite: isProduction ? 'none' : 'lax',
      maxAge: SESSION_COOKIE_MAX_AGE_MS,
      path: '/',
    })

    res.cookie('lx_refresh_token', refresh_token, {
      httpOnly: true,
      secure: isProduction,
      sameSite: isProduction ? 'none' : 'lax',
      maxAge: SESSION_COOKIE_MAX_AGE_MS,
      path: '/',
    })

    // Always read role from public.accounts (source of truth), not user_metadata
    // This ensures manually promoted admins get the correct role immediately
    const { data: account } = await supabase
      .from('accounts')
      .select('role, first_name, last_name, status')
      .eq('id', user.id)
      .single()

    // Guard: if no accounts row yet (shouldn't happen after fix, but just in case)
    if (!account) {
      res.status(403).json({ error: 'Account not found. Please contact support.' })
      return
    }

    if (account.status === 'suspended') {
      res.status(403).json({ error: 'This account has been suspended. Please contact support.' })
      return
    }

    res.json({
      user: {
        id: user.id,
        email: user.email,
        firstName: account.first_name ?? user.user_metadata?.first_name ?? '',
        lastName:  account.last_name  ?? user.user_metadata?.last_name  ?? '',
        role:      account.role,        // from accounts table — the real source of truth
      },
    })
  } catch (err) {
    next(err)
  }
})

// ── POST /api/auth/refresh ────────────────────────────────────────────────────
// Exchanges the long-lived refresh cookie for a fresh access token.
//
// Supabase access tokens expire after an hour. Without this the refresh cookie
// was set at login, cleared at logout, and never used in between — so every
// user was silently signed out after 60 minutes and saw "Invalid or expired
// session" with no way back except logging in again.
router.post('/refresh', async (req: Request, res: Response) => {
  try {
    const refreshToken = req.cookies?.lx_refresh_token
    if (!refreshToken) {
      res.status(401).json({ error: 'No refresh token' })
      return
    }

    // The dedicated sign-in client, never the primary one — refreshSession
    // caches a session on whichever client makes the call, and on the primary
    // that would rebind every later DB query to this user.
    const { data, error } = await supabaseSignIn.auth.refreshSession({ refresh_token: refreshToken })

    // Before the cookies are cleared: an outage says nothing about the session.
    if (isSignInFault(error)) throw new AuthUnavailableError()
    if (error || !data.session) {
      // The refresh token is spent or revoked. Clear both cookies so the
      // browser stops presenting credentials that can never work.
      res.clearCookie('lx_access_token', { httpOnly: true, secure: isProduction, sameSite: isProduction ? 'none' : 'lax', path: '/' })
      res.clearCookie('lx_refresh_token', { httpOnly: true, secure: isProduction, sameSite: isProduction ? 'none' : 'lax', path: '/' })
      res.status(401).json({ error: 'Session expired. Please sign in again.' })
      return
    }

    const { access_token, refresh_token, expires_in } = data.session

    // The cookie deliberately outlives the token inside it.
    //
    // Tying maxAge to expires_in (1 hour) made the browser delete the cookie at
    // the moment the token expired, so the next request arrived with NO
    // credentials at all — indistinguishable from a signed-out user, and the
    // refresh cookie never got a chance to be spent. Expiry is enforced by
    // validating the JWT server-side, not by how long the browser keeps it.
    res.cookie('lx_access_token', access_token, {
      httpOnly: true,
      secure: isProduction,
      sameSite: isProduction ? 'none' : 'lax',
      maxAge: SESSION_COOKIE_MAX_AGE_MS,
      path: '/',
    })
    // Supabase rotates refresh tokens, so the new one must replace the old.
    res.cookie('lx_refresh_token', refresh_token, {
      httpOnly: true,
      secure: isProduction,
      sameSite: isProduction ? 'none' : 'lax',
      maxAge: SESSION_COOKIE_MAX_AGE_MS,
      path: '/',
    })

    const { data: account, error: accountError } = await supabase
      .from('accounts')
      .select('role, first_name, last_name, status')
      .eq('id', data.user!.id)
      .maybeSingle()
    if (accountError) throw new AuthUnavailableError(accountError.code)

    if (!account || account.status === 'suspended') {
      res.status(403).json({ error: 'Account unavailable' })
      return
    }

    res.json({
      user: {
        id: data.user!.id,
        email: data.user!.email,
        firstName: account.first_name ?? '',
        lastName: account.last_name ?? '',
        role: account.role,
      },
    })
  } catch (err) {
    logger.error({ reqId: req.id, err }, 'token refresh failed')
    if (answerUnavailable(err, res)) return
    res.status(401).json({ error: 'Could not refresh the session.' })
  }
})

// ── POST /api/auth/logout ─────────────────────────────────────────────────────
// Signs out from Supabase server-side (invalidates JWT) AND clears cookies.
router.post('/logout', async (req: Request, res: Response) => {
  const token =
    req.cookies?.lx_access_token ||
    req.headers.authorization?.replace('Bearer ', '')

  // Best-effort Supabase signOut — invalidates JWT server-side
  if (token) {
    await supabase.auth.admin.signOut(token).catch(() => {})
  }
  res.clearCookie('lx_access_token', {
    httpOnly: true, secure: isProduction, sameSite: isProduction ? 'none' : 'lax', path: '/',
  })
  res.clearCookie('lx_refresh_token', {
    httpOnly: true, secure: isProduction, sameSite: isProduction ? 'none' : 'lax', path: '/',
  })
  res.clearCookie('csrf_secret', { httpOnly: true, path: '/' })
  res.json({ message: 'Logged out' })
})

// ── GET /api/auth/me ──────────────────────────────────────────────────────────
// Called by Next.js proxy middleware to validate every protected-route request.
router.get('/me', async (req: Request, res: Response) => {
  try {
    const token =
      req.cookies?.lx_access_token ||
      req.headers.authorization?.replace('Bearer ', '')

    if (!token) {
      res.status(401).json({ error: 'Not authenticated' })
      return
    }

    // Validate on the isolated validator client, never the primary one — the
    // primary client's job is DB and storage access as service_role.
    const { data, error } = await supabaseAuthValidator.auth.getUser(token)
    if (isSignInFault(error)) throw new AuthUnavailableError()
    if (error || !data.user) {
      res.status(401).json({ error: 'Session expired or invalid' })
      return
    }

    const u = data.user

    // Read role from accounts table — single source of truth
    const { data: account, error: accountError } = await supabase
      .from('accounts')
      .select('role, first_name, last_name, status, free_credit_paise, avatar_url')
      .eq('id', u.id)
      .maybeSingle()
    if (accountError) throw new AuthUnavailableError(accountError.code)

    if (!account) {
      res.status(401).json({ error: 'Account not found' })
      return
    }

    if (account.status === 'suspended') {
      res.status(403).json({ error: 'Account suspended' })
      return
    }

    res.json({
      user: {
        id: u.id,
        email: u.email,
        firstName: account.first_name ?? u.user_metadata?.first_name ?? '',
        lastName:  account.last_name  ?? u.user_metadata?.last_name  ?? '',
        role:      account.role,
        // Carried here so the booking widget can show what is actually left
        // rather than the flat "₹100 to start" it used to print regardless.
        freeCreditPaise: Number(account.free_credit_paise ?? 0),
        // A path, not a signed URL: signing on every session check would add a
        // storage round trip to the hottest endpoint on the site.
        avatarUrl: account.avatar_url ? '/api/profile/photo' : null,
      },
    })
  } catch (err) {
    if (answerUnavailable(err, res)) return
    res.status(401).json({ error: 'Invalid session' })
  }
})

// ── POST /api/auth/forgot-password ────────────────────────────────────────────
// Sends a Supabase recovery email. Always answers 200 with the same body:
// telling the caller whether an address is registered is an enumeration oracle.
router.post(
  '/forgot-password',
  passwordResetLimiter,
  validateBody(authForgotPasswordSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { email } = req.body

      // generateLink mints a recovery token and returns its one-time code
      // without sending anything, so we can deliver the code through Resend.
      // The action_link it also returns is deliberately unused — see the note
      // in sendPasswordResetEmail about scanners consuming single-use links.
      const { data, error } = await supabase.auth.admin.generateLink({
        type: 'recovery',
        email,
        options: { redirectTo: `${resolveAppOrigin(req.body.origin, req.get('origin'))}/reset-password` },
      })

      const otp = data?.properties?.email_otp
      if (error || !otp) {
        // Logged, never returned — the caller must not learn why this failed
        // (the usual cause is simply that no such account exists).
        logger.warn({ reqId: req.id, err: error?.message }, 'generateLink recovery failed')
      } else {
        // A fresh code was issued, so any earlier failed attempts are moot.
        otpAttempts.delete(email)
        // Fire-and-forget: awaiting Resend would make responses measurably
        // slower for registered addresses, reintroducing an enumeration oracle.
        sendPasswordResetEmail(
          email,
          otp,
          data.user?.user_metadata?.first_name as string | undefined
        ).catch(err => logger.error({ reqId: req.id, err }, 'password reset email failed'))
      }

      res.json({ message: 'If an account exists for that email, a reset code is on its way.' })
    } catch (err) {
      next(err)
    }
  }
)

// ── POST /api/auth/reset-password ─────────────────────────────────────────────
// Completes recovery. The browser posts the access_token it received in the
// URL hash; we validate it, then set the new password with the admin client.
router.post(
  '/reset-password',
  passwordResetLimiter,
  validateBody(authResetPasswordSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { email, otp, password } = req.body

      if (otpAttemptsExceeded(email)) {
        res.status(429).json({
          error: 'Too many incorrect codes. Request a new code and try again.',
        })
        return
      }

      // Verify on the anon client: this is a public auth operation, and it
      // keeps the recovery session off the primary (DB/storage) client.
      const { data, error } = await supabaseAnon.auth.verifyOtp({
        email,
        token: otp,
        type: 'recovery',
      })

      if (error || !data.user) {
        recordOtpFailure(email)
        logger.warn({ reqId: req.id, err: error?.message }, 'recovery OTP verification failed')
        res.status(401).json({ error: 'That code is incorrect or has expired. Please request a new one.' })
        return
      }

      const { error: updateError } = await supabase.auth.admin.updateUserById(data.user.id, { password })
      if (updateError) {
        logger.error({ reqId: req.id, err: updateError.message }, 'updateUserById password reset failed')
        res.status(400).json({ error: 'Could not update your password. Please request a new code.' })
        return
      }

      otpAttempts.delete(email)

      // Drop every existing session, including the one verifyOtp just issued.
      // A password reset is the standard response to a suspected compromise,
      // so any attacker still holding a token must be logged out too.
      if (data.session?.access_token) {
        await supabase.auth.admin.signOut(data.session.access_token, 'global').catch(() => {})
      }

      res.json({ message: 'Password updated. Please sign in.' })
    } catch (err) {
      next(err)
    }
  }
)

// ── GET /api/auth/csrf ──────────────────────────────────────────────────────────
// Get CSRF token for mutations (cookie is set by global middleware)
router.get('/csrf', (_req: Request, res: Response) => {
  res.json({ csrfToken: res.locals.csrfToken })
})

export default router
