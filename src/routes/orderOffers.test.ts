/** Declining, the accept window, and open offers, over HTTP against a real
 *  database. The rule under test throughout: the client is out exactly the price
 *  of the lawyer who does the work, or nothing at all. */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { dockerUp, opts, startApi, type Api } from '../testSupport/realApi'
import { PRESENCE_WINDOW_MS } from '../lib/presence'

let api: Api
before(async () => { if (dockerUp) api = await startApi('offers') }, { timeout: 300_000 })
after(async () => { await api?.stop() }, { timeout: 60_000 })

const pdf = () => { const f = new FormData(); f.append('file', new Blob([new Uint8Array(Buffer.from('%PDF-1.4 x'))], { type: 'application/pdf' }), 'deed.pdf'); return f }
type Order = Partial<Parameters<Api['order']>[0]>
/** A paid ₹1000 order, not yet accepted. The wallet starts empty: whatever is in it came back. */
async function setup(o: Order = {}) {
  const client = await api.account('client', { wallet: 0 }); const lawyer = await api.account('lawyer')
  if (o.gateway) api.gateway.orders.set(o.gateway, { id: o.gateway, amount: 100_000, currency: 'INR', status: 'paid', notes: {} })
  const id = await api.order({ client, lawyer, status: 'new', consent: true, ...o })
  const at = `/api/orders/${id}`
  return {
    client, lawyer, id, at, state: () => api.row('service_orders', id),
    decline: (who = lawyer, reason: unknown = 'I am away this week') => api.call(who, 'POST', `${at}/decline`, { reason }),
    take: (who: string) => api.call(who, 'POST', `${at}/accept-offer`),
    lapse: () => api.sql(`UPDATE service_orders SET accept_deadline = now() - interval '1 second', open_offer_expires_at = open_offer_expires_at - interval '25 hours' WHERE id='${id}';`),
  }
}
const rival = async (price: number) => { const id = await api.account('lawyer', { online: true }); await api.offering(id, price); return id }
/** On offer, with one lawyer able to take it at `price`. */
async function offered(price = 700, o: Order = {}) {
  const s = await setup(o); const other = await rival(price)
  const r = await s.decline(); assert.deepEqual([r.status, r.body.outcome], [200, 'offered'], JSON.stringify(r.body))
  return { ...s, other }
}
const offers = async (who: string): Promise<any[]> => (await api.call(who, 'GET', '/api/orders/open-offers')).body.offers
const sweep = () => api.job('auto-cancel-orders')

// ── A. Lawyer app gaps ───────────────────────────────────────────────────────

test('decline: needs a reason, tells the client, refunds in full, once', opts, async () => {
  const s = await setup({ consent: false })
  assert.equal((await s.decline(s.lawyer, null)).status, 400)
  assert.equal((await s.decline(s.lawyer, '  ')).status, 400)
  assert.equal((await s.decline(await api.account('lawyer'))).status, 403)
  assert.equal((await s.decline(s.client)).status, 403)
  const taps = await Promise.all([1, 2, 3].map(() => s.decline(s.lawyer, 'Call me on 9876543210')))
  assert.ok(taps.every(r => r.status === 200 && r.body.outcome === 'cancelled'), JSON.stringify(taps))
  assert.equal((await s.decline()).status, 200)
  const o = await s.state()
  assert.deepEqual([o.doc_status, o.refund_amount_paise], ['cancelled', 100_000])
  assert.doesNotMatch(o.decline_reason, /9876543210/)
  assert.equal(await api.balance(s.client), 1000)
  const told = await api.notices(s.client, 'order_declined')
  assert.equal(told.length, 1); assert.match(told[0].message, /Reason:/); assert.doesNotMatch(told[0].message, /9876543210/)
})

test('decline: not once accepted, and not an order nobody paid for', opts, async () => {
  const s = await setup({ status: 'accepted' })
  assert.equal((await s.decline()).body.code, 'ORDER_NOT_ACTIVE')
  const u = await setup({ unpaid: true })
  assert.equal((await u.decline()).status, 404); assert.equal((await api.call(u.lawyer, 'POST', `${u.at}/accept`)).status, 404)
  assert.equal(await api.balance(u.client), 0)
})

