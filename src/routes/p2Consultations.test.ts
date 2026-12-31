/** The P2 batch's consultation fixes, over HTTP against a real database. */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { dockerUp, opts, startApi, type Api } from '../testSupport/realApi'

let api: Api
before(async () => { if (dockerUp) api = await startApi('p2con') }, { timeout: 300_000 })
after(async () => { await api?.stop() }, { timeout: 60_000 })

/** A consultation at ₹10 a minute, paid from coins. */
async function consultation(o: { client?: string; lawyer?: string; status?: string; startedSecondsAgo?: number | null; heldRupees?: number; chargedRupees?: number; earnings?: number } = {}) {
  const client = o.client ?? await api.account('client', { wallet: 1000 }); const lawyer = o.lawyer ?? await api.account('lawyer')
  const id = randomUUID()
  const started = o.startedSecondsAgo === undefined ? 60 : o.startedSecondsAgo
  await api.sql(`INSERT INTO consultations (id, client_id, lawyer_id, type, status, payment_status, fee_per_minute, credits_held_paise, credits_charged_paise, lawyer_earnings, started_at)
    VALUES ('${id}','${client}','${lawyer}','chat','${o.status ?? 'in_progress'}','credits',10,${(o.heldRupees ?? 300) * 100},
      ${o.chargedRupees === undefined ? 'NULL' : o.chargedRupees * 100},${o.earnings ?? 'NULL'},${started === null ? 'NULL' : `now() - interval '${started} seconds'`});`)
  return { id, client, lawyer }
}

// ── BUG-011: who may review a lawyer ─────────────────────────────────────────

test('BUG-011: only a consultation that really happened can be reviewed', opts, async () => {
  const review = (c: { client: string }, targetId: string, targetType: string) =>
    api.call(c.client, 'POST', '/api/consultations/review', { targetId, targetType, rating: 1 })
  for (const [status, startedSecondsAgo] of [['cancelled', null], ['pending', null], ['in_progress', 60], ['completed', null]] as const) {
    const c = await consultation({ status, startedSecondsAgo })
    assert.equal((await review(c, c.lawyer, 'lawyer')).status, 403, `${status} lawyer`)
    assert.equal((await review(c, c.id, 'consultation')).status, 403, `${status} consultation`)
    assert.equal(await api.number(`SELECT count(*) FROM reviews WHERE account_id='${c.client}';`), 0)
  }
  const done = await consultation({ status: 'completed' })
  assert.equal((await review(done, done.lawyer, 'lawyer')).status, 201)
  assert.equal((await review(done, done.id, 'consultation')).status, 201)
})

// ── BUG-012: the rating on the lawyer's own dashboard ────────────────────────

test('BUG-012: the dashboard rating is what clients said about the lawyer, as on the public profile', opts, async () => {
  const lawyer = await api.account('lawyer'); const other = await api.account('lawyer'); const [a, b] = [await api.account('client'), await api.account('client')]
  const none = (await api.call(lawyer, 'GET', '/api/lawyers/me/stats')).body
  assert.equal(none.avgRating, null); assert.equal(none.reviewCount, 0)
  await api.sql(`INSERT INTO reviews (account_id, target_type, target_id, rating) VALUES
    ('${a}','lawyer','${lawyer}',5), ('${b}','lawyer','${lawyer}',4), ('${lawyer}','lawyer','${other}',1);`)
  const order = await api.order({ client: a, lawyer, status: 'completed' })
  await api.sql(`UPDATE service_orders SET rating=3, rated_at=now() WHERE id='${order}';`)
  const { avgRating, reviewCount } = (await api.call(lawyer, 'GET', '/api/lawyers/me/stats')).body
  assert.deepEqual({ avgRating, reviewCount }, { avgRating: 4, reviewCount: 3 })
  const shown = (await api.call(null, 'GET', `/api/lawyers/${lawyer}`)).body.lawyer
  assert.deepEqual([shown.rating, shown.reviewCount], [4, 3])
})

// ── BUG-016: long chats ──────────────────────────────────────────────────────

test('BUG-016: a chat shows its newest 100 messages, and the rest page by page', opts, async () => {
  const c = await consultation({ heldRupees: 900 })
  const read = (q = '') => api.call(c.client, 'GET', `/api/consultations/${c.id}/messages${q}`)
  const { conversationId } = (await read()).body
  // Six sent at each instant, so a page can end in the middle of a tie.
  await api.sql(`INSERT INTO messages (conversation_id, sender_id, consultation_id, content, created_at)
    SELECT '${conversationId}', '${c.client}', '${c.id}', 'm' || n, now() - interval '1 hour' + (n / 6) * interval '1 second' FROM generate_series(1, 600) n;`)

  const latest = (await read()).body
  assert.equal(latest.messages.length, 100); assert.equal(latest.hasMore, true)
  assert.equal(latest.messages.at(-1).content, 'm600')
  for (const key of ['conversationId', 'selfId', 'status', 'startedAt', 'consultationId', 'secondsRemaining', 'heldMinutes']) assert.ok(key in latest, key)

  const seen = [...latest.messages]
  let page = latest
  while (page.hasMore) {
    page = (await read(`?before=${page.messages[0].id}`)).body
    seen.unshift(...page.messages)
    assert.ok(seen.length <= 600)
  }
  assert.equal(new Set(seen.map(m => m.id)).size, 600)
  const times = seen.map(m => m.created_at); assert.deepEqual(times, [...times].sort())
})

