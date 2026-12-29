import { test, describe } from 'node:test'
import assert from 'node:assert/strict'

import {
  decidePresence,
  durationSeconds,
  clientChargeRupees,
  isPaidForLawyer,
  fundingOf,
  unpaidMinutesRemaining,
  FREE_CREDIT_PAISE,
  LAWYER_UNPAID_MINUTES,
  fundedSeconds,
  balanceState,
  type BalanceState,
  type ClockRow,
  isUsableAccount,
  sweepAction,
  agoraTokenTtlSeconds,
  canContinueConsultation,
  AGORA_GRACE_SECONDS,
  AGORA_MIN_GRANT_SECONDS,
  AGORA_MAX_GRANT_SECONDS,
  MAX_HELD_MINUTES,
  AGORA_RING_ALLOWANCE_SECONDS,
  EXHAUSTION_GRACE_SECONDS,
  spendingCeilingPaise,
  consultationBudget,
  canAcceptConsultation,
} from './consultation'

const LAWYER = '11111111-1111-1111-1111-111111111111'
const CLIENT = '22222222-2222-2222-2222-222222222222'
const NOW = '2026-11-25T10:00:00.000Z'

function room(over: Partial<ClockRow> = {}): ClockRow {
  return {
    type: 'chat',
    client_id: CLIENT,
    lawyer_id: LAWYER,
    status: 'pending',
    started_at: null,
    lawyer_joined_at: null,
    client_joined_at: null,
    ...over,
  }
}

// ── Chat ─────────────────────────────────────────────────────────────────────
// A chat has no media session. Both sides having opened the room is the whole
// signal, which is the bug that left "Waiting for the client" on screen while
// messages were flowing.

describe('chat: the clock starts when both have opened the room', () => {
  test('lawyer alone does not start it', () => {
    const d = decidePresence(room(), LAWYER, NOW)
    assert.equal(d.lawyer_joined_at, NOW)
    assert.equal(d.client_joined_at, undefined)
    assert.equal(d.started_at, undefined, 'one side present must not start billing')
  })

  test('client alone does not start it', () => {
    const d = decidePresence(room(), CLIENT, NOW)
    assert.equal(d.client_joined_at, NOW)
    assert.equal(d.started_at, undefined)
  })

  test('the second arrival starts it', () => {
    const d = decidePresence(room({ lawyer_joined_at: '2026-11-25T09:59:00.000Z' }), CLIENT, NOW)
    assert.equal(d.client_joined_at, NOW)
    assert.equal(d.started_at, NOW)
    assert.equal(d.status, 'in_progress')
  })

  test('an already-running clock is never restarted', () => {
    const started = '2026-11-25T09:50:00.000Z'
    const d = decidePresence(
      room({ started_at: started, lawyer_joined_at: started, client_joined_at: started, status: 'in_progress' }),
      CLIENT, NOW,
    )
    assert.equal(d.started_at, undefined, 'restarting would reset the bill')
  })

  test('re-opening the room does not re-stamp presence', () => {
    const d = decidePresence(room({ lawyer_joined_at: '2026-11-25T09:00:00.000Z' }), LAWYER, NOW)
    assert.equal(d.lawyer_joined_at, undefined)
  })
})

// ── Voice and video ──────────────────────────────────────────────────────────
// Opening the room is not being in the call. A caller stuck on "Connecting…"
// must not be billed for the attempt.

