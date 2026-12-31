import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { createHmac } from 'node:crypto'
import type { AddressInfo } from 'node:net'

/**
 * Where a card may be used: wallet top-ups and document orders, never a
 * consultation. The real routes, against a pretend Supabase and a pretend
 * Razorpay that remembers every order it was asked to open.
 */
const CLIENT = '11111111-1111-4111-8111-111111111111'
const LAWYER = '22222222-2222-4222-8222-222222222222'
const CONSULT = '33333333-3333-4333-8333-333333333333'
const SECRET = 'test_secret'

type Row = Record<string, unknown>
const opened: Array<{ id: string; amount: number; notes: Record<string, string> }> = []
const gatewayCalls: string[] = []
const written: Array<{ table: string; body: any }> = []
const rpcs: string[] = []
let spendablePaise = 0

class FakeRazorpay {
  orders = {
    create: async (o: any) => {
      const order = { id: `order_${opened.length + 1}`, status: 'created', currency: 'INR', ...o }
      opened.push(order)
      return order
    },
    fetch: async (id: string) => ({ ...opened.find(o => o.id === id), status: 'paid' }),
  }
  payments = {
    fetch: async (id: string) => { gatewayCalls.push('fetch'); return { id, status: 'captured', amount: 50_000, order_id: opened.at(-1)?.id } },
    capture: async () => { gatewayCalls.push('capture') },
  }
}

const tables: Record<string, Row[]> = {
  accounts: [{ id: CLIENT, role: 'client', status: 'active', first_name: 'A', last_name: 'B' }],
  lawyer_profiles: [{
    account_id: LAWYER, first_name: 'L', last_name: 'X', verification_status: 'verified', is_online: true,
    last_seen_at: new Date(Date.now() + 60_000).toISOString(),
    consultation_fee_chat: 20, consultation_fee_voice: 30, consultation_fee_video: 40,
  }],
  lawyer_document_offerings: [{ enabled: true, price_paise: 150_000 }],
  wallets: [{ id: 'w', account_id: CLIENT, balance: 0 }],
}

const rpcResult: Record<string, () => unknown> = {
  reserve_consultation: () => ({ ok: false, spendable_paise: spendablePaise, available_paise: spendablePaise, superseded: [] }),
  credit_wallet: () => 500,
}

const supabase = http.createServer((req, res) => {
  let raw = ''
  req.on('data', d => { raw += d })
  req.on('end', () => {
    const path = new URL(req.url!, 'http://x').pathname
    const reply = (body: unknown) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(body)) }
    if (path === '/auth/v1/user') { reply({ id: CLIENT, aud: 'authenticated', app_metadata: {}, user_metadata: {} }); return }
    const name = path.split('/').pop()!
    if (path.includes('/rpc/')) { rpcs.push(name); reply(rpcResult[name]?.() ?? null); return }
    let rows = tables[name] ?? []
    if (req.method !== 'GET') {
      const body = JSON.parse(raw || '{}')
      written.push({ table: name, body })
      rows = [{ id: 'new-row', ...body }]
      // Read back when the payment lands, so this one is remembered.
      if (name === 'order_checkouts') tables[name] = rows
    }
    reply(String(req.headers.accept).includes('vnd.pgrst.object') ? rows[0] ?? null : rows)
  })
})

let api: http.Server
const post = async (path: string, body: unknown) => {
  const res = await fetch(`http://127.0.0.1:${(api.address() as AddressInfo).port}${path}`, {
    method: 'POST', body: JSON.stringify(body),
    headers: { 'content-type': 'application/json', authorization: 'Bearer t', connection: 'close' },
  })
  return { status: res.status, body: await res.json() as any }
}
const sign = (orderId: string, paymentId: string) =>
  createHmac('sha256', SECRET).update(`${orderId}|${paymentId}`).digest('hex')