test('BUG-016: a cursor from another chat, or nonsense, is refused', opts, async () => {
  const c = await consultation(); const other = await consultation()
  const sent = await api.call(other.client, 'POST', `/api/consultations/${other.id}/messages`, { content: 'hi' })
  for (const before of [sent.body.message.id, 'nonsense']) {
    assert.equal((await api.call(c.client, 'GET', `/api/consultations/${c.id}/messages?before=${before}`)).status, 400)
  }
})

// ── BUG-030 and BUG-017: one consultation, its note and its cost ─────────────

test("BUG-030: a lawyer's note is kept, and only the lawyer on it can write one", opts, async () => {
  const c = await consultation({ status: 'completed' })
  const put = (as: string, note: unknown) => api.call(as, 'PATCH', `/api/consultations/${c.id}/note`, { note })
  assert.equal((await put(c.lawyer, '  Send the notice by Friday.  ')).status, 200)
  assert.equal((await api.call(c.lawyer, 'GET', `/api/consultations/${c.id}`)).body.postCallNote, 'Send the notice by Friday.')
  assert.equal((await api.call(c.lawyer, 'GET', '/api/consultations/lawyer?status=completed')).body[0].postCallNote, 'Send the notice by Friday.')
  assert.equal((await put(await api.account('lawyer'), 'x')).status, 403)
  assert.equal((await put(c.client, 'x')).status, 403)
  assert.equal((await put(c.lawyer, 'x'.repeat(2001))).status, 400)
  assert.equal((await put(c.lawyer, 7)).status, 400)
  assert.equal((await api.row('consultations', c.id)).post_call_note, 'Send the notice by Friday.')
  assert.equal((await put(c.lawyer, '')).status, 200)
  assert.equal((await api.row('consultations', c.id)).post_call_note, null)
  assert.equal((await api.call(c.lawyer, 'PATCH', `/api/consultations/${randomUUID()}/note`, { note: 'x' })).status, 404)
})

test('BUG-030: the note the website sends with "mark complete" is kept too', opts, async () => {
  const c = await consultation()
  assert.equal((await api.call(c.lawyer, 'PATCH', `/api/consultations/${c.id}/complete`, { postCallNote: 'All done' })).status, 200)
  const row = await api.row('consultations', c.id)
  assert.equal(row.status, 'completed'); assert.equal(row.post_call_note, 'All done')
})

test("BUG-030: a client ending the call cannot write the lawyer's note", opts, async () => {
  const c = await consultation()
  await api.call(c.client, 'PATCH', `/api/consultations/${c.id}/complete`, { postCallNote: 'forged' })
  assert.equal((await api.row('consultations', c.id)).post_call_note, null)
})

test('BUG-017: an active consultation says what it has cost so far, and ending it charges that', opts, async () => {
  const c = await consultation({ startedSecondsAgo: 91 }) // two minutes, now that minutes are whole
  const get = async (as = c.client) => api.call(as, 'GET', `/api/consultations/${c.id}`)
  const live = (await get()).body
  assert.equal(live.status, 'active'); assert.equal(live.charged_paise, 2000)
  assert.equal((await get(c.lawyer)).body.charged_paise, 2000)
  await api.call(c.client, 'POST', `/api/consultations/${c.id}/end`)
  const done = (await get()).body
  assert.equal(done.status, 'completed'); assert.equal(done.charged_paise, 2000)
  assert.equal((await get(await api.account('client'))).status, 403)
  assert.equal((await api.call(null, 'GET', `/api/consultations/${c.id}`)).status, 401)
})

test('BUG-017: it never shows more than was set aside, and says when that has run out', opts, async () => {
  const c = await consultation({ startedSecondsAgo: 330, heldRupees: 50 })
  const { status, charged_paise } = (await api.call(c.client, 'GET', `/api/consultations/${c.id}`)).body
  assert.deepEqual({ status, charged_paise }, { status: 'exhausted', charged_paise: 5000 })
  const ringing = await consultation({ status: 'pending', startedSecondsAgo: null })
  const r = (await api.call(ringing.client, 'GET', `/api/consultations/${ringing.id}`)).body
  assert.deepEqual([r.status, r.charged_paise], ['pending', 0])
  // The named lists still answer as themselves.
  assert.ok(Array.isArray((await api.call(c.client, 'GET', '/api/consultations/my')).body.consultations))
  assert.equal((await api.call(c.client, 'GET', '/api/consultations/not-an-id')).status, 404)
})

// ── BUG-046: what history gives away ─────────────────────────────────────────

test('BUG-046: history has what the apps show and nothing internal', opts, async () => {
  const c = await consultation({ status: 'completed', chargedRupees: 100, earnings: 40 })
  const { consultations: [row], pagination } = (await api.call(c.client, 'GET', '/api/consultations/my')).body
  assert.deepEqual(Object.keys(row).sort(), ['created_at', 'credits_charged_paise', 'ended_at', 'fee_per_minute', 'id', 'lawyer_id', 'platform_fee_paise', 'started_at', 'status', 'type'])
  assert.equal(row.credits_charged_paise, 10_000); assert.equal(pagination.total, 1)
})
