/** Deleting an account keeps the books and removes the person. Over HTTP against a real database. [BUG-027] */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { dockerUp, opts, startApi, type Api } from '../testSupport/realApi'

let api: Api, admin: string
before(async () => { if (dockerUp) { api = await startApi('p2del'); admin = await api.account('admin') } }, { timeout: 300_000 })
after(async () => { await api?.stop() }, { timeout: 60_000 })

const remove = (id: string) => api.call(admin, 'DELETE', `/api/admin/accounts/${id}`, { confirmEmail: `${id}@test.local`, reason: 'asked to be forgotten' })
const count = (from: string) => api.number(`SELECT count(*) FROM ${from};`)
async function untouched(id: string) {
  assert.equal(await count(`auth.users WHERE id='${id}'`), 1)
  assert.equal(await count(`deleted_accounts WHERE id='${id}'`), 0)
  assert.equal((await api.row('accounts', id)).deleted_at, null)
}
async function refused(id: string, code: string) {
  const r = await remove(id)
  assert.equal(r.status, 409, JSON.stringify(r.body)); assert.equal(r.body.code, code); assert.ok(r.body.error)
  await untouched(id)
}

test('BUG-027: a client with an order still open cannot be deleted', opts, async () => {
  for (const status of ['new', 'accepted', 'in_progress', 'awaiting_client', 'delivered']) {
    const client = await api.account('client'); const lawyer = await api.account('lawyer')
    const order = await api.order({ client, lawyer, status })
    await refused(client, 'OPEN_ORDERS'); await refused(lawyer, 'OPEN_ORDERS')
    assert.equal((await api.row('service_orders', order)).account_id, client)
  }
})

test('BUG-027: money still owed, either way, stops it too', opts, async () => {
  await refused(await api.account('client', { wallet: 250 }), 'WALLET_NOT_EMPTY')

  const owed = await api.account('client'); const lawyer = await api.account('lawyer')
  const cancelled = await api.order({ client: owed, lawyer, status: 'cancelled' })
  await api.sql(`UPDATE service_orders SET full_refund_due=true WHERE id='${cancelled}';`)
  await refused(owed, 'REFUND_DUE')

  const paying = await api.account('client')
  await api.sql(`INSERT INTO order_checkouts (id, account_id, lawyer_id, service_slug, price_paise) VALUES ('${randomUUID()}','${paying}','${lawyer}','affidavit-drafting',50000);`)
  await refused(paying, 'PAYMENT_IN_PROGRESS')
  const toppingUp = await api.account('client')
  await api.sql(`INSERT INTO wallet_topups (account_id, razorpay_order_id, amount_paise) VALUES ('${toppingUp}','order_t1',50000);`)
  await refused(toppingUp, 'PAYMENT_IN_PROGRESS')

  const calling = await api.account('client')
  await api.sql(`INSERT INTO consultations (client_id, lawyer_id, type, status, fee_per_minute) VALUES ('${calling}','${lawyer}','chat','in_progress',10);`)
  await refused(calling, 'LIVE_CONSULTATION')

  const earned = await api.account('lawyer')
  await api.sql(`INSERT INTO consultations (client_id, lawyer_id, type, status, fee_per_minute, lawyer_earnings) VALUES ('${owed}','${earned}','chat','completed',10,80);`)
  await refused(earned, 'EARNINGS_DUE')
  const drafted = await api.account('lawyer')
  await api.order({ client: owed, lawyer: drafted, status: 'completed' })
  await refused(drafted, 'EARNINGS_DUE')
  const queued = await api.account('lawyer')
  await api.sql(`INSERT INTO payouts (lawyer_id, period_start, period_end, status) VALUES ('${queued}','2026-01-01','2026-01-31','held');`)
  await refused(queued, 'EARNINGS_DUE')
})

