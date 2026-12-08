import { test } from 'node:test'
import assert from 'node:assert/strict'
import { maskContent, MASK } from './masking'

test('a plain 10-digit number is masked', () => {
  const r = maskContent('call me on 9876543210 please')
  assert.ok(r.masked.includes(MASK))
  assert.ok(!/\d{10}/.test(r.masked))
  assert.ok(r.categories.includes('phone'))
  assert.equal(r.hadContactInfo, true)
})

test('+91 and spaced/dashed phone forms are masked', () => {
  const spaced = maskContent('+91 98765 43210')
  assert.ok(spaced.categories.includes('phone'))
  assert.ok(spaced.masked.includes(MASK))
  assert.ok(maskContent('ring 98765-43210').categories.includes('phone'))
  assert.ok(maskContent('+919876543210').categories.includes('phone'))
})

test('emails are masked, including at/dot obfuscation', () => {
  assert.ok(maskContent('mail me ravi@gmail.com').categories.includes('email'))
  assert.ok(maskContent('ravi at gmail dot com').categories.includes('email'))
  assert.ok(maskContent('ravi (at) gmail (dot) com').categories.includes('email'))
})

test('UPI IDs are masked and not confused with emails', () => {
  const upi = maskContent('pay me at ravi@okhdfc')
  assert.ok(upi.categories.includes('upi'))
  assert.ok(upi.masked.includes(MASK))
  // An email keeps being an email, not a UPI.
  assert.deepEqual(maskContent('ravi@gmail.com').categories, ['email'])
})

test('WhatsApp / Telegram / Instagram links and handles are masked', () => {
  assert.ok(maskContent('here https://wa.me/919876543210').categories.includes('social'))
  assert.ok(maskContent('t.me/ravilaw').categories.includes('social'))
  assert.ok(maskContent('instagram.com/ravi.law').categories.includes('social'))
  assert.ok(maskContent('find me on insta @ravi_law').categories.includes('social'))
})

test('a phone number spelled out in English words is masked', () => {
  const r = maskContent('my number is nine eight seven six five four three two one zero')
  assert.ok(r.masked.includes(MASK))
  assert.ok(r.categories.includes('phone_words'))
})

test('a phone number spelled out in Hindi/Hinglish is masked', () => {
  const r = maskContent('number likho nau aath saat chhe paanch char teen do ek shoonya')
  assert.ok(r.categories.includes('phone_words'))
})

test('double/triple shorthands still count as a spelled number', () => {
  assert.ok(maskContent('nine eight double seven six five four three').categories.includes('phone_words'))
})

test('an ordinary message is left untouched', () => {
  const r = maskContent("Let's meet at 3pm — I have two or three questions about the GST form.")
  assert.equal(r.masked, "Let's meet at 3pm — I have two or three questions about the GST form.")
  assert.equal(r.hadContactInfo, false)
  assert.equal(r.count, 0)
})

test('several attempts in one message are all caught and counted', () => {
  const r = maskContent('ravi@gmail.com or call 9876543210 or insta @ravi')
  assert.ok(r.count >= 3)
  assert.ok(r.categories.includes('email'))
  assert.ok(r.categories.includes('phone'))
  assert.ok(r.categories.includes('social'))
})