test('accept: refused once the window has passed, even before the job runs', opts, async () => {
  const s = await setup(); await s.lapse()
  const r = await api.call(s.lawyer, 'POST', `${s.at}/accept`)
  assert.deepEqual([r.status, r.body.code], [409, 'ACCEPT_WINDOW_PASSED'])
  assert.equal((await s.state()).doc_status, 'new')
  await api.withMutation(`IF o.accept_deadline <= now() THEN RETURN`, `IF false THEN RETURN`, async () => {
    assert.equal((await api.call(s.lawyer, 'POST', `${s.at}/accept`)).status, 200, 'the check is what refuses it')
  })
  const t = await setup()
  assert.equal((await api.call(t.lawyer, 'POST', `${t.at}/accept`)).body.order.status, 'accepted')
})

test('saving a service answers with the same shape as the list', opts, async () => {
  const lawyer = await api.account('lawyer')
  const saved = await api.call(lawyer, 'PUT', '/api/lawyers/me/document-offerings/rent-agreement-drafting', { enabled: true, pricePaise: 50_000, turnaroundDays: 3 })
  assert.equal(saved.status, 200, JSON.stringify(saved.body))
  const list = await api.call(lawyer, 'GET', '/api/lawyers/me/document-offerings')
  assert.deepEqual(saved.body.offering, list.body.offerings.find((o: any) => o.slug === 'rent-agreement-drafting'))
  assert.ok(saved.body.offering.title); assert.ok('govtDutyNote' in saved.body.offering)
})

async function sendFile(who: string, at: string) {
  const up = await api.call(who, 'POST', `${at}/attachment`, pdf()); assert.equal(up.status, 201, JSON.stringify(up.body))
  assert.equal((await api.call(who, 'POST', `${at}/messages`, { content: 'see file', fileId: up.body.fileId })).status, 201)
}

test('files: the assigned lawyer sees what the client sent; nobody else does', opts, async () => {
  const s = await setup({ status: 'in_progress' })
  await sendFile(s.client, s.at); await sendFile(s.lawyer, s.at)
  const r = await api.call(s.lawyer, 'GET', `${s.at}/files`)
  assert.equal(r.body.files.length, 1, 'the client\'s only'); assert.ok(r.body.files[0].url); assert.equal(r.body.files[0].mime, 'application/pdf')
  for (const who of [await api.account('lawyer'), await api.account('client'), await api.account('admin')]) assert.equal((await api.call(who, 'GET', `${s.at}/files`)).status, 403)
  assert.equal((await api.call(null, 'GET', `${s.at}/files`)).status, 401)
})

// ── B1. Consent ──────────────────────────────────────────────────────────────

test('consent: false unless the client says true, by coins and by card', opts, async () => {
  const client = await api.account('client', { wallet: 5000 }); const lawyer = await rival(500)
  const place = (more: object) => api.call(client, 'POST', '/api/orders', { serviceSlug: 'rent-agreement-drafting', lawyerId: lawyer, payMethod: 'coins', ...more })
  const consent = async (r: any) => (await api.row('service_orders', r.body.order.id)).open_offer_consent
  const silent = await place({ clientRequestId: crypto.randomUUID() })
  assert.equal(silent.status, 201, JSON.stringify(silent.body)); assert.equal(await consent(silent), false); assert.equal(silent.body.order.openOfferConsent, false)
  assert.equal(await consent(await place({ clientRequestId: crypto.randomUUID(), open_offer_consent: true })), true)
  for (const v of ['true', 1, null]) assert.equal((await place({ open_offer_consent: v })).status, 400, String(v))
  for (const v of [true, undefined]) {
    const card = await place({ payMethod: 'razorpay', open_offer_consent: v }); assert.equal(card.status, 201)
    const done = await api.call(client, 'POST', '/api/orders/razorpay/verify', api.pay(card.body.razorpay.orderId))
    assert.equal(done.status, 200, JSON.stringify(done.body)); assert.equal(await consent(done), v === true)
  }
})

// ── B2, B5. Opening, cancelling, running out ─────────────────────────────────

test('without consent an unanswered order is refunded, as before', opts, async () => {
  const s = await setup({ consent: false }); await rival(500); await s.lapse()
  await sweep()
  assert.equal((await s.state()).doc_status, 'cancelled'); assert.equal(await api.balance(s.client), 1000)
  assert.equal((await api.notices(s.client, 'order_cancelled')).length, 1)
})

