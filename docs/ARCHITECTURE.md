# LegalX Backend — Architecture

Express 5 + TypeScript + zod + Supabase (`service_role`), on Render. The **only**
place business rules live. Serves the mobile app (Bearer) and the website
(cookie + CSRF). Generated 2026-12-04 from code — **code is authoritative**.

---

## Request pipeline (`src/index.ts`, in order)

1. Request id + pino access log (duration, status, ip, UA).
2. `cookieParser` (signed, `COOKIE_SECRET`; required in prod).
3. **CSRF issuance** — per-session secret in signed HttpOnly `csrf_secret`
   cookie; a `csrf_token` cookie (JS-readable) + `res.locals.csrfToken`.
4. `Cache-Control: no-store` on everything (nothing with a Set-Cookie may be
   cached by a CDN).
5. `helmet` (CORP `cross-origin`), `cors` (credentialed, allowlist from
   `lib/env.isAllowedOrigin`).
6. `trust proxy = 1` in prod (Render single-hop LB).
7. **Rate limit** — keyed per **caller** (`lib/ratelimit.callerKey`), not IP;
   skips `/health` and `/api/jobs`.
8. `express.json({ limit: 1mb })` keeping `rawBody` for webhook HMAC.
9. Express-5 shim: `req.body = {}` when undefined.
10. Routers (below). Global error handler → `500 { error }`.

### Auth model (`src/lib/auth.ts`)

- **Credential** = `lx_access_token` cookie (web) **or** `Authorization: Bearer`
  (app). Validated via a **separate** Supabase auth-validator client (never the
  service-role client, which would rebind RLS).
- **Role** comes from `accounts.role`, not the JWT — a demotion bites now.
- `accounts.status` gates access (`isUsableAccount`): suspended / banned /
  pending-deletion → `403 ACCOUNT_SUSPENDED`.
- Guards: `requireAuth` (any usable account), `requireRole(...)` →
  `requireClient` / `requireLawyer` / `requireAdmin`, `optionalAuth`
  (attach if present), `ownsOrAdmin(user, ownerId)`.
- **Machine credentials** (constant-time compared): `requireAdminSecret`
  (`Authorization: Bearer <ADMIN_SECRET>`), `requireJobSecret`
  (`x-job-secret: <JOB_SECRET>` — a secret accepted ONLY on `/api/jobs/*`, so the
  one given to the scheduler can run jobs and nothing else; the legacy
  `x-admin-secret: <ADMIN_SECRET>` is still honoured there for older callers).
  Both are custom headers a cross-origin page cannot set without a preflight we
  never approve, which is why `/api/jobs` sits outside CSRF.

### CSRF application

Mutations (non-GET) require `x-csrf-token` **only for cookie callers** — Bearer
requests skip CSRF (`validateCsrf`). Applied at mount to: `upload`,
`notifications`, `leads`, `applications`, `payment`, `profile`, `wallet`,
`admin`, `consultations`, `account`. **Not** applied to `auth`, `lawyers`,
`services`, `contact`, `shorts`, `knowledge`, `jobs`, `webhooks`.

**Auth legend:** `public` · `authed` (any usable account) · `client` · `lawyer`
· `admin` · `secret` (machine/HMAC). Routers with no inline guard resolve the
caller **in-handler** via `getAuthUser` and branch on role — marked *(in-handler)*.

---

## Endpoint inventory (by router)

### `/api/auth` — authRouter (no CSRF; per-route rate limiters)
| Method | Path | Auth |
|---|---|---|
| POST | `/signup/request-otp` | public |
| POST | `/signup/verify-otp` | public |
| POST | `/signup` | public (returns 400 → use two-step) |
| POST | `/login` | public |
| POST | `/refresh` | public (reads `lx_refresh_token` cookie) |
| POST | `/logout` | authed (reads token) |
| GET | `/me` | optional (current user or null) |
| POST | `/forgot-password` | public |
| POST | `/reset-password` | public |
| GET | `/csrf` | public (returns `csrfToken`) |

### `/api/services` — servicesRouter (no CSRF)
| GET | `/` | public — the 8-service catalogue |
| GET | `/:slug` | public — one service |

