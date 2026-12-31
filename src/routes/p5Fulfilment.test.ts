/** Delivery by version, acceptance (by the client or by silence), and the payout that
 *  waits for it, over HTTP against a real database. */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { dockerUp, opts, startApi, type Api } from '../testSupport/realApi'

let api: Api, admin: string
before(async () => { if (dockerUp) { api = await startApi('p5'); admin = await api.account('admin') } }, { timeout: 300_000 })
after(async () => { await api?.stop() }, { timeout: 60_000 })

const MB = 1024 * 1024
const pdfOf = (size = 20) => Buffer.concat([Buffer.from('%PDF-1.4 x'), Buffer.alloc(Math.max(0, size - 10), 1)])
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])
const form = (body: Buffer = pdfOf(), name = 'deed.pdf', type = 'application/pdf') => { const f = new FormData(); f.append('file', new Blob([new Uint8Array(body)], { type }), name); return f }
const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10)
const generate = () => api.call(admin, 'POST', '/api/admin/payouts/generate', { periodStart: day(-3), periodEnd: day(1) })
const sweep = () => api.job('auto-cancel-orders')

type Order = Partial<Parameters<Api['order']>[0]>
/** A ₹1000 order being worked on. */
async function setup(o: Order = {}) {
  const client = await api.account('client', { wallet: 1000 }); const lawyer = await api.account('lawyer')
  await api.sql(`INSERT INTO lawyer_bank_details (lawyer_id) VALUES ('${lawyer}');`)
  const id = await api.order({ client, lawyer, ...o }); const at = `/api/orders/${id}`
  return {
    client, lawyer, id, at, state: () => api.row('service_orders', id),
    upload: (f = form(), who = lawyer) => api.call(who, 'POST', `${at}/deliverables/files`, f),
    deliver: (fileIds: string[], who = lawyer) => api.call(who, 'POST', `${at}/deliverables`, { fileIds }),
    files: async (who = client) => (await api.call(who, 'GET', `${at}/deliverables`)).body,
    one: () => api.call(lawyer, 'POST', `${at}/deliver`, form()),
    approve: () => api.call(client, 'POST', `${at}/approve`),
    revise: (note: unknown = 'the name is wrong') => api.call(client, 'POST', `${at}/request-revision`, { note }),
    choose: (body: object) => api.call(lawyer, 'POST', `${at}/revision-choice`, body),
    /** The client has said nothing for the whole time. */
    silent: () => api.sql(`UPDATE service_orders SET auto_accept_at = now() - interval '1 minute' WHERE id='${id}';`),
    gross: async () => { await generate(); return Number((await api.sql(`SELECT gross_amount FROM payouts WHERE lawyer_id='${lawyer}' AND status <> 'cancelled';`))[0] ?? 0) },
    seen: async (who = client) => (await api.call(who, 'GET', at)).body.order,
  }
}
const daysAway = (iso: string) => (Date.parse(iso) - Date.now()) / 86_400_000

// ── Versions ─────────────────────────────────────────────────────────────────

test('several files are one version; the next delivery is the next one; both stay open to the client', opts, async () => {
  const s = await setup()
  const a = await s.upload(form(pdfOf(), 'deed.pdf')); const b = await s.upload(form(pdfOf(), 'annexure.pdf'))
  assert.deepEqual([a.status, b.status], [201, 201], JSON.stringify(a.body))
  assert.deepEqual((await s.files()).deliverables, [], 'nothing shows until it is delivered')
  const r = await s.deliver([a.body.fileId, b.body.fileId]); assert.deepEqual([r.status, r.body.version, r.body.order.status], [200, 1, 'delivered'], JSON.stringify(r.body))
  await s.revise(); assert.equal((await s.one()).body.version, 2)
  const { deliverables, latestVersion, linkSeconds } = await s.files()
  assert.deepEqual([latestVersion, linkSeconds], [2, 600])
  assert.deepEqual(deliverables.map((d: any) => [d.version, d.fileName]), [[2, 'deed.pdf'], [1, 'annexure.pdf'], [1, 'deed.pdf']])
  assert.ok(deliverables.every((d: any) => d.url))
  assert.equal((await api.call(s.client, 'GET', `/api/document-orders/${s.id}/deliverables`)).body.latestVersion, 2, 'the same under either name')
})

