/** Paid add-ons, revisions past the free ones, and the P4 admin routes, over HTTP
 *  against a real database. */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { dockerUp, opts, startApi, type Api } from '../testSupport/realApi'
import { addonCapPaise } from '../lib/addonRules'

let api: Api, admin: string
before(async () => { if (dockerUp) { api = await startApi('p4addons'); admin = await api.account('admin') } }, { timeout: 300_000 })
after(async () => { await api?.stop() }, { timeout: 60_000 })

const file = () => { const f = new FormData(); f.append('file', new Blob([new Uint8Array(Buffer.from('%PDF-1.4 x'))], { type: 'application/pdf' }), 'deed.pdf'); return f }
async function setup(o: { status?: string; price?: number; revisions?: number; wallet?: number } = {}) {
  const { wallet = 2000, price = 500, ...order } = o
  const client = await api.account('client', { wallet }); const lawyer = await api.account('lawyer')
  const id = await api.order({ client, lawyer, price, ...order }); const at = `/api/orders/${id}`
  let n = 0
  const ask = (rupees: number, more = {}) => api.call(lawyer, 'POST', `${at}/addons`, { amountPaise: rupees * 100, title: `Extra work ${++n}`, note: `Details of extra work ${n}`, turnaroundDays: 2, ...more })
  const decline = (addon: string, reason: string | undefined = 'I do not need this') => api.call(client, 'POST', `${at}/addons/${addon}/decline`, { reason })
  const withdraw = (addon: string) => api.call(lawyer, 'POST', `${at}/addons/${addon}/withdraw`)
  const pay = (addon: string, rupees: number, payMethod = 'coins') => api.call(client, 'POST', `${at}/addons/${addon}/pay`, { payMethod, expectedAmountPaise: rupees * 100 })
  const revise = () => api.call(client, 'POST', `${at}/request-revision`, { note: 'name is wrong' })
  const choose = (choice: string, more = {}) => api.call(lawyer, 'POST', `${at}/revision-choice`, { choice, ...more })
  const deliver = () => api.call(lawyer, 'POST', `${at}/deliver`, file())
  const room = async (who = lawyer) => (await api.call(who, 'GET', `${at}/room`)).body.room
  const state = () => api.row('service_orders', id)
  return { client, lawyer, id, at, ask, decline, withdraw, pay, revise, choose, deliver, room, state }
}
/** Delivered, with both free revisions used and another asked for. */
async function further(o: Parameters<typeof setup>[0] = {}) {
  const s = await setup({ status: 'delivered', revisions: 2, ...o })
  const r = await s.revise(); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.awaitingLawyerChoice, true)
  return s
}
const states = (room: any) => room.addonSlots.map((x: any) => x.state)

// ── Two slots ────────────────────────────────────────────────────────────────

test('₹500 order: the first add-on up to ₹375, the second up to ₹250, and no third', opts, async () => {
  const s = await setup()
  assert.deepEqual((await s.room()).addonSlots.map((x: any) => [x.maxPaise, x.state]), [[37_500, 'open'], [25_000, 'locked']])
  const over = await s.ask(375.01)
  assert.deepEqual([over.status, over.body.code, over.body.maxPaise], [400, 'ABOVE_CAP', 37_500]); assert.match(over.body.error, /at most ₹375/)
  const first = await s.ask(375); assert.equal(first.status, 201)
  assert.deepEqual([first.body.addon.slot, first.body.addon.title, first.body.addon.turnaroundDays], [1, 'Extra work 2', 2])
  assert.deepEqual(states(await s.room()), ['used', 'open'])
  assert.equal((await s.ask(250.01)).body.maxPaise, 25_000)
  assert.equal((await s.ask(250)).body.addon.slot, 2)
  const third = await s.ask(1); assert.deepEqual([third.status, third.body.code], [409, 'ADDON_LIMIT'])
  assert.equal((await s.room()).actions.quoteAddon, false)
})

test('the screens and the database agree on every cap', opts, async () => {
  for (const base of [9_900, 9_999, 10_001, 49_999, 50_000_000]) for (const slot of [1, 2, 3]) {
    assert.equal(await api.number(`SELECT order_quote_cap_paise('addon', ${slot}, ${base});`), addonCapPaise(slot, base))
  }
})

