# CLAUDE.md — legalX-backend

The **only** place LegalX business rules live. Express 5 + TypeScript + zod +
Supabase (`service_role`), deployed on Render. Serves both the mobile app
(Bearer auth) and the website (cookie + CSRF auth).

---

## Product in one paragraph

Two-sided Indian legal-tech marketplace. Clients buy 8 fixed-price
lawyer-drafted document services, read free explainers (Knowledge Centre /
Shorts), and consult verified advocates by chat/voice/video, billed per minute
in LX coins (1 coin = ₹1). Lawyers (Bar Council advocates) go online, take
calls/chats, fulfil document orders, and get paid out. Admin verifies lawyers,
runs payouts, handles disputes and content.

## Non-negotiable architecture rules

- **Clients NEVER read/write Supabase tables directly.** `supabase-js` is for
  auth only; all data goes through this API. Never add permissive RLS policies
  (see `migrations/20261126000001_lock_down_client_table_access.sql`).
- **Money is decided on the server** — prices, bonuses, per-minute charges,
  earnings, payouts. UIs display server numbers; they never compute totals.
- **Web auth** = HttpOnly cookie `lx_access_token` + CSRF header `x-csrf-token`
  (from `csrf_token` cookie / `GET /api/auth/csrf`). **App auth** = Bearer
  token. Role comes from `accounts.role`, never the JWT (see `lib/auth.ts`).
- **Migrations are forward-only, idempotent**, timestamped
  `YYYYMMDDHHMMSS_name.sql`, each with a `-- ROLLBACK:` section. Never edit an
  applied migration. Migrations are the schema — there is no `schema.sql`.
- **Pure modules own each money rule** (`lib/consultation.ts`, `payout.ts`,
  `coins.ts`, `pricing.ts`, `presence.ts`). Change a rule in one place, update
  its test, never duplicate it.
- **Style:** comments say WHY; small pure functions; zod on every body/query/
  param; consistent `{ error, code }` error shape; pino logger (no `console.log`
  with PII); no secrets in code; no mock data (honest empty states).
- When `/docs` disagree with code, **CODE WINS** — flag the drift.
- **Indian context:** INR, Indian phone formats, DPDP Act 2023 (consent, data
  minimisation, deletion — account-deletion flow exists). Bar Council rules:
  lawyers may not advertise/solicit → profiles are informational listings, no
  "best lawyer" ranking, no outcome guarantees in copy.

## Ask Prince before

Adding a paid service, changing a price or money rule, deleting data, changing
auth, or anything irreversible. Work one phase/feature at a time:
plan → implement → typecheck → test → commit. Small commits, feature branch,
never push to `main` without his OK.

---

## Deploy (Render)

Render auto-deploy on `main` may be OFF. **After merging to main, confirm on
Render that the latest deploy is the new commit; if not, deploy it manually.**
Migrations are NOT run by Render — apply new `migrations/*.sql` by hand in the
Supabase SQL editor, in timestamp order.

Scheduled jobs (`/api/jobs/*`) are triggered by an external scheduler
(cron-job.org), NOT by Render or GitHub Actions — nothing in the repos schedules
them. Setup, cadence and concurrency notes: **docs/CRON.md**. They authenticate
with `JOB_SECRET` (`x-job-secret`), which works on those routes only.

## Stack & commands

- Runtime Node (≥22.13). TypeScript `^7.0.2` (native compiler). `type: commonjs`.
- Express 5, zod 4, `@supabase/supabase-js`, Razorpay, Resend, `web-push`,
  `agora-token`, helmet, cors, cookie-parser, csrf, express-rate-limit, pino.

```bash
npm install
npm run dev        # tsx watch src/index.ts
npm run build      # tsc  (use as typecheck)
npm test           # tsx --test src/**/*.test.ts
npm start          # node dist/index.js
```

Env vars: `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `RAZORPAY_KEY_ID`,
`RAZORPAY_KEY_SECRET`, `RESEND_API_KEY`, `ADMIN_EMAIL`, `ALLOWED_ORIGINS`,
`ADMIN_SECRET` (required, thrown at load), `JOB_SECRET` (scheduled jobs only,
x-job-secret header — see docs/CRON.md), `COOKIE_SECRET` (required in prod),
`PORT` (4000), `NODE_ENV`, `RENDER_EXTERNAL_URL`, plus LLM/shorts model keys.

## Structure

```
src/
  index.ts          app wiring: middleware order, CSRF, CORS, rate-limit, mounts
  routes/           18 routers (see docs/ARCHITECTURE.md for the full inventory)
  lib/              pure rules + infra:
    auth.ts         requireAuth / requireRole / optionalAuth / machine secrets
    consultation.ts clock, client charge, free grant, balance   [tested]
    payout.ts       earnings, platform fee, TDS, payout status, bank details [tested]
    coins.ts        top-up packs & bonuses                       [tested]
    pricing.ts      chargeable-amount guards                     [tested]
    presence.ts     lawyer online lease / heartbeat
    documents.ts    the 8 services: slug, price, required docs (price source of truth)
    account.ts      account status helpers                       [tested]
    checkout.ts     Razorpay checkout page render/escape         [tested]
    razorpay.ts     order + webhook signature verification       [tested]
    ratelimit.ts    per-caller rate-limit keying                 [tested]
    supabase.ts     service-role client + separate auth validator client
    gate.ts / llm.ts / shortsPipeline.ts / sources/  Knowledge Shorts ingest
    email.ts notify.ts push.ts logger.ts env.ts validation.ts knowledgeSlug.ts keepAlive.ts
