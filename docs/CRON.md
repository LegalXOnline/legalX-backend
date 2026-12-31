# Scheduled jobs (cron-job.org)

The backend has six jobs that must run on a timer. **Nothing in the repos
schedules them** — not Render, not GitHub Actions (the only scheduled workflow,
shorts ingestion, was removed). An external scheduler calls them over HTTPS;
this document is the exact setup for [cron-job.org](https://cron-job.org).

> **Check first.** `sweep-consultations` and `retention` existed before the
> document-order work. If you never created jobs for them in some scheduler, they
> have **not been running**: stale rings keep a client's credit reserved, and the
> notification/audit tables grow without bound. If you did create them
> somewhere, find those jobs and delete them when you create the ones below —
> two schedulers calling one job is the overlap this document is about.

No secret value appears in this file. Never paste one into the repo, a chat or a
ticket.

---

## 1. The secret

Jobs are authenticated with a header:

```
x-job-secret: <JOB_SECRET>
```

`JOB_SECRET` is accepted **only** on `/api/jobs/*`. It cannot open the admin or
leads endpoints, so the value you give cron-job.org can run jobs and nothing
else. (The old `x-admin-secret: <ADMIN_SECRET>` still works on the job routes so
nothing breaks, but **do not give ADMIN_SECRET to a scheduler**.)

**Create it** (any machine with Node; the output is the secret — treat it as one):

```powershell
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

**Set it on Render:** service → *Environment* → add `JOB_SECRET` → save. Render
redeploys. If it is missing, shorter than 24 characters, or equal to
`ADMIN_SECRET`, the server logs a warning at startup.

**Prove it works before trusting it.** `GET /api/jobs/health` is read-only and
returns 200 only for a valid credential:

```powershell
curl.exe -i -H "x-job-secret: PASTE_JOB_SECRET_HERE" https://legalx-backend-gl4b.onrender.com/api/jobs/health
```

| You send | You get |
|---|---|
| the right secret | `200` and `{"ok":true, ...}` |
| a wrong secret | `401` `{"error":"Unauthorized"}` |
| no header | `401` `{"error":"Not authenticated"}` |

(Typing a secret into a terminal leaves it in the shell history; clear it
afterwards, or skip this and use cron-job.org's own run history instead.)

Replace the host with your Render service URL if it differs.

---

## 2. The jobs

All are `POST` with **no body**, to `https://<your-render-host>/api/jobs/<name>`,
with the header above. The schedule is given in IST; the UTC equivalent is
beside it in case cron-job.org is set to UTC.

| # | Job | Path | Schedule (IST) | UTC equivalent |
|---|---|---|---|---|
| 1 | Cancel un-accepted document orders, finish failed refunds | `/api/jobs/auto-cancel-orders` | every 15 min, at :00 :15 :30 :45 | same |
| 2 | Close consultations nobody closed | `/api/jobs/sweep-consultations` | every 15 min, at :07 :22 :37 :52 | same |
| 3 | Housekeeping (prune old rows) | `/api/jobs/retention` | daily 03:30 | 22:00 (previous day) |
| 4 | Delete masked-chat originals after 90 days | `/api/jobs/purge-order-originals` | daily 03:45 | 22:15 (previous day) |
| 5 | Reconcile captured wallet top-ups the browser never confirmed | `/api/jobs/reconcile-topups` | every 5 min, at :03 :08 :13 :18 :23 :28 :33 :38 :43 :48 :53 :58 | same |
| 6 | Write off expired welcome and bonus credit | `/api/jobs/expire-wallet-credits` | daily 03:15 | 21:45 (previous day) |
| – | Credential check | `GET /api/jobs/health` | **not scheduled** — use it once, above | |

The two 15-minute jobs are offset by seven minutes so they never start together
on a small instance. India has no daylight saving, so the IST↔UTC offset
(+5:30) never changes.

### What each does, and why that cadence

**1. `auto-cancel-orders`** — A client pays for a document order up front; the
lawyer has the configured window (default 48 h) to accept. If the client agreed
to an open offer, the first lapse opens the order to other lawyers (default
24 h) instead of cancelling it. Otherwise, or when that runs out, this cancels
every order still unaccepted past its deadline and refunds what was paid less the
platform fee: coins at once; card money when the client has said wallet or bank, or to
the wallet after 48 h. It then looks for any *earlier* cancellation whose
refund never completed and finishes it (after a 10-minute grace), alerting the
admins once if one keeps failing. 15 minutes is far finer than a 48-hour window
needs; the cost of a run with nothing to do is one cheap query.
Response: `{"ok":true,"cancelled":0,"refundRetried":0,"refundFailed":0,"errors":0}`.
**`refundFailed` or `errors` above 0 means look** — see §5.

It also finishes add-on card payments that neither the app nor the Razorpay
webhook reported (`addonPayments` in the response: `examined`, `settled`, `failed`), and
accepts delivered documents whose client has said nothing for 7 days.

**2. `sweep-consultations`** — A consultation only settles when someone presses
end. A ring nobody answered, or a killed app, leaves it open — and a pending
consultation holds credit reserved against the client's balance. This cancels
(free) any ring still unanswered after 30 minutes, releasing the credit, and
settles (bills the time used, never past what was held) any call still running after 4 hours.
At a 15-minute cadence a dead ring is cleared 30–45 minutes after it was made.
Response: `{"ok":true,"examined":N,"cancelled":N,"settled":N,"failed":N}`.

**3. `retention`** — Supabase's free tier is 500 MB. This prunes read
notifications older than 60 days (unread: 365 days), signup codes older than an
hour, call-ring signals older than a day, the source text of rejected shorts, and
audit-log rows older than two years. Daily is plenty.
Response: `{"ok":true,"results":{...}}` — a count per table, or `error: …`.

**5. `reconcile-topups`** — A Razorpay top-up is credited only if the browser's
`/api/wallet/topup/verify` call lands. If the tab was closed, the network died,
or the phone slept, the money is captured at Razorpay and nothing credits.
The webhook now covers that too, but Razorpay webhooks are best-effort and the
scheduler is what guarantees eventual credit. This job finds `wallet_topups`
rows that have been `pending` for more than two minutes, re-fetches the order
from Razorpay, and credits what is captured via the same `credit_wallet` RPC
the verify path uses. Keyed on `wallet_transactions.gateway_ref` — three
callers (verify, webhook, job) crediting the same payment land exactly one
credit. Rows older than an hour with no captured payment are marked `expired`
so the status poller stops. Five minutes is the cadence a user would tolerate
seeing "crediting…" for; a run with nothing to do is one indexed `SELECT`.
Response: `{"ok":true,"examined":N,"credited":N,"failed":N,"expired":N,"stillPending":N}`.

**6. `expire-wallet-credits`** — Welcome credit lasts three months from signup and
bonus credit thirty days. Expired credit cannot be spent whether or not this has
run; the job empties the bucket and records each amount in `wallet_credit_write_offs`.
Credit still reserved by an open consultation waits for it to close.
Response: `{"ok":true,"accounts":N,"welcomePaise":N,"bonusPaise":N}`.

**4. `purge-order-originals`** — The chat masks phone numbers, emails and the
like, and keeps the original text for admins only. Originals are deleted after 90
days **unless the order has an open dispute**. If it cannot tell which orders are
disputed it deletes nothing. Daily.
Response: `{"ok":true,"examined":N,"purged":N,"keptForDispute":N}`.

---

## 3. Is it safe to run twice, or at the same time?

A scheduler can retry, fire late, or overlap a slow run, so each job was checked
for this rather than assumed.

| Job | Twice / overlapping | Why |
|---|---|---|
| `auto-cancel-orders` | **Safe** | Cancelling, or opening to other lawyers, is one database transaction (`order_release`) that locks the order and checks it is still new and past its deadline, so for a given order exactly one run wins and only that run refunds. The refund pays each slice under a unique wallet-ledger key (coins) or receipt (Razorpay) and records its total with a compare-and-swap — a retry, a crash halfway, or two runs at once cannot credit a client twice, and cannot lose a refund either. Tests: `orderSweep.test.ts`, `refundFlow.test.ts`, `orderOffers.test.ts` and `orderPayouts.test.ts` (real Postgres). |
| `purge-order-originals` | **Safe** | Deleting a row that is already gone does nothing. It reads everything before deleting, in small batches, and refuses to run if it cannot read the open disputes. |
| `retention` | **Safe** | Every statement deletes or blanks rows older than a cutoff; a second pass finds nothing left. |
| `sweep-consultations` | **Safe** | Settlement is one database transaction (`settle_consultation`): it locks the consultation, and a second caller is told it is already done. One charge, one receipt, however many runs overlap. Tests: `consultationMoney.test.ts` (real Postgres). |
| `expire-wallet-credits` | **Safe** | Each account is done under its own row lock and what is written off is zeroed in the same transaction, so a second run finds nothing. Tests: `p4Wallet.test.ts` (real Postgres). |
| `reconcile-topups` | **Safe** | The credit is keyed on `wallet_transactions.gateway_ref` (unique index). A second caller with the same Razorpay payment id gets a 23505 and the job's handler treats that as "already credited, mark the status row". Tests: `walletTopupReconcile.test.ts` (real Postgres). |

**Known limit (admin endpoints, not these jobs):** two admins issuing *different*
partial refunds on the same order in the same instant — the second is refused
with "reload and try again". Two *identical simultaneous partial Razorpay*
refunds could both reach the gateway before either sees the other's receipt; the
gateway caps the total at what was captured. The scheduled job only ever issues
full refunds, so it is not exposed.

---

## 4. Setting up each job on cron-job.org

For each of jobs 1–4, create a cron job with:

| Setting | Value |
|---|---|
| Title | the job name, e.g. `legalx auto-cancel-orders` |
| URL | `https://<your-render-host>/api/jobs/<name>` |
| Request method | **POST** |
| Request headers | one header: name `x-job-secret`, value = your `JOB_SECRET` |
| Request body | empty |
| Schedule | from the table in §2 |
| Request timeout | the maximum offered (the default is **30 s**) |
| Failure notification | on, so a failing job emails you |

Then run each once and read the response in cron-job.org's history: it should be
HTTP 200 with the JSON shown in §2.

**Four things I could not verify — please look at them on the screen** (cron-job.org's
own docs pages do not state them, so I will not guess):

1. **Expiration.** cron-job.org lets a job's schedule *expire* ("after which they
   will not be executed anymore"; set in the editor's *Execution schedule* box).
   Make sure there is **no end date**, or the job silently stops.
2. **Timezone.** Whether it is per-job or per-account, and which is selected.
   If you cannot select Asia/Kolkata, use the UTC column in §2.
3. **Failure handling.** After how many consecutive failures it emails you, and
   whether it ever disables the job automatically. Set the alert to fire early.
4. **What counts as success.** Confirm an HTTP 200 is success and anything else
   (including the 30 s timeout) is a failure.

What *is* documented: custom request method, headers and body are supported;
`User-Agent` and `Connection` headers are ignored; the connection is closed after
30 seconds. ([FAQ](https://cron-job.org/en/faq/),
[timeouts](https://blog.cron-job.org/service/2021/12/01/errors-explained-timeout.html),
[schedule expiration](https://blog.cron-job.org/service/news/2023/05/07/job-schedule-expiration.html))

---

## 5. When something looks wrong

- **A run shows "timeout" in cron-job.org.** It waits 30 s and hangs up, but the
  server keeps going — a timeout does not mean the job failed, and a repeat is
  safe (§3). It happens on the first call after a restart: Render's free tier
  takes 30–50 s to wake (known gap G7, fixed by the Starter plan). In production
  the app pings its own `/health` every 13 minutes to stay awake, so this is
  normally only after a deploy.
- **`401`.** The header is missing, misspelt, or the value differs from Render's
  `JOB_SECRET`. Names are case-insensitive; the value is not.
- **`refundFailed` / `errors` above 0 on `auto-cancel-orders`.** The admins get an
  in-app notification ("Refund failed on a cancelled order") once per order, and
  the order's timeline shows "Refund delayed — being reviewed". The job retries
  every run. If it keeps failing, refund it from the admin panel (that call is
  idempotent too). Details are in the Render logs — search `[orders]`.
- **`failed` above 0 on `sweep-consultations`.** Search the logs for `[sweep]`.
- **Anything else.** Render logs lines starting `[jobs/`.

## 6. Retiring the legacy ADMIN_SECRET

While anything still sends `x-admin-secret` to a job route, Render logs
`Job authenticated with the legacy ADMIN_SECRET header`. Once that line has not
appeared for a week, nothing depends on it and it can be stopped — until then it
stays accepted, so nothing breaks.

## 7. Setup checklist

- [ ] Generate `JOB_SECRET`; add it on Render; confirm the deploy is live.
- [ ] `GET /api/jobs/health` with it returns 200 (and 401 with a wrong one).
- [ ] Look for any existing scheduler calling these routes; remove duplicates.
- [ ] Create jobs 1–4 as in §4, using `x-job-secret` (never `ADMIN_SECRET`).
- [ ] On each: no expiry date, correct timezone, failure alert on, max timeout.
- [ ] Run each once; read the response in the history.
- [ ] A week later: check the history for failures, and the Render logs for the
      legacy-secret line (§6).
