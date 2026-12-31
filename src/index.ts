import { isProduction, isDevelopment, isAllowedOrigin } from './lib/env'
import 'dotenv/config'
import crypto from 'crypto'
import express from 'express'
import cors from 'cors'
import helmet from 'helmet'
import cookieParser from 'cookie-parser'
import { rateLimit } from 'express-rate-limit'
import { callerKey, maxForRequest, WINDOW_MS } from './lib/ratelimit'
import csrf from 'csrf'
import { logger } from './lib/logger'
import { startKeepAlive } from './lib/keepAlive'
import leadsRouter from './routes/leads'
import applicationsRouter from './routes/applications'
import paymentRouter from './routes/payment'
import profileRouter from './routes/profile'
import servicesRouter from './routes/services'
import walletRouter from './routes/wallet'
import authRouter from './routes/auth'
import lawyersRouter from './routes/lawyers'
import adminRouter from './routes/admin'
import consultationsRouter from './routes/consultations'
import webhooksRouter from './routes/webhooks'
import notificationsRouter from './routes/notifications'
import uploadRouter from './routes/upload'
import shortsRouter from './routes/shorts'
import knowledgeRouter from './routes/knowledge'
import jobsRouter from './routes/jobs'
import contactRouter from './routes/contact'
import accountRouter from './routes/account'
import ordersRouter from './routes/orders'
import orderRoomRouter from './routes/orderRoom'
import configRouter from './routes/config'
import appRouter from './routes/app'

// Extend Express Request type
declare global {
  namespace Express {
    interface Request {
      csrfSecret?: string
      id?: string
      startTime?: number
    }
  }
}

const app = express()
const PORT = process.env.PORT || 4000

// ── Request ID & Logging Middleware ──────────────────────────────────────────────
app.use((req, res, next) => {
  req.id = crypto.randomUUID()
  req.startTime = Date.now()

  res.on('finish', () => {
    const duration = Date.now() - (req.startTime ?? Date.now())
    logger.info({
      reqId: req.id,
      method: req.method,
      url: req.originalUrl,
      status: res.statusCode,
      duration: `${duration}ms`,
      ip: req.ip,
      userAgent: req.get('user-agent'),
    }, 'HTTP request')
  })

  next()
})

// Parse cookies before CSRF middleware reads req.signedCookies
if (!process.env.COOKIE_SECRET && isProduction) {
  throw new Error('COOKIE_SECRET env var is required in production')
}
app.use(cookieParser(process.env.COOKIE_SECRET || 'lx_dev_cookie_secret_only'))

// ── CSRF Protection ──────────────────────────────────────────────────────────────
const csrfProtection = new csrf()
const CSRF_COOKIE_NAME = 'csrf_token'
const CSRF_SECRET_COOKIE = 'csrf_secret' // Phase 1.4: session-scoped secret
const CSRF_HEADER_NAME = 'x-csrf-token'
const isProd = isProduction

// Phase 1.4: Store CSRF secret in signed HttpOnly cookie (per-session, not per-request)
// This prevents CSRF token mismatch when navigating between pages
app.use((req, res, next) => {
  let secret = req.signedCookies?.[CSRF_SECRET_COOKIE]
  if (!secret) {
    secret = csrfProtection.secretSync()
    res.cookie(CSRF_SECRET_COOKIE, secret, {
      httpOnly: true,
      signed: true,
      secure: isProd,
      sameSite: isProd ? 'none' : 'lax',
      path: '/',
    })
  }
  req.csrfSecret = secret
  const token = csrfProtection.create(secret)
  res.cookie(CSRF_COOKIE_NAME, token, {
    httpOnly: false, // Must be readable by frontend JS
    secure: isProd,
    sameSite: isProd ? 'none' : 'lax',
    path: '/',
  })
  res.locals.csrfToken = token
  next()
})

// Phase 1.1: Validate CSRF — skip entirely for mobile Bearer token requests
// Mobile apps (React Native) cannot be CSRF-attacked; forcing cookies is unnecessary
const validateCsrf = (req: express.Request, res: express.Response, next: express.NextFunction) => {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next()

  // Phase 1.1: Mobile clients use Bearer tokens — CSRF not applicable
  if (req.headers.authorization?.startsWith('Bearer ')) return next()

  const token = req.headers[CSRF_HEADER_NAME] as string || req.body?._csrf
  const secret = req.csrfSecret

  if (!token || !secret || !csrfProtection.verify(secret, token)) {
    return res.status(403).json({ error: 'Invalid CSRF token' })
  }
  next()
}