### `/api/lawyers` — lawyersRouter (no CSRF; auth *in-handler*)
| GET | `/` | public — directory |
| GET | `/:slug` | public — profile (informational listing); 404 unless verified, except to the lawyer and admins |
| GET | `/:slug/photo` | public |
| GET | `/me` | lawyer |
| GET | `/me/stats` | lawyer — **G4**: sums client charge, not net earnings |
| GET | `/settings` · PATCH `/settings` | lawyer — bank details are refused here, `PUT /me/bank-details` changes them |
| PATCH | `/me/status` | lawyer (go online/offline) |
| GET | `/payouts` | lawyer |
| GET | `/me/bank-details` · PUT `/me/bank-details` | lawyer — **G2** |
| POST | `/me/heartbeat` | lawyer — **G6** (presence lease) |
| POST | `/onboarding` | authed — **G5**: no zod, logs PII |

> ⚠️ Lawyer **mutations** (`PATCH /settings`, `PUT /me/bank-details`, status,
> heartbeat, onboarding) are mounted **without CSRF**. Fine for Bearer (app),
> but a cookie-authed web lawyer PWA would be unprotected — reconcile when the
> `/lawyer` portal is built.

### `/api/knowledge` — knowledgeRouter (no CSRF, public)
`GET /` · `/categories` · `/search` · `/slugs` · `/:slug` — published explainers.

### `/api/shorts` — shortsRouter (no CSRF, public)
`GET /` · `/categories` · `/archive` · `/months` · `/search` · `/:slug`.

### `/api/contact` — contactRouter (no CSRF, public)
`POST /` — contact form (rate-limited).

### `/api/leads` — leadsRouter (CSRF)
| POST | `/` | public (optionalAuth stamps owner; rate-limited) |
| PATCH | `/:id` | **secret** (`requireAdminSecret`) |
| GET | `/` | **secret** (`requireAdminSecret`) |

### `/api/applications` — applicationsRouter (CSRF) — document orders
| POST | `/` | public/client (optionalAuth) — submit a document order |
| GET | `/lawyer` | authed — **G3**: every lawyer sees all applications |
| GET | `/:id` | authed (`ownsOrAdmin`) |

### `/api/payment` — paymentRouter (CSRF)
| POST | `/create-order` | authed — price from catalogue, never the body |
| POST | `/verify` | authed — Razorpay signature verify |

### `/api/wallet` — walletRouter (CSRF; auth *in-handler*) — client
| GET | `/` | client — balance |
| GET | `/packs` | authed — coin packs (server-decided bonuses) |
| POST | `/topup/order` | client — create top-up order |
| POST | `/topup/verify` | client — verify + credit |

### `/api/consultations` — consultationsRouter (CSRF; auth *in-handler*) — client + lawyer
| POST | `/initiate` | client — start a consult (rings an advocate) |
| POST | `/token` | retired — 410 `CARD_NOT_SUPPORTED`; call tokens come from `/:id/agora-token` |
| GET | `/incoming` · `/lawyer` | lawyer — ring queue / list |
| PATCH | `/:id/accept` | lawyer — accept (stamps `started_at` for chat) |
| GET | `/:id/agora-token` | party |
| POST | `/:id/media-connected` | party — starts clock for voice/video |
| PATCH | `/:id/complete` · `/:id/cancel` | party |
| POST | `/:id/end` | party — settle & bill |
| GET | `/:id/messages` · POST `/:id/messages` | party — chat; newest 100, older with `?before=<message id>` while `hasMore` |
| GET | `/:id/attachment` | party |
| POST | `/review` | client — only after a completed consultation |
| GET | `/my` | client — history |
| GET | `/:id` | party — one consultation: `status` (active/exhausted/completed…), `charged_paise` so far, `postCallNote` |
| PATCH | `/:id/note` | lawyer — post-call note, 2000 characters |

### `/api/account` — accountRouter (CSRF; `router.use(requireAuth)`) — client
| GET | `/orders` | client — document + consult order history |
| GET/POST | `/saved-lawyers` · DELETE `/saved-lawyers/:lawyerId` | client |
| GET/POST | `/saved-articles` · DELETE `/saved-articles/:kind/:slug` | client |
| GET/POST | `/support` · POST `/support/:id/messages` | client — tickets |
| DELETE | `/` | client — delete own account; 409 with a `code` while anything is unfinished |

