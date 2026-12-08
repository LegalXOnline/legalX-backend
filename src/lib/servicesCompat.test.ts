import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DOCUMENTS, servicePriceInPaise } from './documents'
import {
  serviceListItem, serviceDetail, legacyPriceFields, legacyHowItWorks, UNKNOWN_AGGREGATE,
  type LawyerAggregate,
} from './servicesCompat'

// The fields the installed Android app's `ServiceCard` type requires
// (android-ios/src/services/services.service.ts). If any goes missing or changes
// type, a released app breaks — so this list is the contract.
const CARD_FIELDS = [
  'id', 'slug', 'title', 'tag', 'tagline', 'description', 'shortDesc',
  'priceLine', 'priceNumeric', 'duration', 'estimatedTime', 'legalAct',
] as const

// Additional fields its `ServiceDetail` type requires.
const DETAIL_FIELDS = [
  'breadcrumb', 'definition', 'definitionQuote', 'definitionSource', 'keyPoints',
  'benefits', 'features', 'faqs', 'requiredDocs', 'howItWorks', 'pricing',
] as const

const NONE: LawyerAggregate = { count: 0, minPaise: null }
const SOME: LawyerAggregate = { count: 3, minPaise: 9_900 }

test('every catalogue card carries every field the app reads, for every service', () => {
  for (const d of DOCUMENTS) {
    for (const agg of [NONE, SOME, UNKNOWN_AGGREGATE]) {
      const card = serviceListItem(d, agg) as Record<string, unknown>
      for (const f of CARD_FIELDS) {
        assert.notEqual(card[f], undefined, `${d.slug}: missing ${f}`)
        assert.notEqual(card[f], null, `${d.slug}: ${f} is null`)
      }
    }
  }
})

test('priceLine is a non-empty string and priceNumeric a finite positive number (the app sorts by it)', () => {
  for (const d of DOCUMENTS) {
    const { priceLine, priceNumeric } = legacyPriceFields(d)
    assert.equal(typeof priceLine, 'string')
    assert.ok(priceLine.length > 0, `${d.slug}: empty priceLine`)
    assert.equal(typeof priceNumeric, 'number')
    assert.ok(Number.isFinite(priceNumeric) && priceNumeric > 0, `${d.slug}: bad priceNumeric ${priceNumeric}`)
  }
})

test('the price the app shows is exactly what the legacy payment flow charges', () => {
  // /api/payment/create-order charges servicePriceInPaise(slug); the app builds
  // its billing order from priceNumeric. They must agree to the rupee, or the
  // app would display one price and charge another.
  for (const d of DOCUMENTS) {
    const charged = servicePriceInPaise(d.slug)
    assert.notEqual(charged, null)
    assert.equal(legacyPriceFields(d).priceNumeric * 100, charged, `${d.slug}: shown ≠ charged`)
  }
})

test('the legacy price does NOT move with lawyer pricing', () => {
  // A cheap lawyer must not change what the legacy flow shows or charges.
  const d = DOCUMENTS[0]
  const cheap = serviceListItem(d, { count: 1, minPaise: 9_900 })
  const none = serviceListItem(d, NONE)
  assert.equal(cheap.priceNumeric, none.priceNumeric)
  assert.equal(cheap.priceLine, none.priceLine)
})

test('lawyer-priced fields are additive and reflect the aggregate', () => {
  const d = DOCUMENTS[0]
  const some = serviceListItem(d, SOME)
  assert.equal(some.lawyerCount, 3)
  assert.equal(some.available, true)
  assert.equal(some.fromPricePaise, 9_900)
  assert.equal(some.fromPriceRupees, 99)

  const none = serviceListItem(d, NONE)
  assert.equal(none.lawyerCount, 0)
  assert.equal(none.available, false)
  assert.equal(none.fromPriceRupees, null)
})

test('if the lawyer lookup fails the card still renders, and "unknown" is not "none"', () => {
  const d = DOCUMENTS[0]
  const degraded = serviceListItem(d, UNKNOWN_AGGREGATE)
  assert.equal(degraded.available, null)      // unknown — NOT false
  assert.equal(degraded.lawyerCount, null)
  assert.equal(degraded.priceNumeric, legacyPriceFields(d).priceNumeric) // app unaffected
})

test('the detail carries every field the app reads, and the app-facing how-it-works', () => {
  for (const d of DOCUMENTS) {
    const detail = serviceDetail(d, SOME) as Record<string, unknown>
    for (const f of [...CARD_FIELDS, ...DETAIL_FIELDS]) {
      assert.notEqual(detail[f], undefined, `${d.slug}: detail missing ${f}`)
    }
    const steps = detail.howItWorks as { n: string; title: string; description: string }[]
    assert.equal(steps.length, 4)
    assert.deepEqual(steps.map(s => s.title), ['Requirements', 'Your Details', 'Review', 'Payment'])
    // The app's flow has no lawyer-choice step, so its steps must not describe one.
    assert.ok(!steps.some(s => /choose a lawyer/i.test(s.title)))
    // The lawyer-priced steps are offered separately for clients that have that flow.
    assert.equal((detail.howItWorksLawyerPriced as unknown[]).length, 4)
  }
})

test('the payment step still names the price, as before', () => {
  const steps = legacyHowItWorks('₹499 + Govt. fee')
  assert.match(steps[3].description, /₹499 \+ Govt\. fee/)
})
