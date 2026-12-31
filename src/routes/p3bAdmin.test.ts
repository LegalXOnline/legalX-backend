/** The P3b admin and account batch over HTTP against a real database. */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { dockerUp, opts, startApi, type Api } from '../testSupport/realApi'

let api: Api, admin: string
before(async () => { if (dockerUp) { api = await startApi('p3badmin'); admin = await api.account('admin') } }, { timeout: 300_000 })
after(async () => { await api?.stop() }, { timeout: 60_000 })

const as = (who: string | null, method: string, path: string, body?: unknown) => api.call(who, method, path, body)
const audits = async (entity: string, action: string) =>
  (await api.sql(`SELECT row_to_json(a) FROM audit_log a WHERE entity_id='${entity}' AND action='${action}' ORDER BY created_at;`)).map(r => JSON.parse(r))

// ── Document orders ──────────────────────────────────────────────────────────

test('BUG-006: the list is filtered by the real stage, and shows it', opts, async () => {
  const client = await api.account('client'); const lawyer = await api.account('lawyer')
  const stages = ['new', 'accepted', 'in_progress', 'completed', 'cancelled']
  const ids = new Map<string, string>()
  for (const status of stages) ids.set(status, await api.order({ client, lawyer, status }))
  const list = async (q: string) => (await as(admin, 'GET', `/api/admin/documents?pageSize=100${q}`)).body
  for (const s of stages) {
    const { orders, total } = await list(`&doc_status=${s}`)
    assert.deepEqual(orders.map((o: any) => [o.id, o.doc_status]), [[ids.get(s), s]]); assert.equal(total, 1)
  }
  assert.deepEqual((await list('&doc_status=refunded')).orders, [])
  assert.equal((await list('&doc_status=all')).total, 5)
  assert.deepEqual((await list('')).orders.map((o: any) => o.doc_status).sort(), ['accepted', 'in_progress', 'new'], 'work under way, when none is named')
  assert.equal((await as(admin, 'GET', '/api/admin/documents?doc_status=in_review')).status, 400)
  assert.equal((await as(client, 'GET', '/api/admin/documents')).status, 403)
})

test('BUG-057b: two admins cancel at once, and it is cancelled and refunded once', opts, async () => {
  const client = await api.account('client', { wallet: 0 }); const lawyer = await api.account('lawyer')
  const id = await api.order({ client, lawyer, status: 'accepted' })
  const rs = await Promise.all([1, 2, 3].map(() => as(admin, 'POST', `/api/admin/orders/${id}/cancel`)))
  assert.deepEqual(rs.map(r => r.status).sort(), [200, 409, 409], JSON.stringify(rs))
  assert.equal(await api.number(`SELECT count(*) FROM order_status_history WHERE order_id='${id}' AND status='cancelled';`), 1)
  assert.equal((await audits(id, 'CANCEL_ORDER')).length, 1)
})

test('BUG-057b: an order that moves on while the admin is cancelling is left as it is', opts, async () => {
  const client = await api.account('client'); const lawyer = await api.account('lawyer')
  const id = await api.order({ client, lawyer, status: 'delivered' })
  // Completed by somebody else between the admin's read and write.
  const { done } = await api.hold(`UPDATE service_orders SET doc_status='completed' WHERE id='${id}';`)
  const r = await as(admin, 'POST', `/api/admin/orders/${id}/cancel`); await done
  assert.equal(r.status, 409); assert.equal(r.body.code, 'ORDER_CHANGED')
  const o = await api.row('service_orders', id)
  assert.equal(o.doc_status, 'completed'); assert.equal(o.refund_amount_paise ?? 0, 0)
})

// ── Bank details ─────────────────────────────────────────────────────────────

test('BUG-007: a full account number is shown only for a stated reason, which is kept', opts, async () => {
  const { encryptField } = await import('../lib/crypto')
  const lawyer = await api.account('lawyer'); const id = randomUUID()
  await api.sql(`INSERT INTO lawyer_bank_details (lawyer_id, account_holder_name, account_number_enc, account_number_last4, ifsc_code)
      VALUES ('${lawyer}','A','${encryptField('123456789012')}','9012','HDFC0001234');
    INSERT INTO payouts (id, lawyer_id, period_start, period_end, status) VALUES ('${id}','${lawyer}','2026-01-01','2026-01-31','pending');`)
  const read = (q = '') => as(admin, 'GET', `/api/admin/payouts/${id}/bank${q}`)
  for (const q of ['', '?reason=', '?reason=short', `?reason=${encodeURIComponent('   a    b   ')}`]) {
    const r = await read(q); assert.equal(r.status, 400, q); assert.doesNotMatch(JSON.stringify(r.body), /123456789012/)
  }
  assert.equal((await audits(id, 'EXPORT_PAYOUT_BANK')).length, 0)
  const ok = await read(`?reason=${encodeURIComponent('Sending the January payout')}`)
  assert.equal(ok.status, 200); assert.equal(ok.body.bank.accountNumber, '123456789012')
  const [entry] = await audits(id, 'EXPORT_PAYOUT_BANK')
  assert.equal(entry.after_data.reason, 'Sending the January payout'); assert.equal(entry.admin_id, admin)
  assert.doesNotMatch(JSON.stringify(entry), /123456789012/)
})

