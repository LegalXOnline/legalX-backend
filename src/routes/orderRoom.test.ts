/** The Order Room over HTTP against a real database: who may do what, chat,
 *  calls, filing details, the admin reveal. Money is orderRoomMoney.test.ts. */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { dockerUp, opts, startApi, type Api } from '../testSupport/realApi'

let api: Api
before(async () => { if (dockerUp) api = await startApi('room') }, { timeout: 300_000 })
after(async () => { await api?.stop() }, { timeout: 60_000 })

const PDF = Buffer.from('%PDF-1.4 test')
const file = (bytes: Buffer, name: string, type = 'application/pdf') => {
  const f = new FormData(); f.append('file', new Blob([new Uint8Array(bytes)], { type }), name); return f
}
async function setup(status = 'in_progress', extra: Partial<Parameters<Api['order']>[0]> = {}) {
  const client = await api.account('client'); const lawyer = await api.account('lawyer')
  const id = await api.order({ client, lawyer, status, ...extra })
  return { client, lawyer, id, at: `/api/orders/${id}` }
}
const say = (user: string, at: string, content: string, more = {}) => api.call(user, 'POST', `${at}/messages`, { content, ...more })

// ── Who may enter ────────────────────────────────────────────────────────────

test('every room route refuses outsiders, other lawyers, admins, suspended accounts and guests', opts, async () => {
  const { id, client } = await setup()
  const add = randomUUID()
  const routes: [string, string, unknown?][] = [
    ['GET', 'room'], ['GET', 'messages'], ['POST', 'messages', { content: 'hi' }], ['POST', 'messages/read', { seq: 1 }],
    ['POST', 'attachment', file(PDF, 'a.pdf')], ['GET', 'call'], ['POST', 'call/token', {}], ['POST', `call/${add}/end`, {}],
    ['POST', 'addons', { amountPaise: 500, note: 'x' }], ['POST', `addons/${add}/pay`, { payMethod: 'coins', expectedAmountPaise: 500 }],
    ['POST', `addons/${add}/decline`, { reason: 'It is not needed' }], ['POST', `addons/${add}/withdraw`, {}],
    ['POST', 'revision-reply', { reply: 'x', documentCorrect: true }], ['POST', 'request-review', {}],
  ]
  const outsiders = [await api.account('client'), await api.account('lawyer'), await api.account('admin')]
  for (const [method, path, body] of routes) {
    for (const who of outsiders) {
      const r = await api.call(who, method, `/api/orders/${id}/${path}`, body)
      assert.equal(r.status, 403, `${method} ${path}`); assert.ok(r.body.code, `${method} ${path}`)
    }
    assert.equal((await api.call(null, method, `/api/orders/${id}/${path}`, body)).body.code, 'NOT_AUTHENTICATED', `${method} ${path}`)
  }
  for (const who of outsiders.slice(0, 2)) {
    assert.equal((await api.call(who, 'GET', `/api/orders/${id}/filing-details`)).status, 403)
    assert.equal((await api.call(who, 'GET', `/api/orders/${id}/addons`)).status, 403)
  }
  await api.sql(`UPDATE accounts SET status='suspended' WHERE id='${client}';`)
  const r = await say(client, `/api/orders/${id}`, 'hi')
  assert.equal(r.status, 403); assert.equal(r.body.code, 'ACCOUNT_SUSPENDED')
  assert.equal(await api.number(`SELECT count(*) FROM order_room_messages WHERE order_id='${id}';`), 0)
})

test('each side can do only its own actions', opts, async () => {
  const { client, lawyer, at } = await setup()
  assert.equal((await api.call(client, 'POST', `${at}/addons`, { amountPaise: 500, note: 'x' })).body.code, 'WRONG_ROLE')
  assert.equal((await api.call(client, 'POST', `${at}/revision-reply`, { reply: 'x', documentCorrect: true })).body.code, 'WRONG_ROLE')
  assert.equal((await api.call(lawyer, 'POST', `${at}/request-review`, {})).body.code, 'WRONG_ROLE')
  assert.equal((await api.call(lawyer, 'POST', `${at}/addons/${randomUUID()}/pay`, { payMethod: 'coins', expectedAmountPaise: 1 })).body.code, 'WRONG_ROLE')
})