/**
 * Nothing here may sit in a shared cache. With no Cache-Control of our own,
 * Vercel defaulted /api/auth/me to `public` — explicit permission for a CDN or
 * proxy to store a response carrying a Set-Cookie and hand it to someone else.
 */
app.use((_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private')
  res.setHeader('Pragma', 'no-cache')
  res.setHeader('Expires', '0')
  next()
})

// ── Security middleware ───────────────────────────────────────────────────────
/**
 * crossOriginResourcePolicy is relaxed to cross-origin because the browser now
 * opens the notification stream against this host directly rather than through
 * the frontend's /api rewrite — that rewrite is proxied by Vercel's function
 * layer, which buffers response bodies and so never delivers an event stream.
 * Everything else stays at helmet's defaults, and CORS still decides which
 * origins are allowed at all.
 */
app.use(helmet({
  crossOriginResourcePolicy: { policy: 'cross-origin' },
}))

// One allowlist, shared with lib/env.ts so CORS and redirect validation can
// never disagree about who is trusted. [SEC-02]
app.use(cors({
  origin: (origin, cb) => {
    // No Origin header: curl and server-to-server, which carry no cookies.
    if (!origin) return cb(null, true)
    if (isAllowedOrigin(origin)) return cb(null, true)
    // Refused rather than thrown. Throwing reached the global error handler and
    // answered 500, so an unknown origin looked like the service falling over
    // in the logs. No ACAO header is what actually blocks the browser.
    logger.warn({ origin }, 'CORS: origin refused')
    cb(null, false)
  },
  credentials: true, // Required for cookies to be sent cross-origin
}))

// Trust the first proxy in production (Render load balancer sends X-Forwarded-For).
// Without this, express-rate-limit throws ERR_ERL_UNEXPECTED_X_FORWARDED_FOR.
// In development there is no proxy, so we leave trust proxy off but tell
// the rate-limiter to skip the X-Forwarded-For header validation.
if (isProduction) {
  app.set('trust proxy', 1) // trust Render's single-hop load balancer
}

// ── Rate limiting ─────────────────────────────────────────────────────────────
// Keyed on the caller, not the address. Every browser request arrives through
// the Vercel rewrite, so by IP the whole site shared one bucket — which is why
// the cap had to be 3,000 to avoid locking everyone out, and why one heavy
// user could spend everybody's budget. See lib/ratelimit.ts.
app.use(rateLimit({
  windowMs: WINDOW_MS,
  max: maxForRequest,
  keyGenerator: callerKey,
  standardHeaders: true,
  legacyHeaders: false,
  // keyGenerator no longer reads the address for signed-in callers, so the
  // X-Forwarded-For validation has nothing to check in development.
  validate: { xForwardedForHeader: isProduction, keyGeneratorIpFallback: false },
  // Health checks and secret-authenticated jobs must never be throttled: the
  // keep-alive ping and the daily cron would otherwise consume the budget and
  // then be refused by it.
  skip: req => req.path === '/health' || req.path.startsWith('/api/jobs'),
}))


// Keep the raw bytes around for webhook signature verification. Razorpay signs
// the exact payload it sent; re-serialising the parsed object would change key
// order and whitespace and never match.
app.use(express.json({
  limit: '1mb',
  verify: (req, _res, buf) => { (req as any).rawBody = buf },
}))

/**
 * Express 5 leaves req.body undefined when a request carries no body; Express
 * 4 left an empty object, and this codebase was written against that.
 *
 * The CSRF check reads req.body._csrf on every mutating request, so a POST
 * with no body threw a TypeError and the error handler answered 500 — which
 * is what every CSRF-protected route returned to an unauthenticated caller
 * sending nothing. A refusal was being reported as the service falling over,
 * on ten routers, and it buried real 500s in the logs.
 */
app.use((req, _res, next) => {
  if (req.body === undefined) req.body = {}
  next()
})


// ── Health check ─────────────────────────────────────────────────────────────
import { supabase } from './lib/supabase'

