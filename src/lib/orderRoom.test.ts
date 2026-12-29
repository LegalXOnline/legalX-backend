import { test } from 'node:test'
import assert from 'node:assert/strict'
import { freeCallSeconds, sniffFile } from './orderRoom'
import { maskContent, maskFileName } from './masking'

test('the free minutes are the ones the order was placed with', () => {
  assert.equal(freeCallSeconds({ free_call_minutes_snapshot: 10 }, 15), 600)
  assert.equal(freeCallSeconds({ free_call_minutes_snapshot: 0 }, 15), 0)
  assert.equal(freeCallSeconds({ free_call_minutes_snapshot: null }, 15), 900)
})

test('a file is what its first bytes say', () => {
  assert.equal(sniffFile(Buffer.from('%PDF-1.7'))?.mime, 'application/pdf')
  assert.equal(sniffFile(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0]))?.mime, 'image/jpeg')
  assert.equal(sniffFile(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))?.mime, 'image/png')
  for (const bad of ['', '%PD', '<html>', 'MZ', 'PK\u0003\u0004']) assert.equal(sniffFile(Buffer.from(bad)), null)
})

test('numbers written to get past the filter are still hidden', () => {
  for (const s of ['9876543210', '+91 98765 43210', '98765-43210', '९८७६५४३२१०', '৯৮৭৬৫৪৩২১০', '９８７６５４３２１０', '98765\u200b43210',
    '09876543210', '098765 43210', '98765 - 43210', '98765, 43210', '98765/43210', '987 / 654 / 3210', '+91 - 98765 - 43210']) {
    const m = maskContent(`call ${s} now`)
    assert.equal(m.hadContactInfo, true, s); assert.ok(!m.masked.includes(s), s)
  }
})

test('ordinary figures are left alone', () => {
  for (const s of ['rent is 75000 - 90000 a month', 'pay ₹1,25,000 by 12/01/2027', 'section 138, 15 days', 'pin 700001',
    'between 75,000 - 90,000', 'due 8/12/2026, 15000 left', 'flats 601, 602 and 603']) {
    assert.equal(maskContent(s).masked, s)
  }
})

test('a file name carrying a number becomes a plain one', () => {
  assert.equal(maskFileName('deed.pdf', 'file.pdf'), 'deed.pdf')
  assert.equal(maskFileName('me_9876543210.pdf', 'file.pdf'), 'file.pdf')
})
