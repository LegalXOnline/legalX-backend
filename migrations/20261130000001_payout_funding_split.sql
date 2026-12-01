-- Migration: 20261130000001_payout_funding_split
-- Description: [PAY-06]
--   Records where a consultation's money actually came from, so advocates can
--   be paid for the ones funded from a topped-up wallet.
--
--   payment_status reads 'credits' whether the client spent the ₹100
--   promotional grant or ₹500 they paid in themselves. Those are opposite
--   cases — one is pro bono, the other is the client's own money — and
--   collapsing them meant:
--
--     * lawyer_earnings was 0 for every balance-funded consultation, and
--     * payouts/generate only looked at payment_status = 'paid',
--
--   so a client could top up ₹500, spend it all on consultations, and the
--   advocate would earn nothing and never appear in a payout run. The platform
--   kept the entire amount. Only the direct card path paid anyone.
--
--   charge_consultation_credits already computes the split — it spends the
--   grant first and the wallet for the remainder — and then adds the two
--   together and discards which was which. These columns keep it.
-- Safe to re-run (idempotent).

ALTER TABLE consultations
  ADD COLUMN IF NOT EXISTS credits_from_grant_paise  INTEGER,
  ADD COLUMN IF NOT EXISTS credits_from_wallet_paise INTEGER;

COMMENT ON COLUMN consultations.credits_from_grant_paise IS
  'Paise taken from the promotional grant. Earns the advocate nothing.';
COMMENT ON COLUMN consultations.credits_from_wallet_paise IS
  'Paise taken from the client''s own topped-up balance. Real money, so the advocate earns their share of it. See src/lib/payout.ts.';

-- ── The function, now recording the split it already works out ──────────────
CREATE OR REPLACE FUNCTION public.charge_consultation_credits(
  p_consultation_id UUID,
  p_amount_paise    INTEGER
)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_client     UUID;
  v_held       INTEGER;
  v_charged    INTEGER;
  v_amount     INTEGER;
  v_free       INTEGER;
  v_from_free  INTEGER;
  v_remaining  INTEGER;
  v_wallet_id  UUID;
  v_bal_paise  INTEGER;
  v_from_wall  INTEGER;
  v_after      NUMERIC;
BEGIN
  SELECT client_id, credits_held_paise, credits_charged_paise
    INTO v_client, v_held, v_charged
    FROM consultations
   WHERE id = p_consultation_id
     FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'consultation % not found', p_consultation_id;
  END IF;

  IF v_charged IS NOT NULL THEN
    RETURN v_charged;                       -- already settled
  END IF;

  IF v_held IS NULL THEN
    RETURN 0;                               -- not funded from balance
  END IF;

  v_amount := LEAST(GREATEST(COALESCE(p_amount_paise, 0), 0), v_held);

  -- Free credit first.
  SELECT free_credit_paise INTO v_free FROM accounts WHERE id = v_client FOR UPDATE;
  v_from_free := LEAST(v_amount, COALESCE(v_free, 0));

  IF v_from_free > 0 THEN
    UPDATE accounts SET free_credit_paise = free_credit_paise - v_from_free WHERE id = v_client;
  END IF;

  -- Then whatever they paid for.
  v_remaining := v_amount - v_from_free;
  v_from_wall := 0;

  IF v_remaining > 0 THEN
    SELECT id, ROUND(balance * 100)::INTEGER
      INTO v_wallet_id, v_bal_paise
      FROM wallets WHERE account_id = v_client FOR UPDATE;

    IF v_wallet_id IS NOT NULL AND COALESCE(v_bal_paise, 0) > 0 THEN
      v_from_wall := LEAST(v_remaining, v_bal_paise);

      UPDATE wallets
         SET balance = balance - (v_from_wall::NUMERIC / 100),
             updated_at = now()
       WHERE id = v_wallet_id
      RETURNING balance INTO v_after;

      INSERT INTO wallet_transactions (wallet_id, type, amount, balance_after, reference_type, reference_id, note)
      VALUES (v_wallet_id, 'debit', v_from_wall::NUMERIC / 100, v_after,
              'consultation', p_consultation_id::TEXT, 'Consultation charge');
    END IF;
  END IF;

  -- Recorded as what was actually taken, from both sources. A figure larger
  -- than the debit would never reconcile against the ledger.
  --
  -- The split is kept as well: the total alone cannot tell a pro bono call
  -- from one the client paid for, and that is what decides whether anyone is
  -- owed anything.
  UPDATE consultations
     SET credits_charged_paise     = v_from_free + v_from_wall,
         credits_from_grant_paise  = v_from_free,
         credits_from_wallet_paise = v_from_wall
   WHERE id = p_consultation_id;

  RETURN v_from_free + v_from_wall;
END $$;

DO $$ BEGIN
  REVOKE ALL ON FUNCTION public.charge_consultation_credits(UUID, INTEGER) FROM PUBLIC, anon, authenticated;
  GRANT EXECUTE ON FUNCTION public.charge_consultation_credits(UUID, INTEGER) TO service_role;
EXCEPTION WHEN undefined_object THEN
  RAISE NOTICE 'anon/authenticated/service_role not present — grants left at defaults';
END $$;

-- ── Backfill ────────────────────────────────────────────────────────────────
-- Settled credit consultations predate the split, so it has to be recovered.
--
-- Not by arithmetic on the grant's size: an account hand-granted more than the
-- ₹100 cap spends past ₹100 out of promotional credit, and treating the excess
-- as a top-up credits an advocate with money nobody paid.
--
-- The ledger is the evidence instead. charge_consultation_credits writes a
-- wallet debit every time it takes from a balance, so a consultation with no
-- such debit was funded entirely by the grant.
UPDATE consultations c
   SET credits_from_wallet_paise = COALESCE((
         SELECT ROUND(SUM(wt.amount) * 100)::INTEGER
           FROM wallet_transactions wt
          WHERE wt.reference_type = 'consultation'
            AND wt.reference_id   = c.id::TEXT
            AND wt.type           = 'debit'
       ), 0)
 WHERE c.credits_charged_paise IS NOT NULL
   AND c.credits_from_wallet_paise IS NULL;

UPDATE consultations
   SET credits_from_grant_paise =
         GREATEST(credits_charged_paise - COALESCE(credits_from_wallet_paise, 0), 0)
 WHERE credits_charged_paise IS NOT NULL
   AND credits_from_grant_paise IS NULL;

-- Re-derive earnings for consultations the old rule zeroed out. Only completed
-- ones with a wallet-funded share change; payouts has never had a row, so
-- nothing has been paid against the old figure.
UPDATE consultations
   SET lawyer_earnings = ROUND(
         (GREATEST(duration_seconds - 300, 0)::NUMERIC / 60)
         * COALESCE(fee_per_minute, 0)
         * (credits_from_wallet_paise::NUMERIC
            / NULLIF(credits_from_grant_paise + credits_from_wallet_paise, 0)),
         2)
 WHERE status = 'completed'
   AND payment_status = 'credits'
   AND COALESCE(credits_from_wallet_paise, 0) > 0;

-- ROLLBACK:
-- ALTER TABLE consultations
--   DROP COLUMN IF EXISTS credits_from_grant_paise,
--   DROP COLUMN IF EXISTS credits_from_wallet_paise;
-- The function's previous body is in 20260908000007_wallet_topups.sql.
