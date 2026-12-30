/** The P2 batch's leftover security fixes, over HTTP against a real database. */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { dockerUp, opts, startApi, type Api } from '../testSupport/realApi'

let api: Api, admin: string
before(async () => { if (dockerUp) { api = await startApi('p2sec'); admin = await api.account('admin') } }, { timeout: 300_000 })
after(async () => { await api?.stop() }, { timeout: 60_000 })

const HTML = '<img src=x onerror=alert(1)>'
const profile = async (id: string) => JSON.parse((await api.sql(`SELECT row_to_json(p) FROM lawyer_profiles p WHERE account_id='${id}';`))[0])
/** Emails go out after the response, so they are waited for. */
async function mail(match: (e: Api['emails'][number]) => boolean) {
  for (let i = 0; i < 40; i++) {
    const found = api.emails.find(match)
    if (found) return found
    await api.pause(50)
  }
  throw new Error(`no such email; subjects were: ${api.emails.map(e => e.subject).join(' | ')}`)
}

// ── BUG-015: a long note on a card order ─────────────────────────────────────

const cardOrder = async (client: string, lawyer: string, customerNotes?: string) => {
  const opened = await api.call(client, 'POST', '/api/orders', { serviceSlug: 'rent-agreement-drafting', lawyerId: lawyer, payMethod: 'razorpay', customerNotes, open_offer_consent: true })
  return { opened, gatewayId: opened.body?.razorpay?.orderId as string }
}

test('BUG-015: a 1500-character note survives a card order, and Razorpay only gets the order id', opts, async () => {
  const client = await api.account('client'); const lawyer = await api.account('lawyer'); await api.offering(lawyer, 1000)
  const note = 'n'.repeat(1500)
  const { opened, gatewayId } = await cardOrder(client, lawyer, note)
  assert.equal(opened.status, 201)
  const { notes } = api.gateway.orders.get(gatewayId)!
  assert.deepEqual(Object.keys(notes).sort(), ['orderId', 'purpose'])

  const verified = await api.call(client, 'POST', '/api/orders/razorpay/verify', api.pay(gatewayId))
  assert.equal(verified.status, 200)
  const saved = await api.row('service_orders', notes.orderId)
  assert.equal(saved.customer_notes, note)
  assert.equal(saved.account_id, client); assert.equal(saved.assigned_lawyer_id, lawyer)
  assert.equal(saved.price_snapshot_paise, 100_000); assert.equal(saved.open_offer_consent, true)
  // The webhook for the same payment changes nothing.
  assert.equal((await api.captured(gatewayId)).body.documentOrder, notes.orderId)
  assert.equal(await api.number(`SELECT count(*) FROM service_orders WHERE account_id='${client}';`), 1)
})

test('BUG-015: an unpaid card checkout is not an order anyone can see', opts, async () => {
  const client = await api.account('client'); const lawyer = await api.account('lawyer'); await api.offering(lawyer, 1000)
  assert.equal((await cardOrder(client, lawyer, 'hello')).opened.status, 201)
  assert.equal(await api.number(`SELECT count(*) FROM service_orders WHERE account_id='${client}';`), 0)
})

test('BUG-015: the browser and the webhook arriving together make one order', opts, async () => {
  const client = await api.account('client'); const lawyer = await api.account('lawyer'); await api.offering(lawyer, 1000)
  const { gatewayId } = await cardOrder(client, lawyer); const paid = api.pay(gatewayId)
  const all = await Promise.all([1, 2, 3].flatMap(() => [api.call(client, 'POST', '/api/orders/razorpay/verify', paid), api.captured(gatewayId)]))
  assert.deepEqual(all.map(r => r.status), all.map(() => 200))
  assert.equal(await api.number(`SELECT count(*) FROM service_orders WHERE account_id='${client}';`), 1)
})

test('BUG-015: somebody else cannot settle the checkout', opts, async () => {
  const client = await api.account('client'); const lawyer = await api.account('lawyer'); await api.offering(lawyer, 1000)
  const { gatewayId } = await cardOrder(client, lawyer)
  const r = await api.call(await api.account('client'), 'POST', '/api/orders/razorpay/verify', api.pay(gatewayId))
  assert.equal(r.status, 404)
})

test('BUG-015: a payment opened before the deploy, with everything in its notes, still becomes an order', opts, async () => {
  const client = await api.account('client'); const lawyer = await api.account('lawyer')
  api.gateway.orders.set('order_old', { id: 'order_old', amount: 50_000, currency: 'INR', status: 'created', notes: {
    purpose: 'document_order', accountId: client, lawyerId: lawyer, serviceSlug: 'rent-agreement-drafting', pricePaise: '50000', customerNotes: 'old', openOfferConsent: 'false' } })
  assert.equal((await api.call(client, 'POST', '/api/orders/razorpay/verify', api.pay('order_old'))).status, 200)
  assert.equal(await api.number(`SELECT count(*) FROM service_orders WHERE account_id='${client}' AND customer_notes='old' AND price_snapshot_paise=50000;`), 1)
})

