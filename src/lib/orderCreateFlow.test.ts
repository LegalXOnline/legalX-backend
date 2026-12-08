import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createCoinsOrder, type CreateCoinsDeps } from './orderCreateFlow'
import { orderChargeKey } from './documentOrders'

const REQUEST_ID = 'req-abc'
const PRICE = 15_000

/** Yields to the event loop so two simultaneous calls really interleave. */
const tick = () => new Promise<void>(r => setImmediate(r))

/**
 * An in-memory world that enforces what the real systems enforce:
 *   - the order table has a UNIQUE (account, request id): a second insert with
 *     the same key returns the existing row, never a new one
 *   - the wallet ledger refuses a second charge under the same key (UNIQUE), so
 *     the debit is idempotent per order
 * A tick sits before each mutation so two concurrent calls can interleave.
 */
function makeWorld(opts: { funds?: number; hasRequestId?: boolean } = {}) {
  let funds = opts.funds ?? PRICE
  const hasRequestId = opts.hasRequestId ?? true
  let seq = 0
  const w = {
    byRequest: new Map<string, { id: string }>(),   // request id → order (uniqueness)
    orders: new Set<string>(),                        // live order ids
    ledger: new Map<string, number>(),               // charge key → paise
    created: [] as string[],                          // DISTINCT onCreated calls, by order id
    recentDuplicate: null as { id: string } | null,   // what the no-key dedup finds
    hardError: false,                                 // debit returns a non-funds error
    ambiguous: false,                                 // debit "errors" but the charge lands
    chargeReadCalls: 0,                               // how many chargeLanded reads happened
    failChargeReadOnCall: null as number | null,      // make the Nth chargeLanded read fail
  }

  const deps: CreateCoinsDeps = {
    async findRecentDuplicate() { await tick(); return w.recentDuplicate },
    async insert() {
      await tick()
      if (hasRequestId && w.byRequest.has(REQUEST_ID)) {
        return { order: w.byRequest.get(REQUEST_ID)!, created: false }
      }
      const order = { id: `ord-${++seq}` }
      w.orders.add(order.id)
      if (hasRequestId) w.byRequest.set(REQUEST_ID, order)
      return { order, created: true }
    },
    async chargeLanded(key) {
      await tick()
      w.chargeReadCalls++
      if (w.failChargeReadOnCall === w.chargeReadCalls) return null   // read failed
      return w.ledger.has(key)
    },
    async debit(orderId, key) {
      await tick()
      if (w.ledger.has(key)) return { ok: true }           // idempotent no-op
      if (w.ambiguous) { w.ledger.set(key, PRICE); return { error: 'request timed out' } }
      if (w.hardError) return { error: 'wallet unavailable' }
      if (funds < PRICE) return { insufficient: true }
      funds -= PRICE
      w.ledger.set(key, PRICE)
      return { ok: true }
    },
    async deleteOrder(orderId) { await tick(); w.orders.delete(orderId); for (const [k, v] of w.byRequest) if (v.id === orderId) w.byRequest.delete(k) },
    // Idempotent, mirroring the real onOrderCreated (which guards on the existing
    // 'new' timeline row): running it again for the same order is a no-op.
    async onCreated(order) { await tick(); if (!w.created.includes(order.id)) w.created.push(order.id) },
  }
  return { w, deps, hasRequestId }
}

const charged = (w: ReturnType<typeof makeWorld>['w']) => [...w.ledger.values()].reduce((s, v) => s + v, 0)

test('a coins order is created and charged exactly once', async () => {
  const { w, deps, hasRequestId } = makeWorld()
  const r = await createCoinsOrder(deps, hasRequestId)
  assert.equal(r.ok, true)
  assert.equal(w.orders.size, 1)
  assert.equal(w.ledger.size, 1)
  assert.equal(charged(w), PRICE)
  assert.equal(w.created.length, 1)
  assert.equal(r.ok && r.deduped, false)
})

test('a retry with the same request id returns the same order and does NOT charge again', async () => {
  const { w, deps, hasRequestId } = makeWorld()
  const first = await createCoinsOrder(deps, hasRequestId)
  const second = await createCoinsOrder(deps, hasRequestId)
  assert.equal(first.ok && second.ok, true)
  assert.equal(first.ok && second.ok && first.order.id, second.ok ? second.order.id : '')
  assert.equal(w.orders.size, 1)              // not two orders
  assert.equal(w.ledger.size, 1)              // not two charges
  assert.equal(charged(w), PRICE)
  assert.equal(w.created.length, 1)           // first-paid side effects ran once
  assert.equal(second.ok && second.deduped, true)
})

test('a crash after insert but before the debit is healed by a retry — one order, one charge', async () => {
  // Simulate the first call dying right after creating the row: the order exists
  // with no charge. The client retries with the same request id.
  const { w, deps, hasRequestId } = makeWorld()
  const order = { id: 'ord-crash' }
  w.orders.add(order.id)
  w.byRequest.set(REQUEST_ID, order)          // row persisted, never charged

  const retry = await createCoinsOrder(deps, hasRequestId)
  assert.equal(retry.ok, true)
  assert.equal(retry.ok && retry.order.id, 'ord-crash')  // same order, not a new one
  assert.equal(w.orders.size, 1)
  assert.equal(w.ledger.get(orderChargeKey('ord-crash')), PRICE)  // charged now
  assert.equal(charged(w), PRICE)
  assert.equal(w.created.length, 1)           // lawyer notified on the reconciling charge
})

