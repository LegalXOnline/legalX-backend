-- Migration: 20261214000001_wallet_topups_and_payout_items
-- Description: [P1]
--   Three additive, safe-to-re-run changes. None rewrites or drops anything the
--   code is already using; applying this does not require a code deploy at the
--   same instant, and the server keeps running as-is if it is not yet applied.
--
--   1. public.wallet_topups — a row per Razorpay top-up order, from the moment
--      it is opened. Today a captured top-up only credits if the browser calls
--      /api/wallet/topup/verify; if that call never completes (closed tab,
--      network drop, crash) the money is captured at Razorpay and the ledger
--      never writes an entry, because the webhook had no wallet-topup fallback
--      (it looks up a row in the legacy `orders` table that /topup/order never
--      inserted, and so always fell through). The new row lets both the webhook
--      and a reconcile job finish the credit the browser didn't.
--
--      Idempotency still lives in wallet_transactions.gateway_ref (the unique
--      index added in 20261201000002) — several callers (verify, webhook, job)
--      may try to credit the same Razorpay payment, and the unique gateway_ref
--      is what stops any of them from double-crediting. wallet_topups.status is
--      a view on that: it becomes 'credited' after a successful credit_wallet,
--      stays 'pending' while nothing happened yet, and moves to 'failed' or
--      'expired' only when the job sees the payment is not captured.
--
--   2. public.payout_items — the exact service_orders paid by a given payout.
--      The old PATCH /api/admin/payouts/:id/status (admin.ts) marked every
--      service_order delivered in the payout's date range as earning_settled on
--      mark-paid. Any order DELIVERED between generate and mark-paid (same
--      period) was settled without ever being paid — the lawyer would never see
--      it. Payout generation now also writes one payout_items row per included
--      order; mark-paid settles exactly those orders, no more, no less.
--
--   3. notifications.data — a nullable JSONB column so order notifications can
--      carry an orderId for the client to open the exact order on click. Old
--      rows have NULL data and are unaffected; readers that ignore `data` still
--      work.
-- Safe to re-run (idempotent).

-- ── 1. wallet_topups ─────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.wallet_topups (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id           UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  razorpay_order_id    TEXT NOT NULL,
  razorpay_payment_id  TEXT,
  amount_paise         INTEGER NOT NULL CHECK (amount_paise > 0),
  pack_id              TEXT,
  status               TEXT NOT NULL DEFAULT 'pending'
                         CHECK (status IN ('pending','credited','failed','expired')),
  credited_paise       INTEGER,
  bonus_paise          INTEGER,
  failure_reason       TEXT,
  credited_at          TIMESTAMPTZ,
  failed_at            TIMESTAMPTZ,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- One row per Razorpay order (the id Razorpay issues at /topup/order). Plain,
-- non-partial, so ON CONFLICT (razorpay_order_id) can infer it (same lesson as
-- the B3 service_orders fix).
CREATE UNIQUE INDEX IF NOT EXISTS wallet_topups_razorpay_order_id_uidx
  ON public.wallet_topups (razorpay_order_id);

CREATE INDEX IF NOT EXISTS wallet_topups_account_created_idx
  ON public.wallet_topups (account_id, created_at DESC);

-- Pending rows older than ~2 minutes: the reconcile job finds candidates from
-- this index.
CREATE INDEX IF NOT EXISTS wallet_topups_pending_created_idx
  ON public.wallet_topups (status, created_at)
  WHERE status = 'pending';

ALTER TABLE public.wallet_topups ENABLE ROW LEVEL SECURITY;

-- Clients NEVER read/write this table directly (same rule as 20261126000001).
-- The lock-down migration already forbids anon/authenticated by default; this
-- just names the table under that policy so the intent is explicit.
COMMENT ON TABLE public.wallet_topups IS
  'One row per Razorpay top-up order, from open to credited/failed/expired. Server-only; no client access.';

-- ── 2. payout_items ──────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.payout_items (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  payout_id   UUID NOT NULL REFERENCES public.payouts(id) ON DELETE CASCADE,
  order_id    UUID NOT NULL REFERENCES public.service_orders(id) ON DELETE CASCADE,
  amount_paise INTEGER,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS payout_items_payout_order_uidx
  ON public.payout_items (payout_id, order_id);

CREATE INDEX IF NOT EXISTS payout_items_order_idx
  ON public.payout_items (order_id);

ALTER TABLE public.payout_items ENABLE ROW LEVEL SECURITY;

COMMENT ON TABLE public.payout_items IS
  'The document orders included in a given payout. mark-paid settles exactly these rows, not a date-range sweep.';

-- ── 3. notifications.data ────────────────────────────────────────────────────
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.tables
             WHERE table_schema='public' AND table_name='notifications') THEN
    ALTER TABLE public.notifications
      ADD COLUMN IF NOT EXISTS data JSONB;
    COMMENT ON COLUMN public.notifications.data IS
      'Optional structured payload (e.g. { orderId }) for the client to deep-link. Null for older rows.';
  END IF;
END $$;

-- ROLLBACK:
-- ALTER TABLE public.notifications DROP COLUMN IF EXISTS data;
-- DROP TABLE IF EXISTS public.payout_items;
-- DROP TABLE IF EXISTS public.wallet_topups;
