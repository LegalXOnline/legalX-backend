import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  canTransition, isTerminal, acceptDeadlineMs, isAcceptanceExpired, ACCEPT_WINDOW_MS,
  canClientCancel, canAdminCancel, canRate,
  isAllowedDeliverable, workStatus, MAX_DELIVERABLE_BYTES, billableCallSeconds, FREE_CALL_SECONDS,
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

test('rating is allowed once delivered or completed', () => {
  assert.ok(canRate('delivered'))
  assert.ok(canRate('completed'))
  assert.equal(canRate('in_progress'), false)
})

test('deliverables: PDF only, up to 20 MB', () => {
  assert.equal(MAX_DELIVERABLE_BYTES, 20 * 1024 * 1024)
  assert.ok(isAllowedDeliverable('application/pdf', 1000))
  assert.ok(isAllowedDeliverable('application/pdf', MAX_DELIVERABLE_BYTES))
  assert.equal(isAllowedDeliverable('application/pdf', MAX_DELIVERABLE_BYTES + 1), false)
  assert.equal(isAllowedDeliverable('image/png', 1000), false)
  assert.equal(isAllowedDeliverable('application/zip', 1000), false)
  assert.equal(isAllowedDeliverable('application/pdf', 0), false)
})

test('the lawyer sees one word for where the work stands', () => {
  const at = (status: any, revisions = 0, more = {}) => workStatus({ status, revisions, disputed: false, paidRevision: false, ...more })
  assert.deepEqual([at('accepted'), at('in_progress'), at('awaiting_client')], ['draft', 'draft', 'draft'])
  assert.deepEqual([at('in_progress', 1), at('in_progress', 2)], ['revision_1', 'revision_2'])
  assert.equal(at('in_progress', 3, { paidRevision: true }), 'revision_3_paid')
  assert.equal(at('in_progress', 3), 'revision_3', 'done free, so not called paid')
  assert.deepEqual([at('delivered', 1), at('completed', 1), at('delivered', 1, { disputed: true })], ['delivered', 'approved', 'disputed'])
  assert.deepEqual([at('new'), at('cancelled'), at('refunded')], [null, null, null])
})

test('the first 15 minutes of a call are free', () => {
  assert.equal(FREE_CALL_SECONDS, 900)
  assert.equal(billableCallSeconds(900), 0)
  assert.equal(billableCallSeconds(600), 0)
  assert.equal(billableCallSeconds(960), 60)
})