test('an order whose coins charge never landed has no room, and a malformed id is a 404', opts, async () => {
  const { client, lawyer, at } = await setup('new', { unpaid: true })
  assert.equal((await api.call(client, 'GET', `${at}/room`)).status, 404)
  assert.equal((await say(lawyer, at, 'hi')).status, 404)
  assert.equal((await api.call(client, 'GET', '/api/orders/nope/room')).status, 404)
})

test('a reassigned lawyer loses the room', opts, async () => {
  const { lawyer, id, at } = await setup()
  assert.equal((await say(lawyer, at, 'hello')).status, 201)
  await api.sql(`UPDATE service_orders SET assigned_lawyer_id='${await api.account('lawyer')}' WHERE id='${id}';`)
  assert.equal((await api.call(lawyer, 'GET', `${at}/messages`)).status, 403)
})

// ── Chat ─────────────────────────────────────────────────────────────────────

test('contact details never reach the other side; the original is kept apart; one admin alert however often', opts, async () => {
  const { client, lawyer, id, at } = await setup()
  const admin = await api.account('admin')
  for (const text of ['call 9876543210', 'mail me at a.b@gmail.com', '९८७६५४३२१०', '(98765) 43210']) {
    const r = await say(client, at, text)
    assert.equal(r.status, 201); assert.ok(r.body.warning)
  }
  const seen = JSON.stringify((await api.call(lawyer, 'GET', `${at}/messages`)).body)
  assert.doesNotMatch(seen, /98765|gmail|९८७६/)
  assert.equal(await api.number(`SELECT count(*) FROM order_message_originals WHERE order_id='${id}';`), 4)
  assert.equal((await api.notices(admin, 'contact_sharing')).filter((n: any) => n.data.orderId === id).length, 1)
})

test('order notes and file names are masked too', opts, async () => {
  const { client, lawyer, id, at } = await setup()
  await api.sql(`UPDATE service_orders SET customer_notes='ring 9876543210' WHERE id='${id}';`)
  assert.doesNotMatch((await api.call(lawyer, 'GET', at)).body.order.customerNotes, /98765/)
  assert.match((await api.call(client, 'GET', at)).body.order.customerNotes, /9876543210/)
  assert.equal((await api.call(client, 'POST', `${at}/attachment`, file(PDF, 'call_9876543210.pdf'))).body.name, 'file.pdf')
})

test('history pages both ways without gaps, and new messages arrive by cursor', opts, async () => {
  const { client, lawyer, at } = await setup()
  for (let i = 1; i <= 7; i++) await say(i % 2 ? client : lawyer, at, `m${i}`)
  const latest = (await api.call(client, 'GET', `${at}/messages?limit=3`)).body
  assert.deepEqual(latest.messages.map((m: any) => m.body), ['m5', 'm6', 'm7']); assert.equal(latest.hasMore, true)
  assert.deepEqual(latest.messages.map((m: any) => m.mine), [true, false, true])
  const older = (await api.call(client, 'GET', `${at}/messages?limit=10&before=${latest.messages[0].seq}`)).body
  assert.deepEqual(older.messages.map((m: any) => m.body), ['m1', 'm2', 'm3', 'm4']); assert.equal(older.hasMore, false)
  const newer = (await api.call(client, 'GET', `${at}/messages?after=${older.messages[3].seq}&limit=2`)).body
  assert.deepEqual(newer.messages.map((m: any) => m.body), ['m5', 'm6']); assert.equal(newer.hasMore, true)
  assert.equal((await api.call(client, 'GET', `${at}/messages?after=1&before=2`)).status, 400)
})

test('read state: unread counts the other side only, moves forward only, and is visible to them', opts, async () => {
  const { client, lawyer, at } = await setup()
  await say(client, at, 'one'); await say(client, at, 'two')
  const m = (await api.call(lawyer, 'GET', `${at}/messages`)).body
  assert.equal(m.unread, 2)
  assert.equal((await api.call(client, 'GET', `${at}/messages`)).body.unread, 0)
  const last = m.messages[1].seq
  assert.equal((await api.call(lawyer, 'POST', `${at}/messages/read`, { seq: last + 9999 })).body.lastReadSeq, last)
  assert.equal((await api.call(lawyer, 'POST', `${at}/messages/read`, { seq: 0 })).body.lastReadSeq, last)
  const c = (await api.call(client, 'GET', `${at}/room`)).body.room
  assert.equal(c.chat.otherLastReadSeq, last)
  assert.equal((await api.call(lawyer, 'GET', `${at}/messages`)).body.unread, 0)
})

