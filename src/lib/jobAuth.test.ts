import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  matchJobCredential, presentedJobCredential, jobSecretWarnings, constantTimeEqual, MIN_JOB_SECRET_LENGTH,
} from './jobAuth'

// Distinct, long, obviously-fake values. Nothing here is a real secret.
const JOB = 'test-job-secret-aaaaaaaaaaaaaaaaaaaa'
const ADMIN = 'test-admin-secret-bbbbbbbbbbbbbbbbbbb'

// ── The pure credential rules ────────────────────────────────────────────────

test('the dedicated job secret authenticates', () => {
  assert.equal(matchJobCredential({ jobHeader: JOB, adminHeader: undefined, jobSecret: JOB, adminSecret: ADMIN }), 'job-secret')
})

test('the legacy admin secret still authenticates (backward compatible)', () => {
  assert.equal(matchJobCredential({ jobHeader: undefined, adminHeader: ADMIN, jobSecret: JOB, adminSecret: ADMIN }), 'legacy-admin-secret')
  // …and also when JOB_SECRET has not been configured yet.
  assert.equal(matchJobCredential({ jobHeader: undefined, adminHeader: ADMIN, jobSecret: undefined, adminSecret: ADMIN }), 'legacy-admin-secret')
})

test('a wrong or missing credential matches nothing', () => {
  assert.equal(matchJobCredential({ jobHeader: 'nope', adminHeader: undefined, jobSecret: JOB, adminSecret: ADMIN }), null)
  assert.equal(matchJobCredential({ jobHeader: undefined, adminHeader: 'nope', jobSecret: JOB, adminSecret: ADMIN }), null)
  assert.equal(matchJobCredential({ jobHeader: undefined, adminHeader: undefined, jobSecret: JOB, adminSecret: ADMIN }), null)
})

test('each secret only works in its own header', () => {
  // The admin secret in the job header, and the job secret in the admin header.
  assert.equal(matchJobCredential({ jobHeader: ADMIN, adminHeader: undefined, jobSecret: JOB, adminSecret: ADMIN }), null)
  assert.equal(matchJobCredential({ jobHeader: undefined, adminHeader: JOB, jobSecret: JOB, adminSecret: ADMIN }), null)
})

test('an unconfigured secret can never be matched, even by an empty header', () => {
  assert.equal(matchJobCredential({ jobHeader: '', adminHeader: undefined, jobSecret: '', adminSecret: ADMIN }), null)
  assert.equal(matchJobCredential({ jobHeader: 'anything', adminHeader: undefined, jobSecret: undefined, adminSecret: ADMIN }), null)
  assert.equal(matchJobCredential({ jobHeader: undefined, adminHeader: '', adminSecret: '', jobSecret: JOB }), null)
})

test('a header that is not a single string is never a match', () => {
  assert.equal(matchJobCredential({ jobHeader: [JOB], adminHeader: undefined, jobSecret: JOB, adminSecret: ADMIN }), null)
  assert.equal(matchJobCredential({ jobHeader: [JOB, JOB], adminHeader: undefined, jobSecret: JOB, adminSecret: ADMIN }), null)
})

test('a near-miss (one character off, or a different length) is refused', () => {
  const nearMiss = JOB.slice(0, -1) + 'X'
  assert.equal(matchJobCredential({ jobHeader: nearMiss, adminHeader: undefined, jobSecret: JOB, adminSecret: ADMIN }), null)
  assert.equal(matchJobCredential({ jobHeader: JOB + 'x', adminHeader: undefined, jobSecret: JOB, adminSecret: ADMIN }), null)
  assert.equal(constantTimeEqual('abc', 'abcd'), false)
  assert.equal(constantTimeEqual('abc', 'abc'), true)
})

test('presenting a credential is distinguished from presenting none', () => {
  assert.equal(presentedJobCredential(undefined, undefined), false)
  assert.equal(presentedJobCredential('', ''), false)
  assert.equal(presentedJobCredential('x', undefined), true)
  assert.equal(presentedJobCredential(undefined, 'y'), true)
})

