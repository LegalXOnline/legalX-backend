import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { addonCapPaise, addonSlots, declineStats, revisionCapPaise } from './addonRules'

const a = (slot: number | null, status: string, kind = 'addon') => ({ id: `${slot}-${status}`, kind, slot, status })
const states = (...addons: ReturnType<typeof a>[]) => addonSlots(50_000, addons).map(s => s.state)

describe('two paid add-ons, each with its own cap', () => {
  test('75% of the price, then 50%, rounded down; nothing after that', () => {
    assert.deepEqual([1, 2, 3].map(n => addonCapPaise(n, 50_000)), [37_500, 25_000, 0])
    assert.deepEqual([1, 2].map(n => addonCapPaise(n, 99_99)), [7_499, 4_999])
    assert.equal(revisionCapPaise(50_000), 50_000)
  })
  test('the second waits for the first', () => {
    assert.deepEqual(states(), ['open', 'locked'])
    for (const s of ['quoted', 'paid', 'declined']) assert.deepEqual(states(a(1, s)), ['used', 'open'], s)
    assert.deepEqual(states(a(1, 'declined'), a(2, 'paid')), ['used', 'used'])
  })
  test('withdrawn gives the slot back; a further revision never takes one', () => {
    assert.deepEqual(states(a(1, 'cancelled')), ['open', 'locked'])
    assert.deepEqual(states(a(1, 'cancelled'), a(2, 'paid')), ['open', 'used'])
    assert.deepEqual(states(a(null, 'paid', 'revision')), ['open', 'locked'])
  })
  test('an older order with two unnumbered requests has none left', () => {
    assert.deepEqual(states(a(null, 'paid'), a(null, 'quoted')), ['used', 'used'])
  })
})

test('flagged above 40%, or above five declines', () => {
  assert.deepEqual(declineStats(0, 0), { rate: 0, flagged: false })
  assert.equal(declineStats(5, 2).flagged, false)
  assert.equal(declineStats(7, 3).flagged, true)
  assert.equal(declineStats(100, 5).flagged, false)
  assert.equal(declineStats(100, 6).flagged, true)
})
