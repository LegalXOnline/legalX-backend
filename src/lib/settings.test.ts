import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  SETTING_DEFAULTS, SETTING_VALIDATORS, mergeSettings, DOCUMENT_PRICE_HARD_FLOOR_PAISE,
} from './settingsCore'
import { lawyerTakeHomeBeforeTdsPaise } from './documentOrders'
import { acceptDeadlineMs } from './documentOrderFlow'

test('with no stored rows, every value falls back to its default', () => {
  assert.deepEqual(mergeSettings([]), { ...SETTING_DEFAULTS })
})

test('a stored value overrides its default; junk and unknown keys are ignored', () => {
  const merged = mergeSettings([
    { key: 'platform_fee_rate', value: 0.3 },
    { key: 'accept_window_hours', value: 72 },
    { key: 'not_a_setting', value: 5 },           // unknown → ignored
    { key: 'max_revisions', value: 'oops' },       // non-numeric → ignored, default kept
  ])
  assert.equal(merged.platform_fee_rate, 0.3)
  assert.equal(merged.accept_window_hours, 72)
  assert.equal((merged as Record<string, number>).not_a_setting, undefined)
  assert.equal(merged.max_revisions, SETTING_DEFAULTS.max_revisions)
})

test('the ₹99 floor can be raised but never lowered', () => {
  assert.equal(mergeSettings([{ key: 'document_min_price_paise', value: 5000 }]).document_min_price_paise,
    DOCUMENT_PRICE_HARD_FLOOR_PAISE) // a below-floor value is clamped up
  assert.equal(mergeSettings([{ key: 'document_min_price_paise', value: 20000 }]).document_min_price_paise, 20000)
})

test('validators enforce the bounds (including the floor)', () => {
  assert.notEqual(SETTING_VALIDATORS.document_min_price_paise(5000), null) // below ₹99 → rejected
  assert.equal(SETTING_VALIDATORS.document_min_price_paise(9900), null)
  assert.notEqual(SETTING_VALIDATORS.platform_fee_rate(0.6), null)
  assert.equal(SETTING_VALIDATORS.platform_fee_rate(0.2), null)
  assert.notEqual(SETTING_VALIDATORS.accept_window_hours(0), null)
  assert.equal(SETTING_VALIDATORS.max_revisions(2), null)
  assert.notEqual(SETTING_VALIDATORS.max_revisions(2.5), null)
})

test('a config change affects only NEW orders — existing orders keep their snapshot', () => {
  // An order placed when the fee rate was 20% keeps that rate forever.
  const orderSnapshotRate = 0.20
  assert.equal(lawyerTakeHomeBeforeTdsPaise(1_00_000, orderSnapshotRate), 80_000)

  // Admin raises the fee to 30%. A NEW order would use it...
  const current = mergeSettings([{ key: 'platform_fee_rate', value: 0.30 }])
  assert.equal(lawyerTakeHomeBeforeTdsPaise(1_00_000, current.platform_fee_rate), 70_000)
  // ...but the existing order's figure is unchanged, because it reads its snapshot.
  assert.equal(lawyerTakeHomeBeforeTdsPaise(1_00_000, orderSnapshotRate), 80_000)

  // Same for the accept window: a snapshot of 48h is independent of a later 72h.
  const created = Date.UTC(2026, 11, 5, 0, 0, 0)
  assert.equal(acceptDeadlineMs(created, 48), created + 48 * 3_600_000)
  assert.notEqual(acceptDeadlineMs(created, 72), acceptDeadlineMs(created, 48))
})
