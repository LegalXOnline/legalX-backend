import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  canTransition, isTerminal, acceptDeadlineMs, isAcceptanceExpired, ACCEPT_WINDOW_MS,
  canClientCancel, canAdminCancel, canRequestRevision, MAX_REVISIONS, canRate,
  isAllowedDeliverable, MAX_DELIVERABLE_BYTES, billableCallSeconds, FREE_CALL_SECONDS,
} from './documentOrderFlow'

test('the happy path is allowed, step by step', () => {
  assert.ok(canTransition('new', 'accepted'))
  assert.ok(canTransition('accepted', 'in_progress'))
  assert.ok(canTransition('in_progress', 'delivered'))
  assert.ok(canTransition('delivered', 'completed'))
})

test('illegal jumps are refused', () => {
  assert.equal(canTransition('new', 'delivered'), false)
  assert.equal(canTransition('new', 'completed'), false)
  assert.equal(canTransition('completed', 'in_progress'), false)
  assert.equal(canTransition('delivered', 'refunded'), false) // must go via cancelled
})

test('a delivered order can bounce back to work (a revision) or forward', () => {
  assert.ok(canTransition('delivered', 'in_progress'))
  assert.ok(canTransition('awaiting_client', 'in_progress'))
})

test('completed and refunded are terminal; cancelled only refunds', () => {
  assert.ok(isTerminal('completed'))
  assert.ok(isTerminal('refunded'))
  assert.equal(isTerminal('cancelled'), false)
  assert.deepEqual([canTransition('cancelled', 'refunded'), canTransition('cancelled', 'new')], [true, false])
})

test('the 48h acceptance window', () => {
  const created = Date.UTC(2026, 11, 5, 10, 0, 0)
  assert.equal(acceptDeadlineMs(created), created + ACCEPT_WINDOW_MS)
  assert.equal(isAcceptanceExpired(created, created + ACCEPT_WINDOW_MS - 1), false)
  assert.equal(isAcceptanceExpired(created, created + ACCEPT_WINDOW_MS + 1), true)
})

test('the client cancels only before acceptance; admin after (never a settled order)', () => {
  assert.ok(canClientCancel('new'))
  assert.equal(canClientCancel('accepted'), false)
  assert.ok(canAdminCancel('accepted'))
  assert.ok(canAdminCancel('delivered'))
  assert.equal(canAdminCancel('completed'), false)
  assert.equal(canAdminCancel('refunded'), false)
})

test('revisions are capped at two, only from delivered', () => {
  assert.equal(MAX_REVISIONS, 2)
  assert.ok(canRequestRevision('delivered', 0))
  assert.ok(canRequestRevision('delivered', 1))
  assert.equal(canRequestRevision('delivered', 2), false)
  assert.equal(canRequestRevision('in_progress', 0), false)
})

test('rating is allowed once delivered or completed', () => {
  assert.ok(canRate('delivered'))
  assert.ok(canRate('completed'))
  assert.equal(canRate('in_progress'), false)
})

test('deliverables: PDF/JPG/PNG up to 15 MB', () => {
  assert.ok(isAllowedDeliverable('application/pdf', 1000))
  assert.ok(isAllowedDeliverable('image/png', MAX_DELIVERABLE_BYTES))
  assert.equal(isAllowedDeliverable('image/png', MAX_DELIVERABLE_BYTES + 1), false)
  assert.equal(isAllowedDeliverable('application/zip', 1000), false)
  assert.equal(isAllowedDeliverable('application/pdf', 0), false)
})

test('the first 15 minutes of a call are free', () => {
  assert.equal(FREE_CALL_SECONDS, 900)
  assert.equal(billableCallSeconds(900), 0)
  assert.equal(billableCallSeconds(600), 0)
  assert.equal(billableCallSeconds(960), 60)
})