for (const type of ['voice', 'video'] as const) {
  describe(`${type}: the clock waits for media, not for the room`, () => {
    test('both present but no media does NOT start the clock', () => {
      const d = decidePresence(
        room({ type, lawyer_joined_at: '2026-11-25T09:59:00.000Z' }),
        CLIENT, NOW,
      )
      assert.equal(d.client_joined_at, NOW, 'presence is still recorded')
      assert.equal(d.started_at, undefined, 'nobody is billed for connecting')
    })

    test('media connected starts it and settles both sides', () => {
      const d = decidePresence(room({ type }), CLIENT, NOW, { mediaConnected: true })
      assert.equal(d.lawyer_joined_at, NOW)
      assert.equal(d.client_joined_at, NOW)
      assert.equal(d.started_at, NOW)
      assert.equal(d.status, 'in_progress')
    })

    test('the lawyer reporting media cannot bill a client who never opened the room', () => {
      const d = decidePresence(room({ type }), LAWYER, NOW, { mediaConnected: true })
      assert.equal(d.lawyer_joined_at, NOW)
      assert.equal(d.client_joined_at, undefined)
      assert.equal(d.started_at, undefined)
    })

    test('the lawyer reporting media starts the clock once the client is in', () => {
      const d = decidePresence(room({ type, client_joined_at: '2026-11-25T09:59:00.000Z' }), LAWYER, NOW, { mediaConnected: true })
      assert.equal(d.started_at, NOW)
    })

    test('a second media report is a no-op', () => {
      const d = decidePresence(
        room({ type, started_at: NOW, lawyer_joined_at: NOW, client_joined_at: NOW, status: 'in_progress' }),
        LAWYER, '2026-11-25T10:00:05.000Z', { mediaConnected: true },
      )
      assert.deepEqual(d, {}, 'the webhook and the client both report; the second must change nothing')
    })
  })
}

// ── Finished consultations ───────────────────────────────────────────────────

describe('a settled consultation is immutable', () => {
  for (const status of ['completed', 'cancelled'] as const) {
    test(`${status}: nothing is written`, () => {
      assert.deepEqual(decidePresence(room({ status }), CLIENT, NOW), {})
      assert.deepEqual(decidePresence(room({ status, type: 'video' }), CLIENT, NOW, { mediaConnected: true }), {})
    })
  }
})

// ── Duration ─────────────────────────────────────────────────────────────────

describe('duration', () => {
  test('counts whole seconds', () => {
    assert.equal(durationSeconds('2026-11-25T10:00:00Z', '2026-11-25T10:01:30Z'), 90)
  })

  test('a clock that runs backwards yields zero, never a negative bill', () => {
    assert.equal(durationSeconds('2026-11-25T10:01:00Z', '2026-11-25T10:00:00Z'), 0)
  })

  test('an unparseable timestamp yields zero', () => {
    assert.equal(durationSeconds('not-a-date', NOW), 0)
  })
})

// ── What the client pays ─────────────────────────────────────────────────────

describe('client charge: by the minute, rounded up, one-minute floor', () => {
  test('a nine-second call still bills one minute', () => {
    assert.equal(clientChargeRupees(9, 40), 40)
  })

  test('exactly one minute bills one minute', () => {
    assert.equal(clientChargeRupees(60, 40), 40)
  })

  // Per second, rounded up to the rupee — NOT per whole minute. 61s at ₹40/min
  // is ₹41, not ₹80. This is what settleConsultation has always done; the test
  // records it so a future "round up to the minute" change is a deliberate
  // decision rather than an accident.
  test('billing is per second, rounded up to the rupee', () => {
    assert.equal(clientChargeRupees(61, 40), 41)
    assert.equal(clientChargeRupees(90, 40), 60)
    assert.equal(clientChargeRupees(120, 40), 80)
  })

  test('ten minutes at ₹40 is ₹400', () => {
    assert.equal(clientChargeRupees(600, 40), 400)
  })

  test('a call that never connected is free', () => {
    assert.equal(clientChargeRupees(0, 40), 0)
  })
})

// ── Told up front ────────────────────────────────────────────────────────────

describe('the advocate is told before accepting', () => {
  test('free credit reads as unpaid', () => {
    assert.equal(fundingOf('credits'), 'credits')
    assert.equal(isPaidForLawyer(fundingOf('credits')), false)
  })

  test('anything else reads as paid', () => {
    for (const s of ['captured', 'authorized', 'paid', 'test_mode', null, undefined]) {
      assert.equal(isPaidForLawyer(fundingOf(s)), true, `payment_status=${s}`)
    }
  })

  test('the unpaid countdown reaches zero and stays there', () => {
    assert.equal(unpaidMinutesRemaining(0), LAWYER_UNPAID_MINUTES)
    assert.equal(unpaidMinutesRemaining(60), LAWYER_UNPAID_MINUTES - 1)
    assert.equal(unpaidMinutesRemaining(LAWYER_UNPAID_MINUTES * 60), 0)
    assert.equal(unpaidMinutesRemaining(9999), 0)
  })
})