before(async () => {
  await new Promise<void>(r => supabase.listen(0, '127.0.0.1', r))
  Object.assign(process.env, {
    SUPABASE_URL: `http://127.0.0.1:${(supabase.address() as AddressInfo).port}`,
    SUPABASE_SERVICE_ROLE_KEY: 'k', SUPABASE_ANON_KEY: 'k', ADMIN_SECRET: 's',
    RESEND_API_KEY: 're_test', RAZORPAY_KEY_ID: 'rzp_test_x', RAZORPAY_KEY_SECRET: SECRET,
    AGORA_APP_ID: 'a'.repeat(32), AGORA_APP_CERTIFICATE: 'b'.repeat(32),
  })
  const at = require.resolve('razorpay')
  require.cache[at] = { id: at, filename: at, loaded: true, exports: FakeRazorpay } as any
  const express = require('express')
  const app = express()
  app.use(express.json())
  app.use('/consultations', require('../routes/consultations').default)
  app.use('/wallet', require('../routes/wallet').default)
  app.use('/orders', require('../routes/orders').default)
  await new Promise<void>(r => { api = app.listen(0, '127.0.0.1', r) })
})
after(() => { api.close(); supabase.close(); supabase.closeAllConnections() })

test('a call the wallet cannot cover asks for a top-up and never opens a card payment', async () => {
  for (const [paise, message] of [[0, /balance is empty\. Top up your wallet/], [1_000, /balance is ₹10\. One minute costs ₹37.*Top up your wallet/]] as const) {
    spendablePaise = paise
    const r = await post('/consultations/initiate', { lawyerId: LAWYER, type: 'voice' })
    assert.equal(r.status, 402)
    assert.equal(r.body.code, 'OUT_OF_CREDIT')
    assert.match(r.body.error, message)
  }
  assert.ok(rpcs.includes('reserve_consultation'), 'the wallet was asked first')
  assert.equal(opened.length, 0, 'no Razorpay order')
  assert.equal(written.filter(w => w.table === 'consultations').length, 0, 'no consultation row')
})

test('an app still trying to pay for a call by card is told plainly, and nothing is taken', async () => {
  const r = await post('/consultations/token', { consultationId: CONSULT, razorpayPaymentId: 'pay_old' })
  assert.equal(r.status, 410)
  assert.equal(r.body.code, 'CARD_NOT_SUPPORTED')
  assert.match(r.body.error, /wallet/)
  assert.deepEqual(gatewayCalls, [])
  assert.equal(written.filter(w => w.table === 'consultations').length, 0)
})

test('a wallet top-up still goes through the card', async () => {
  const r = await post('/wallet/topup/order', { amountPaise: 50_000 })
  assert.equal(r.status, 201, JSON.stringify(r.body))
  const order = opened.at(-1)!
  assert.equal(order.id, r.body.orderId)
  assert.equal(order.amount, 50_000)
  assert.equal(order.notes.purpose, 'wallet_topup')

  const v = await post('/wallet/topup/verify', {
    razorpayOrderId: order.id, razorpayPaymentId: 'pay_1', razorpaySignature: sign(order.id, 'pay_1'),
  })
  assert.equal(v.status, 200, JSON.stringify(v.body))
  assert.ok(rpcs.includes('credit_wallet'))
})

test('a document order still goes through the card', async () => {
  const r = await post('/orders', { serviceSlug: 'gst-registration', lawyerId: LAWYER, payMethod: 'razorpay' })
  assert.equal(r.status, 201, JSON.stringify(r.body))
  const order = opened.at(-1)!
  assert.equal(order.id, r.body.razorpay.orderId)
  assert.equal(order.amount, 150_700, 'the price and the ₹7 platform fee')
  assert.equal(order.notes.purpose, 'document_order')

  const v = await post('/orders/razorpay/verify', {
    razorpayOrderId: order.id, razorpayPaymentId: 'pay_2', razorpaySignature: sign(order.id, 'pay_2'),
  })
  assert.equal(v.status, 200, JSON.stringify(v.body))
  const saved = written.find(w => w.table === 'service_orders')!.body
  assert.equal(saved.pay_method, 'razorpay')
  assert.equal(saved.price_snapshot_paise, 150_000)
})