test('two simultaneous requests with the same id create one order and charge once', async () => {
  const { w, deps, hasRequestId } = makeWorld()
  const [a, b] = await Promise.all([
    createCoinsOrder(deps, hasRequestId),
    createCoinsOrder(deps, hasRequestId),
  ])
  assert.equal(a.ok && b.ok, true)
  assert.equal(w.orders.size, 1)              // one order despite the race
  assert.equal(w.ledger.size, 1)              // one charge
  assert.equal(charged(w), PRICE)
  assert.equal(w.created.length, 1)           // lawyer notified once (idempotent onCreated)
})

test('a charge that landed but whose side effects never ran is completed by a retry', async () => {
  // The first request charged the order and then crashed before notifying the
  // lawyer / stamping the timeline. The retry (same key) sees it already charged
  // and must STILL run the first-paid side effects — once.
  const { w, deps, hasRequestId } = makeWorld()
  const order = { id: 'ord-paid' }
  w.orders.add(order.id)
  w.byRequest.set(REQUEST_ID, order)
  w.ledger.set(orderChargeKey('ord-paid'), PRICE)     // charged, but created[] is empty

  const retry = await createCoinsOrder(deps, hasRequestId)
  assert.equal(retry.ok, true)
  assert.equal(w.ledger.size, 1)                       // not charged again
  assert.equal(w.created.length, 1)                    // side effects now run, once
  assert.equal(retry.ok && retry.order.id, 'ord-paid')
})

test('an ambiguous debit whose charge-state cannot be re-read keeps the order — it is NOT deleted', async () => {
  // The debit actually committed but the RPC reported an error, and the recovery
  // recheck itself fails. Deleting the (paid) order would let a retry create a
  // NEW order with a NEW charge key and debit a SECOND time. So keep the order.
  const { w, deps, hasRequestId } = makeWorld()
  w.ambiguous = true                                   // debit charges, then "errors"
  w.failChargeReadOnCall = 2                            // the post-debit recheck fails
  const r = await createCoinsOrder(deps, hasRequestId)
  assert.equal(r.ok, false)                            // retryable, not a silent success
  assert.equal(w.orders.size, 1)                       // the paid order was NOT deleted
  assert.equal(w.ledger.size, 1)                       // the charge is intact
  assert.equal(charged(w), PRICE)

  // The retry reconciles it without charging again.
  w.failChargeReadOnCall = null
  const retry = await createCoinsOrder(deps, hasRequestId)
  assert.equal(retry.ok, true)
  assert.equal(w.ledger.size, 1)                       // still one charge
  assert.equal(w.created.length, 1)
})

test('if the charge state cannot be read up front, the order is kept and the call is retryable', async () => {
  const { w, deps, hasRequestId } = makeWorld()
  w.failChargeReadOnCall = 1                            // the very first read fails
  const r = await createCoinsOrder(deps, hasRequestId)
  assert.equal(r.ok, false)
  assert.equal(w.orders.size, 1)                       // inserted, then kept (never deleted)
  assert.equal(w.ledger.size, 0)                       // we did not debit on an unknown state
})

test('insufficient funds on a brand-new order rolls the row back and reports the code', async () => {
  const { w, deps, hasRequestId } = makeWorld({ funds: 0 })
  const r = await createCoinsOrder(deps, hasRequestId)
  assert.equal(r.ok, false)
  assert.equal(!r.ok && 'code' in r && r.code, 'INSUFFICIENT_FUNDS')
  assert.equal(w.orders.size, 0)              // no phantom unpaid order left behind
  assert.equal(w.ledger.size, 0)
  assert.equal(w.created.length, 0)
})

test('a debit error where the charge actually landed is settled as paid, not rolled back', async () => {
  const { w, deps, hasRequestId } = makeWorld()
  w.ambiguous = true
  const r = await createCoinsOrder(deps, hasRequestId)
  assert.equal(r.ok, true)                    // the money really moved
  assert.equal(w.orders.size, 1)
  assert.equal(charged(w), PRICE)
  assert.equal(w.created.length, 1)
})

test('a hard debit error with no charge rolls back and surfaces the error', async () => {
  const { w, deps, hasRequestId } = makeWorld()
  w.hardError = true
  const r = await createCoinsOrder(deps, hasRequestId)
  assert.equal(r.ok, false)
  assert.equal(!r.ok && 'error' in r, true)
  assert.equal(w.orders.size, 0)
  assert.equal(w.ledger.size, 0)
})

test('without a request id, a recent duplicate is returned and not charged again', async () => {
  const { w, deps, hasRequestId } = makeWorld({ hasRequestId: false })
  w.recentDuplicate = { id: 'ord-earlier' }
  const r = await createCoinsOrder(deps, hasRequestId)
  assert.equal(r.ok && r.deduped, true)
  assert.equal(r.ok && r.order.id, 'ord-earlier')
  assert.equal(w.ledger.size, 0)              // the earlier order was already paid
  assert.equal(w.created.length, 0)
})