test('with consent an unanswered order opens for the configured time; both sides are told once', opts, async () => {
  const s = await setup(); const other = await rival(500); await s.lapse()
  await Promise.all([sweep(), sweep()])
  const o = await s.state()
  assert.deepEqual([o.doc_status, o.assigned_lawyer_id, o.original_lawyer_id], ['new', null, s.lawyer])
  const hours = (Date.parse(o.open_offer_expires_at) - Date.now()) / 3_600_000
  assert.ok(hours > 23.9 && hours <= 24, String(hours)); assert.equal(o.accept_deadline, o.open_offer_expires_at)
  assert.equal(await api.balance(s.client), 0)
  for (const [who, event] of [[s.client, 'order_offered'], [s.lawyer, 'order_lapsed'], [other, 'offer_available']]) assert.equal((await api.notices(who, event)).length, 1, event)
  const seen = (await api.call(s.client, 'GET', s.at)).body.order
  assert.equal(seen.status, 'new'); assert.equal(seen.lawyerId, null); assert.equal(Date.parse(seen.openOffer.expiresAt), Date.parse(o.open_offer_expires_at))
  await api.setting('open_offer_hours', 5)
  const t = await setup(); await t.decline(); const left = (Date.parse((await t.state()).open_offer_expires_at) - Date.now()) / 3_600_000
  await api.setting('open_offer_hours', 24)
  assert.ok(left > 4.9 && left <= 5, String(left))
})

test('the client may cancel an open offer for a full refund, until someone accepts', opts, async () => {
  const s = await offered()
  const r = await api.call(s.client, 'POST', `${s.at}/cancel`, {})
  assert.equal(r.status, 200); assert.equal(await api.balance(s.client), 1000)
  assert.equal((await s.take(s.other)).body.code, 'OFFER_CLOSED')
  const t = await offered(); assert.equal((await t.take(t.other)).status, 200)
  assert.equal((await api.call(t.client, 'POST', `${t.at}/cancel`, {})).status, 409)
})

test('no taker: refunded, once, however many runs overlap; an offer is made only once', opts, async () => {
  const s = await offered(); await s.lapse()
  assert.equal((await s.take(s.other)).body.code, 'OFFER_CLOSED', 'over the moment it ends, not when the job notices')
  await Promise.all([sweep(), sweep(), sweep()]); await sweep()
  const o = await s.state()
  assert.deepEqual([o.doc_status, o.refund_amount_paise], ['cancelled', 100_000]); assert.equal(await api.balance(s.client), 1000)
  assert.equal((await api.notices(s.client, 'order_cancelled')).length, 1)
  assert.equal((await s.decline()).status, 200, 'a late repeat of the decline changes nothing'); assert.equal(await api.balance(s.client), 1000)
})

test('silence for the whole window opens it to others; without consent it is refunded as promised', opts, async () => {
  const s = await setup(); const other = await rival(800); await s.lapse(); await sweep()
  assert.equal((await s.state()).original_lawyer_id, s.lawyer); assert.equal((await s.take(other)).status, 200)
  const t = await setup({ consent: false }); await t.lapse(); await sweep()
  assert.equal((await t.state()).doc_status, 'cancelled'); assert.equal(await api.balance(t.client), 1000)
})

test('every verified lawyer of the service is offered it; only those away are emailed', opts, async () => {
  const s = await setup(); const [away, stale, here] = [await rival(700), await rival(700), await rival(700)]
  await api.sql(`UPDATE lawyer_profiles SET is_online=false WHERE account_id='${away}';
    UPDATE lawyer_profiles SET last_seen_at = now() - interval '${PRESENCE_WINDOW_MS / 1000 + 5} seconds' WHERE account_id='${stale}';
    UPDATE lawyer_profiles SET last_seen_at = now() - interval '${PRESENCE_WINDOW_MS / 1000 - 30} seconds' WHERE account_id='${here}';
    UPDATE accounts SET email = id || '@test.local' WHERE id IN ('${away}','${stale}','${here}');`)
  await s.decline()
  for (const who of [away, stale, here]) {
    assert.ok((await offers(who)).some(o => o.id === s.id)); assert.equal((await api.notices(who, 'offer_available')).length, 1)
  }
  const mailed = (who: string) => api.emails.filter(e => e.to.includes(who)).length
  for (let i = 0; i < 40 && !(mailed(away) && mailed(stale)); i++) await api.pause(50)
  assert.deepEqual([mailed(away), mailed(stale), mailed(here)], [1, 1, 0])
  assert.equal((await s.take(away)).status, 200, 'offline is no bar to accepting')
})