test('a resent message is one message, one notification', opts, async () => {
  const { client, lawyer, id, at } = await setup()
  const clientMessageId = randomUUID()
  const sent = await Promise.all([1, 2, 3].map(() => say(client, at, 'hello', { clientMessageId })))
  assert.deepEqual(sent.map(r => r.status).sort(), [200, 200, 201])
  assert.equal(new Set(sent.map(r => r.body.message.id)).size, 1)
  await api.pause(200)
  assert.equal(api.pushes.filter(p => p.to.includes(lawyer) && p.data.event === 'chat_message').length, 1)
  const [n] = await api.notices(lawyer, 'chat_message')
  assert.deepEqual({ orderId: n.data.orderId, screen: n.data.screen }, { orderId: id, screen: 'order_chat' })
})

test('unread messages share one bell row until read; each still pushes', opts, async () => {
  const { client, lawyer, at } = await setup()
  const a = await say(client, at, 'a'); await say(client, at, 'b')
  assert.equal((await api.notices(lawyer, 'chat_message')).length, 1)
  await api.call(lawyer, 'POST', `${at}/messages/read`, { seq: a.body.message.seq + 1 })
  await say(client, at, 'c'); await api.pause(200)
  assert.equal((await api.notices(lawyer, 'chat_message')).length, 2)
  assert.equal(api.pushes.filter(p => p.to.includes(lawyer)).length, 3)
})

test('the rate limit is the setting, holds under a burst, and is per person', opts, async () => {
  const { client, lawyer, at } = await setup()
  await api.setting('chat_max_per_minute', 4)
  try {
    const burst = await Promise.all(Array.from({ length: 9 }, (_, i) => say(client, at, `b${i}`)))
    assert.equal(burst.filter(r => r.status === 201).length, 4)
    assert.equal(burst.filter(r => r.status === 429 && r.body.code === 'RATE_LIMITED').length, 5)
    assert.equal((await say(lawyer, at, 'mine')).status, 201)
  } finally { await api.setting('chat_max_per_minute', 20) }
})

test('MUTATION: without the order lock a burst slips past the rate limit', opts, async () => {
  await api.withMutation(`  SELECT * INTO o FROM service_orders WHERE id = p_order_id FOR UPDATE;
  v_role := CASE p_sender_id`, `  SELECT * INTO o FROM service_orders WHERE id = p_order_id;
  v_role := CASE p_sender_id`, async () => {
    const { client, id } = await setup()
    const send = `SELECT order_room_send('${id}','${client}','x',NULL,'{}',NULL,NULL,1)->>'ok';`
    const first = await api.hold(send)
    assert.deepEqual(await api.sql(send), ['true'], 'the original bug')
    assert.match((await first.done).out, /^true/)
  })
})

for (const status of ['completed', 'cancelled', 'refunded']) {
  test(`a ${status} order's room is read-only`, opts, async () => {
    const { client, lawyer, at } = await setup(status)
    assert.equal((await say(client, at, 'hi')).body.code, 'ROOM_CLOSED')
    assert.equal((await api.call(lawyer, 'POST', `${at}/attachment`, file(PDF, 'a.pdf'))).body.code, 'ROOM_CLOSED')
    assert.equal((await api.call(client, 'POST', `${at}/call/token`, {})).body.code, 'ROOM_CLOSED')
    assert.equal((await api.call(lawyer, 'POST', `${at}/addons`, { amountPaise: 500, note: 'x' })).status, 409)
    const r = await api.call(client, 'GET', `${at}/messages`)
    assert.equal(r.status, 200); assert.equal(r.body.readOnly, true)
  })
}