test('a declined add-on uses its slot; a withdrawn one gives it back; asking at once cannot pass the limit', opts, async () => {
  const s = await setup()
  const a = (await s.ask(100)).body.addon.id; await s.withdraw(a)
  assert.deepEqual(states(await s.room()), ['open', 'locked'])
  const b = (await s.ask(100)).body.addon.id; await s.decline(b)
  assert.equal((await s.withdraw(b)).body.code, 'ADDON_NOT_PAYABLE', 'an answered one cannot be taken back')
  assert.deepEqual(states(await s.room()), ['used', 'open'])
  const t = await setup()
  assert.deepEqual((await Promise.all([1, 2, 3, 4].map(() => t.ask(50)))).map(r => r.status).sort(), [201, 201, 409, 409])
  assert.deepEqual(await api.sql(`SELECT slot FROM order_addon_quotes WHERE order_id='${t.id}' ORDER BY slot;`), ['1', '2'])
})

test('no needs a reason of ten characters; the lawyer reads it and the order goes on', opts, async () => {
  const s = await setup(); const a = (await s.ask(100)).body.addon.id
  for (const reason of ['', 'too dear', '   no    ']) assert.equal((await s.decline(a, reason)).status, 400)
  assert.equal((await api.call(s.client, 'POST', `${s.at}/addons/${a}/decline`)).status, 400)
  const r = await s.decline(a, 'Call me on 9876543210 about this')
  assert.equal(r.body.addon.status, 'declined'); assert.doesNotMatch(r.body.addon.declineReason, /9876543210/)
  const [n] = await api.notices(s.lawyer, 'addon_declined')
  assert.equal(n.message, `Client declined. Reason: ${r.body.addon.declineReason}`)
  assert.equal((await s.state()).doc_status, 'in_progress')
  await s.decline(a); assert.equal((await api.notices(s.lawyer, 'addon_declined')).length, 1)
})

test('declined work cannot be asked for again on the same order, however it is spelt', opts, async () => {
  const s = await setup()
  const first = { title: 'Witness clause', note: 'Add a witness clause.' }
  await s.decline((await s.ask(100, first)).body.addon.id)
  for (const again of [first, { title: 'WITNESS  clause!', note: 'cheaper now' }, { title: 'Something else', note: 'add a  witness clause' }]) {
    assert.equal((await s.ask(50, again)).body.code, 'ADDON_ALREADY_DECLINED')
  }
  assert.equal((await s.ask(50, { title: 'Stamp duty', note: 'Pay the stamp duty' })).status, 201)
  assert.equal((await (await setup()).ask(100, first)).status, 201, 'another order is not affected')
})

test('asking for papers in the chat uses no slot', opts, async () => {
  const s = await setup()
  for (const content of ['Please send your Aadhaar', 'and the rent agreement', 'and your PAN']) {
    assert.equal((await api.call(s.lawyer, 'POST', `${s.at}/messages`, { content })).status, 201)
  }
  assert.deepEqual(states(await s.room()), ['open', 'locked'])
})

// ── Past the free revisions ──────────────────────────────────────────────────

test('done free: back to work, with no charge, and a corrected document is owed', opts, async () => {
  const s = await further()
  assert.equal((await s.revise()).body.code, 'REVISION_PENDING')
  const room = await s.room(); assert.equal(room.furtherRevision.maxPaise, 50_000)
  assert.deepEqual([room.actions.reviseFree, room.actions.quoteRevision, room.actions.refuseRevision, room.actions.deliver], [true, true, false, false])
  assert.equal((await s.choose('free')).body.orderStatus, 'in_progress')
  assert.equal((await s.choose('free')).body.code, 'NO_OPEN_REVISION')
  assert.equal((await api.call(s.lawyer, 'POST', `${s.at}/revision-reply`, { reply: 'It is right', documentCorrect: true })).body.code, 'REVISION_AGREED')
  assert.equal((await s.deliver()).status, 200)
  assert.equal((await s.state()).earning_paise, 50_000); assert.equal(await api.balance(s.client), 2000)
  assert.equal((await s.revise()).body.awaitingLawyerChoice, true, 'every later one asks again')
})

