-- Migration: 20261231000008_whole_minute_billing
-- Description: [P3b]
--   A consultation is billed in whole minutes, each one counting from its tenth
--   second: 70 seconds is one minute, 71 is two. It was billed by the second.
--   One that never connected is still free.
--
--   Settlement also takes the platform fee reserved by 20261231000007, and records
--   the 25% commission that 20261231000006 pays out by.
--
--   Consultations already settled do not change. One running while this is applied
--   is settled by the new minutes.
-- Run BEFORE deploying the code that uses it, after 20261231000006 and
-- 20261231000007. Safe to re-run (idempotent).

-- Mirrors billedMinutes() in src/lib/consultation.ts; the integration test compares the two.
CREATE OR REPLACE FUNCTION public.consultation_billed_minutes(p_seconds INTEGER)
RETURNS INTEGER LANGUAGE sql IMMUTABLE SET search_path = public, pg_catalog AS $$
  SELECT CASE WHEN COALESCE(p_seconds, 0) <= 0 THEN 0 ELSE GREATEST(1, CEIL((p_seconds - 10) / 60.0)::INTEGER) END;
$$;

-- Mirrors earningsRupees() in src/lib/payout.ts.
CREATE OR REPLACE FUNCTION public.consultation_earnings_rupees(
  p_seconds INTEGER, p_fee_per_minute NUMERIC, p_unpaid_minutes INTEGER, p_paid_share DOUBLE PRECISION
) RETURNS NUMERIC LANGUAGE sql IMMUTABLE SET search_path = public, pg_catalog AS $$
  SELECT CASE
    WHEN COALESCE(p_fee_per_minute, 0) <= 0 THEN 0
    ELSE FLOOR((GREATEST(0, consultation_billed_minutes(p_seconds) - p_unpaid_minutes)::float8 * p_fee_per_minute::float8
                * LEAST(1, GREATEST(0, p_paid_share))) * 100 + 0.5)::NUMERIC / 100
  END;
$$;

-- The only way a consultation ends. As in 20261225000001, with whole minutes,
-- the platform fee and the commission.
CREATE OR REPLACE FUNCTION public.settle_consultation(
  p_consultation_id   UUID,
  p_unpaid_minutes    INTEGER,
  p_only_if_exhausted BOOLEAN DEFAULT false,
  p_grace_seconds     INTEGER DEFAULT 0
) RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_catalog AS $$
DECLARE
  c          consultations%ROWTYPE;
  v_now      TIMESTAMPTZ;
  v_credits  BOOLEAN;
  v_ceiling  BIGINT;
  v_elapsed  INTEGER;
  v_funded   BIGINT;
  v_billed   INTEGER;
  v_base     BIGINT := 0;
  v_charged  BIGINT := 0;
  v_grant    BIGINT := 0;
  v_wallet   BIGINT := 0;
  v_fee      INTEGER := 0;
  v_earned   NUMERIC := 0;
  w          wallets%ROWTYPE;