migrations/         64 forward-only SQL migrations + README.md
```

`npm test` → **658 tests, 51 suites, all passing** (as of 2026-12-31).

## Money rules (authoritative constants)

- **1 LX coin = ₹1.** Promotional grant `FREE_CREDIT_PAISE = 10_000` (₹100), not
  money, never refundable (`lib/consultation.ts`). Usable for anything in the app
  (consultations, document orders, add-ons), before the wallet; a refund returns it
  as credit, not coins. A document order it pays for still earns the lawyer in full.
- **Platform fee ₹7** (`PLATFORM_FEE_PAISE`): on every document order, and once per
  consultation that uses any of the client's own money. Never on top-ups or add-ons,
  never refunded, never part of the lawyer's earning or the commission base.
- **Document prices** come from `lib/documents.ts` (`servicePriceInPaise`);
  `create-order` never trusts a body `amount`. Chargeable range ₹1 –
  ₹5,00,000 (`pricing.ts`).
- **Coin packs** (`coins.ts`): ₹100(+0), ₹250(+25), ₹500(+75, popular),
  ₹1000(+200), ₹2500(+600). Bonus paid only when the amount matches the pack.
  Hand-entered top-up ₹100 – ₹1,00,000.
- **Consultation client charge** (`consultation.ts`): whole minutes with 10 seconds'
  grace, `max(1, ceil((seconds - 10) / 60))` (60s→1, 70s→1, 71s→2). The same formula
  lives in SQL and in the app and website meters. `feePerMinute` is the advocate's server-stored rate. The
  clock starts when both parties are present (chat) or when media connects
  (voice/video); an unanswered ring is **cancelled, not billed**.
- **Lawyer earnings** (`payout.ts`): from the first minute
  (`LAWYER_UNPAID_MINUTES = 0`); grant-funded consultation minutes earn nothing; a part-grant
  call earns in proportion to real money (grant spent before wallet). Rounded to
  paise; earnings never exceed what the client paid.
- **Payout** (`payout.ts`): commission off gross earnings (`25%` consultations,
  `20%` documents), then TDS off
  the remainder — `10%` with PAN, `20%` without (§194J). No bank details →
  `held`, else `pending`. `processing`/`paid` payouts are immutable.
- **Bank details**: IFSC `^[A-Z]{4}0[A-Z0-9]{6}$`, account 9–18 digits. Stored
  in full; returned masked to the last 4.

---

## Known gaps

- **G1** — Migrations never `CREATE TABLE consultations` (also `user_profiles`,
  `account_number_enc` missing) → schema not fully reproducible from migrations.
  *(Verify against the actual migration set before relying on this; code wins.)*
- **G2** — Lawyer bank account number not stored with an encryption helper →
  payouts impossible end-to-end. (`payout.ts` validates/masks but a stored,
  encrypted `account_number_enc` column + helper are missing.)
- **G3** — No document-order fulfilment workflow: no lawyer assignment, no
  deliverable upload, every lawyer sees all applications
  (`GET /api/applications/lawyer`), no document earnings.
- **G4** — `GET /api/lawyers/me/stats` `earnedThisMonth` sums the **client
  charge**, not lawyer **net earnings** (should use `payout.ts` earnings).
- **G5** — `POST /api/lawyers/onboarding` has **no zod schema** and
  `console.log`s user id / env (PII + style violations).
- **G6** — Presence lease (90s, heartbeat 30s) lapses in a backgrounded PWA tab
  (Chrome timer throttling) → lawyers show offline.
- **G7** — Render free tier cold starts (~30–50s) break calls/rings → Starter
  plan needed before launch.
- **G8** — Lawyer mutation routes (`PATCH /api/lawyers/settings`,
  `PUT /me/bank-details`, `PATCH /me/status`, `POST /me/heartbeat`,
  `POST /onboarding`) have **no CSRF** — fine for the Bearer apps, but the
  cookie-based lawyer PWA in `legalx-web-live` needs them CSRF-protected.
- **G9** — `legalx-web-live` `lib/lawyers.ts` ships **hardcoded seed lawyers**
  (`adv-arjun-sharma` etc.); these must come from the API — no mock data.

---

## Platform decision (2026-12-04): web repos & the new lawyer app

- **Live website = `legalx-web-live`** (github.com/jpdevhub/LegalX-web, `main`):
  public site, client area, Agora web calls, admin, and the **existing lawyer
  PWA** (`app/lawyer-dashboard`, `app/onboarding/lawyer`). The old `LegalX-Web`
  (LegalXOnline org) is an outdated copy — **ignore it**.
- **The NEW thing = a native lawyer Android app** in `Legalx-lawyer-app`
  (github.com/LegalXOnline/Legalx-lawyer-app): Expo, same stack as `android-ios`,
  reusing its Agora call-service module and `services/` pattern. Lawyer role
  only, Bearer auth, dark theme (black `#0F1115` / charcoal `#1F232B` / gold
  `#D4AF37`).
- **ONE backend — this repo — serves everything** (web, client app, lawyer PWA,
  and the new native lawyer app). No per-surface backends.

## Repo → commit rules (never mix repos; each change in its own repo)

- Backend changes → **`legalX-backend`** (this repo)
- Client app changes → `android-ios`
- Website / admin / lawyer PWA changes → `legalx-web-live`
- New native lawyer Android app → `Legalx-lawyer-app`
