-- Migration: 20261208000001_order_client_request_id
-- Description: [B2] Idempotency key for coins document orders.
--
--   A coins order is created as a row and THEN charged. A slow or retried
--   request (a lost reply, a cold start) could otherwise create — and charge —
--   a second order. This adds a client-supplied idempotency key and a UNIQUE
--   index per (account, key), so the create path can insert idempotently: a
--   retry with the same key returns the SAME order instead of a new one, and the
--   per-order wallet charge key then keeps the money moving at most once.
--
--   Nullable and additive. Existing rows (and any client that does not send a
--   key) are unaffected — they keep the older short-window de-dup. No data
--   changed. Idempotent.
--
--   ⚠️ DEPLOY ORDERING: apply this BEFORE the B2 backend code reaches an
--   environment where the website (or any client) sends clientRequestId — the
--   create path writes service_orders.client_request_id, which does not exist
--   until this runs. The legacy app and the Razorpay path never touch it.

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.tables
             WHERE table_schema='public' AND table_name='service_orders') THEN
    ALTER TABLE public.service_orders ADD COLUMN IF NOT EXISTS client_request_id text;
    -- One order per (client, key). Partial, so the many rows with no key are
    -- unconstrained and can stay null.
    CREATE UNIQUE INDEX IF NOT EXISTS service_orders_client_request_id_key
      ON public.service_orders (account_id, client_request_id)
      WHERE client_request_id IS NOT NULL;
  END IF;
END $$;

-- ROLLBACK:
-- DROP INDEX IF EXISTS public.service_orders_client_request_id_key;
-- ALTER TABLE public.service_orders DROP COLUMN IF EXISTS client_request_id;