// ── The grant ────────────────────────────────────────────────────────────────

describe('the free grant', () => {
  test('is ₹100', () => {
    assert.equal(FREE_CREDIT_PAISE, 10_000)
    assert.equal(FREE_CREDIT_PAISE / 100, 100)
  })

  test('covers two minutes of video at ₹40 and no more than it should', () => {
    const feePerMinute = 40
    const affordable = Math.floor(FREE_CREDIT_PAISE / (feePerMinute * 100))
    assert.equal(affordable, 2)
  })
})

// ── Running out of credit ────────────────────────────────────────────────────
// The client is warned inside the final minute so they can top up and carry on
// rather than being cut off mid-sentence.

describe('balance', () => {
  const FEE = 40 // ₹40/min

  test('the ₹100 grant buys two and a half minutes at ₹40', () => {
    assert.equal(fundedSeconds(FREE_CREDIT_PAISE, FEE), 150)
  })

  test('counts down as the consultation runs', () => {
    assert.equal(balanceState(FREE_CREDIT_PAISE, FEE, 0).secondsRemaining, 150)
    assert.equal(balanceState(FREE_CREDIT_PAISE, FEE, 50).secondsRemaining, 100)
  })

  test('warns inside the final minute, and not before', () => {
    assert.equal(balanceState(FREE_CREDIT_PAISE, FEE, 89).lowBalance, false, '61s left is not a warning')
    assert.equal(balanceState(FREE_CREDIT_PAISE, FEE, 90).lowBalance, true, '60s left is')
    assert.equal(balanceState(FREE_CREDIT_PAISE, FEE, 149).lowBalance, true)
  })

  test('stops warning once it is actually gone', () => {
    const out = balanceState(FREE_CREDIT_PAISE, FEE, 150)
    assert.equal(out.secondsRemaining, 0)
    assert.equal(out.lowBalance, false, 'exhausted is a different message from running low')
    assert.equal(out.exhausted, true)
  })

  test('never goes negative when a call overruns', () => {
    assert.equal(balanceState(FREE_CREDIT_PAISE, FEE, 9999).secondsRemaining, 0)
  })

  test('no credit held is neither a warning nor exhausted', () => {
    const none = balanceState(0, FEE, 10)
    assert.equal(none.secondsRemaining, 0)
    assert.equal(none.lowBalance, false)
    assert.equal(none.exhausted, false, 'a wallet-funded call holds nothing and must not look empty')
  })

  test('a nonsense rate does not produce Infinity', () => {
    assert.equal(fundedSeconds(FREE_CREDIT_PAISE, 0), 0)
    assert.equal(fundedSeconds(FREE_CREDIT_PAISE, Number.NaN), 0)
  })
})

// ── Agora token = the real enforcement, not the chat warning ────────────────
//
// A flat one-hour token let a consultation keep running, fully functional, for
// up to an hour past what the balance paid for — Agora enforces its own
// token's expiry on its own servers, so once minted that hour cannot be taken
// back by anything our API does afterward. These tests are the budget itself:
// how long a token may run, and whether one should be handed out at all.

function balance(over: Partial<BalanceState> = {}): BalanceState {
  return { secondsRemaining: 0, lowBalance: false, exhausted: false, ...over }
}

describe('whether a token may be issued at all', () => {
  test('refused once the balance says exhausted', () => {
    assert.equal(canContinueConsultation(balance({ exhausted: true })), false)
  })

  test('allowed with time left, however little', () => {
    assert.equal(canContinueConsultation(balance({ secondsRemaining: 1 })), true)
  })

  test('allowed before the clock has even started — nothing has been spent yet', () => {
    assert.equal(canContinueConsultation(balance({ secondsRemaining: 150 })), true)
  })
})