test('the client is emailed at each step', opts, async () => {
  const s = await setup(); await api.sql(`UPDATE accounts SET email='${s.client}@test.local' WHERE id='${s.client}';`)
  const mail = async (n: number) => {
    for (let i = 0; i < 40 && api.emails.filter(e => e.to.includes(s.client)).length < n; i++) await api.pause(50)
    return api.emails.filter(e => e.to.includes(s.client)).map(e => e.subject)
  }
  await s.decline(); assert.deepEqual(await mail(1), ['Your lawyer declined'])
  await s.lapse(); await sweep(); await sweep(); assert.deepEqual((await mail(2)).slice(1), ['Order cancelled'])
})

test('while on offer there is no one to talk to: chat, files and calls wait', opts, async () => {
  const s = await offered()
  for (const [path, body] of [['messages', { content: 'hello?' }], ['attachment', pdf()], ['call/token', {}]] as const) {
    assert.equal((await api.call(s.client, 'POST', `${s.at}/${path}`, body)).body.code, 'NO_LAWYER_YET', path)
  }
  const room = (await api.call(s.client, 'GET', `${s.at}/room`)).body.room
  assert.deepEqual([room.awaitingLawyer, room.readOnly, room.call.available], [true, true, false])
})

// ── B3. Who sees it, and what ────────────────────────────────────────────────

test('visible only to verified, active lawyers offering it at no more than the order amount, not the original', opts, async () => {
  const s = await setup()
  await api.offering(s.lawyer, 500)
  const cheaper = await rival(999); const same = await rival(1000)
  const dearer = await rival(1001); const off = await api.account('lawyer', { online: true }); await api.offering(off, 500, false)
  const none = await api.account('lawyer', { online: true }); const pending = await rival(500); const suspended = await rival(500)
  await api.sql(`UPDATE lawyer_profiles SET verification_status='pending' WHERE account_id='${pending}'; UPDATE accounts SET status='suspended' WHERE id='${suspended}';`)
  assert.deepEqual((await offers(cheaper)).filter(o => o.id === s.id), [], 'nothing before it is offered')
  await s.decline()
  for (const who of [cheaper, same]) {
    const mine = (await offers(who)).find(o => o.id === s.id)
    assert.deepEqual(Object.keys(mine).sort(), ['amountPaise', 'expiresAt', 'id', 'serviceSlug', 'serviceTitle'])
    assert.equal(mine.amountPaise, 100_000)
    for (const path of ['', '/room', '/messages', '/files', '/deliverables']) assert.equal((await api.call(who, 'GET', s.at + path)).status, 403, path)
  }
  for (const [who, why] of [[s.lawyer, 'original'], [dearer, 'dearer'], [off, 'switched off'], [none, 'not offering'], [pending, 'unverified'], [suspended, 'suspended']]) {
    assert.ok(!(await offers(who) ?? []).some(o => o.id === s.id), why)
    assert.notEqual((await s.take(who)).status, 200, why)
    // A dearer one is told too, and may ask the client for the difference.
    assert.equal((await api.notices(who, 'offer_available')).length, who === dearer ? 1 : 0, why)
  }
  assert.equal((await api.call(s.client, 'GET', '/api/orders/open-offers')).status, 403)
  assert.equal((await s.state()).assigned_lawyer_id, null)
})

// ── B4. Taking it ────────────────────────────────────────────────────────────

test('race: many lawyers accept at once, one wins, the difference is credited once', opts, async () => {
  const s = await setup(); const rivals = await Promise.all([700, 800, 900, 1000, 600].map(rival))
  await s.decline()
  const got = await Promise.all(rivals.map(r => s.take(r)))
  assert.deepEqual(got.map(r => r.status).sort(), [200, 409, 409, 409, 409], JSON.stringify(got.map(r => r.body)))
  const winner = got.findIndex(r => r.status === 200); const price = [700, 800, 900, 1000, 600][winner]
  const o = await s.state()
  assert.deepEqual([o.assigned_lawyer_id, o.doc_status, o.price_snapshot_paise, Number(o.price), o.paid_price_paise, o.offer_credit_paise],
    [rivals[winner], 'accepted', price * 100, price, 100_000, (1000 - price) * 100])
  assert.equal(await api.balance(s.client), 1000 - price, 'the difference, and no bonus')
  // The winner's app retrying is not a second acceptance.
  assert.ok((await Promise.all([1, 2, 3].map(() => s.take(rivals[winner])))).every(r => r.status === 200))
  assert.equal(await api.balance(s.client), 1000 - price)
  assert.equal((await api.notices(s.client, 'order_accepted')).length, 1)
})