test('for a price: up to the order price, quoted once, and paying it starts the work', opts, async () => {
  for (const by of ['coins', 'razorpay']) {
    const s = await further()
    const over = await s.choose('quote', { amountPaise: 50_001 })
    assert.deepEqual([over.body.code, over.body.maxPaise], ['ABOVE_CAP', 50_000])
    assert.equal((await s.choose('quote')).status, 400); assert.equal((await s.choose('refuse')).body.code, 'QUOTE_FIRST')
    const clientRequestId = randomUUID()
    const q = await s.choose('quote', { amountPaise: 50_000, clientRequestId }); assert.equal(q.status, 200, JSON.stringify(q.body))
    assert.equal((await s.choose('quote', { amountPaise: 50_000, clientRequestId })).body.addon.id, q.body.addon.id)
    assert.equal((await s.choose('quote', { amountPaise: 40_000 })).body.code, 'REVISION_QUOTED')
    assert.equal((await s.room(s.client)).actions.payAddon, true); assert.equal((await s.state()).doc_status, 'delivered')
    const p = await s.pay(q.body.addon.id, 500, by)
    if (by === 'razorpay') await api.call(s.client, 'POST', `${s.at}/addons/${q.body.addon.id}/pay/verify`, api.pay(p.body.razorpay.orderId))
    assert.equal(await api.balance(s.client), by === 'coins' ? 1500 : 2000)
    assert.deepEqual([(await s.state()).doc_status, (await s.state()).revision_count], ['in_progress', 3])
    assert.equal((await s.deliver()).status, 200); assert.equal((await s.state()).earning_paise, 100_000, by)
    assert.deepEqual(states(await s.room()), ['open', 'locked'], 'it takes no add-on slot')
  }
})

test('the price declined: the lawyer may still do it free or refuse, but not name another', opts, async () => {
  for (const then of ['free', 'refuse']) {
    const s = await further(); const q = (await s.choose('quote', { amountPaise: 20_000 })).body.addon.id
    assert.equal((await s.decline(q, 'That is too much for this')).status, 200)
    assert.equal((await s.choose('quote', { amountPaise: 10_000 })).body.code, 'REVISION_QUOTED')
    const room = await s.room(); assert.equal(room.actions.refuseRevision, true); assert.equal(room.furtherRevision.quote.status, 'declined')
    const r = await s.choose(then, { note: 'It was already corrected' })
    assert.equal(r.body.orderStatus, then === 'free' ? 'in_progress' : 'delivered')
    if (then === 'refuse') {
      assert.equal(r.body.revision.outcome, 'refused'); assert.equal((await s.room()).furtherRevision, null)
      assert.equal((await api.call(s.client, 'POST', `${s.at}/approve`)).status, 200)
    }
    assert.equal(await api.balance(s.client), 2000)
  }
})

test('two answers at once: one counts, and money that arrives for a dead quote comes back', opts, async () => {
  const s = await further(); const q = (await s.choose('quote', { amountPaise: 20_000 })).body.addon.id
  const gw = (await s.pay(q, 200, 'razorpay')).body.razorpay.orderId
  await s.choose('free'); const proof = api.pay(gw)
  assert.equal((await api.call(s.client, 'POST', `${s.at}/addons/${q}/pay/verify`, proof)).body.returnedAsCoins, true)
  assert.equal(await api.balance(s.client), 2200); assert.equal((await s.state()).revision_count, 3)
  for (let i = 0; i < 4; i++) {
    const t = await further(); const a = (await t.choose('quote', { amountPaise: 20_000 })).body.addon.id
    await Promise.all([t.pay(a, 200), t.choose('free')])
    const paid = (await api.row('order_addon_quotes', a)).status === 'paid'
    assert.equal(await api.balance(t.client), paid ? 1800 : 2000); assert.equal((await t.state()).revision_count, 3)
  }
})

test('stuck: either side can ask an admin to look, and a stranger cannot', opts, async () => {
  for (const who of ['client', 'lawyer'] as const) {
    const s = await further()
    const r = await api.call(s[who], 'POST', `${s.at}/report-problem`, { reason: 'We cannot agree on this revision' })
    assert.equal(r.status, 200, `${who} ${JSON.stringify(r.body)}`)
    assert.equal(await api.number(`SELECT count(*) FROM disputes WHERE service_order_id='${s.id}';`), 1)
    assert.equal((await api.call(await api.account('lawyer'), 'POST', `${s.at}/report-problem`, { reason: 'We cannot agree on this' })).status, 403)
  }
})

test('an order already paid out takes no more money, but can be revised free or refused', opts, async () => {
  const s = await further(); await api.sql(`UPDATE service_orders SET earning_settled=true WHERE id='${s.id}';`)
  assert.equal((await s.choose('quote', { amountPaise: 10_000 })).body.code, 'ORDER_SETTLED')
  assert.equal((await s.room()).actions.quoteRevision, false); assert.equal((await s.choose('refuse')).status, 200)
})

// ── Admin ────────────────────────────────────────────────────────────────────