describe('how long a minted token may run', () => {
  test('matches the real remaining time plus the grace, nothing more', () => {
    assert.equal(agoraTokenTtlSeconds(balance({ secondsRemaining: 200 })), 200 + AGORA_GRACE_SECONDS)
  })

  test('never below the floor, even with nothing left to add grace to', () => {
    // The grace alone already covers this in practice — canContinueConsultation
    // refuses before secondsRemaining ever reaches 0 — but the function stays
    // safe called on its own, for a caller that only wants to log the figure.
    assert.equal(agoraTokenTtlSeconds(balance({ secondsRemaining: 0 })), AGORA_MIN_GRANT_SECONDS)
  })

  test('never above the cap, however large the balance', () => {
    // The cap is deliberately generous — it matches the system's own 120-
    // minute absolute limit on a consultation, not a short re-validation
    // window. A client still on an app build from before per-call renewal
    // existed fetches this token once and never asks again, so a tight cap
    // here would cut a long, fully-funded call short on exactly the clients
    // least able to recover from it. The real re-validation is the app
    // renewing this token on its own short cycle once it is rebuilt to;
    // shortening the ceiling instead would only punish who has not updated.
    assert.equal(agoraTokenTtlSeconds(balance({ secondsRemaining: 100_000 })), AGORA_MAX_GRANT_SECONDS)
  })

  test('the cap covers the system-wide maximum consultation length exactly', () => {
    assert.equal(AGORA_MAX_GRANT_SECONDS, MAX_HELD_MINUTES * 60)
  })

  test('the grace is spent once by the boundary token, not renewable by polling', () => {
    // Exhaustion, not a shrinking grant, is what stops a fast poller: once
    // secondsRemaining reaches 0, canContinueConsultation refuses outright, so
    // calling this again and again at the floor cannot accumulate free time.
    const atZero = balance({ secondsRemaining: 0, exhausted: true })
    assert.equal(canContinueConsultation(atZero), false)
  })
})

// ── What a consultation may spend, and when it is over ──────────────────────

describe('the ceiling on what a consultation may cost', () => {
  test('balance-funded: what was reserved', () => {
    assert.equal(spendingCeilingPaise({ payment_status: 'credits', credits_held_paise: 30_000, fee_per_minute: 30 }), 30_000)
  })
  test('nothing but coins buys any time, an old card authorisation included', () => {
    for (const payment_status of ['unpaid', 'authorized', 'captured', 'paid', 'failed', 'refunded', null]) {
      assert.equal(consultationBudget({ payment_status, fee_per_minute: 30, credits_held_paise: 90_000 }).exhausted, true)
    }
  })
})

describe('running out, and the grace after it', () => {
  const start = '2026-12-25T10:00:00.000Z'
  const at = (s: number) => consultationBudget(
    { payment_status: 'credits', credits_held_paise: 30_000, fee_per_minute: 30, started_at: start },
    new Date(Date.parse(start) + s * 1000))
  test('ten minutes held is ten minutes', () => {
    assert.equal(at(0).heldMinutes, 10)
    assert.equal(at(599).exhausted, false)
    assert.equal(at(600).exhausted, true)
  })
  test('stays open for the grace, then not', () => {
    assert.equal(at(600).graceOver, false)
    assert.equal(at(600).graceSecondsRemaining, EXHAUSTION_GRACE_SECONDS)
    assert.equal(at(600 + EXHAUSTION_GRACE_SECONDS - 1).graceOver, false)
    assert.equal(at(600 + EXHAUSTION_GRACE_SECONDS).graceOver, true)
  })
  test('a token minted while ringing allows for the ring; one minted mid-call does not', () => {
    const waiting = at(0)
    assert.equal(agoraTokenTtlSeconds(waiting, false), 600 + AGORA_GRACE_SECONDS + AGORA_RING_ALLOWANCE_SECONDS)
    assert.equal(agoraTokenTtlSeconds(waiting, true), 600 + AGORA_GRACE_SECONDS)
  })
})