test('a delivery sent twice is one version, told once; at the same moment too', opts, async () => {
  const s = await setup(); const ids = [(await s.upload()).body.fileId, (await s.upload()).body.fileId]
  const taps = await Promise.all([s.deliver(ids), s.deliver(ids), s.deliver(ids)]); const again = await s.deliver(ids)
  assert.ok([...taps, again].every(r => r.status === 200 && r.body.version === 1), JSON.stringify(taps.map(t => t.body)))
  assert.equal((await s.files()).deliverables.length, 2); assert.equal((await api.notices(s.client, 'order_delivered')).length, 1)
})

test('files: PDF by content, 20 MB, ten to a version', opts, async () => {
  const s = await setup()
  assert.equal((await s.upload(form(pdfOf(20 * MB)))).status, 201)
  for (const [f, code] of [[form(pdfOf(20 * MB + 1)), 'FILE_TOO_LARGE'], [form(PNG, 'a.png', 'image/png'), 'FILE_TYPE'], [form(PNG, 'a.pdf'), 'FILE_TYPE'], [new FormData(), 'NO_FILE']] as const) {
    for (const path of ['deliverables/files', 'deliver']) {
      const r = await api.call(s.lawyer, 'POST', `${s.at}/${path}`, f); assert.deepEqual([r.status, r.body.code], [400, code], path)
    }
  }
  const many = Array.from({ length: 11 }, () => randomUUID())
  assert.equal((await s.deliver(many)).status, 400); assert.equal((await s.deliver([])).status, 400); assert.equal((await s.deliver([many[0], many[0]])).status, 400)
  const ten: string[] = []; for (let i = 0; i < 10; i++) ten.push((await s.upload()).body.fileId)
  assert.equal((await s.deliver(ten)).status, 200); assert.equal((await s.files()).deliverables.length, 10)
  assert.equal(await api.number(`SELECT count(*) FROM order_deliverable_uploads WHERE order_id='${s.id}' AND used_at IS NULL;`), 0, 'the unused one is gone')
})

test('only the assigned lawyer, only while working, and only their own files for this order', opts, async () => {
  const s = await setup(); const t = await setup(); const other = await api.account('lawyer')
  for (const who of [s.client, other, admin]) { assert.equal((await s.upload(form(), who)).status, 403); assert.equal((await s.deliver([randomUUID()], who)).status, 403) }
  const mine = (await s.upload()).body.fileId; const theirs = (await t.upload()).body.fileId
  for (const ids of [[theirs], [mine, theirs], [randomUUID()]]) assert.equal((await s.deliver(ids)).body.code, 'FILE_NOT_FOUND')
  assert.equal((await s.state()).doc_status, 'in_progress'); assert.deepEqual((await s.files()).deliverables, [], 'all or none')
  assert.equal((await api.call(other, 'GET', `${s.at}/deliverables`)).status, 403)
  assert.equal((await s.deliver([mine])).status, 200)
  assert.equal((await s.upload()).body.code, 'ORDER_NOT_ACTIVE')
})

test('a revision needs a comment', opts, async () => {
  const s = await setup(); await s.one()
  for (const note of [null, '', '   ', 'bad']) assert.equal((await s.revise(note)).status, 400, String(note))
  assert.equal((await api.call(s.client, 'POST', `${s.at}/request-revision`)).status, 400)
  assert.equal((await s.state()).revision_count, 0); assert.equal((await s.revise()).status, 200)
})

// ── Acceptance and the payout ────────────────────────────────────────────────