test('BUG-027: a client with nothing open is forgotten, and the records stay', opts, async () => {
  const client = await api.account('client', { wallet: 0 }); const lawyer = await api.account('lawyer')
  await api.sql(`UPDATE accounts SET email='${client}@test.local', phone='+91${client.slice(0, 8)}', first_name='Asha', last_name='Rao' WHERE id='${client}';`)
  const order = await api.order({ client, lawyer, status: 'completed' })
  const [consult, chat, message, review] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()]
  await api.sql(`INSERT INTO consultations (id, client_id, lawyer_id, type, status, fee_per_minute, credits_charged_paise, started_at) VALUES ('${consult}','${client}','${lawyer}','chat','completed',10,5000,now());
    INSERT INTO conversations (id, client_id, lawyer_id) VALUES ('${chat}','${client}','${lawyer}');
    INSERT INTO messages (id, conversation_id, sender_id, consultation_id, content) VALUES ('${message}','${chat}','${client}','${consult}','hello');
    INSERT INTO reviews (id, account_id, target_type, target_id, rating) VALUES ('${review}','${client}','lawyer','${lawyer}',5);
    INSERT INTO saved_articles (account_id, kind, slug) VALUES ('${client}','short','x');
    INSERT INTO leads (name, account_id) VALUES ('Asha','${client}');`)

  const r = await remove(client)
  assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.deleted, true); assert.equal(r.body.email, `${client}@test.local`)
  assert.equal(r.body.tables['saved_articles.account_id'], 1)

  for (const [table, id, column] of [['service_orders', order, 'account_id'], ['reviews', review, 'account_id'], ['messages', message, 'sender_id']]) {
    const kept = await api.row(table, id)
    assert.equal(kept[column], null, table); assert.ok(kept.anonymized_at, table)
  }
  assert.equal((await api.row('consultations', consult)).credits_charged_paise, 5000)
  assert.equal(await count(`wallet_transactions t JOIN wallets w ON w.id=t.wallet_id WHERE w.account_id='${client}'`), 1)
  const a = await api.row('accounts', client)
  assert.deepEqual([a.email, a.phone, a.status, a.free_credit_paise, a.first_name], [null, null, 'suspended', 0, 'Deleted']); assert.ok(a.deleted_at)
  assert.equal(await count(`auth.users WHERE id='${client}'`), 0)
  for (const table of ['device_push_tokens', 'saved_articles', 'leads']) assert.equal(await count(`${table} WHERE account_id='${client}'`), 0, table)
  const tomb = await api.row('deleted_accounts', client)
  assert.deepEqual([tomb.email, tomb.reason, tomb.deleted_by, tomb.first_name], [`${client}@test.local`, 'asked to be forgotten', admin, 'Asha'])

  // The lawyer's side still opens.
  const theirs = await api.call(lawyer, 'GET', `/api/orders/${order}`)
  assert.equal(theirs.status, 200)
  const messages = await api.call(lawyer, 'GET', `/api/consultations/${consult}/messages`)
  assert.equal(messages.status, 200); assert.equal(messages.body.messages[0].content, 'hello')
  assert.equal((await api.call(null, 'GET', `/api/lawyers/${lawyer}`)).body.lawyer.reviewCount, 1)
  // And the person is in no list.
  for (const list of ['accounts', 'clients']) {
    const ids = (await api.call(admin, 'GET', `/api/admin/${list}?pageSize=100`)).body[list].map((x: any) => x.id)
    assert.ok(ids.length > 0); assert.ok(!ids.includes(client), list)
  }
  assert.equal((await remove(client)).status, 404)
})

test('BUG-027: a lawyer who is owed nothing leaves no papers behind', opts, async () => {
  const lawyer = await api.account('lawyer'); const client = await api.account('client')
  await api.offering(lawyer, 500)
  await api.sql(`UPDATE lawyer_profiles SET first_name='Vikram', email='v@test.local', pan_number='ABCDE1234F', bar_council_number='D/1/2020', govt_id_url='${lawyer}/govt_id-1.png', bio='b', is_online=true WHERE account_id='${lawyer}';
    INSERT INTO lawyer_bank_details (lawyer_id, account_holder_name) VALUES ('${lawyer}','Vikram');
    INSERT INTO payouts (lawyer_id, period_start, period_end, status) VALUES ('${lawyer}','2026-01-01','2026-01-31','paid');
    INSERT INTO reviews (account_id, target_type, target_id, rating) VALUES ('${client}','lawyer','${lawyer}',5);`)
  const r = await remove(lawyer)
  assert.equal(r.status, 200, JSON.stringify(r.body))
  const p = JSON.parse((await api.sql(`SELECT row_to_json(l) FROM lawyer_profiles l WHERE account_id='${lawyer}';`))[0])
  assert.deepEqual([p.first_name, p.last_name, p.email, p.pan_number, p.govt_id_url, p.bio, p.is_online, p.verification_status], ['Deleted', 'account', null, null, null, null, false, 'suspended'])
  assert.notEqual(p.bar_council_number, 'D/1/2020')
  assert.equal(await count(`lawyer_bank_details WHERE lawyer_id='${lawyer}'`), 0)
  assert.equal(await count(`lawyer_document_offerings WHERE lawyer_id='${lawyer}'`), 0)
  assert.equal(await count(`payouts WHERE lawyer_id='${lawyer}'`), 1)
  assert.equal(await count(`reviews WHERE target_id='${lawyer}' AND account_id='${client}'`), 1)
  assert.equal((await api.call(null, 'GET', `/api/lawyers/${lawyer}`)).status, 404)
  const listed = (await api.call(admin, 'GET', '/api/admin/lawyers?status=all&pageSize=100')).body.lawyers.map((x: any) => x.account_id)
  assert.ok(!listed.includes(lawyer))
})

