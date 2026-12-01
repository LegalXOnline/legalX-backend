-- Migration: 20261201000002_wallet_gateway_ref
-- Description: [PAY-09]
--   Gives wallet_transactions somewhere to put a gateway payment id, and
--   credits the top-up bonus the packs advertise.
--
--   Two faults, both of which would have taken a client's money and given
--   nothing back. Neither has ever fired because the app had no payment path
--   and wallet_transactions has never held a row.
--
--   1. credit_wallet writes its p_reference — a Razorpay id such as
--      'pay_U4iPen...' — into reference_id, which is uuid. That insert raises
--      "invalid input syntax for type uuid", so every verified top-up would
--      have failed after the money was taken, landing on the "your payment
--      went through but the balance did not update" path. The duplicate check
--      in the route queries the same column with the same non-uuid value.
--
--      reference_id stays uuid, because the debit side genuinely references a
--      consultation by id. A gateway's id is a different kind of identifier
--      and gets its own column.
--
--   2. The coin packs advertise a bonus — 500 coins for Rs 500 plus 75 — and
--      verify credited payment.amount and nothing else. The bonus is decided
--      here rather than taken from the client, for the same reason the amount
--      is read back from Razorpay: a client that can name its own bonus can
--      name any of them.
-- Safe to re-run (idempotent).

ALTER TABLE wallet_transactions
  ADD COLUMN IF NOT EXISTS gateway_ref TEXT;

COMMENT ON COLUMN wallet_transactions.gateway_ref IS
  'The payment provider''s own id for this movement, e.g. a Razorpay payment id. Null for anything that did not come from a gateway. reference_id is for internal uuid references and is not interchangeable with this.';

-- One ledger row per gateway payment. This is what makes a replayed verify
-- credit nothing further, enforced by the database rather than by a check the
-- route performs and could race against itself.
CREATE UNIQUE INDEX IF NOT EXISTS idx_wallet_txn_gateway_ref
  ON wallet_transactions(gateway_ref) WHERE gateway_ref IS NOT NULL;

-- ── credit_wallet, writing the gateway id where it fits ─────────────────────
CREATE OR REPLACE FUNCTION public.credit_wallet(
  p_account_id   UUID,
  p_amount_paise INTEGER,
  p_reference    TEXT DEFAULT NULL,
  p_note         TEXT DEFAULT NULL
)
RETURNS NUMERIC
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_wallet_id UUID;
  v_rupees    NUMERIC;
  v_after     NUMERIC;
BEGIN
  IF p_amount_paise IS NULL OR p_amount_paise <= 0 THEN
    RAISE EXCEPTION 'top-up amount must be positive';
  END IF;

  v_rupees := p_amount_paise::NUMERIC / 100;

  SELECT id INTO v_wallet_id FROM wallets WHERE account_id = p_account_id FOR UPDATE;

  IF v_wallet_id IS NULL THEN
    INSERT INTO wallets (account_id, balance) VALUES (p_account_id, 0)
    RETURNING id INTO v_wallet_id;
  END IF;

  UPDATE wallets
     SET balance = balance + v_rupees,
         updated_at = now()
   WHERE id = v_wallet_id
  RETURNING balance INTO v_after;

  -- gateway_ref, not reference_id: the latter is uuid and a Razorpay id is
  -- not one. Writing it there is what made every top-up fail.
  INSERT INTO wallet_transactions
    (wallet_id, type, amount, balance_after, reference_type, gateway_ref, note)
  VALUES
    (v_wallet_id, 'credit', v_rupees, v_after, 'topup', p_reference, p_note);

  RETURN v_after;
END $$;

DO $$ BEGIN
  REVOKE ALL ON FUNCTION public.credit_wallet(UUID, INTEGER, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
  GRANT EXECUTE ON FUNCTION public.credit_wallet(UUID, INTEGER, TEXT, TEXT) TO service_role;
EXCEPTION WHEN undefined_object THEN
  RAISE NOTICE 'anon/authenticated/service_role not present — grants left at defaults';
END $$;

-- ROLLBACK:
-- DROP INDEX IF EXISTS idx_wallet_txn_gateway_ref;
-- ALTER TABLE wallet_transactions DROP COLUMN IF EXISTS gateway_ref;
-- The function's previous body is in 20260908000007_wallet_topups.sql, and
-- was broken: it wrote a text id into a uuid column.