test('mutation: without the row lock a second lawyer takes over an order already taken', opts, async () => {
  const second = async () => {
    const s = await offered(1000); const late = await rival(1000)
    const first = await api.hold(`SELECT order_offer_accept('${s.id}','${s.other}');`)
    const r = await s.take(late); assert.equal((await first.done).status, 0)
    return { status: r.status, stolen: (await s.state()).assigned_lawyer_id === late }
  }
  assert.deepEqual(await second(), { status: 409, stolen: false })
  const lock = 'SELECT * INTO o FROM service_orders WHERE id = p_order_id FOR UPDATE;\n  IF o.paid_price_paise'
  await api.withMutation(lock, lock.replace(' FOR UPDATE', ''), async () => assert.equal((await second()).stolen, true))
})

test('accepting and cancelling at the same moment: one of them happens', opts, async () => {
  const s = await offered(700)
  const taking = await api.hold(`SELECT order_offer_accept('${s.id}','${s.other}');`)
  assert.equal((await api.call(s.client, 'POST', `${s.at}/cancel`, {})).status, 409); await taking.done
  assert.equal(await api.balance(s.client), 300)
  const t = await offered(700)
  const cancelling = await api.hold(`UPDATE service_orders SET doc_status='cancelled', cancelled_at=now() WHERE id='${t.id}';`)
  assert.equal((await t.take(t.other)).body.code, 'OFFER_CLOSED'); await cancelling.done
  assert.equal(await api.balance(t.client), 0, 'no difference credited on an order nobody took')
})

test('a card order: the difference still comes back as coins, and the card gets only the new price', opts, async () => {
  const s = await offered(700, { gateway: 'order_card_offer' }); await s.take(s.other)
  assert.equal(await api.balance(s.client), 300)
  const admin = await api.account('admin')
  const refund = () => api.call(admin, 'POST', `/api/admin/orders/${s.id}/refund`, { method: 'razorpay' })
  assert.equal((await refund()).status, 200); await refund()
  assert.deepEqual(api.gateway.refunds.filter(r => r.payment === 'pay_order_card_offer').map(r => r.amount), [70_000])
  assert.equal(await api.balance(s.client), 300)
})

test('refund after reassignment: never more than was paid less the credit', opts, async () => {
  const admin = await api.account('admin')
  const back = async (act: (id: string) => Promise<unknown>) => { const s = await offered(700); await s.take(s.other); await act(s.id); await act(s.id); return api.balance(s.client) }
  assert.equal(await back(id => api.call(admin, 'POST', `/api/admin/orders/${id}/refund`, {})), 1000)
  assert.equal(await back(id => api.call(admin, 'POST', `/api/admin/orders/${id}/cancel`, {})), 1000)
  assert.equal(await back(id => api.call(admin, 'POST', `/api/admin/orders/${id}/refund`, { amountPaise: 90_000 })), 1000)
  const priced = 'price_snapshot_paise = v_price, price'
  await api.withMutation(priced, 'price_snapshot_paise = price_snapshot_paise, price', async () => {
    assert.equal(await back(id => api.call(admin, 'POST', `/api/admin/orders/${id}/refund`, {})), 1300, 'the new price is what caps the refund')
  })
})

test('a refund begun while the order was still at the old price refunds the new one', opts, async () => {
  const admin = await api.account('admin'); const s = await offered(700)
  const taking = await api.hold(`SELECT order_offer_accept('${s.id}','${s.other}');`)
  const r = await api.call(admin, 'POST', `/api/admin/orders/${s.id}/refund`, {}); await taking.done
  assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(await api.balance(s.client), 1000)
})

test('an order with a refund begun cannot be taken', opts, async () => {
  const admin = await api.account('admin'); const s = await offered(700)
  assert.equal((await api.call(admin, 'POST', `/api/admin/orders/${s.id}/refund`, { amountPaise: 10_000 })).status, 200)
  assert.equal((await s.take(s.other)).body.code, 'OFFER_CLOSED')
  await s.lapse(); await sweep()
  assert.equal(await api.balance(s.client), 1000, 'the rest follows when it runs out')
})