test('BUG-027: removing a login in the Supabase dashboard no longer takes the records with it', opts, async () => {
  const client = await api.account('client'); const lawyer = await api.account('lawyer')
  const order = await api.order({ client, lawyer, status: 'completed' })
  await api.sql(`DELETE FROM auth.users WHERE id='${client}';`)
  assert.equal((await api.row('service_orders', order)).account_id, client)
  // What is left can still be finished off from the portal, by its own email.
  await api.sql(`UPDATE accounts SET email='${client}@test.local' WHERE id='${client}';`)
  assert.equal((await remove(client)).status, 200)
  assert.equal((await api.row('service_orders', order)).account_id, null)
})

test('BUG-027: a deletion cut short after the records can be finished', opts, async () => {
  const client = await api.account('client')
  await api.sql(`SELECT account_anonymize('${client}', '${client}@test.local', 'first try', '${admin}', NULL);`)
  assert.equal(await count(`auth.users WHERE id='${client}'`), 1)
  assert.equal((await remove(client)).status, 200)
  assert.equal(await count(`auth.users WHERE id='${client}'`), 0)
  assert.equal((await api.row('deleted_accounts', client)).reason, 'first try')
})

test('BUG-027: the guards still hold, and a deleted admin is not counted as one', opts, async () => {
  const other = await api.account('admin')
  assert.equal((await api.call(admin, 'DELETE', `/api/admin/accounts/${other}`, { confirmEmail: 'wrong@test.local', reason: 'testing' })).status, 400)
  assert.equal((await remove(admin)).status, 400)
  assert.equal((await remove(other)).status, 200)
  const third = await api.account('admin')
  await api.sql(`UPDATE accounts SET role='client' WHERE id='${third}';`)
  // Only the caller is left, so nobody else may delete the last one.
  assert.equal(await count(`accounts WHERE role='admin' AND deleted_at IS NULL`), 1)
  assert.equal((await api.call(null, 'DELETE', `/api/admin/accounts/${third}`, {})).status, 401)
})

test('BUG-027: an order whose client is gone cannot be refunded in coins to nobody', opts, async () => {
  const client = await api.account('client'); const lawyer = await api.account('lawyer')
  const order = await api.order({ client, lawyer, status: 'completed' })
  assert.equal((await remove(client)).status, 200)
  const r = await api.call(admin, 'POST', `/api/admin/orders/${order}/refund`, { reason: 'goodwill' })
  assert.ok(r.status >= 400 && r.status < 500, String(r.status)); assert.match(r.body.error, /deleted/i)
  const row = await api.row('service_orders', order)
  assert.equal(row.refund_amount_paise ?? 0, 0); assert.equal(row.earning_hold, false)
})

test('BUG-015: checkouts nobody paid for are cleared after a month', opts, async () => {
  const client = await api.account('client')
  const add = async (days: number) => { const id = randomUUID(); await api.sql(`INSERT INTO order_checkouts (id, account_id, lawyer_id, service_slug, price_paise, created_at) VALUES ('${id}','${client}','${client}','x',100, now() - interval '${days} days');`); return id }
  const [old, recent] = [await add(31), await add(29)]
  await api.job('retention')
  assert.equal(await count(`order_checkouts WHERE id='${old}'`), 0); assert.equal(await count(`order_checkouts WHERE id='${recent}'`), 1)
})