// ── BUG-018: what a stranger types, in our emails ────────────────────────────

test('BUG-018: a contact form cannot put HTML in the email', opts, async () => {
  const r = await api.call(null, 'POST', '/api/contact', { name: HTML, email: 'a@example.com', subject: `Hi ${HTML}`, message: `Hello there ${HTML}` })
  assert.equal(r.status, 200)
  const [toAdmin, toSender] = [await mail(e => e.html.includes('Hello there')), await mail(e => e.to === 'a@example.com')]
  for (const e of [toAdmin, toSender]) {
    assert.doesNotMatch(e.html, /<img src=x/)
    assert.match(e.html, /&lt;img src=x onerror=alert\(1\)&gt;/)
  }
})

test('BUG-018: a lead names its service from our list, not from what was sent', opts, async () => {
  const send = (serviceSlug: string, email: string) => api.call(null, 'POST', '/api/leads',
    { name: 'Asha', phone: '9876543210', email, serviceSlug, serviceTitle: 'Your account is locked, visit evil.example' })
  assert.equal((await send('rent-agreement-drafting', 'known@example.com')).status, 201)
  assert.equal((await send('no-such-service', 'unknown@example.com')).status, 201)
  for (const to of ['known@example.com', 'unknown@example.com']) {
    const e = await mail(x => x.to === to)
    assert.doesNotMatch(e.subject + e.html, /evil\.example/)
  }
  assert.match((await mail(x => x.to === 'known@example.com')).html, /Rent \/ Lease Agreement Drafting/)
  assert.equal(await api.number(`SELECT count(*) FROM leads WHERE service_title LIKE '%evil%';`), 0)
  assert.equal(await api.number(`SELECT count(*) FROM notifications WHERE message LIKE '%evil%';`), 0)
})

// ── BUG-020: whose file is it ────────────────────────────────────────────────

const onboarding = (extra: object) => ({
  firstName: 'Asha', lastName: 'Rao', barCouncilState: 'Delhi', barCouncilNumber: `D/${randomUUID().slice(0, 8)}/2015`, enrolmentYear: 2015, ...extra,
})

test("BUG-020: a profile photo can only be the lawyer's own uploaded photo", opts, async () => {
  const lawyer = await api.account('lawyer'); const other = await api.account('lawyer')
  const set = (profilePhotoUrl: unknown) => api.call(lawyer, 'PATCH', '/api/lawyers/settings', { profilePhotoUrl })
  const own = `${lawyer}/profile_photo-1700000000000.jpg`
  assert.equal((await set(own)).status, 200)
  assert.equal((await profile(lawyer)).profile_photo_url, own)
  for (const bad of [
    `${other}/profile_photo-1700000000000.jpg`, `${lawyer}/govt_id-1700000000000.jpg`, `${lawyer}/../${other}/profile_photo-1.jpg`,
    `${lawyer}/profile_photo-1/../../${other}/govt_id-1.jpg`, 'chat/x/1.jpg', 'https://evil.example/profile_photo-1.jpg',
  ]) assert.equal((await set(bad)).status, 400, bad)
  assert.equal((await profile(lawyer)).profile_photo_url, own)
  assert.equal((await set(null)).status, 200)
})

test('BUG-020: saving the form with a photo from before the rule still works', opts, async () => {
  const lawyer = await api.account('lawyer')
  await api.sql(`UPDATE lawyer_profiles SET profile_photo_url='https://old.example/me.png' WHERE account_id='${lawyer}';`)
  const r = await api.call(lawyer, 'PATCH', '/api/lawyers/settings', { profilePhotoUrl: 'https://old.example/me.png', bio: 'new bio' })
  assert.equal(r.status, 200); assert.equal((await profile(lawyer)).bio, 'new bio')
})

test("BUG-020: onboarding takes the lawyer's own documents, each in its own place", opts, async () => {
  const lawyer = await api.account('lawyer'); const other = await api.account('lawyer')
  const post = (extra: object) => api.call(lawyer, 'POST', '/api/lawyers/onboarding', onboarding(extra))
  assert.equal((await post({ govtIdPath: `${other}/govt_id-1700000000000.pdf` })).status, 400)
  assert.equal((await post({ enrolmentCertPath: `${lawyer}/govt_id-1700000000000.pdf` })).status, 400)
  assert.equal((await post({ barIdFrontPath: 'chat/abc/1.pdf' })).status, 400)
  assert.equal((await profile(lawyer)).onboarding_complete, false)
  const ok = await post({
    profilePhotoPath: `${lawyer}/profile_photo-1700000000000.png`, enrolmentCertPath: `${lawyer}/enrolment_cert-1700000000000.pdf`,
    barIdFrontPath: `${lawyer}/bar_id_front-1700000000000.jpg`, barIdBackPath: `${lawyer}/bar_id_back-1700000000000.jpg`, govtIdPath: `${lawyer}/govt_id-1700000000000.pdf`,
  })
  assert.equal(ok.status, 200)
  assert.equal((await profile(lawyer)).govt_id_url, `${lawyer}/govt_id-1700000000000.pdf`)
})