test('startup warnings: missing, shared and short secrets are flagged; a good one is silent', () => {
  assert.equal(jobSecretWarnings(undefined, ADMIN).length, 1)
  assert.match(jobSecretWarnings(undefined, ADMIN)[0], /not set/)
  assert.ok(jobSecretWarnings(ADMIN, ADMIN).some(w => /equals ADMIN_SECRET/.test(w)))
  assert.ok(jobSecretWarnings('short', ADMIN).some(w => new RegExp(`${MIN_JOB_SECRET_LENGTH}`).test(w)))
  assert.deepEqual(jobSecretWarnings(JOB, ADMIN), [])
})

// ── The real middleware ──────────────────────────────────────────────────────
// auth.ts builds Supabase clients and demands ADMIN_SECRET when it loads, so the
// environment is set first and the module required afterwards. Dummy values only.

process.env.SUPABASE_URL ??= 'http://localhost:54321'
process.env.SUPABASE_SERVICE_ROLE_KEY ??= 'test-service-key'
process.env.ADMIN_SECRET = ADMIN
process.env.JOB_SECRET = JOB
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { requireJobSecret, requireAdminSecret } = require('./auth') as typeof import('./auth')

function run(guard: (req: any, res: any, next: () => void) => void, headers: Record<string, unknown>) {
  const out: { status: number; body: any; nextCalled: boolean } = { status: 0, body: undefined, nextCalled: false }
  const res = {
    status(code: number) { out.status = code; return this },
    json(body: unknown) { out.body = body; return this },
  }
  guard({ headers, id: 'test', path: '/api/jobs/x', ip: '127.0.0.1' }, res, () => { out.nextCalled = true })
  return out
}

test('middleware: x-job-secret lets a job run', () => {
  const r = run(requireJobSecret, { 'x-job-secret': JOB })
  assert.equal(r.nextCalled, true)
})

test('middleware: the legacy x-admin-secret header still lets a job run', () => {
  const r = run(requireJobSecret, { 'x-admin-secret': ADMIN })
  assert.equal(r.nextCalled, true)
})

test('middleware: no credential → 401 "Not authenticated"; a wrong one → 401 "Unauthorized"', () => {
  const none = run(requireJobSecret, {})
  assert.deepEqual([none.status, none.body, none.nextCalled], [401, { error: 'Not authenticated' }, false])

  const wrong = run(requireJobSecret, { 'x-job-secret': 'wrong' })
  assert.deepEqual([wrong.status, wrong.body, wrong.nextCalled], [401, { error: 'Unauthorized' }, false])

  const wrongLegacy = run(requireJobSecret, { 'x-admin-secret': 'wrong' })
  assert.deepEqual([wrongLegacy.status, wrongLegacy.body, wrongLegacy.nextCalled], [401, { error: 'Unauthorized' }, false])
})

test('middleware: ISOLATION — the job secret cannot unlock the admin-secret endpoints', () => {
  // requireAdminSecret guards the internal leads endpoints (Bearer ADMIN_SECRET).
  // A leaked scheduler secret must not open them.
  const asBearer = run(requireAdminSecret, { authorization: `Bearer ${JOB}` })
  assert.equal(asBearer.nextCalled, false)
  assert.equal(asBearer.status, 401)

  const asHeader = run(requireAdminSecret, { 'x-job-secret': JOB })
  assert.equal(asHeader.nextCalled, false)

  // Sanity: the real admin credential still opens them, unchanged.
  const real = run(requireAdminSecret, { authorization: `Bearer ${ADMIN}` })
  assert.equal(real.nextCalled, true)
})

test('middleware: with JOB_SECRET unset, only the legacy header works', () => {
  const saved = process.env.JOB_SECRET
  delete process.env.JOB_SECRET
  try {
    assert.equal(run(requireJobSecret, { 'x-job-secret': JOB }).nextCalled, false)
    assert.equal(run(requireJobSecret, { 'x-admin-secret': ADMIN }).nextCalled, true)
  } finally {
    process.env.JOB_SECRET = saved
  }
})