app.get('/health', async (_req, res) => {
  const start = Date.now()
  let dbStatus = 'ok'
  let dbLatency = 0

  try {
    const dbStart = Date.now()
    const { error } = await supabase.from('leads').select('id').limit(1)
    dbLatency = Date.now() - dbStart
    if (error) throw error
  } catch {
    dbStatus = 'error'
  }

  const latency = Date.now() - start
  const status = dbStatus === 'ok' ? 200 : 503

  res.status(status).json({
    ok: dbStatus === 'ok',
    ts: new Date().toISOString(),
    latency: `${latency}ms`,
    database: {
      status: dbStatus,
      latency: `${dbLatency}ms`,
    },
  })
})

// ── Routes ────────────────────────────────────────────────────────────────────
// Webhook routes — NO CSRF, secured by HMAC signature
app.use('/api/webhooks', webhooksRouter)
app.use('/api/upload', validateCsrf, uploadRouter)

// Notifications: the SSE stream and list are GETs, which validateCsrf skips,
// so mark-read mutations are still protected without breaking EventSource
// (which cannot send custom headers).
app.use('/api/notifications', validateCsrf, notificationsRouter)

// Public routes that don't need CSRF (login, signup)
// Phase 1.2: Auth endpoints get a stricter rate limit
app.use('/api/auth', authRouter)
// Lawyers: the directory and profiles are public GETs (validateCsrf skips
// GET/HEAD/OPTIONS), but this router also carries the lawyer's own mutations —
// settings, bank-details, status, heartbeat, onboarding and the document
// offerings below. Those must be CSRF-checked for cookie (web PWA) callers;
// Bearer callers (the apps) are exempt inside validateCsrf. [G8]
app.use('/api/lawyers', validateCsrf, lawyersRouter)
// Static catalogue, read-only and public — no CSRF gate, nothing to forge.
app.use('/api/services', servicesRouter)
// Public client-safe business numbers (free minutes, fee rate, ₹99 floor, ...).
app.use('/api/config', configRouter)
app.use('/api/app', appRouter)
app.use('/api/contact', contactRouter)

// Public legal-shorts feed — read-only, no auth, safe to cache at the edge.
app.use('/api/shorts', shortsRouter)

// Know Your Rights — published rights explainers. Read-only, no auth; every
// query filters is_published inline.
app.use('/api/knowledge', knowledgeRouter)

// Scheduled-job endpoints — secret-authenticated, deliberately outside the
// CSRF-protected routers (see the note in routes/jobs.ts).
app.use('/api/jobs', jobsRouter)

// Protected routes with CSRF validation
app.use('/api/leads', validateCsrf, leadsRouter)
app.use('/api/applications', validateCsrf, applicationsRouter)
app.use('/api/payment', validateCsrf, paymentRouter)
app.use('/api/profile', validateCsrf, profileRouter)
app.use('/api/wallet', validateCsrf, walletRouter)
app.use('/api/admin', validateCsrf, adminRouter)
app.use('/api/consultations', validateCsrf, consultationsRouter)
// The client's own account area: orders, saved items, support.
app.use('/api/account', validateCsrf, accountRouter)
// Document orders — lawyer-priced fulfilment (coins/Razorpay, cookie + Bearer).
app.use(['/api/orders', '/api/document-orders'], validateCsrf, orderRoomRouter, ordersRouter)

// ── Error handler ─────────────────────────────────────────────────────────────
app.use((err: Error, req: express.Request, res: express.Response, _next: express.NextFunction) => {
  logger.error({
    reqId: req.id,
    err: {
      message: err.message,
      stack: err.stack,
      name: err.name,
    },
  }, 'Unhandled error')
  res.status(500).json({ error: 'Internal server error' })
})

const server = app.listen(PORT, () => {
  logger.info({ port: PORT }, '✅  LegalX API running')
  // Start self-ping keep-alive cron (production only)
  startKeepAlive(process.env.RENDER_EXTERNAL_URL || '')
})

// ── Graceful shutdown ──────────────────────────────────────────────────────────
let isShuttingDown = false

async function shutdown(signal: string) {
  if (isShuttingDown) return
  isShuttingDown = true
  logger.warn({ signal }, 'Shutdown signal received, starting graceful shutdown...')

  // Stop accepting new connections
  server.close(() => {
    logger.info('HTTP server closed')
    process.exit(0)
  })

  // Force close after 10 seconds
  setTimeout(() => {
    logger.error('Graceful shutdown timed out, forcing exit')
    process.exit(1)
  }, 10_000)
}

process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('SIGINT', () => shutdown('SIGINT'))

export default app