test('BUG-020: what the uploader returns is accepted as it is', opts, async () => {
  const lawyer = await api.account('lawyer'); const form = new FormData()
  form.append('file', new Blob([Buffer.from('x')], { type: 'image/png' }), 'me.png')
  const up = await api.call(lawyer, 'POST', '/api/upload/lawyer-doc?docType=profile_photo', form)
  assert.equal(up.status, 200)
  assert.equal((await api.call(lawyer, 'PATCH', '/api/lawyers/settings', { profilePhotoUrl: up.body.path })).status, 200)
})

test('BUG-020: the public photo link never opens anything but a photo', opts, async () => {
  const lawyer = await api.account('lawyer'); const other = await api.account('lawyer')
  const photo = async (path: string) => {
    await api.sql(`UPDATE lawyer_profiles SET profile_photo_url='${path}' WHERE account_id='${lawyer}';`)
    return (await api.call(null, 'GET', `/api/lawyers/${lawyer}/photo`)).status
  }
  assert.equal(await photo(`${lawyer}/profile_photo-1700000000000.jpg`), 302)
  assert.equal(await photo(`${other}/govt_id-1700000000000.jpg`), 404)
  assert.equal(await photo(`${lawyer}/govt_id-1700000000000.jpg`), 404)
})

// ── BUG-021: who can see a lawyer who is not verified ────────────────────────

test('BUG-021: a lawyer who is not verified is a 404 to everyone but themselves and an admin', opts, async () => {
  const lawyer = await api.account('lawyer'); const client = await api.account('client')
  const see = async (as: string | null) => (await api.call(as, 'GET', `/api/lawyers/${lawyer}`)).status
  assert.equal(await see(null), 200)
  for (const status of ['suspended', 'pending_verification', 'rejected']) {
    await api.sql(`UPDATE lawyer_profiles SET verification_status='${status}' WHERE account_id='${lawyer}';`)
    assert.equal(await see(null), 404, status); assert.equal(await see(client), 404, status)
    assert.equal(await see(lawyer), 200, status); assert.equal(await see(admin), 200, status)
  }
})

// ── BUG-023: a file we will not take ─────────────────────────────────────────

const file = (bytes: number, type: string) => {
  const form = new FormData(); form.append('file', new Blob([Buffer.alloc(bytes)], { type }), 'f'); return form
}

test('BUG-023: a file too big or of the wrong kind gets a plain answer, on every upload', opts, async () => {
  const lawyer = await api.account('lawyer')
  for (const [path, allowed] of [
    ['/api/upload/lawyer-doc?docType=govt_id', /JPG, PNG and PDF/], [`/api/upload/chat-attachment?consultationId=${randomUUID()}`, /JPG, PNG and PDF/],
    ['/api/upload/client-doc?docType=lease', /JPG, PNG and PDF/], ['/api/profile/photo', /JPG, PNG or WebP/],
  ] as const) {
    const big = await api.call(lawyer, 'POST', path, file(6 * 1024 * 1024, 'image/png'))
    assert.equal(big.status, 413, path); assert.match(big.body.error, /^File too large/); assert.equal(big.body.code, 'FILE_TOO_LARGE')
    const odd = await api.call(lawyer, 'POST', path, file(10, 'application/zip'))
    assert.equal(odd.status, 400, path); assert.match(odd.body.error, allowed)
  }
})

// ── BUG-041: does this email have an account ─────────────────────────────────

test('BUG-041: signing up with an email that has an account looks exactly like one that does not', opts, async () => {
  const owner = await api.account('client')
  await api.sql(`UPDATE accounts SET email='owner@example.com' WHERE id='${owner}';`)
  const body = (email: string) => ({ email, password: 'Password1', firstName: 'Zed', lastName: 'X', role: 'client' })
  const taken = await api.call(null, 'POST', '/api/auth/signup/request-otp', body('owner@example.com'))
  const free = await api.call(null, 'POST', '/api/auth/signup/request-otp', body('new@example.com'))
  assert.equal(taken.status, 200); assert.deepEqual(taken, free)

  // The owner hears about it, and is not sent a code.
  const told = await mail(e => e.to === 'owner@example.com'); const code = await mail(e => e.to === 'new@example.com')
  assert.match(code.html, /\d{6}/); assert.match(told.html, /already/i)
  const stored = (await api.sql(`SELECT otp FROM pending_signups WHERE email='owner@example.com';`))[0]
  assert.ok(stored); assert.doesNotMatch(told.html, new RegExp(stored)); assert.doesNotMatch(told.html, /Zed/)

  // Nor does guessing a code tell them apart.
  const guess = (email: string) => api.call(null, 'POST', '/api/auth/signup/verify-otp', { ...body(email), otp: '000000' })
  assert.deepEqual(await guess('owner@example.com'), await guess('new@example.com'))
})
