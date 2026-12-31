# Order Room API

One room per document order: the client, the assigned lawyer, and (read-only,
audited) admins. This file is the whole contract for the lawyer app and website.

- [Basics](#basics) · [The room](#the-room) · [Chat](#chat) · [Voice](#voice) ·
  [Add-ons](#add-ons) · [Filing details](#filing-details-lawyer-and-admin-only) ·
  [Revisions and review](#revisions-and-admin-review) · [Order steps](#order-steps) · [Open offers](#open-offers) ·
  [Admin](#admin) · [Notifications](#notifications) · [Settings](#settings-app_settings) · [Polling](#polling-and-realtime)

## Basics

- Base path `/api`. JSON in and out. Send `Authorization: Bearer <Supabase access token>`.
- `:id` is the order's uuid. Money is always **whole paise** (`20000` = ₹200). Times are ISO 8601 UTC.
- **LX coins:** 1 coin = ₹1.
- Errors: `{ "error": "<text you can show>", "code": "<CODE>" }`. Branch on `code`, never on `error`.
  A malformed body is `400` with `error` and no `code`.

Every room endpoint can return these; they are not repeated below:

| Status | `code` | Meaning |
|---|---|---|
| 401 | `NOT_AUTHENTICATED` | No session, or it expired |
| 403 | `NOT_PARTICIPANT` | Not this order's client or its **current** lawyer. A reassigned lawyer loses access at once |
| 403 | `WRONG_ROLE` | Right order, but this action belongs to the other side |
| 403 | `ADMIN_NOT_ALLOWED` | Admins read through the [admin endpoints](#admin) only |
| 403 | `ACCOUNT_SUSPENDED` | The account cannot be used |
| 404 | `ORDER_NOT_FOUND` | No such order (also: a coins order whose charge never went through) |
| 429 | (none) | The API-wide limit: 600 requests per 15 minutes per signed-in user |
| 500 | `INTERNAL` | Safe to retry **with the same** `clientMessageId` / `clientRequestId` |

**Order status** (`orderStatus`): `new` → `accepted` → `in_progress` ⇄ `awaiting_client` → `delivered` → `completed`;
or `cancelled` → `refunded`.

**Closed rooms.** On `completed`, `cancelled` and `refunded` the room is read-only: history stays readable, every
write returns `409 ROOM_CLOSED` (or `ORDER_NOT_ACTIVE` for add-ons, revisions and filing details).

**Contact details** (phone, email, UPI id, social handles; also in Hindi/Bengali digits) become `●●●●` in chat text, file
names, add-on notes, revision notes and replies before the other side sees them. Neither API side ever returns the
other's phone or email. The *contents* of an uploaded file are not scanned.

## The room

### `GET /orders/:id/room` — client, lawyer

Everything needed to draw the screen. **Use `actions` to show or hide buttons; do not re-derive the rules.**

```json
{ "room": {
  "orderId": "uuid", "orderStatus": "delivered", "role": "client",
  "readOnly": false, "awaitingLawyer": false, "underReview": false,
  "chat": { "lastReadSeq": 41, "otherLastReadSeq": 44, "unread": 3 },
  "call": { "available": true, "remainingSeconds": 900, "call": null },
  "openAddons": 1,
  "addonSlots": [ { "slot": 1, "maxPaise": 37500, "state": "used", "addonId": "uuid" }, { "slot": 2, "maxPaise": 25000, "state": "open", "addonId": null } ],
  "revisionsUsed": 1, "maxRevisions": 2, "freeRevisionsLeft": 1,
  "furtherRevision": null,
  "revisions": [ { "...": "see Revisions; newest first, up to 20" } ],
  "actions": { "approve": true, "requestRevision": true, "requestReview": true, "payAddon": false }
} }
```

`awaitingLawyer` is true while the order is an [open offer](#open-offers): the room is read-only and chat, files and
calls are refused with `409 NO_LAWYER_YET`.

`actions` for the **lawyer**: `deliver`, `quoteAddon`, `replyToRevision`, `reviseFree`, `quoteRevision`, `refuseRevision`,
`reportProblem`, `editFilingDetails`. The client has `reportProblem` too.
While `underReview` is true an admin is deciding: chat and calls still work, everything else is refused with
`409 UNDER_REVIEW`.

## Chat

### `GET /orders/:id/messages` — client, lawyer

Query: `limit` (1–100, default 50) and **at most one** of `after` / `before`, both a message `seq`.

| Call | Gives |
|---|---|
| no cursor | the newest messages |
| `?before=<oldest seq you have>` | the page before it (scrolling up) |
| `?after=<newest seq you have>` | what is new (polling) |

Messages are always returned oldest → newest. `hasMore` refers to the direction you asked for.

```json
{ "messages": [ {
    "id": "uuid", "seq": 42, "mine": false, "senderRole": "lawyer",
    "body": "Call me on ●●●●", "maskCategories": ["phone"],
    "attachment": { "name": "deed.pdf", "mime": "application/pdf", "url": "https://…" },
    "createdAt": "2026-12-29T10:00:00Z" } ],
  "hasMore": false, "lastReadSeq": 41, "otherLastReadSeq": 40, "unread": 1, "readOnly": false }
```

`seq` increases but is **not** consecutive: never treat a gap as a lost message. `body` is null for a file with no
text; `attachment` is null without a file. `maskCategories` holds any of `email`, `phone`, `phone_words`, `upi`, `social`.
File `url`s are short-lived: fetch the message again rather than storing one.
A message of yours is "read" when `otherLastReadSeq >= seq`.

A lawyer who took the order over from another sees only what was written after they took it. The client sees it all.

### `GET /orders/:id/files` — client, lawyer

Every file the **client** has sent in the chat, newest first (up to 200):
`{ "files": [ { "messageId", "seq", "name", "mime", "url", "createdAt" } ] }`. The `url`s are short-lived.
There are no other client files on an order: none can be attached while ordering.

### `POST /orders/:id/messages` — client, lawyer

```json
{ "content": "text", "fileId": "uuid from /attachment", "clientMessageId": "uuid you make per message" }
```

`content`, `fileId`, or both. **Always send `clientMessageId`** and reuse it when retrying: a repeat returns the first
message with `200` instead of creating another.

`201` (or `200` for a repeat): `{ "message": {…}, "warning": null, "flagged": false }`. When contact details were
hidden, `warning` is text to show the sender; `flagged` means admins have been alerted.

Errors: `409 ROOM_CLOSED`, `429 RATE_LIMITED` (per person per order; keep the text and let them retry),
`404 FILE_NOT_FOUND` (not uploaded by you to this order, or already sent).

### `POST /orders/:id/messages/read` — client, lawyer

`{ "seq": 44 }` = the newest message on screen. Returns `{ "lastReadSeq": 44 }`. It never moves backwards or past the
last message. Call it when the chat is visible, and only when there is something newer to mark.

### `POST /orders/:id/attachment` — client, lawyer

`multipart/form-data`, field `file`. PDF, JPG or PNG, up to 15 MB, judged by content rather than name.
`201 { "fileId": "uuid", "name": "deed.pdf", "mime": "application/pdf", "size": 12345 }`; then send it with
`POST /messages`. Errors: `400 NO_FILE` / `BAD_UPLOAD`, `413 FILE_TOO_LARGE`, `415 FILE_TYPE`, `429 RATE_LIMITED`,
`409 ROOM_CLOSED`.

## Voice

Agora, audio only, for the order's two participants. The first N minutes **per order** (all its calls together) are
free; then the call ends. There is no paid time yet. N is fixed when the order is placed.

The free clock runs from the moment the **second** person joins until the call ends. A call nobody answers is free.

### `POST /orders/:id/call/token` — client, lawyer

Starts a call, answers one, and renews a token. Body: `{}` to start or answer; `{ "callId": "…" }` to renew.

```json
{ "callId": "uuid", "channel": "order_call_…", "agoraAppId": "…", "uid": 123456,
  "token": "…", "tokenExpiresInSeconds": 180,
  "status": "ringing", "startedAt": null, "expiresAt": null, "remainingSeconds": 900 }
```

`status` is `ringing` until both have joined, then `active`. Errors: `409 FREE_MINUTES_USED`, `409 CALL_ENDED`
(renewal only: the other side hung up, so leave the channel), `409 ROOM_CLOSED`, `503 CALLS_UNAVAILABLE`.

### `GET /orders/:id/call` — client, lawyer

`{ "remainingSeconds": 840, "call": { "id": "uuid", "status": "ringing", "startedByMe": false, "startedAt": null, "expiresAt": null } }`,
with `call: null` when there is none. A ring lasts 60 seconds.

### `POST /orders/:id/call/:callId/end` — client, lawyer

`{ "ok": true, "durationSeconds": 95 }`. Safe to repeat. Use it for hang up, decline and cancel. `404 CALL_NOT_FOUND`.

### The flow

1. **Caller:** `POST call/token {}` → join `channel` with exactly the `uid` and `token` returned → show "ringing".
2. **Other side** gets the `call_incoming` push. Before ringing, check `GET call`: ring only if `status` is
   `ringing` and `startedByMe` is false. Answer = `POST call/token {}` and join. Decline = `call/:callId/end`.
3. **Both:** about 60 seconds before `tokenExpiresInSeconds` runs out (every ~2 minutes), `POST call/token { callId }`
   and give Agora the new token (`renewToken`). **This is required:** it is also how the server knows you are still
   there, and a missed renewal ends the call.
4. Count down to `expiresAt`. At zero, or on `FREE_MINUTES_USED` / `CALL_ENDED`, leave the channel.
   Tokens never outlive the free minutes, so Agora disconnects anyone still there.
5. **Always** call `end` when leaving.

## Add-ons

Extra **paid** work, only while the order is `accepted`, `in_progress` or `awaiting_client`. Asking for documents or
details is not an add-on: that is the chat, free and unlimited. Paid add-ons are part of the lawyer's earning, payable once the client accepts.

An order has two slots, in `addonSlots` of the room. Slot 1 may cost up to 75% of the order price, slot 2 up to 50%, and
slot 2 is `locked` until slot 1 is `used`. A request uses its slot whether it is accepted or declined; withdrawing it before
the client answers gives the slot back. The client accepts (by paying) or declines. There is no counter-offer.

```json
{ "id": "uuid", "kind": "addon", "slot": 1, "title": "Stamp duty", "turnaroundDays": 2, "amountPaise": 20000,
  "note": "Pay the stamp duty and attach the receipt", "status": "quoted", "declineReason": null,
  "payMethod": null, "returnedPaise": null, "refundedAt": null, "refundMethod": null, "createdAt": "…", "paidAt": null, "closedAt": null }
```

`kind`: `addon`, or `revision` for the price of a [further revision](#further-revisions) (no slot).
`status`: `quoted` (open) · `paid` · `declined` (by the client) · `cancelled` (withdrawn, or the order closed).
A paid add-on given back with a full refund stays `paid` and has `refundedAt` and `refundMethod`. Show it as refunded.

| Endpoint | Who | Body → result |
|---|---|---|
| `GET /orders/:id/addons` | client, lawyer, admin | → `{ "addons": [addon] }`, newest first |
| `POST /orders/:id/addons` | lawyer | `{ amountPaise, title, note, turnaroundDays, clientRequestId }` → `201 { addon }` (`200` for a repeat) |
| `POST /orders/:id/addons/:addonId/withdraw` | lawyer | → `{ addon }` |
| `POST /orders/:id/addons/:addonId/decline` | client | `{ "reason": "10–500 characters" }` → `{ addon }`. The lawyer sees the reason |
| `POST /orders/:id/addons/:addonId/pay` | client | see below |
| `POST /orders/:id/addons/:addonId/pay/verify` | client | see below |

`title` is 3–80 characters, `note` 1–1000, `turnaroundDays` 1–60. Send a fresh `clientRequestId` (uuid) per request and
reuse it on retry. Errors: `400 BELOW_MINIMUM` (with `minPaise`), `400 ABOVE_CAP` (with `maxPaise`), `409 ADDON_LIMIT`,
`409 ADDON_ALREADY_DECLINED` (the client declined this work on this order), `409 ORDER_NOT_ACTIVE`, `409 ORDER_SETTLED`,
`409 UNDER_REVIEW`; declining: `400 REASON_REQUIRED`.

### Paying

`POST …/pay` with `{ "payMethod": "coins" | "razorpay", "expectedAmountPaise": 20000 }`. `expectedAmountPaise` is the
amount **on the client's screen**; the server compares it and charges its own figure.

- **Coins:** `200 { "paid": true, "addon": {…} }`. Repeating it never charges twice. Welcome credit is spent first, then bonus credit, then purchased coins. There is no platform fee on an add-on.
- **Card:** `200 { "paid": false, "razorpay": { "orderId", "amount", "currency": "INR", "keyId", "testMode" } }`.
  Open Razorpay Checkout with it, then `POST …/pay/verify` with
  `{ "razorpayOrderId", "razorpayPaymentId", "razorpaySignature" }`. Tapping pay again returns the same checkout, or
  `{ "paid": true }` if it went through after all.
- **Verify:** `{ "paid": true, "returnedAsCoins": false, "addon": {…} }`. If the quote was no longer open when the
  money arrived, `paid` is false and `returnedAsCoins` is true: the amount is in the client's LX coins. If the app
  dies before verifying, the server finishes the payment by itself.

| Status | `code` | Do |
|---|---|---|
| 402 | `INSUFFICIENT_FUNDS` | Offer top-up or card |
| 404 | `ADDON_NOT_FOUND` | Reload the list |
| 409 | `PRICE_CHANGED` (with `amountPaise`) | Show the new amount and ask again |
| 409 | `ADDON_NOT_PAYABLE` | Declined, withdrawn or settled: reload |
| 409 | `ORDER_NOT_ACTIVE` · `ORDER_SETTLED` · `UNDER_REVIEW` | Reload the room |
| 409 | `PAYMENT_PENDING` (verify) | Retry verify shortly |
| 400 | `BAD_SIGNATURE` · `PAYMENT_MISMATCH` (verify) | Do not retry; contact support |

## Filing details (lawyer and admin only)

Never returned to the client by any endpoint, and there is nothing to show them. Encrypted at rest; every read and
write is audited.

- `GET /orders/:id/filing-details` → `{ "filingDetails": { "pan": "…" } | null, "updatedAt": "…" | null }`
- `PUT /orders/:id/filing-details` with `{ "data": { "pan": "…", "witnesses": 2 } }` → `{ "ok": true, "updatedAt": "…" }`

`data` **replaces** the whole form. Up to 60 flat fields; names up to 64 characters; values are text (up to 2000),
number, boolean or null. For the lawyer both work from acceptance until the order closes (`409 ORDER_NOT_ACTIVE`
otherwise). Load it only when the form is opened, not on a poll.

## Revisions and admin review

```json
{ "id": "uuid", "status": "replied", "orderedByAdmin": false, "note": "Wrong name on page 2",
  "reply": "It matches your ID", "documentCorrect": true, "repliedAt": "…",
  "reviewNote": null, "reviewRequestedAt": null,
  "outcome": null, "decisionNote": null, "resolvedAt": null, "createdAt": "…" }
```

`status`: `open` → `replied` → `in_review` → `resolved`; a [further one](#further-revisions) starts at `extra_requested`.
`outcome` once resolved: `redelivered`, `superseded` (a newer request replaced it), `approved`, `free_revision`, `refund`,
`refused`, `closed`. `agreedAs` is `free` or `paid` for a further revision the lawyer took on, else null.

1. **Client** `POST /orders/:id/request-revision { "note": "5–2000 characters" }` on a delivered order → `{ order, awaitingLawyerChoice }`;
   status goes back to `in_progress`. After `maxRevisions` free ones, see [below](#further-revisions).
2. **Lawyer** either delivers a corrected file, or answers:
   `POST /orders/:id/revision-reply { "reply": "1–2000 characters", "documentCorrect": true }`
   → `{ "orderStatus": "delivered", "revision": {…} }`.
   `documentCorrect: true` puts the order back to `delivered`; `false` is only a reply and the work continues.
   `409 NO_OPEN_REVISION`; `409 REVISION_ORDERED_BY_ADMIN` when an admin ordered this revision, `409 REVISION_AGREED`
   for a further revision the lawyer took on (deliver instead).
3. **Client**, once there is a reply, may approve, use another revision, or
   `POST /orders/:id/request-review { "note"? }` → `{ "orderStatus", "underReview": true, "revision": {…} }`.
   Safe to repeat. `409 REVIEW_NOT_AVAILABLE` before the lawyer has replied.
4. **Admin** decides: approve (→ `completed`), a free revision (→ `in_progress`, not counted against the client's
   revisions), or a full refund of the order price (→ `refunded`; `cancelled` while the refund is still being processed).

### Further revisions

Past the free ones, `request-revision` answers `awaitingLawyerChoice: true`, the order stays `delivered`, and the room has
`furtherRevision: { id, note, maxPaise, quote }`. The **lawyer** answers with
`POST /orders/:id/revision-choice { "choice", "amountPaise"?, "note"?, "turnaroundDays"?, "clientRequestId"? }`
→ `{ orderStatus, revision, addon }`:

- `free` — work starts (`in_progress`). Allowed at any point, even after a declined quote.
- `quote` — a price, once, up to the order price (`maxPaise`). It is an add-on of kind `revision`; the client pays or
  declines it with the add-on endpoints. Paying starts the work.
- `refuse` — after the client has declined the price, or when the order is already paid out and no price can be charged.

Errors: `409 NO_OPEN_REVISION`, `REVISION_QUOTED`, `QUOTE_FIRST`, `ORDER_SETTLED`, `UNDER_REVIEW`; `400 ABOVE_CAP`,
`BELOW_MINIMUM`; asking again meanwhile, `409 REVISION_PENDING`. If the two sides are stuck, either one can
`POST /orders/:id/report-problem { "reason" }`, which holds the earning and opens a dispute for an admin.

## Order steps

Errors here may have no `code`.

| Endpoint | Who | Notes |
|---|---|---|
| `GET /orders/:id` | client, lawyer, admin | `{ order, timeline }`. `order` also has `underReview`, `openOfferConsent`, `openOffer`, `workStatus`, `revisionPending` (a revision is waiting for the lawyer; also in the list), `autoAcceptAt`; not for the lawyer: `paidPaise`, `offerCreditPaise`, `offerExtraPaise`, `offerRequests`, `refundChoice`, `declineReason`; only for the lawyer: `earning` |
| `POST /orders` | client | Also takes `open_offer_consent` (boolean; missing = `false`). See [Open offers](#open-offers) |
| `POST /orders/:id/accept` | lawyer | → `{ order }`. `409 ACCEPT_WINDOW_PASSED` after `acceptDeadline`, `409 ORDER_NOT_ACTIVE` if it is no longer `new` |
| `POST /orders/:id/decline` | lawyer | `{ "reason": "3–500 characters" }`, only while `new` → `{ "ok": true, "outcome": "offered" \| "cancelled", "duplicate" }`. The client is told the reason. Safe to repeat |
| `POST /orders/:id/start` · `/request-input` | lawyer | → `{ order }` |
| `POST /orders/:id/deliverables/files` | lawyer | multipart `file`, one PDF up to 20 MB → `{ fileId }`. The client sees nothing yet |
| `POST /orders/:id/deliverables` | lawyer | `{ "fileIds": [1–10] }` → delivers them together as the next version. Safe to repeat |
| `POST /orders/:id/deliver` | lawyer | Older apps: multipart `file`, one PDF, delivered at once as a version → `{ order }` |
| `GET /orders/:id/deliverables` | client, lawyer, admin | `{ latestVersion, linkSeconds, deliverables: [{ id, version, fileName, mimeType, sizeBytes, url, createdAt }] }`. Links last `linkSeconds` (10 minutes): ask again when one is opened |
| `POST /orders/:id/approve` | client | → `{ order }`, status `completed`. Final: it also makes the lawyer's earning payable. After `auto_accept_days` of silence it happens by itself, at `autoAcceptAt` |
| `POST /orders/:id/cancel` | client | Before acceptance only; refunds what was paid less the platform fee |
| `POST /orders/:id/refund-choice` | client | `{ "refundMethod": "coins" \| "razorpay" }`, while `refundChoice` is set → `{ order, refund }`. `409 REFUND_CHOSEN` |
| `POST /orders/:id/report-problem` | client | `{ reason }` → `{ ok, held }`; opens a dispute |

## Open offers

When the first lawyer declines or does not answer in time, other lawyers can take the order. Tell the client so when they
order, and send `open_offer_consent: true`. Orders placed without it are cancelled and refunded instead.

- **On offer:** the order stays `new` with `lawyerId: null` and `openOffer: { "expiresAt" }`, for `open_offer_hours`. Every
  verified, active lawyer offering the service is told, online or not. An order is offered once.
- **Priced at or below what was paid:** the lawyer accepts at once, at their own listed price. The client gets the
  difference as LX coins, even if they paid by card, once and with no bonus. `pricePaise` is then the new price,
  `paidPaise` what they paid and `offerCreditPaise` the difference.
- **Priced above it:** the lawyer cannot accept. They ask the client for the difference, and paying it gives them the order.
  Several may ask. `pricePaise` is then the whole new price and `offerExtraPaise` the difference. No second platform fee.
- **First wins.** An acceptance or a payment closes every other request. A card payment that lands afterwards is returned
  to the client's wallet in full.
- **Nobody:** the order is cancelled and refunded, less the platform fee. Coins go back at once to the balances they came
  from. For a card order `refundChoice: { "until", "amountPaise" }` is set and the client picks wallet or bank with
  `POST /orders/:id/refund-choice`; after `refund_choice_hours` it goes to the wallet.
- The client can cancel (`POST /orders/:id/cancel`) until a lawyer has the order.
- The first lawyer loses access at once. The new one does not see the earlier chat or its files, so the client has to
  send any files again.

| Endpoint | Who | Result |
|---|---|---|
| `GET /orders/open-offers` | lawyer | `{ "offers": [ { "id", "serviceSlug", "serviceTitle", "amountPaise", "expiresAt" } ], "aboveBudget": [ { …the same, "yourPricePaise", "extraPaise", "requestId" } ] }`, soonest to end first. `requestId` is set once you have asked |
| `POST /orders/:id/accept-offer` | lawyer | → `{ order }`, status `accepted`. Safe to repeat. `409 OFFER_CLOSED`: taken, cancelled, ended, or not open to you. Reload the list |
| `POST /orders/:id/offer-request` | lawyer | Asks for the difference up to their listed price → `{ "request": { "id", "extraPaise", "createdAt" } }`. Safe to repeat. `409 ACCEPT_DIRECTLY`, `OFFER_CLOSED` |
| `POST /orders/:id/offer-request/withdraw` | lawyer | → `{ "ok": true, "withdrawn" }` |
| `GET /orders/:id/offer-requests/:requestId` | client | `{ order, serviceTitle, "request": { "id", "state": "open" \| "paid" \| "taken" \| "over", "extraPaise", "message", "returnedPaise", "lawyer": {…} } }`. When not `open`, show `message` and disable the pay button |
| `POST /orders/:id/addons/:requestId/pay` · `/pay/verify` | client | Pays it, exactly as an add-on. `409 OFFER_TAKEN`, `OFFER_OVER` |

**`amountPaise` is what the client paid, not what this lawyer will be paid:** say on the button that they take it at
their own listed price.

## Lawyer services

`PUT /lawyers/me/document-offerings/:slug` → `{ "offering": {…} }`, now with the same fields as an entry of
`GET /lawyers/me/document-offerings`, including `title` and `govtDutyNote`.

## Admin

Admin sign-in as for the rest of `/api/admin`.

### `POST /admin/orders/:id/reveal-chat`

`{ "reason": "5–500 characters" }`. The full chat **with the original, unmasked text**, only while the order has an
unresolved dispute or an open review (`409 NOT_DISPUTED` otherwise). Every call is written to the audit log with the
reason **before** anything is returned; if that fails, nothing is returned.

`{ "orderId", "orderNumber", "readOnly": true, "messages": [ { "id", "seq", "senderRole", "body", "original": "…" | null, "maskCategories", "attachment", "createdAt" } ] }`.
`original` is null when nothing was hidden.

`GET /admin/order-messages/:messageId/reveal` (one message) follows the same rules.

### `GET /admin/order-reviews`

`{ "reviews": [ { "id", "orderId", "orderNumber", "serviceSlug", "orderStatus", "clientId", "lawyerId", "payMethod",
"pricePaise", "refundedPaise", "paidAddonsPaise", "revisionsUsed", "revisionNote", "lawyerReply", "documentCorrect",
"reviewNote", "requestedAt", "deliverables": [ { "fileName", "mimeType", "url", "createdAt" } ] } ] }`, oldest first.

**A full refund also returns every paid add-on.** Show `paidAddonsPaise` next to the refund button.

### `POST /admin/order-reviews/:id/decide`

`{ "decision": "approve" | "free_revision" | "refund", "note"?, "refundMethod"?: "coins" | "razorpay" }`.
`note` is required for `free_revision`. `refundMethod` defaults to LX coins.
→ `{ "ok": true, "decision", "orderStatus", "refund": null | { "ok": true, "method", "amountPaise", "bonusPaise" } | { "ok": false, "error" } }`.
A refund with `ok: false` is retried automatically and admins are alerted (if part was refunded earlier, finish it with
the refund action). `404 REVIEW_NOT_FOUND`, `409 REVIEW_CLOSED`, `409 REFUND_METHOD_FIXED` (an earlier partial refund
fixed the method; `refundMethod` says which. Nothing was decided).

### `POST /admin/orders/:id/refund` · `/cancel`

Without `amountPaise` a refund is full: the order price and every paid add-on. `refund.addonsPaise` is the add-on part,
on top of `amountPaise`. A card add-on goes back to its card when `method` is `razorpay`, otherwise as coins. With
`amountPaise` it is partial: it never touches add-ons, and lowers the lawyer's earning, fee and TDS in proportion. If
the lawyer was already paid, a correction is recorded instead. A refund after delivery holds the earning until an admin releases it;
one before delivery does not.

### `POST /admin/orders/:id/release-earning`

`409 UNDER_REVIEW`, `409 REFUND_RUNNING` (try again in a few minutes), or `409 REFUND_UNFINISHED` (a refund was started
but never recorded: run it again first). If a card refuses a refund for good, ask again with `method: "coins"`. An order no payout lists becomes payable from
the day it is released.

### Payouts

- `PATCH /admin/payouts/:id/status` to `paid` or `processing` is refused with `409 PAYOUT_ORDER_HELD` (`orders` lists the
  order numbers) while an order in it is on hold, and with `409 PAYOUT_OUT_OF_DATE` if an order changed since it was
  generated. Generate the same period again, then pay it.
- `processing` means the transfer is on its way, so its orders count as paid from then: a later problem or refund records
  a correction against the lawyer. Setting a `processing` or `paid` payout back says the transfer failed, and the orders
  are owed again. `409 REFUND_RUNNING`: try again in a few minutes. A `paid` payout cannot be held.
- `POST /admin/payouts/generate` can be repeated and overlapped: an order is in one payout at a time. A payout with
  nothing left in it becomes `cancelled` with zero amounts.

### `GET` / `PUT /admin/settings`

`GET` → `{ "settings": {…}, "defaults": {…} }`. `PUT` takes a flat map of the keys to change, e.g.
`{ "addon_min_paise": 500 }`; one bad value (`400`) changes nothing. Changes are audited and apply at once.

## Notifications

Each event creates **one** bell row and **one** push per recipient, however often a request, job or webhook repeats.
(Chat: unread messages share one bell row; each message still pushes.)

Route on `data`. It is on the push (Expo `notification.request.content.data`), on `GET /api/notifications` rows and
on the SSE `notification` event:

```json
{ "orderId": "uuid", "event": "addon_quoted", "screen": "order_addons", "addonId": "uuid" }
```

`screen` is one of `order`, `order_chat`, `order_call`, `order_addons`, `order_revision`, `offer_request` (one lawyer's request, `requestId`), `open_offers` (the list, not an order). Fall back to `order` for a
value you do not know. Pushes may also carry `url`, the website path: `/orders/:id` for clients,
`/lawyer-dashboard/documents/:id` for lawyers (without the id for `open_offers`).

| `event` | To | `screen` | Extra |
|---|---|---|---|
| `order_placed`, `order_assigned` | lawyer | `order` | |
| `order_accepted`, `order_started`, `order_input_needed`, `order_delivered`, `order_refunded` | client | `order` | |
| `order_completed` | lawyer | `order` | |
| `order_declined` (refund on its way), `order_offered` (open to other lawyers) | client | `order` | |
| `offer_available` | every verified lawyer offering the service; emailed if offline | `open_offers` | |
| `offer_extra_requested` | client | `offer_request` | `requestId` |
| `offer_extra_withdrawn`, `refund_choice` | client | `order` | |
| `order_lapsed` | the first lawyer | `open_offers` | |
| `addon_refunded` | client | `order_addons` | `addonId` |
| `order_cancelled` | the other side; both if by an admin or the 48-hour rule | `order` | |
| `chat_message` | other side | `order_chat` | |
| `call_incoming` | other side | `order_call` | `callId` |
| `addon_quoted`, `addon_withdrawn`, `addon_payment_returned` | client | `order_addons` | `addonId` |
| `addon_paid`, `addon_declined` | lawyer | `order_addons` | `addonId` |
| `revision_requested` | lawyer | `order_revision` | |
| `revision_replied` | client | `order_revision` | `revisionId` |
| `review_requested` | lawyer | `order_revision` | `revisionId` |
| `review_decided` | both | `order_revision` | `revisionId`, `decision` |

Admins get bell rows for `contact_sharing`, `problem_reported`, `review_requested`, `review_refund_failed` and
`addon_payment_unmatched`
(`data` has `orderId` and `event`).

## Settings (`app_settings`)

| Key | Default | Allowed | Used for |
|---|---|---|---|
| `auto_accept_days` | 7 | 1–60 | Days of silence after delivery that count as acceptance |
| `refund_choice_hours` | 48 | 1–336 | Time to choose wallet or bank after an automatic cancellation |
| `order_call_free_minutes` | 15 | 0–120 | Free call minutes. Fixed per order when it is placed |
| `addon_min_paise` | 100 (₹1) | 100–1000000 | Smallest add-on |
| `max_revisions` | 2 | 0–10 | Free revisions. Past them the lawyer chooses |
| `accept_window_hours` | 48 | 1–720 | Time to accept before the order goes on offer (or is cancelled and refunded) |
| `open_offer_hours` | 24 | 1–168 | How long an order stays open to other lawyers |
| `platform_fee_rate` | 0.20 | 0–0.5 | Fee. Fixed per order when it is placed |
| `chat_max_per_minute` | 20 | 1–120 | Messages, and separately uploads, per person per order |
| `document_min_price_paise` | 9900 (₹99) | ≥ 9900 | Smallest document price |
| `deliverable_max_mb` | 20 | 1–50 | Largest file (uploads also stop at a fixed 20 MB) |
| `mask_flag_threshold` | 3 | 1–20 | Contact-sharing attempts before admins are alerted |

Do not hard-code any of these in an app. `maxRevisions` and `remainingSeconds` come from `GET /room`, `minPaise` from
the refusal.

## Polling and realtime

There is no chat socket. Poll, and use pushes and the existing SSE stream (`/api/notifications`) as a nudge to poll now.

| Screen | Request | Every |
|---|---|---|
| Chat open and in the foreground | `GET messages?after=<last seq>` | 5 s |
| Room open, chat not visible | `GET room` | 20–30 s, and after each action or push |
| Ringing or in a call | `GET call` | 3 s while ringing, 15 s once active |
| App in the background | nothing | rely on push |

The API-wide limit is 600 requests per 15 minutes per user, across everything the app does. Stop timers when the
screen closes, and back off (10 s, 20 s, 40 s) after a `429` or `500`.