test('a file is sent by its id, only by who uploaded it, only in its own room', opts, async () => {
  const a = await setup(); const b = await setup()
  const up = await api.call(a.client, 'POST', `${a.at}/attachment`, file(PDF, 'deed.pdf'))
  assert.equal(up.status, 201)
  const { fileId } = up.body
  assert.equal((await api.call(b.client, 'POST', `${b.at}/messages`, { fileId })).body.code, 'FILE_NOT_FOUND')
  assert.equal((await api.call(a.lawyer, 'POST', `${a.at}/messages`, { fileId })).body.code, 'FILE_NOT_FOUND')
  const sent = await api.call(a.client, 'POST', `${a.at}/messages`, { fileId })
  assert.equal(sent.status, 201); assert.equal(sent.body.message.attachment.name, 'deed.pdf')
  assert.match(sent.body.message.attachment.url, new RegExp(`orders/${a.id}/chat/`))
  // The hole this replaces: naming a storage path got you a link to any document.
  const path = await api.call(a.client, 'POST', `${a.at}/messages`, { attachmentPath: `orders/${b.id}/deliverable-1.pdf` })
  assert.equal(path.status, 400)
})

test('a file is judged by its contents, not its label', opts, async () => {
  const { client, at } = await setup()
  const r = await api.call(client, 'POST', `${at}/attachment`, file(Buffer.from('<html>'), 'a.pdf'))
  assert.equal(r.status, 415)
  const big = await api.call(client, 'POST', `${at}/attachment`, file(Buffer.alloc(15 * 1024 * 1024 + 1, 1), 'a.pdf'))
  assert.equal(big.status, 413)
})

// ── Calls ────────────────────────────────────────────────────────────────────

const token = (who: string, at: string, body = {}) => api.call(who, 'POST', `${at}/call/token`, body)

test('a call rings once, starts when answered, and both join the same channel', opts, async () => {
  const { client, lawyer, id, at } = await setup()
  const ring = (await token(lawyer, at)).body
  assert.equal(ring.status, 'ringing'); assert.equal(ring.remainingSeconds, 900); assert.ok(ring.tokenExpiresInSeconds <= 180)
  await token(lawyer, at)
  await api.pause(200)
  assert.equal(api.pushes.filter(p => p.to.includes(client) && p.data.screen === 'order_call' && p.data.orderId === id).length, 1)
  assert.equal((await api.call(client, 'GET', `${at}/call`)).body.call.startedByMe, false)
  const answer = (await token(client, at)).body
  assert.equal(answer.status, 'active'); assert.equal(answer.callId, ring.callId); assert.equal(answer.channel, ring.channel)
  assert.notEqual(answer.uid, ring.uid)
})

test('the allowance is the order\'s own, spans calls, and then calls are refused', opts, async () => {
  const { client, lawyer, id, at } = await setup('in_progress', { freeMinutes: 2 })
  const { callId } = (await token(client, at)).body; await token(lawyer, at)
  await api.sql(`UPDATE order_calls SET started_at = now() - interval '90 seconds', expires_at = now() + interval '30 seconds' WHERE id='${callId}';`)
  const renewed = (await token(client, at, { callId })).body
  assert.ok(renewed.tokenExpiresInSeconds <= 30, 'no token outlives the free minutes')
  assert.equal((await api.call(lawyer, 'POST', `${at}/call/${callId}/end`, {})).body.durationSeconds, 90)
  // Renewing after the other side hung up must not ring them again.
  assert.equal((await token(client, at, { callId })).body.code, 'CALL_ENDED')
  const next = (await token(client, at)).body
  assert.equal(next.remainingSeconds, 30); assert.notEqual(next.channel, renewed.channel); await token(lawyer, at)
  await api.sql(`UPDATE order_calls SET started_at = now() - interval '60 seconds', expires_at = now() - interval '30 seconds' WHERE id='${next.callId}';`)
  assert.equal((await token(client, at)).body.code, 'FREE_MINUTES_USED')
  assert.equal(await api.number(`SELECT sum(duration_seconds) FROM order_calls WHERE order_id='${id}';`), 120)
  assert.equal((await api.call(client, 'GET', `${at}/room`)).body.room.call.available, false)
})