### `/api/upload` — uploadRouter (CSRF; auth *in-handler*; multer)
| POST | `/lawyer-doc` | lawyer — onboarding/verification docs |
| POST | `/chat-attachment` | party — consult attachment |
| POST | `/client-doc` | client — document-order upload |

### `/api/notifications` — notificationsRouter (CSRF; GET skip CSRF)
| GET | `/push/key` | public — VAPID public key |
| POST | `/push/subscribe` · `/push/unsubscribe` | authed — web push |
| GET | `/stream` | authed — SSE event stream |
| GET | `/` | authed — list |
| PATCH | `/:id/read` · `/read-all` | authed |
| POST | `/device/register` · `/device/unregister` | authed — app push tokens |

### `/api/admin` — adminRouter (CSRF; `requireAdmin` on every route)
All **admin**. Groups: **lawyers** (list/detail/approve/reject/suspend/
reinstate/status/flag/request-info/bulk/docs), **clients** (list/detail/wallet
adjust), **payouts** (list/generate/hold/status), **disputes** (list/update),
**content** (articles CRUD, shorts ingest/CRUD, knowledge list/counts/bulk),
**accounts** (list/orphans/impact/delete/suspend/status, clients only), **tickets**
(list/detail/reply/close), **addon-declines**, plus `audit-log`, `stats`,
`analytics`, `documents`.

### `/api/jobs` — jobsRouter (no CSRF; `requireJobSecret`) — **secret**, cron
Authenticated by `x-job-secret` (JOB_SECRET), or the legacy `x-admin-secret`.
Cadence, setup and concurrency notes for each: **docs/CRON.md**.
| POST | `/sweep-consultations` | secret — settle/cancel stale consults |
| POST | `/retention` | secret — housekeeping: prune old notifications, signups, rings, audit log |
| POST | `/auto-cancel-orders` | secret — cancel + refund document orders no lawyer accepted in time (or open them to other lawyers, if the client agreed); finish any refund that failed; accept documents after 7 days' silence |
| POST | `/purge-order-originals` | secret — delete masked-message originals after 90 days (not under an open dispute) |
| GET | `/health` | secret — read-only; proves the credential works |

### `/api/webhooks` — webhooksRouter (no CSRF; HMAC) — **secret**
| POST | `/razorpay` | secret — HMAC over raw bytes; credits wallet/order |
| GET | `/agora` · POST `/agora` | secret — Agora callback |

### `/health` (top-level)
`GET /health` — public liveness + DB check (`200` / `503`).

---

## Money rules (authoritative; pure modules own each)

**Unit:** 1 LX coin = ₹1. All amounts stored in **paise** (integers).

- **Three wallet buckets** (`20261231000010`, `lib/walletBuckets.ts`), spent in this order on
  anything: welcome (₹100, `accounts.free_credit_paise`, 3 months from signup), bonus
  (`wallet_promo_credits`, 30 days each, soonest to expire first), purchased
  (`wallets.balance`, no expiry). `welcome_credit_spends` records which buckets paid each
  charge, so a refund (`refund_order_coins`) returns each part to its own, with its old
  expiry. A credit counts for a consultation if it was live when the consultation began.
  Expired credit is zeroed daily and logged in `wallet_credit_write_offs`.
- **Refund = paid − ₹7**, every path, nothing added. Wallet money never leaves to a bank;
  a card payment goes to the bank or to purchased coins, as the client chooses.
- **Platform fee** — `PLATFORM_FEE_PAISE = 700` (₹7), on top of the advocate's price
  and all ours: once per consultation that uses any of the client's own money, and on
  every document order. Not on top-ups or add-ons. A cancelled or refunded order keeps
  it. Clients read it from `GET /api/config`. Commission is on the price alone.
- **Document prices** — from `lib/documents.ts` (`servicePriceInPaise`). The 8
  services: `gst-registration`, `gst-return-filing`, `trademark-registration`,
  `udyam-registration`, `dpiit-startup-recognition`, `legal-notice-drafting`,
  `rent-agreement-drafting`, `affidavit-drafting`. `create-order` never trusts a
  body `amount`. Chargeable range ₹1–₹5,00,000 (`pricing.ts`).
- **Coin packs** (`lib/coins.ts`): ₹250(+25), ₹500(+75 popular), ₹1000(+200),
  ₹2500(+600), ₹5000(+1400 best value). Bonus credited **only** when the paid amount equals
  the pack price. Hand-entered top-up ₹100–₹1,00,000.
