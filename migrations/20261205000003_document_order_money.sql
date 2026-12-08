-- Migration: 20261205000003_document_order_money
-- Description: [P1b] Money primitives for document orders.
--
--   debit_wallet_for_order: debits the client's PURCHASED balance only — never
--   the ₹100 promotional grant (accounts.free_credit_paise), which is untouched
--   here. Atomic (locks the wallet row) and idempotent per idempotency key: the
--   key is written to wallet_transactions.gateway_ref, which already carries a
--   partial UNIQUE index, so a retry or double-click can never charge twice.
--   The amount is passed by the server from the order's price snapshot; the RPC
--   never trusts a client figure.
--
--   Existing functions (credit_wallet, charge_consultation_credits) are NOT
--   changed. Refunds reuse credit_wallet with a per-order gateway_ref key.
--
--   order_earning_adjustments records a correction when an order is refunded
--   AFTER its earning was already settled into a payout — we do not claw back
--   automatically; the adjustment is admin-visible instead.
--
--   Idempotent / additive. No data changed.

CREATE OR REPLACE FUNCTION public.debit_wallet_for_order(
  p_order_id     uuid,
  p_account_id   uuid,
  p_amount_paise integer,
  p_idem_key     text
)
RETURNS numeric
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_wallet_id uuid;
  v_bal_paise integer;
  v_rupees    numeric;
  v_after     numeric;
BEGIN
  IF p_amount_paise IS NULL OR p_amount_paise <= 0 THEN
    RAISE EXCEPTION 'amount must be positive';
  END IF;
  IF p_idem_key IS NULL OR length(p_idem_key) = 0 THEN
    RAISE EXCEPTION 'idempotency key required';
  END IF;

  -- Lock the wallet so concurrent charges serialise.
  SELECT id, ROUND(balance * 100)::int
    INTO v_wallet_id, v_bal_paise
    FROM wallets WHERE account_id = p_account_id FOR UPDATE;

  -- No wallet row means no purchased balance at all.
  IF v_wallet_id IS NULL THEN
    RAISE EXCEPTION 'INSUFFICIENT_FUNDS';
  END IF;

  -- Idempotent: this key has already been charged — return the balance, no-op.
  IF EXISTS (SELECT 1 FROM wallet_transactions WHERE gateway_ref = p_idem_key) THEN
    RETURN (SELECT balance FROM wallets WHERE id = v_wallet_id);
  END IF;

  IF COALESCE(v_bal_paise, 0) < p_amount_paise THEN
    RAISE EXCEPTION 'INSUFFICIENT_FUNDS';
  END IF;

  v_rupees := p_amount_paise::numeric / 100;

  UPDATE wallets
     SET balance = balance - v_rupees, updated_at = now()
   WHERE id = v_wallet_id
  RETURNING balance INTO v_after;

  -- reference_id is the order (a uuid); gateway_ref is the idempotency key
  -- (text), the UNIQUE index on which is the real double-charge guard.
  INSERT INTO wallet_transactions
    (wallet_id, type, amount, balance_after, reference_type, reference_id, gateway_ref, note)
  VALUES
    (v_wallet_id, 'debit', v_rupees, v_after, 'document_order', p_order_id, p_idem_key, 'Document order payment');

  RETURN v_after;
END $$;

DO $$ BEGIN
  REVOKE ALL ON FUNCTION public.debit_wallet_for_order(uuid, uuid, integer, text) FROM PUBLIC, anon, authenticated;
  GRANT EXECUTE ON FUNCTION public.debit_wallet_for_order(uuid, uuid, integer, text) TO service_role;
EXCEPTION WHEN undefined_object THEN
  RAISE NOTICE 'anon/authenticated/service_role not present — grants left at defaults';
END $$;

-- Correction ledger for a refund that lands after the earning was settled.
CREATE TABLE IF NOT EXISTS public.order_earning_adjustments (
  id           uuid DEFAULT gen_random_uuid() PRIMARY KEY,
  order_id     uuid NOT NULL REFERENCES public.service_orders(id) ON DELETE CASCADE,
  lawyer_id    uuid,
  -- Negative = the platform over-paid the lawyer and is owed it back; recovered
  -- from a future payout by an operator, never auto-clawed.
  amount_paise integer NOT NULL,
  reason       text NOT NULL,
  created_by   uuid,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS order_earning_adjustments_lawyer_idx
  ON public.order_earning_adjustments (lawyer_id, created_at);
ALTER TABLE public.order_earning_adjustments ENABLE ROW LEVEL SECURITY;

-- service_orders tweaks for slug-based, Razorpay-settled document orders.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.tables
             WHERE table_schema='public' AND table_name='service_orders') THEN
    -- The Razorpay order id, so verify and the webhook settle the SAME order
    -- once (unique) — the idempotency the founder asked for.
    ALTER TABLE public.service_orders ADD COLUMN IF NOT EXISTS gateway_order_id text;
    CREATE UNIQUE INDEX IF NOT EXISTS service_orders_gateway_order_id_key
      ON public.service_orders (gateway_order_id) WHERE gateway_order_id IS NOT NULL;
    -- P1b orders are keyed by service_slug, not the legacy service_catalog uuid,
    -- so the FK column may be null on these rows. Legacy orders keep theirs.
    BEGIN ALTER TABLE public.service_orders ALTER COLUMN service_id DROP NOT NULL;
      EXCEPTION WHEN undefined_column THEN NULL; END;
  END IF;
END $$;

-- ROLLBACK:
-- DROP FUNCTION IF EXISTS public.debit_wallet_for_order(uuid, uuid, integer, text);
-- DROP TABLE IF EXISTS public.order_earning_adjustments;
-- ALTER TABLE public.service_orders DROP COLUMN IF EXISTS gateway_order_id;
-- (service_id NOT NULL is not re-added — legacy rows still have it set.)