test('nothing is payable on delivery; accepting makes it payable once, and is final', opts, async () => {
  const s = await setup(); await s.one()
  assert.equal(await s.gross(), 0); assert.equal((await s.seen(s.lawyer)).earning.state, 'after_acceptance')
  const taps = await Promise.all([s.approve(), s.approve()]); assert.deepEqual(taps.map(t => t.status).sort(), [200, 409])
  assert.equal(await s.gross(), 1000); assert.equal(await s.gross(), 1000)
  const seen = await s.seen(s.lawyer)
  assert.deepEqual([seen.workStatus, seen.earning.state, seen.earning.netPaise, seen.autoAcceptAt], ['approved', 'payable', 80_000, null])
  assert.equal('earning' in await s.seen(), false, 'the client is not shown the split')
  assert.equal((await s.revise()).status, 409); assert.equal((await s.one()).status, 409)
})

test('mutation: it is the acceptance date that keeps a delivered order out of a payout', opts, async () => {
  await api.withMutation('IF NOT v_listed THEN NEW.payable_at := NULL; END IF;', 'NEW.payable_at := now();', async () => {
    const s = await setup(); await s.one(); assert.equal(await s.gross(), 1000)
  })
})

test('a paid third revision is its own line; the lawyer gets 80% of both', opts, async () => {
  const s = await setup({ status: 'delivered', revisions: 2 })
  // What the lawyer's alert counts: theirs to decide, then the client's move, then theirs to do.
  const pending = async () => (await api.call(s.lawyer, 'GET', '/api/orders')).body.orders[0].revisionPending
  assert.equal(await pending(), false); await s.revise(); assert.equal(await pending(), true)
  assert.equal((await s.choose({ choice: 'quote', amountPaise: 100_001 })).body.code, 'ABOVE_CAP', 'at most the order price')
  const q = await s.choose({ choice: 'quote', amountPaise: 50_000 }); assert.equal(q.status, 200, JSON.stringify(q.body))
  assert.equal(await pending(), false)
  const paid = await api.call(s.client, 'POST', `${s.at}/addons/${q.body.addon.id}/pay`, { payMethod: 'coins', expectedAmountPaise: 50_000 }); assert.equal(paid.status, 200, JSON.stringify(paid.body))
  assert.equal(await pending(), true)
  assert.equal((await s.seen(s.lawyer)).workStatus, 'revision_3_paid')
  assert.equal((await api.call(s.lawyer, 'GET', '/api/orders')).body.orders[0].workStatus, 'revision_3_paid')
  await s.one(); await s.approve()
  assert.deepEqual((await s.seen(s.lawyer)).earning.lines.map((l: any) => [l.kind, l.netPaise]), [['document', 80_000], ['revision', 40_000]])
  assert.equal(await s.gross(), 1500)
})

test('an order paid with welcome credit alone earns the lawyer the full 80%', opts, async () => {
  const client = await api.account('client', { wallet: 0, grant: 1100 }); const lawyer = await api.account('lawyer'); await api.offering(lawyer, 1000)
  const placed = await api.call(client, 'POST', '/api/orders', { serviceSlug: 'rent-agreement-drafting', lawyerId: lawyer, payMethod: 'coins', clientRequestId: randomUUID() })
  assert.equal(placed.status, 201, JSON.stringify(placed.body)); const at = `/api/orders/${placed.body.order.id}`
  assert.equal(await api.balance(client), 0, 'none of the client\'s own money')
  for (const [who, step, body] of [[lawyer, 'accept'], [lawyer, 'start'], [lawyer, 'deliver', form()], [client, 'approve']] as const) assert.equal((await api.call(who, 'POST', `${at}/${step}`, body)).status, 200, step)
  assert.equal((await api.call(lawyer, 'GET', at)).body.order.earning.netPaise, 80_000)
  await generate(); assert.equal(Number((await api.sql(`SELECT gross_amount - platform_fee FROM payouts WHERE lawyer_id='${lawyer}';`))[0]), 800)
})

test('a dispute holds it; after a part refund the lawyer gets 80% of the rest', opts, async () => {
  const s = await setup(); await s.one()
  assert.equal((await api.call(s.client, 'POST', `${s.at}/report-problem`, { reason: 'the parties are wrong' })).status, 200)
  assert.equal((await s.seen(s.lawyer)).workStatus, 'disputed'); await s.approve(); assert.equal(await s.gross(), 0)
  assert.equal((await api.call(admin, 'POST', `/api/admin/orders/${s.id}/refund`, { amountPaise: 25_000 })).status, 200)
  await api.sql(`UPDATE disputes SET status='resolved' WHERE service_order_id='${s.id}';`)
  assert.equal((await api.call(admin, 'POST', `/api/admin/orders/${s.id}/release-earning`)).status, 200)
  assert.equal((await s.seen(s.lawyer)).earning.netPaise, 60_000); assert.equal(await s.gross(), 750)
})