- **Consultation holds are reservations** (`20261225000001`): the sum of
  `credits_held_paise` over a client's open balance-funded consultations is not
  spendable by a new call or a coin order (`consultation_reserved_paise`). A hold
  rises only when the client asks: `POST /api/consultations/:id/extend`
  `{totalMinutes}`, or `extendConsultationId` + `extendToMinutes` on
  `/api/wallet/topup/order`. Out of paid time, a consultation stays open an
  unbilled 120 s for that, then closes.
- **Order Room** (`20261229000001`, contract in `docs/API_ORDER_ROOM.md`): every
  money or status change locks the `service_orders` row first, then its child rows,
  then the wallet. The earning is price + paid add-ons, computed by
  `order_earning_paise` at delivery, payable once the client accepts (or after 7 days'
  silence, `payable_at`), and never rewritten once settled. A review
  holds the earning until an admin decides.
- **Card orders wait in `order_checkouts`** (`20261231000002`) until paid; Razorpay's
  notes carry only the id, which becomes the order's id.
- **Reporting totals** come from `admin_monthly_totals` and `lawyer_month_totals`
  (`20261231000004`), over months that begin at midnight IST. Revenue is coins charged
  for consultations plus completed document orders after refunds.
- **Deleting an account** (`20261231000005`, `account_anonymize`) removes the person
  and keeps the books. It is refused while an order, payment, refund, coin balance or
  advocate earning is unfinished. Do not re-run `20240908000001` afterwards.
- **Every consultation closes through `settle_consultation`**, one transaction:
  charge, receipt and earnings, capped at the hold.
- **Consultations are paid from LX coins only.** Cards top up the wallet and pay
  for document orders; they are never authorised or captured for a call.
- **Consultation client charge** (`lib/consultation.ts`,
  `billedMinutes`): **whole minutes with 10 seconds' grace**,
  `max(1, ceil((seconds − 10) / 60))` × the rate, plus the platform fee. The same
  formula is in `consultation_billed_minutes` (SQL); a test compares the two.
  `feePerMinute` = the advocate's server-stored rate. Clock starts when **both
  parties are present** (chat) or when **media connects** (voice/video). An
  **unanswered ring is cancelled, not billed**.
- **Lawyer earnings** (`lib/payout.ts`, `earningsRupees`): the whole charge from the first
  minute, whichever bucket the client paid from; LegalX bears the credit. Rounded to
  **paise**; never more than the client was charged.
- **Add-ons and further revisions** (`20261231000011`, `lib/addonRules.ts`): two add-on slots
  (75% and 50% of the price), single use; a revision past the free ones is done free or
  quoted once, up to the price. `GET /api/admin/addon-declines` watches the declines.
- **Payout** (`lib/payout.ts`, `buildCombinedPayout`): commission off gross
  earnings (`platformFeePercentFor`: consultations 25%, documents 20%), recorded per
  row as `commission_percent`; a consultation settled before the change has none and
  stays at 20%. Then TDS off the remainder — `TDS_RATE_WITH_PAN = 10%` /
  `TDS_RATE_NO_PAN = 20%` (§194J). No bank details → status `held`, else
  `pending`. `processing`/`paid` are immutable (`canRegenerate` false).
- **Bank details** (`lib/payout.ts`): IFSC `^[A-Z]{4}0[A-Z0-9]{6}$`, account
  9–18 digits; stored in full (payout file needs it), returned **masked** to the
  last 4 (`maskAccountNumber`).
- **Payment integrity** (`lib/razorpay.ts`): payment signature is HMAC-SHA256
  over `order_id|payment_id`; the webhook signature is over the **raw bytes**;
  an order settles only for its own purpose + account (a service order cannot be
  replayed into the wallet). Test vs live mode detected from the key.

Tests: `npm test` → **172 passing, 40 suites** covering consultation, payout,
coins, pricing, checkout, razorpay, ratelimit, account (2026-12-04).

---

## Known schema/behaviour gaps

See the repo-root `CLAUDE.md` **Known gaps** (G1–G7). Most architecturally
relevant: **G1** (consultations/user_profiles not created by migrations →
schema not fully reproducible), **G2** (no encrypted bank account storage),
**G3** (no document-order fulfilment workflow).