describe('accepting', () => {
  test('a waiting or running consultation can be accepted', () => {
    assert.equal(canAcceptConsultation({ status: 'pending', ended_at: null }), true)
    assert.equal(canAcceptConsultation({ status: 'in_progress', ended_at: null }), true)
  })
  test('a ring too old to have money behind it cannot be', () => {
    const now = Date.parse('2026-12-25T10:31:00Z')
    const old = { status: 'pending', ended_at: null, created_at: '2026-12-25T10:00:00Z' }
    assert.equal(canAcceptConsultation(old, now), false)
    assert.equal(canAcceptConsultation({ ...old, started_at: '2026-12-25T10:01:00Z' }, now), true)
    assert.equal(canAcceptConsultation(old, now - 5 * 60_000), true)
  })
  test('a finished one can never be reopened', () => {
    for (const status of ['completed', 'cancelled', 'payment_failed']) {
      assert.equal(canAcceptConsultation({ status, ended_at: null }), false)
    }
    assert.equal(canAcceptConsultation({ status: 'in_progress', ended_at: '2026-12-25T10:00:00Z' }), false)
  })
})

// ── Account gating [SEC-05] ──────────────────────────────────────────────────

describe('suspended accounts lose API access', () => {
  test('active and legacy-null accounts are usable', () => {
    assert.equal(isUsableAccount('active'), true)
    assert.equal(isUsableAccount(null), true, 'rows predating the column must not be locked out')
    assert.equal(isUsableAccount(undefined), true)
  })

  test('suspended, banned and pending deletion are not', () => {
    for (const s of ['suspended', 'banned', 'pending_deletion']) {
      assert.equal(isUsableAccount(s), false, s)
    }
  })
})

// ── Sweeping ─────────────────────────────────────────────────────────────────

describe('consultations nobody closed', () => {
  const NOW_MS = Date.parse('2026-11-26T12:00:00Z')
  const ago = (ms: number) => new Date(NOW_MS - ms).toISOString()
  const mins = (n: number) => n * 60_000
  const hours = (n: number) => n * 3_600_000

  test('a fresh ring is left alone', () => {
    assert.equal(sweepAction({ status: 'pending', started_at: null, created_at: ago(mins(5)) }, NOW_MS), null)
  })

  test('a ring nobody answered is cancelled, not billed', () => {
    assert.equal(sweepAction({ status: 'pending', started_at: null, created_at: ago(mins(31)) }, NOW_MS), 'cancel')
    // The ones found in production: 70+ days old.
    assert.equal(sweepAction({ status: 'pending', started_at: null, created_at: ago(hours(2057)) }, NOW_MS), 'cancel')
  })

  test('a call in progress is left alone while it could still be real', () => {
    assert.equal(sweepAction({ status: 'in_progress', started_at: ago(mins(45)), created_at: ago(mins(50)) }, NOW_MS), null)
  })

  test('a call still running after hours is settled, not cancelled', () => {
    // Settled, because two people were in a room: the time used is billable.
    assert.equal(sweepAction({ status: 'in_progress', started_at: ago(hours(5)), created_at: ago(hours(5)) }, NOW_MS), 'settle')
  })

  test('age is measured from the start, not from creation', () => {
    // Created long ago but only started recently — still a live call.
    assert.equal(sweepAction({ status: 'in_progress', started_at: ago(mins(2)), created_at: ago(hours(9)) }, NOW_MS), null)
  })

  test('a finished consultation is never swept', () => {
    for (const status of ['completed', 'cancelled']) {
      assert.equal(sweepAction({ status, started_at: ago(hours(99)), created_at: ago(hours(99)) }, NOW_MS), null, status)
    }
  })

  test('an unparseable timestamp is left alone rather than guessed at', () => {
    assert.equal(sweepAction({ status: 'pending', started_at: null, created_at: 'nonsense' }, NOW_MS), null)
    assert.equal(sweepAction({ status: 'in_progress', started_at: 'nonsense', created_at: ago(hours(9)) }, NOW_MS), null)
  })
})