test('the month card counts accepted documents at what the lawyer keeps', opts, async () => {
  const s = await setup(); const stats = async () => (await api.call(s.lawyer, 'GET', '/api/lawyers/me/stats')).body
  await s.one(); assert.equal((await stats()).earnedThisMonth, 0, 'not yet accepted')
  await s.approve(); const m = await stats()
  // ₹1000, less 20%, less 20% TDS with no PAN on file.
  assert.deepEqual([m.earnedThisMonth, m.documentNetThisMonth, m.documentsThisMonth, m.netThisMonth, m.grossThisMonth], [640, 640, 1, 0, 0])
})

// ── Silence ──────────────────────────────────────────────────────────────────

test('seven days of silence is acceptance, once, and both are told', opts, async () => {
  const s = await setup(); await s.one()
  const { autoAcceptAt } = await s.seen(); assert.ok(Math.abs(daysAway(autoAcceptAt) - 7) < 0.01, autoAcceptAt)
  assert.match((await api.notices(s.client, 'order_delivered'))[0].message, /accepted automatically/)
  await sweep(); assert.equal((await s.state()).doc_status, 'delivered')
  await s.silent(); await Promise.all([sweep(), sweep()]); await sweep()
  assert.equal((await s.state()).doc_status, 'completed'); assert.equal(await s.gross(), 1000)
  for (const who of [s.client, s.lawyer]) assert.equal((await api.notices(who, 'order_completed')).length, 1)
})

test('never while it is not the client\'s turn', opts, async () => {
  const held = async (act: (s: Awaited<ReturnType<typeof setup>>) => Promise<unknown>, o: Order = {}) => {
    const s = await setup({ status: 'delivered', ...o }); await act(s); await s.silent(); await sweep(); return (await s.state()).doc_status
  }
  assert.equal(await held(s => api.call(s.client, 'POST', `${s.at}/report-problem`, { reason: 'the parties are wrong' })), 'delivered')
  assert.equal(await held(s => api.sql(`UPDATE service_orders SET review_open=true WHERE id='${s.id}';`)), 'delivered')
  assert.equal(await held(s => api.sql(`UPDATE service_orders SET refund_pending=true WHERE id='${s.id}';`)), 'delivered')
  assert.equal(await held(s => s.revise(), { revisions: 2 }), 'delivered', 'the lawyer has not answered')
  assert.equal(await held(s => s.revise()), 'in_progress')
  // A price the client ignores is the client's turn: the quote lapses with the order.
  assert.equal(await held(async s => { await s.revise(); assert.equal((await s.choose({ choice: 'quote', amountPaise: 20_000 })).status, 200) }, { revisions: 2 }), 'completed')
})

test('a price, a refusal, a new delivery and a settled dispute each give the client the full time again', opts, async () => {
  const s = await setup({ status: 'delivered', revisions: 2 }); const left = async () => Math.round(daysAway((await s.state()).auto_accept_at))
  await s.revise(); await s.silent(); const q = await s.choose({ choice: 'quote', amountPaise: 20_000 }); assert.equal(await left(), 7)
  await s.silent(); await api.call(s.client, 'POST', `${s.at}/addons/${q.body.addon.id}/decline`, { reason: 'that is too much for this' })
  assert.equal((await s.choose({ choice: 'refuse', note: 'it is correct as it stands' })).status, 200); assert.equal(await left(), 7)
  const t = await setup(); await t.one(); await t.revise(); assert.equal((await t.state()).auto_accept_at, null)
  await t.one(); assert.ok(daysAway((await t.state()).auto_accept_at) > 6.9)
  await api.call(t.client, 'POST', `${t.at}/report-problem`, { reason: 'the parties are wrong' }); await t.silent()
  await api.sql(`UPDATE disputes SET status='resolved' WHERE service_order_id='${t.id}';`)
  await api.call(admin, 'POST', `/api/admin/orders/${t.id}/release-earning`); await sweep()
  assert.equal((await t.state()).doc_status, 'delivered'); assert.ok(daysAway((await t.state()).auto_accept_at) > 6.9)
})