test('a killed app stops the clock when its token lapses; an unanswered ring costs nothing', opts, async () => {
  const { client, lawyer, at } = await setup()
  const { callId } = (await token(client, at)).body; await token(lawyer, at)
  await api.sql(`UPDATE order_calls SET started_at = now() - interval '300 seconds', client_token_expires_at = now() - interval '200 seconds' WHERE id='${callId}';`)
  assert.equal((await api.call(lawyer, 'GET', `${at}/call`)).body.remainingSeconds, 800)
  const ring = (await token(client, at)).body
  await api.sql(`UPDATE order_calls SET created_at = now() - interval '2 minutes' WHERE id='${ring.callId}';`)
  assert.deepEqual((await api.call(client, 'GET', `${at}/call`)).body, { remainingSeconds: 800, call: null })
})

test('hanging up early but staying on the line is counted when Agora reports the channel empty', opts, async () => {
  const { client, lawyer, at } = await setup()
  const { callId, channel } = (await token(client, at)).body; await token(lawyer, at)
  await api.sql(`UPDATE order_calls SET started_at = now() - interval '100 seconds' WHERE id='${callId}';`)
  await api.call(client, 'POST', `${at}/call/${callId}/end`, {})
  await api.sql(`UPDATE order_calls SET duration_seconds = 5, ended_at = started_at + interval '5 seconds' WHERE id='${callId}';`)
  assert.equal((await api.channelEmptied(channel, Math.floor(Date.now() / 1000))).status, 200)
  const secs = (await api.row('order_calls', callId)).duration_seconds
  assert.ok(secs >= 97 && secs <= 105, `counted ${secs}`)
})

test('the allowance comes from the setting only when the order has no snapshot', opts, async () => {
  await api.setting('order_call_free_minutes', 3)
  try {
    assert.equal((await api.call(...callArgs(await setup('in_progress', { freeMinutes: null })))).body.remainingSeconds, 180)
    assert.equal((await api.call(...callArgs(await setup()))).body.remainingSeconds, 900)
  } finally { await api.setting('order_call_free_minutes', 15) }
})
const callArgs = (s: Awaited<ReturnType<typeof setup>>): [string, string, string] => [s.client, 'GET', `${s.at}/call`]

// ── Filing details ───────────────────────────────────────────────────────────

test('filing details: never the client, ciphertext at rest, every look on record', opts, async () => {
  const { client, lawyer, id, at } = await setup()
  const admin = await api.account('admin')
  const data = { pan: 'ABCDE1234F', witnesses: 2 }
  assert.equal((await api.call(client, 'PUT', `${at}/filing-details`, { data })).status, 403)
  assert.equal((await api.call(lawyer, 'PUT', `${at}/filing-details`, { data })).status, 200)
  assert.equal((await api.call(client, 'GET', `${at}/filing-details`)).status, 403)
  for (const path of ['', '/room', '/messages']) assert.doesNotMatch(JSON.stringify((await api.call(client, 'GET', at + path)).body), /ABCDE1234F/)
  assert.doesNotMatch((await api.sql(`SELECT row_to_json(f) FROM order_filing_details f WHERE order_id='${id}';`))[0], /ABCDE1234F/)
  assert.deepEqual((await api.call(lawyer, 'GET', `${at}/filing-details`)).body.filingDetails, data)
  assert.deepEqual((await api.call(admin, 'GET', `${at}/filing-details`)).body.filingDetails, data)
  assert.equal(await api.number(`SELECT count(*) FROM audit_log WHERE entity_id='${id}' AND action='VIEW_FILING_DETAILS';`), 2)
  await api.sql(`UPDATE service_orders SET doc_status='completed' WHERE id='${id}';`)
  assert.equal((await api.call(lawyer, 'GET', `${at}/filing-details`)).body.code, 'ORDER_NOT_ACTIVE')
})

test('with no encryption key nothing is stored', opts, async () => {
  const { lawyer, id, at } = await setup()
  const key = process.env.FIELD_ENCRYPTION_KEY
  delete process.env.FIELD_ENCRYPTION_KEY
  try { assert.equal((await api.call(lawyer, 'PUT', `${at}/filing-details`, { data: { pan: 'X' } })).status, 500) } finally { process.env.FIELD_ENCRYPTION_KEY = key }
  assert.equal(await api.number(`SELECT count(*) FROM order_filing_details WHERE order_id='${id}';`), 0)
})

// ── Admin ────────────────────────────────────────────────────────────────────