// ── Support ──────────────────────────────────────────────────────────────────

const TICKET = { category: 'Payments', subject: 'Coins <b>missing</b>', description: 'I paid but no coins arrived.' }
const open = async (client: string) => (await as(client, 'POST', '/api/account/support', TICKET)).body.ticketId as string

test('BUG-008: a new ticket reaches the admins, in the app and by email', opts, async () => {
  const before = api.emails.length
  const id = await open(await api.account('client'))
  const mail = api.emails.slice(before)
  assert.equal(mail.length, 1); assert.match(mail[0]!.subject, /Coins/)
  assert.match(mail[0]!.html, /I paid but no coins arrived/); assert.doesNotMatch(mail[0]!.html, /<b>missing/)
  const mine = (await api.notices(admin)).filter(n => n.data?.ticketId === id)
  assert.equal(mine.length, 1); assert.match(mine[0].message, /Payments/)
})

test('BUG-008: an admin lists, opens and answers it, and the client is told', opts, async () => {
  const client = await api.account('client'); const id = await open(client)
  const list = async (status: string) => (await as(admin, 'GET', `/api/admin/tickets?pageSize=100&status=${status}`)).body.tickets.map((t: any) => t.id)
  assert.ok((await list('open')).includes(id)); assert.ok(!(await list('closed')).includes(id))
  assert.equal((await as(admin, 'GET', '/api/admin/tickets?status=nonsense')).status, 400)

  const reply = (text: unknown, who = admin) => as(who, 'POST', `/api/admin/tickets/${id}/reply`, { message: text })
  assert.equal((await reply('  ')).status, 400); assert.equal((await reply('hi', client)).status, 403)
  assert.equal((await reply('Your coins are in now.')).status, 201)
  assert.ok((await list('in_progress')).includes(id), 'picked up')

  const { ticket } = (await as(admin, 'GET', `/api/admin/tickets/${id}`)).body
  assert.equal(ticket.subject, TICKET.subject); assert.equal(ticket.client.id, client); assert.equal(ticket.status, 'in_progress')
  assert.deepEqual(ticket.messages.map((m: any) => [m.sender, m.body]), [['support', 'Your coins are in now.']])

  const seen = (await as(client, 'GET', '/api/account/support')).body.tickets[0]
  assert.deepEqual(seen.messages.map((m: any) => [m.sender, m.text]), [['Support', 'Your coins are in now.']])
  const told = (await api.notices(client)).filter(n => n.data?.ticketId === id)
  assert.equal(told.length, 1)
  assert.equal((await audits(id, 'REPLY_TICKET')).length, 1)
})

test('BUG-008: a closed ticket takes no reply, and an unknown one is not found', opts, async () => {
  const id = await open(await api.account('client'))
  await api.sql(`UPDATE support_tickets SET status='closed' WHERE id='${id}';`)
  assert.equal((await as(admin, 'POST', `/api/admin/tickets/${id}/reply`, { message: 'hello' })).status, 409)
  for (const [m, p] of [['GET', ''], ['POST', '/reply']] as const) {
    assert.equal((await as(admin, m, `/api/admin/tickets/${randomUUID()}${p}`, m === 'POST' ? { message: 'hello' } : undefined)).status, 404)
  }
})

// ── Deleting your own account ────────────────────────────────────────────────

test('BUG-027/031: with coins left it is refused, and says what to do', opts, async () => {
  const client = await api.account('client', { wallet: 50 })
  const r = await as(client, 'DELETE', '/api/account')
  assert.equal(r.status, 409); assert.equal(r.body.code, 'WALLET_NOT_EMPTY'); assert.match(r.body.error, /^Pehle wallet khali karo/)
  assert.equal((await api.row('accounts', client)).deleted_at, null)
})

test('BUG-027/031: an open order, a refund owed or a live consultation stops it', opts, async () => {
  const lawyer = await api.account('lawyer')
  const setups: Record<string, (c: string) => Promise<unknown>> = {
    OPEN_ORDERS: c => api.order({ client: c, lawyer, status: 'accepted' }),
    REFUND_DUE: async c => api.sql(`UPDATE service_orders SET full_refund_due=true WHERE id='${await api.order({ client: c, lawyer, status: 'cancelled' })}';`),
    LIVE_CONSULTATION: c => api.sql(`INSERT INTO consultations (client_id, lawyer_id, type, status, fee_per_minute) VALUES ('${c}','${lawyer}','chat','in_progress',10);`),
  }
  for (const [code, setup] of Object.entries(setups)) {
    const client = await api.account('client'); await setup(client)
    const r = await as(client, 'DELETE', '/api/account')
    assert.deepEqual([r.status, r.body.code], [409, code]); assert.ok(r.body.error)
    assert.equal((await api.row('accounts', client)).deleted_at, null)
  }
})