// ── Orders from before ───────────────────────────────────────────────────────

test('orders in production when the migration runs carry on, and nobody is paid twice or not at all', opts, async () => {
  const waiting = await setup({ status: 'delivered' }); const listed = await setup({ status: 'delivered' })
  const done = await setup({ status: 'completed' }); const working = await setup()
  const all = [waiting, listed, done, working]; const ids = all.map(s => `'${s.id}'`).join(',')
  // As the old release left them: no versions, no dates, one already in a payout.
  await api.sql(`DROP TRIGGER trg_order_clocks ON service_orders;
    INSERT INTO order_deliverables (order_id, uploaded_by, storage_path, file_name, mime_type, size_bytes, created_at) VALUES
      ('${waiting.id}','${waiting.lawyer}','orders/x/1.png','scan.png','image/png',5, now() - interval '3 days'),
      ('${waiting.id}','${waiting.lawyer}','orders/x/2.pdf','deed.pdf','application/pdf',5, now() - interval '2 days');
    UPDATE service_orders SET payable_at=NULL, auto_accept_at=NULL, delivered_at = CASE WHEN delivered_at IS NULL THEN NULL ELSE now() - interval '2 days' END WHERE id IN (${ids});
    WITH p AS (INSERT INTO payouts (lawyer_id, period_start, period_end, gross_amount, platform_fee, tds_amount, net_amount, transaction_count, status)
      VALUES ('${listed.lawyer}','${day(-3)}','${day(1)}',1000,200,160,640,1,'pending') RETURNING id)
    INSERT INTO payout_items (payout_id, order_id, amount_paise) SELECT id, '${listed.id}', 100000 FROM p;`)
  await api.withMutation('-- ── The clocks ──', '-- ── The clocks  ──', () => {})
  const old = await waiting.files(); assert.deepEqual(old.deliverables.map((d: any) => [d.version, d.fileName]), [[2, 'deed.pdf'], [1, 'scan.png']])
  assert.ok(old.deliverables.every((d: any) => d.url), 'an image delivered earlier still opens')
  assert.ok(daysAway((await waiting.state()).auto_accept_at) > 6.9, 'the full time, from today')
  assert.deepEqual([await waiting.gross(), await listed.gross(), await done.gross(), await working.gross()], [0, 1000, 1000, 0])
  // Each goes on to its end by the new rules.
  assert.equal((await waiting.approve()).status, 200); assert.equal((await listed.approve()).status, 200)
  assert.equal((await working.one()).status, 200); assert.equal((await working.approve()).status, 200)
  assert.deepEqual([await waiting.gross(), await listed.gross(), await done.gross(), await working.gross()], [1000, 1000, 1000, 1000])
  assert.equal(await api.number(`SELECT count(*) FROM payout_items WHERE order_id IN (${ids}) AND released_at IS NULL;`), 4)
})

test('the previous release keeps working on the new tables', opts, async () => {
  const s = await setup()
  assert.deepEqual(await api.sql(`SELECT order_deliver('${s.id}','${s.lawyer}','p','n','application/pdf',1)->>'ok';`), ['true'])
  assert.equal((await s.files()).latestVersion, 1); assert.equal((await s.state()).payable_at, null)
})

test('only the server can touch uploads or accept orders', opts, async () => {
  assert.deepEqual(await api.sql(`SELECT relname FROM pg_class WHERE relname='order_deliverable_uploads' AND NOT relrowsecurity;`), [])
  assert.deepEqual(await api.sql(`SELECT p.proname FROM pg_proc p WHERE p.proname IN ('order_auto_accept','order_deliver_version','lawyer_month_documents','lawyer_is_live')
    AND (has_function_privilege('anon', p.oid, 'execute') OR has_function_privilege('authenticated', p.oid, 'execute'));`), [])
})
