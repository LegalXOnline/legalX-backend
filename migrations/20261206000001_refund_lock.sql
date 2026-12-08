-- Per-order refund lock.
--
-- refundFlow.runRefund serialises all money-movement for one order so that two
-- refunds started at the same instant (e.g. a client cancel and an admin refund)
-- cannot each move money before either records it — different refund methods use
-- different idempotency keys, so the compare-and-swap on refund_amount_paise
-- could not catch that double on its own.
--
-- The lock is one timestamp column. acquireRefundLock wins with a single
-- conditional UPDATE when the stored value is older than the lock TTL; a crash
-- leaves the value set, and the money layer (unique wallet key / gateway receipt
-- lookup) is idempotent, so re-taking a stale lock on retry is safe.
--
-- Default is the epoch, and release resets it to the epoch, so "free" and
-- "stale" are the same `refund_locked_at < cutoff` comparison — no NULL handling
-- in the acquire path. NOT NULL keeps every existing row (all unlocked) valid.

ALTER TABLE service_orders
  ADD COLUMN IF NOT EXISTS refund_locked_at timestamptz NOT NULL DEFAULT '1970-01-01T00:00:00Z';

-- ROLLBACK:
-- ALTER TABLE service_orders DROP COLUMN IF EXISTS refund_locked_at;