test('the chat is revealed only while disputed, only to an admin, and never unrecorded', opts, async () => {
  const { client, id, at } = await setup('delivered')
  const admin = await api.account('admin')
  await say(client, at, 'ring 9876543210')
  const reveal = (who: string, reason = 'client dispute') => api.call(who, 'POST', `/api/admin/orders/${id}/reveal-chat`, { reason })
  const message = (await api.sql(`SELECT id FROM order_room_messages WHERE order_id='${id}';`))[0]
  assert.equal((await reveal(admin)).body.code, 'NOT_DISPUTED')
  assert.equal((await api.call(admin, 'GET', `/api/admin/order-messages/${message}/reveal`)).body.code, 'NOT_DISPUTED')
  await api.call(client, 'POST', `${at}/report-problem`, { reason: 'wrong names' })
  assert.equal((await reveal(client)).status, 403)
  assert.equal((await reveal(admin, '')).status, 400)
  const r = await reveal(admin)
  assert.equal(r.body.messages[0].original, 'ring 9876543210')
  await reveal(admin)
  assert.equal(await api.number(`SELECT count(*) FROM audit_log WHERE entity_id='${id}' AND action='REVEAL_ORDER_CHAT' AND admin_id='${admin}';`), 2)
  assert.equal((await api.call(admin, 'POST', `${at}/messages`, { content: 'hi' })).body.code, 'ADMIN_NOT_ALLOWED')
  await api.sql(`ALTER TABLE audit_log RENAME TO audit_log_off; NOTIFY pgrst, 'reload schema';`)
  try {
    const blind = await reveal(admin)
    assert.equal(blind.status, 500); assert.doesNotMatch(JSON.stringify(blind.body), /98765/)
  } finally { await api.sql(`ALTER TABLE audit_log_off RENAME TO audit_log; NOTIFY pgrst, 'reload schema';`); await api.pause(500) }
})

test('admins edit the business numbers; bad ones change nothing', opts, async () => {
  const admin = await api.account('admin')
  const put = (body: unknown, who = admin) => api.call(who, 'PUT', '/api/admin/settings', body)
  assert.equal((await put({ addon_min_paise: 99 })).status, 400)
  assert.equal((await put({ addon_min_paise: 500 }, await api.account('lawyer'))).status, 403)
  assert.equal((await put({ addon_min_paise: 500 })).body.settings.addon_min_paise, 500)
  const { lawyer, at } = await setup()
  const low = await api.call(lawyer, 'POST', `${at}/addons`, { amountPaise: 499, note: 'stamp' })
  assert.equal(low.body.code, 'BELOW_MINIMUM'); assert.equal(low.body.minPaise, 500)
  assert.equal((await put({ addon_min_paise: 100 })).status, 200)
  assert.equal((await api.call(lawyer, 'POST', `${at}/addons`, { amountPaise: 100, note: 'stamp' })).status, 201)
})

// ── Notifications ────────────────────────────────────────────────────────────

test('every step of an order notifies once, with where to go', opts, async () => {
  const { client, lawyer, id, at } = await setup('new')
  await api.call(lawyer, 'POST', `${at}/accept`); await api.call(lawyer, 'POST', `${at}/start`)
  await api.call(lawyer, 'POST', `${at}/request-input`)
  const doubled = await Promise.all([1, 2].map(() => api.call(lawyer, 'POST', `${at}/deliver`, file(PDF, 'deed.pdf'))))
  assert.deepEqual(doubled.map(r => r.status).sort(), [200, 409])
  await Promise.all([1, 2].map(() => api.call(client, 'POST', `${at}/approve`)))
  await api.pause(300)
  const events = (await api.notices(client)).map(n => n.data.event)
  assert.deepEqual(events, ['order_accepted', 'order_started', 'order_input_needed', 'order_delivered'])
  assert.deepEqual((await api.notices(lawyer)).map(n => n.data.event), ['order_completed'])
  for (const n of [...await api.notices(client), ...await api.notices(lawyer)]) { assert.equal(n.data.orderId, id); assert.ok(n.data.screen); assert.ok(n.link.includes(id)) }
  assert.equal(api.pushes.filter(p => p.to.includes(client)).length, 4)
  assert.equal(api.pushes.find(p => p.to.includes(lawyer)).data.orderId, id)
  const list = (await api.call(client, 'GET', '/api/notifications')).body.notifications
  assert.equal(list[0].data.orderId, id)
})