test('declines by lawyer over 30 days, flagged but not acted on', opts, async () => {
  const s = await setup(); const t = await setup()
  await s.decline((await s.ask(10)).body.addon.id); await s.ask(10)
  await t.ask(10); await t.withdraw((await t.ask(10)).body.addon.id)
  const old = await setup(); await old.decline((await old.ask(10)).body.addon.id)
  await api.sql(`UPDATE order_addon_quotes SET created_at = now() - interval '31 days' WHERE order_id='${old.id}';`)
  const { lawyers, windowDays } = (await api.call(admin, 'GET', '/api/admin/addon-declines')).body
  const of = (id: string) => { const l = lawyers.find((x: any) => x.lawyerId === id); return l && [l.sent, l.declined, l.rate, l.flagged] }
  assert.equal(windowDays, 30)
  assert.deepEqual(of(s.lawyer), [2, 1, 0.5, true]); assert.deepEqual(of(t.lawyer), [1, 0, 0, false]); assert.equal(of(old.lawyer), undefined)
  assert.equal((await api.call(s.lawyer, 'GET', '/api/admin/addon-declines')).status, 403)
})

test('a suspended client can buy nothing new, but keeps the wallet, the order and its refund', opts, async () => {
  const s = await setup({ status: 'new' }); await api.offering(s.lawyer, 100)
  assert.equal((await api.call(s.lawyer, 'POST', `/api/admin/accounts/${s.client}/suspend`, { reason: 'abuse' })).status, 403)
  assert.equal((await api.call(admin, 'POST', `/api/admin/accounts/${s.client}/suspend`, {})).status, 400, 'a reason is needed')
  assert.equal((await api.call(admin, 'POST', `/api/admin/accounts/${s.client}/suspend`, { reason: 'abuse' })).body.status, 'suspended')
  const buys: [string, object][] = [
    ['/api/orders', { serviceSlug: 'rent-agreement-drafting', lawyerId: s.lawyer, payMethod: 'coins', open_offer_consent: false }],
    ['/api/consultations/initiate', { lawyerId: s.lawyer, type: 'chat', maxMinutes: 5 }], ['/api/wallet/topup/order', { amountPaise: 10_000 }],
  ]
  for (const [path, body] of buys) assert.deepEqual([(await api.call(s.client, 'POST', path, body)).body.code, path], ['ACCOUNT_SUSPENDED', path])
  assert.equal((await api.call(s.client, 'GET', '/api/wallet')).status, 200)
  assert.equal((await api.call(s.client, 'POST', `${s.at}/cancel`, {})).body.refund.ok, true); assert.equal(await api.balance(s.client), 2500)
  assert.equal(await api.number(`SELECT count(*) FROM audit_log WHERE action='SUSPEND_CLIENT' AND entity_id='${s.client}';`), 1)
  await api.call(admin, 'PATCH', `/api/admin/accounts/${s.client}/status`, { status: 'active' })
  assert.equal((await api.call(s.client, 'POST', ...buys[0]!)).status, 201)
  for (const other of [s.lawyer, admin]) assert.equal((await api.call(admin, 'POST', `/api/admin/accounts/${other}/suspend`, { reason: 'abuse' })).status, 404)
})

test('closing a ticket: once, recorded, and nobody can reply after it', opts, async () => {
  const client = await api.account('client')
  const [id] = await api.sql(`INSERT INTO support_tickets (account_id, category, subject, description) VALUES ('${client}','other','Refund','Where is it') RETURNING id;`)
  const close = () => api.call(admin, 'POST', `/api/admin/tickets/${id}/close`)
  const r = await close(); assert.equal(r.status, 200, JSON.stringify(r.body))
  assert.deepEqual([r.body.ticket.id, r.body.ticket.status, r.body.ticket.closed_by], [id, 'closed', admin]); assert.ok(r.body.ticket.closed_at)
  assert.equal((await close()).body.ticket.closed_at, r.body.ticket.closed_at)
  assert.equal(await api.number(`SELECT count(*) FROM audit_log WHERE action='CLOSE_TICKET' AND entity_id='${id}';`), 1)
  assert.equal((await api.call(admin, 'POST', `/api/admin/tickets/${id}/reply`, { message: 'Hello again' })).status, 409)
  assert.equal((await api.call(admin, 'POST', `/api/admin/tickets/${randomUUID()}/close`)).status, 404)
  assert.equal((await api.call(client, 'POST', `/api/admin/tickets/${id}/close`)).status, 403)
})

test('the version check needs no sign-in', opts, async () => {
  const r = await api.call(null, 'GET', '/api/app/version?app=lawyer')
  assert.equal(r.status, 200); assert.deepEqual(Object.keys(r.body).sort(), ['currentVersion', 'forceUpdate', 'minSupportedAndroid', 'minSupportedIOS'])
})