BEGIN
  SELECT * INTO c FROM consultations WHERE id = p_consultation_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'consultation not found'; END IF;

  v_credits := c.payment_status IS NOT DISTINCT FROM 'credits';

  -- Whoever finishes second finds it done. Judged on status, not on whether it
  -- was charged: one charged but never closed still needs finishing below.
  IF c.status NOT IN ('pending', 'in_progress') THEN
    RETURN jsonb_build_object(
      'settled', true, 'already', true,
      'answered', c.started_at IS NOT NULL,
      'duration_seconds', COALESCE(c.duration_seconds, 0),
      'total_rupees', COALESCE(c.total_amount, 0),
      'charged_paise', c.credits_charged_paise,
      'platform_fee_paise', c.platform_fee_paise,
      'grant_paise', COALESCE(c.credits_from_grant_paise, 0),
      'payment_status', c.payment_status);
  END IF;

  -- After the lock, so time spent waiting for it is counted.
  v_now := clock_timestamp();

  IF c.started_at IS NULL THEN
    IF p_only_if_exhausted THEN RETURN jsonb_build_object('settled', false); END IF;
    UPDATE consultations
       SET status = 'cancelled', ended_at = v_now, duration_seconds = 0, total_amount = 0,
           credits_charged_paise = CASE WHEN v_credits THEN COALESCE(c.credits_charged_paise, 0) END
     WHERE id = c.id;
    RETURN jsonb_build_object(
      'settled', true, 'already', false, 'answered', false, 'duration_seconds', 0,
      'total_rupees', 0, 'charged_paise', 0, 'platform_fee_paise', 0, 'grant_paise', 0, 'payment_status', c.payment_status);
  END IF;

  v_elapsed := GREATEST(0, FLOOR(EXTRACT(EPOCH FROM v_now - c.started_at)))::INTEGER;
  -- Mirrors spendingCeilingPaise() in src/lib/consultation.ts. Never null: with
  -- no reservation behind it a consultation bills nothing, not without limit.
  v_ceiling := CASE WHEN v_credits THEN COALESCE(c.credits_held_paise, 0) ELSE 0 END;
  IF c.fee_per_minute > 0 THEN
    v_funded := FLOOR(v_ceiling * 60 / (c.fee_per_minute * 100));
  END IF;

  IF p_only_if_exhausted AND (v_funded IS NULL OR v_elapsed < v_funded + p_grace_seconds) THEN
    RETURN jsonb_build_object('settled', false);
  END IF;

  -- Time past what was paid for is not billed and not earned: a call nobody
  -- hung up runs until the sweep finds it hours later.
  v_billed := LEAST(v_elapsed, COALESCE(v_funded, v_elapsed));
  IF c.fee_per_minute > 0 THEN
    v_base := LEAST(ROUND(consultation_billed_minutes(v_billed) * c.fee_per_minute * 100)::BIGINT, v_ceiling);
  END IF;

  IF v_credits THEN
    -- Refuses to charge twice; returns the earlier charge if there was one.
    v_charged := charge_consultation_credits(c.id, v_base::INTEGER);
    SELECT COALESCE(credits_from_grant_paise, 0), COALESCE(credits_from_wallet_paise, 0)
      INTO v_grant, v_wallet FROM consultations WHERE id = c.id;

    -- When less was there than the time cost, the time is what the money bought.
    IF v_charged < v_base AND c.fee_per_minute > 0 THEN
      v_billed := LEAST(v_billed, FLOOR(v_charged * 60 / (c.fee_per_minute * 100))::INTEGER);
    END IF;
    v_earned := LEAST(
      consultation_earnings_rupees(v_billed, c.fee_per_minute, p_unpaid_minutes,
        CASE WHEN v_grant + v_wallet > 0 THEN v_wallet::float8 / (v_grant + v_wallet) ELSE 0 END),
      v_wallet::NUMERIC / 100);

    -- The platform fee, last: only when the client's own money is in it, and never
    -- more than was reserved. Its own line in the ledger.
    IF v_wallet > 0 AND c.platform_fee_held_paise > 0 AND c.credits_charged_paise IS NULL THEN
      SELECT * INTO w FROM wallets WHERE account_id = c.client_id FOR UPDATE;
      v_fee := LEAST(700, c.platform_fee_held_paise, FLOOR(w.balance * 100)::INTEGER);
      IF v_fee > 0 THEN
        UPDATE wallets SET balance = balance - v_fee::NUMERIC / 100, updated_at = now() WHERE id = w.id;
        INSERT INTO wallet_transactions (wallet_id, type, amount, balance_after, reference_type, reference_id, note, created_at)
        VALUES (w.id, 'debit', v_fee::NUMERIC / 100, w.balance - v_fee::NUMERIC / 100,
                'consultation', c.id, 'Platform fee', clock_timestamp());
      END IF;
    END IF;
  END IF;

  UPDATE consultations
     SET status = 'completed', ended_at = v_now, duration_seconds = v_billed,
         total_amount = (v_charged + v_fee)::NUMERIC / 100,
         credits_charged_paise = CASE WHEN v_credits THEN v_charged + v_fee END,
         platform_fee_paise = v_fee, commission_percent = 25, lawyer_earnings = v_earned
   WHERE id = c.id;

  RETURN jsonb_build_object(
    'settled', true, 'already', false, 'answered', true,
    'duration_seconds', v_billed, 'total_rupees', (v_charged + v_fee)::NUMERIC / 100,
    'charged_paise', CASE WHEN v_credits THEN v_charged + v_fee END,
    'platform_fee_paise', v_fee, 'grant_paise', v_grant, 'payment_status', c.payment_status);
END $$;

DO $$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'public.consultation_billed_minutes(integer)',
    'public.consultation_earnings_rupees(integer, numeric, integer, double precision)',
    'public.settle_consultation(uuid, integer, boolean, integer)'
  ] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', f);
  END LOOP;
EXCEPTION WHEN undefined_object THEN
  RAISE NOTICE 'anon/authenticated/service_role not present — grants left at defaults';
END $$;

NOTIFY pgrst, 'reload schema';

-- ROLLBACK:
-- Deploy the previous code first. Then re-run consultation_earnings_rupees and
-- settle_consultation from 20261225000001, and:
-- DROP FUNCTION IF EXISTS public.consultation_billed_minutes(integer);