test('BUG-027/031: a clean account is emptied of the person, keeps the books, and cannot sign in', opts, async () => {
  const client = await api.account('client', { grant: 100 }); const lawyer = await api.account('lawyer')
  const order = await api.order({ client, lawyer, status: 'completed' })
  const r = await as(client, 'DELETE', '/api/account')
  assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.deleted, true)
  const a = await api.row('accounts', client)
  assert.ok(a.deleted_at); assert.equal(a.first_name, 'Deleted'); assert.equal(a.email, null); assert.equal(a.phone, null)
  const o = await api.row('service_orders', order)
  assert.equal(o.account_id, null); assert.ok(o.anonymized_at)
  assert.equal(await api.number(`SELECT count(*) FROM auth.users WHERE id='${client}';`), 0)
  assert.ok((await as(client, 'GET', '/api/account/support')).status >= 401)
})

test('BUG-027/031: only a client, and only signed in', opts, async () => {
  assert.equal((await as(null, 'DELETE', '/api/account')).status, 401)
  for (const role of ['lawyer', 'admin'] as const) {
    const id = await api.account(role)
    assert.equal((await as(id, 'DELETE', '/api/account')).status, 403)
    assert.equal((await api.row('accounts', id)).deleted_at, null)
  }
})

// ── Suspending an advocate ───────────────────────────────────────────────────

const profile = async (id: string) => JSON.parse((await api.sql(`SELECT row_to_json(p) FROM lawyer_profiles p WHERE account_id='${id}';`))[0]!)
const listed = async (id: string) => (await as(null, 'GET', '/api/lawyers')).body.lawyers.some((l: any) => l.slug === id || l.id === id)

test('BUG-057a: suspended, an advocate is offline and unlisted; made active, they are back', opts, async () => {
  const lawyer = await api.account('lawyer')
  await api.sql(`UPDATE lawyer_profiles SET is_online=true, last_seen_at=now() WHERE account_id='${lawyer}';`)
  assert.equal(await listed(lawyer), true)
  const set = (status: string, who = admin) => as(who, 'PATCH', `/api/admin/lawyers/${lawyer}/status`, { status, reason: 'A complaint' })
  assert.equal((await set('suspended', lawyer)).status, 403); assert.equal((await set('gone')).status, 400)

  assert.equal((await set('suspended')).status, 200)
  const p = await profile(lawyer)
  assert.deepEqual([p.verification_status, p.is_online, p.last_seen_at], ['suspended', false, null])
  assert.equal(await listed(lawyer), false)
  assert.equal((await as(lawyer, 'GET', '/api/account/support')).status, 403, 'the API gate refuses them')

  assert.equal((await set('active')).status, 200)
  assert.equal(await listed(lawyer), true)
  assert.equal((await profile(lawyer)).is_online, false, 'they go online themselves')
  assert.equal((await audits(lawyer, 'SUSPEND_LAWYER')).length, 1); assert.equal((await audits(lawyer, 'REINSTATE_LAWYER')).length, 1)
  assert.equal((await as(admin, 'PATCH', `/api/admin/lawyers/${randomUUID()}/status`, { status: 'active' })).status, 404)
})

test('BUG-057a: making one active never verifies an advocate nobody verified', opts, async () => {
  const lawyer = await api.account('lawyer')
  await api.sql(`UPDATE lawyer_profiles SET verification_status='pending' WHERE account_id='${lawyer}';`)
  for (const status of ['suspended', 'active']) assert.equal((await as(admin, 'PATCH', `/api/admin/lawyers/${lawyer}/status`, { status })).status, 200)
  assert.equal((await profile(lawyer)).verification_status, 'pending')
  assert.equal((await api.row('accounts', lawyer)).status, 'active')
})

// ── The directory ────────────────────────────────────────────────────────────

test('BUG-058: when the database fails, the directory says so rather than showing nobody', opts, async () => {
  await api.sql('ALTER TABLE lawyer_profiles RENAME COLUMN avg_rating TO avg_rating_gone;')
  try {
    const r = await as(null, 'GET', '/api/lawyers')
    assert.equal(r.status, 503); assert.equal(r.body.error, 'Service temporarily unavailable'); assert.equal(r.body.lawyers, undefined)
  } finally { await api.sql('ALTER TABLE lawyer_profiles RENAME COLUMN avg_rating_gone TO avg_rating;') }
  assert.equal((await as(null, 'GET', '/api/lawyers')).status, 200)
})
