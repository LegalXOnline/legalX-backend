# Advocate Presence — design proposal (G6)

**Status: decisions recorded (founder, 2026-12-05) — see the end. Code lands in
phase L2, not now.**

How "online" should work once there are two advocate surfaces — the web lawyer
PWA (`legalx-web-live`) and the new native lawyer app (`Legalx-lawyer-app`, FCM
push + full-screen incoming calls). The goal: a client only ever rings an
advocate who can actually be reached, and an advocate controls when that is.

---

## Where we are today

Presence is a lease (`src/lib/presence.ts`):

```
online == is_online AND last_seen_at within PRESENCE_WINDOW_MS (90s)
```

The portal sends a heartbeat every 30s; three misses and the lease lapses.
`isLive(is_online, last_seen_at)` is the single source of truth and must stay
that way.

### Why it breaks (G6)

- **Backgrounded PWA tabs.** Chrome throttles timers in hidden tabs to about
  once a minute, so the 30s heartbeat slips past the 90s window and an advocate
  who is right there — phone in hand, tab backgrounded — drops offline.
- **Native app can't heartbeat at all.** A backgrounded native app has no
  setInterval running; it is reachable through FCM, not through a browser tab.
  The lease model has no concept of "asleep but wakeable".
- **No schedule.** Availability is a single live toggle. An advocate cannot say
  "I take calls Mon–Fri 10–18" — they must remember to flip the switch, and a
  tab left open overnight advertises them at 3am.
- **No holiday / time-off.** Same problem over longer spans.

---

## Proposed model

Keep **`isLive()` as the one gate**, but widen what feeds it. An advocate is
live only when **all** of these hold:

```
isLive =
      manualOnline            -- they have switched themselves on
  AND withinSchedule(now_IST) -- now falls in a weekly availability window
  AND notOnHoliday(now_IST)   -- not inside a time-off range
  AND reachable               -- we have a live way to ring them
```

Each is independent and any one being false means not-live. `now` is evaluated
in **Asia/Kolkata** for the schedule and holiday checks (the whole user base is
Indian; storing windows in a fixed zone avoids per-advocate tz bugs).

### 1. Manual toggle (unchanged in spirit)

The hard override the advocate controls: "I'm available" / "Go offline". Going
offline is always immediate regardless of schedule. This stays `is_online`.

### 2. Weekly availability schedule

A recurring weekly pattern in IST: per weekday, zero or more `[start, end)`
windows. Outside every window the advocate is not live even if the app is open.

Proposed storage — a small table rather than a JSON blob, so a window is
queryable:

```
lawyer_availability (
  lawyer_id   uuid    references lawyer_profiles(account_id) on delete cascade,
  weekday     int2    check (weekday between 0 and 6),   -- 0 = Sunday, IST
  start_min   int2    check (start_min between 0 and 1440), -- minutes past midnight IST
  end_min     int2    check (end_min   between 0 and 1440 and end_min > start_min),
  primary key (lawyer_id, weekday, start_min)
)
```

Empty schedule = **always allowed** (back-compatible: advocates who never set
one behave as today, gated only by the toggle and reachability).

### 3. Holiday / time-off mode

Two shapes, both useful:

- **Instant holiday toggle** — `on_holiday boolean` on the profile for an
  open-ended "away" the advocate clears when back.
- **Dated time-off** — optional ranges for planned leave:

```
lawyer_time_off (
  lawyer_id  uuid,
  starts_on  date,   -- inclusive, IST
  ends_on    date,   -- inclusive, IST
  reason     text
)
```

`notOnHoliday(now)` is false if `on_holiday` is set or `now::date` falls in any
range.

### 4. Reachability — replace the bare 90s heartbeat

Reachability becomes "do we have a working channel to ring them", by surface:

| Surface | Reachable when |
|---|---|
| Native app (FCM) | A registered FCM token exists AND a recent **push-ack** (the app confirms delivery/registration) is within a generous window — hours, not 90 seconds, because the OS keeps the token live while the app is merely backgrounded. |
| Web PWA (foreground) | Heartbeat within the existing 90s window — unchanged. |
| Web PWA (backgrounded) | A valid Web Push subscription exists AND a recent push-ack — the same fallback as native, so a throttled tab no longer drops. |

So the heartbeat stays for the foreground web case (it is the cheapest, most
immediate signal) but is **no longer the only** signal. A `push_ack_at`
timestamp, refreshed whenever a delivered push is acknowledged (and on app
foreground / token registration), carries presence across background throttling.

Suggested reachability rule:

```
reachable =
     (heartbeat_at   within PRESENCE_WINDOW_MS)          -- foreground web, as today
  OR (has_push_token AND push_ack_at within PUSH_WINDOW) -- native or backgrounded web
```

`PUSH_WINDOW` is **30 minutes** (founder decision): an advocate counts as
reachable while backgrounded only if the push token was acknowledged in the last
30 minutes AND they are inside a schedule window AND their toggle is on. A failed
push send (token rejected by FCM/web-push) clears reachability at once.

**Missed requests.** If an advocate misses two incoming requests in a row, set
them offline automatically and send a push telling them so — a dead-but-acked
token is worse than an honestly-offline one.

### isLive() contract after the change

`isLive()` stays the single source of truth and keeps a pure, testable
signature — it just takes a small presence struct instead of two scalars:

```ts
isLive({
  manualOnline, onHoliday,
  schedule,                 // the weekday windows, IST
  heartbeatAt, pushAckAt, hasPushToken,
}, now?) : boolean
```

Every "is this advocate online?" — the public directory, the ring/initiate
path, the admin view — continues to go through this one function. Nothing reads
the raw columns directly.

---

## Rollout notes

- **Back-compatible first.** With an empty schedule, no holiday, and heartbeat
  reachability, the new `isLive()` behaves exactly like today — so the web PWA
  keeps working before the native app or the schedule UI ship.
- **Migrations** (forward-only, idempotent): add `on_holiday`, `push_ack_at`,
  `heartbeat_at` (rename/alias of `last_seen_at`) to `lawyer_profiles`; add
  `lawyer_availability` and `lawyer_time_off`. RLS on, no client policies.
- **No client ever writes these** — availability is set through the lawyer
  endpoints, same auth/CSRF rules as the rest of the lawyer router.
- `secondsRemaining()` / `presenceCutoffIso()` stay, but the DB-side
  "online now" filter on the directory gets a little richer (schedule + holiday
  + push window), ideally as a SQL view or function so the list query and
  `isLive()` cannot drift.

## Decisions (founder, 2026-12-05)

1. **Reachability window — 30 minutes, not hours.** Backgrounded-but-reachable
   requires a push-ack within the last 30 min AND inside a schedule window AND
   the toggle on. Miss **two incoming requests in a row** → set the advocate
   offline automatically and send a push saying so.
2. **Schedule — weekday windows + holiday mode (date range) only.** No
   date-specific overrides yet.
3. **A window only PERMITS going live; it never flips the advocate live
   automatically.** At the start of a window, send a push:
   "Your hours have started — go online?".
4. **Going offline mid-call never ends or affects the active call.** Offline only
   blocks NEW requests; a call already in progress runs to its end and bills as
   normal.

Implementation (migrations + `isLive()` changes + lawyer availability endpoints)
is **phase L2**, not part of P1b.
