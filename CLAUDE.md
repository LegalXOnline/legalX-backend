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
migrations/         67 forward-only SQL migrations + README.md
```

`npm test` → **727 tests, all passing** (as of 2026-12-31).

## Money rules (authoritative constants)

- **1 LX coin = ₹1.** The wallet shows one total and keeps three buckets
  (`lib/walletBuckets.ts`, `wallet_buckets` in SQL), spent in this order on everything
  (consultations, document orders, add-ons):
  1. **Welcome** — ₹100 (`FREE_CREDIT_PAISE`), expires 3 months after signup.
  2. **Bonus** (`promo` in SQL) — given by an admin, each one expires 30 days after it
     was given; the soonest to expire goes first.
  3. **Purchased** — top-ups, pack bonuses and refunds of card payments. Never expires.
  What is left of a credit keeps its expiry. An expired credit cannot be spent from
  that moment; the daily job `expire-wallet-credits` zeroes it and records the write-off.
- **Refund = what was paid less the ₹7 fee**, on every path. Nothing is ever added.
  The wallet is one-way: coins never go back to a bank or card. What was paid from the
  wallet returns by itself to the buckets it came from (purchased first on a part refund),
  with the old expiry. What was paid by card: the client chooses wallet (purchased) or
  bank; with nobody to ask, wallet.
- **Platform fee ₹7** (`PLATFORM_FEE_PAISE`): on every document order, and once per
  consultation that uses any of the client's own money. Never on top-ups or add-ons,
  never refunded, never part of the lawyer's earning or the commission base.
- **Document prices** come from `lib/documents.ts` (`servicePriceInPaise`);
  `create-order` never trusts a body `amount`. Chargeable range ₹1 –
  ₹5,00,000 (`pricing.ts`).
- **Coin packs** (`coins.ts`): ₹250(+25), ₹500(+75, Popular), ₹1000(+200), ₹2500(+600),
  ₹5000(+1400, Best Value). The bonus is given once, at purchase, and only when the
  amount matches the pack.
  Hand-entered top-up ₹100 – ₹1,00,000.
- **Consultation client charge** (`consultation.ts`): whole minutes with 10 seconds'
  grace, `max(1, ceil((seconds - 10) / 60))` (60s→1, 70s→1, 71s→2). The same formula
  lives in SQL and in the app and website meters. `feePerMinute` is the advocate's server-stored rate. The
  clock starts when both parties are present (chat) or when media connects
  (voice/video); an unanswered ring is **cancelled, not billed**.
- **Lawyer earnings** (`payout.ts`): the whole charge from the first minute, however the
  client paid — purchased, welcome or bonus. LegalX bears the credit. So a lawyer keeps
  75% of every consultation and 80% of every document order.
- **Paid add-ons** (`lib/addonRules.ts`, `order_addon_request`): two an order. The first
  up to 75% of the order price, the second up to 50%. Accepted or declined, a request uses
  its slot; withdrawn before an answer, it does not. Accept or decline only, and a decline
  needs a reason (10+ characters). Work once declined cannot be asked for again on that
  order. Asking for documents in the chat is free and unlimited.
- **Nobody takes an order** (`order_release`, `order_offer_*`): the chosen lawyer has 48h, then
  every verified lawyer of the service has 24h, online or not. At or below what was paid they
  accept at once and the difference goes to the client's wallet; above it they ask the client
  for the difference, and paying it assigns them (no second fee). First wins, the rest close.
  If none does, it is cancelled and refunded; card money waits 48h for the client to say
  wallet or bank, then goes to the wallet. No admin step.
- **Acceptance**: a delivered document pays the lawyer only once the client accepts, or after
  7 days of silence with no revision or dispute open (`payable_at`, `order_auto_accept`).
- **Revisions**: two free. After that the lawyer does it free or quotes once, up to the
  order price; if the client declines the quote the lawyer may still do it free or refuse.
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