test('the new lawyer is paid at their own price', opts, async () => {
  const s = await offered(700); await s.take(s.other)
  await api.call(s.other, 'POST', `${s.at}/start`); assert.equal((await api.call(s.other, 'POST', `${s.at}/deliver`, pdf())).status, 200)
  assert.equal((await api.call(s.client, 'POST', `${s.at}/approve`)).status, 200)
  assert.equal((await s.state()).earning_paise, 70_000)
  const admin = await api.account('admin'); const day = new Date().toISOString().slice(0, 10)
  await api.call(admin, 'POST', '/api/admin/payouts/generate', { periodStart: day, periodEnd: day })
  const p = JSON.parse((await api.sql(`SELECT row_to_json(p) FROM payouts p WHERE lawyer_id='${s.other}';`))[0])
  assert.deepEqual([p.gross_amount, p.platform_fee, p.tds_amount, p.net_amount].map(Number), [700, 140, 112, 448])
  assert.equal(await api.number(`SELECT count(*) FROM payouts WHERE lawyer_id='${s.lawyer}';`), 0)
})

test('the first lawyer is out at once; the new one starts with an empty chat', opts, async () => {
  const s = await setup(); const other = await rival(700)
  await sendFile(s.client, s.at)
  await api.call(s.lawyer, 'POST', `${s.at}/messages`, { content: 'I may be away' })
  const ringing = await api.call(s.lawyer, 'POST', `${s.at}/call/token`, {}); assert.equal(ringing.status, 200)
  await s.decline()
  for (const path of ['', '/room', '/messages', '/files', '/call', '/addons']) assert.equal((await api.call(s.lawyer, 'GET', s.at + path)).status, 403, path)
  assert.equal((await api.call(s.lawyer, 'POST', `${s.at}/messages`, { content: 'wait' })).status, 403)
  assert.equal((await api.call(s.lawyer, 'POST', `${s.at}/accept`)).status, 403)
  await s.take(other)
  assert.equal((await api.call(other, 'GET', `${s.at}/messages`)).body.messages.length, 0)
  assert.equal((await api.call(other, 'GET', `${s.at}/messages?after=0`)).body.messages.length, 0)
  assert.equal((await api.call(other, 'GET', `${s.at}/files`)).body.files.length, 0)
  assert.equal((await api.call(other, 'GET', `${s.at}/room`)).body.room.chat.unread, 0)
  const call = await api.call(other, 'POST', `${s.at}/call/token`, {})
  assert.notEqual(call.body.channel, ringing.body.channel, 'not the channel the first lawyer holds a key to')
  await sendFile(s.client, s.at)
  const now = (await api.call(other, 'GET', `${s.at}/messages`)).body
  assert.deepEqual([now.messages.length, now.unread], [1, 1])
  assert.equal((await api.call(other, 'GET', `${s.at}/files`)).body.files.length, 1)
  assert.equal((await api.call(s.client, 'GET', `${s.at}/messages`)).body.messages.length, 3, 'the client keeps it all')
  const theirs = (await api.call(other, 'GET', s.at)).body.order; const clients = (await api.call(s.client, 'GET', s.at)).body.order
  assert.deepEqual([theirs.pricePaise, 'paidPaise' in theirs, 'declineReason' in theirs], [70_000, false, false])
  assert.deepEqual([clients.pricePaise, clients.paidPaise, clients.offerCreditPaise], [70_000, 100_000, 30_000])
})

test('an admin moving an order on offer to a lawyer ends the offer, and never undoes one just taken', opts, async () => {
  const admin = await api.account('admin'); const s = await offered(700); const chosen = await rival(1500)
  const move = (id: string) => api.call(admin, 'POST', `/api/admin/orders/${id}/reassign`, { lawyerId: chosen })
  assert.equal((await move(s.id)).status, 200)
  assert.equal((await s.take(s.other)).body.code, 'OFFER_CLOSED'); assert.equal((await s.state()).price_snapshot_paise, 100_000)
  assert.equal((await api.call(chosen, 'POST', `${s.at}/decline`, { reason: 'too busy' })).body.outcome, 'cancelled', 'offered once only')
  const late = await setup(); await late.lapse(); assert.equal((await move(late.id)).status, 200)
  assert.equal((await api.call(chosen, 'POST', `${late.at}/accept`)).status, 200, 'a full window to answer in')
  const t = await offered(700)
  const taking = await api.hold(`SELECT order_offer_accept('${t.id}','${t.other}');`)
  assert.equal((await move(t.id)).status, 409); await taking.done
  assert.equal((await t.state()).assigned_lawyer_id, t.other)
})
