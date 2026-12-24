-- Migration: 20261225000001_consultation_reservations
-- Description: [C1] Make a consultation's hold a real reservation, and settle
--   a consultation in one transaction.
--
--   Before this, credits_held_paise was a number nobody else looked at: the
--   same balance could back two calls, or be spent on a document order mid-call.
--   Settlement was several separate writes, so a failure between the charge and
--   the update left an advocate's earnings unrecorded for good.
--
--   How the reservation works: there is NO second balance to keep in step. What
--   is reserved is always derived — the sum of credits_held_paise over the
--   client's open, unsettled, balance-funded consultations — so closing one by
--   any path releases it, and it cannot drift. Settlement spends the promotional
--   grant before the wallet, so a hold only ties up wallet money for the part
--   the grant does not cover.
--
--   Lock order, everywhere: consultation(s) by id → accounts → wallets. Every
--   function that reserves or spends takes the wallet lock before it sums.
--
--   Additive and safe to re-run. The code already deployed keeps working after
--   this is applied; the new code REQUIRES it, so apply it first.
--   Needs 20261214000001 (wallet_topups) to have been applied.

-- ── Columns ──────────────────────────────────────────────────────────────────
-- First, so a database missing 20261214000001 fails before anything changes.
-- The consultation a client asked this top-up to extend, if they asked. Written
-- when checkout opens, so whichever caller lands the credit — browser, webhook
-- or reconcile job — can honour the same request.
ALTER TABLE public.wallet_topups
  ADD COLUMN IF NOT EXISTS extend_consultation_id UUID,
  ADD COLUMN IF NOT EXISTS extend_to_minutes      INTEGER;

ALTER TABLE public.consultations
  ADD COLUMN IF NOT EXISTS authorized_paise INTEGER;

COMMENT ON COLUMN public.consultations.authorized_paise IS
  'Card-paid consultations: what the card authorised, and so the most it can be charged. Null when funded from the balance.';
COMMENT ON COLUMN public.consultations.credits_held_paise IS
  'Balance-funded consultations: the amount reserved for it. Settlement never charges more. Counted by consultation_reserved_paise() until settled.';

-- ── What a client has reserved ───────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.consultation_reserved_paise(
  p_account_id UUID,
  p_exclude    UUID DEFAULT NULL
)
RETURNS BIGINT
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
  SELECT COALESCE(SUM(c.credits_held_paise), 0)::BIGINT
    FROM consultations c
   WHERE c.client_id = p_account_id
     AND c.payment_status = 'credits'
     AND c.status IN ('pending', 'in_progress')
     AND c.credits_charged_paise IS NULL
     AND (p_exclude IS NULL OR c.id <> p_exclude)
     -- A ring nobody answered is swept after 30 minutes. If the sweep is late
     -- it must not keep the client's money tied up.
     AND (c.started_at IS NOT NULL OR c.created_at > now() - interval '30 minutes');
$$;

-- ── Opening a balance-funded consultation ────────────────────────────────────
-- Checks and reserves under one lock, so two calls placed at the same moment
-- cannot both be promised the same money.
CREATE OR REPLACE FUNCTION public.reserve_consultation(
  p_client_id      UUID,
  p_lawyer_id      UUID,
  p_type           TEXT,
  p_fee_per_minute NUMERIC,
  p_max_minutes    INTEGER
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_free       BIGINT;
  v_wallet     BIGINT;
  v_available  BIGINT;
  v_per_minute BIGINT := ROUND(p_fee_per_minute * 100)::BIGINT;
  v_minutes    INTEGER;
  v_id         UUID;
  v_superseded JSONB;
BEGIN
  IF v_per_minute IS NULL OR v_per_minute <= 0 OR COALESCE(p_max_minutes, 0) < 1 THEN
    RAISE EXCEPTION 'invalid consultation terms';
  END IF;

  PERFORM 1 FROM consultations
    WHERE client_id = p_client_id AND status IN ('pending', 'in_progress')
    ORDER BY id FOR UPDATE;
  SELECT free_credit_paise INTO v_free FROM accounts WHERE id = p_client_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'account not found'; END IF;
  SELECT ROUND(balance * 100)::BIGINT INTO v_wallet FROM wallets WHERE account_id = p_client_id FOR UPDATE;

  -- A client rings one advocate at a time. Their earlier ring that never became
  -- a call is closed, free, or a missed call would lock their balance until the
  -- sweep. One that was just answered is left alone: it is about to start.
  WITH closed AS (
    UPDATE consultations
       SET status = 'cancelled', ended_at = clock_timestamp(),
           duration_seconds = 0, total_amount = 0, credits_charged_paise = 0
     WHERE client_id = p_client_id
       AND payment_status = 'credits'
       AND status IN ('pending', 'in_progress')
       AND started_at IS NULL
       AND credits_charged_paise IS NULL
       -- Since the answer, not since the ring: one picked up late is still new.
       AND (lawyer_joined_at IS NULL OR lawyer_joined_at < now() - interval '2 minutes')
    RETURNING id, lawyer_id
  )
  SELECT COALESCE(jsonb_agg(jsonb_build_object('id', id, 'lawyer_id', lawyer_id)), '[]'::jsonb)
    INTO v_superseded FROM closed;

  v_available := COALESCE(v_free, 0) + COALESCE(v_wallet, 0) - consultation_reserved_paise(p_client_id);
  v_minutes   := LEAST(p_max_minutes, GREATEST(v_available, 0) / v_per_minute);

  IF v_minutes < 1 THEN
    RETURN jsonb_build_object(
      'ok', false,
      'spendable_paise', COALESCE(v_free, 0) + COALESCE(v_wallet, 0),
      'available_paise', GREATEST(v_available, 0),
      'superseded', v_superseded);
  END IF;

  -- The Agora channel is the consultation's own id, written in the same insert:
  -- /accept refuses a consultation with no room.
  v_id := gen_random_uuid();
  INSERT INTO consultations
    (id, client_id, lawyer_id, type, status, fee_per_minute, payment_status,
     credits_held_paise, hms_room_id, hms_session_id)
  VALUES
    (v_id, p_client_id, p_lawyer_id, p_type, 'pending', p_fee_per_minute, 'credits',
     v_minutes * v_per_minute, v_id::TEXT, v_id::TEXT);

  RETURN jsonb_build_object(
    'ok', true,
    'consultation_id', v_id,
    'minutes', v_minutes,
    'held_paise', v_minutes * v_per_minute,
    'spendable_paise', COALESCE(v_free, 0) + COALESCE(v_wallet, 0),
    'available_paise', v_available,
    'superseded', v_superseded);
END $$;

-- ── Extending a running consultation ─────────────────────────────────────────
-- Only ever on the client's explicit request, to a TOTAL number of minutes. A
-- total rather than "add N" so a retried request, or the same top-up landing
-- through two callers, asks for the same thing twice and changes nothing.
CREATE OR REPLACE FUNCTION public.extend_consultation_hold(
  p_consultation_id UUID,
  p_client_id       UUID,
  p_total_minutes   INTEGER,
  p_max_minutes     INTEGER,
  p_grace_seconds   INTEGER
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  c            consultations%ROWTYPE;
  v_free       BIGINT;
  v_wallet     BIGINT;
  v_available  BIGINT;
  v_per_minute BIGINT;
  v_minutes    BIGINT;
  v_held       BIGINT;
BEGIN
  SELECT * INTO c FROM consultations WHERE id = p_consultation_id FOR UPDATE;
  IF NOT FOUND OR c.client_id <> p_client_id THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'not_found');
  END IF;
  IF c.payment_status <> 'credits' THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'not_balance_funded');
  END IF;

  v_per_minute := ROUND(c.fee_per_minute * 100)::BIGINT;
  v_held       := COALESCE(c.credits_held_paise, 0);

  -- Past its paid time and the grace, it is over even if nobody has closed it
  -- yet. Extending it now would bill the client for the silence in between.
  IF c.status NOT IN ('pending', 'in_progress') OR c.ended_at IS NOT NULL
     OR c.credits_charged_paise IS NOT NULL OR v_per_minute <= 0
     OR (c.started_at IS NOT NULL AND
         EXTRACT(EPOCH FROM clock_timestamp() - c.started_at)
           >= (v_held * 60 / v_per_minute) + p_grace_seconds)
  THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'ended');
  END IF;

  SELECT free_credit_paise INTO v_free FROM accounts WHERE id = p_client_id FOR UPDATE;
  SELECT ROUND(balance * 100)::BIGINT INTO v_wallet FROM wallets WHERE account_id = p_client_id FOR UPDATE;

  v_available := GREATEST(COALESCE(v_free, 0) + COALESCE(v_wallet, 0)
                          - consultation_reserved_paise(p_client_id, c.id), 0);
  v_minutes   := LEAST(p_total_minutes, p_max_minutes, v_available / v_per_minute);

  -- Never lowered: a consultation keeps what it was already promised.
  IF v_minutes * v_per_minute > v_held THEN
    v_held := v_minutes * v_per_minute;
    UPDATE consultations SET credits_held_paise = v_held WHERE id = c.id;
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'held_paise', v_held,
    'minutes', v_held / v_per_minute,
    'extended', v_held > COALESCE(c.credits_held_paise, 0));
END $$;

-- ── What the advocate earned ─────────────────────────────────────────────────
-- Mirrors earningsRupees() in src/lib/payout.ts, which owns the rule; the
-- integration test compares the two. Here only because it has to be written in
-- the same transaction as the charge.
CREATE OR REPLACE FUNCTION public.consultation_earnings_rupees(
  p_seconds        INTEGER,
  p_fee_per_minute NUMERIC,
  p_unpaid_minutes INTEGER,
  p_paid_share     DOUBLE PRECISION
)
RETURNS NUMERIC
LANGUAGE sql
IMMUTABLE
SET search_path = public, pg_catalog
AS $$
  SELECT CASE
    WHEN COALESCE(p_fee_per_minute, 0) <= 0 OR p_seconds <= p_unpaid_minutes * 60 THEN 0
    ELSE FLOOR((((p_seconds - p_unpaid_minutes * 60)::float8 / 60) * p_fee_per_minute::float8
                * LEAST(1, GREATEST(0, p_paid_share))) * 100 + 0.5)::NUMERIC / 100
  END;
$$;

-- ── Settling ─────────────────────────────────────────────────────────────────
-- The only way a consultation ends. Measures it, charges it, records what the
-- advocate earned and closes it, all or nothing.
--
-- p_only_if_exhausted: close it only if its paid time AND the grace are over,
-- judged under the lock — so an extension that lands first keeps it open.
--
-- A card cannot be charged from inside a transaction. For a card consultation
-- this closes it and leaves lawyer_earnings null until
-- record_consultation_capture() is told the money was actually taken.
CREATE OR REPLACE FUNCTION public.settle_consultation(
  p_consultation_id   UUID,
  p_unpaid_minutes    INTEGER,
  p_only_if_exhausted BOOLEAN DEFAULT false,
  p_grace_seconds     INTEGER DEFAULT 0
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  c          consultations%ROWTYPE;
  v_now      TIMESTAMPTZ;
  v_credits  BOOLEAN;
  v_ceiling  BIGINT;
  v_elapsed  INTEGER;
  v_funded   BIGINT;
  v_billed   INTEGER;
  v_total    NUMERIC := 0;
  v_charged  BIGINT;
  v_grant    BIGINT := 0;
  v_wallet   BIGINT := 0;
  v_earned   NUMERIC;
BEGIN
  SELECT * INTO c FROM consultations WHERE id = p_consultation_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'consultation not found'; END IF;

  v_credits := c.payment_status = 'credits';

  -- Whoever finishes second finds it done. Judged on status, not on whether it
  -- was charged: one charged but never closed still needs finishing below.
  IF c.status NOT IN ('pending', 'in_progress') THEN
    RETURN jsonb_build_object(
      'settled', true, 'already', true,
      'answered', c.started_at IS NOT NULL,
      'duration_seconds', COALESCE(c.duration_seconds, 0),
      'total_rupees', COALESCE(c.total_amount, 0),
      'charged_paise', c.credits_charged_paise,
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
      'total_rupees', 0, 'charged_paise', 0, 'payment_status', c.payment_status);
  END IF;

  v_elapsed := GREATEST(0, FLOOR(EXTRACT(EPOCH FROM v_now - c.started_at)))::INTEGER;
  -- Mirrors spendingCeilingPaise() in src/lib/consultation.ts. Never null: a
  -- consultation with no known payment behind it bills nothing, rather than
  -- without limit. Card rows older than authorized_paise get their old hour.
  v_ceiling := CASE
    WHEN v_credits THEN COALESCE(c.credits_held_paise, 0)
    WHEN c.payment_status IN ('authorized', 'captured', 'paid', 'test_mode')
      THEN COALESCE(c.authorized_paise, ROUND(c.fee_per_minute * 60 * 100))
    ELSE 0 END;
  IF c.fee_per_minute > 0 THEN
    v_funded := FLOOR(v_ceiling * 60 / (c.fee_per_minute * 100));
  END IF;

  IF p_only_if_exhausted AND (v_funded IS NULL OR v_elapsed < v_funded + p_grace_seconds) THEN
    RETURN jsonb_build_object('settled', false);
  END IF;

  -- Time past what was paid for is not billed and not earned: a call nobody
  -- hung up runs until the sweep finds it hours later.
  v_billed := LEAST(v_elapsed, COALESCE(v_funded, v_elapsed));

  -- Same arithmetic, in the same floating point, as clientChargeRupees().
  IF v_billed > 0 AND c.fee_per_minute > 0 THEN
    v_total := GREATEST(CEIL((v_billed::float8 / 60) * c.fee_per_minute::float8)::NUMERIC, c.fee_per_minute);
  END IF;
  v_total := LEAST(v_total, v_ceiling::NUMERIC / 100);

  IF v_credits THEN
    -- Refuses to charge twice; returns the earlier charge if there was one.
    v_charged := charge_consultation_credits(c.id, ROUND(v_total * 100)::INTEGER);
    SELECT COALESCE(credits_from_grant_paise, 0), COALESCE(credits_from_wallet_paise, 0)
      INTO v_grant, v_wallet FROM consultations WHERE id = c.id;

    -- The bill is what was taken, and the time is what that bought.
    v_total := v_charged::NUMERIC / 100;
    IF c.fee_per_minute > 0 THEN
      v_billed := LEAST(v_billed, FLOOR(v_charged * 60 / (c.fee_per_minute * 100))::INTEGER);
    END IF;
    v_earned := LEAST(
      consultation_earnings_rupees(v_billed, c.fee_per_minute, p_unpaid_minutes,
        CASE WHEN v_grant + v_wallet > 0 THEN v_wallet::float8 / (v_grant + v_wallet) ELSE 0 END),
      v_wallet::NUMERIC / 100);
  END IF;

  UPDATE consultations
     SET status = 'completed', ended_at = v_now, duration_seconds = v_billed,
         total_amount = v_total, lawyer_earnings = v_earned
   WHERE id = c.id;

  RETURN jsonb_build_object(
    'settled', true, 'already', false, 'answered', true,
    'duration_seconds', v_billed, 'total_rupees', v_total,
    'charged_paise', v_charged, 'payment_status', c.payment_status);
END $$;

-- ── A card capture, once its outcome is known ────────────────────────────────
-- The advocate earns on a card consultation only when the money was taken.
CREATE OR REPLACE FUNCTION public.record_consultation_capture(
  p_consultation_id UUID,
  p_captured        BOOLEAN,
  p_unpaid_minutes  INTEGER
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  c consultations%ROWTYPE;
BEGIN
  SELECT * INTO c FROM consultations WHERE id = p_consultation_id FOR UPDATE;
  IF NOT FOUND OR c.status <> 'completed' THEN RETURN false; END IF;
  IF p_captured AND c.payment_status = 'paid' THEN RETURN true; END IF;
  -- Money taken outranks an earlier belief that it was not; never the reverse.
  IF c.payment_status NOT IN ('authorized', 'captured')
     AND NOT (p_captured AND c.payment_status = 'failed') THEN
    RETURN false;
  END IF;

  UPDATE consultations
     SET payment_status  = CASE WHEN p_captured THEN 'paid' ELSE 'failed' END,
         lawyer_earnings = CASE WHEN p_captured THEN LEAST(
             consultation_earnings_rupees(COALESCE(c.duration_seconds, 0), c.fee_per_minute, p_unpaid_minutes, 1),
             COALESCE(c.total_amount, 0)) ELSE 0 END
   WHERE id = c.id;
  RETURN true;
END $$;

-- ── Document orders leave reserved money alone ───────────────────────────────
-- Same signature, idempotency and errors as 20261205000003; only the funds
-- check changes. The message still contains INSUFFICIENT_FUNDS, which is what
-- callers look for.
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
  v_reserved  bigint;
  v_rupees    numeric;
  v_after     numeric;
BEGIN
  IF p_amount_paise IS NULL OR p_amount_paise <= 0 THEN
    RAISE EXCEPTION 'amount must be positive';
  END IF;
  IF p_idem_key IS NULL OR length(p_idem_key) = 0 THEN
    RAISE EXCEPTION 'idempotency key required';
  END IF;

  -- Lock the wallet so concurrent charges and reservations serialise.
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

  -- The part of the reservations the grant will not cover. One statement, so
  -- the grant and the holds are read as of the same instant.
  SELECT GREATEST(consultation_reserved_paise(p_account_id) - COALESCE(a.free_credit_paise, 0), 0)
    INTO v_reserved FROM accounts a WHERE a.id = p_account_id;

  IF v_bal_paise - COALESCE(v_reserved, 0) < p_amount_paise THEN
    RAISE EXCEPTION 'INSUFFICIENT_FUNDS: reserved for a consultation';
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

-- ── Server only ──────────────────────────────────────────────────────────────
DO $$
DECLARE
  f TEXT;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'public.consultation_reserved_paise(uuid, uuid)',
    'public.reserve_consultation(uuid, uuid, text, numeric, integer)',
    'public.extend_consultation_hold(uuid, uuid, integer, integer, integer)',
    'public.consultation_earnings_rupees(integer, numeric, integer, double precision)',
    'public.settle_consultation(uuid, integer, boolean, integer)',
    'public.record_consultation_capture(uuid, boolean, integer)',
    'public.debit_wallet_for_order(uuid, uuid, integer, text)'
  ] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', f);
  END LOOP;
EXCEPTION WHEN undefined_object THEN
  RAISE NOTICE 'anon/authenticated/service_role not present — grants left at defaults';
END $$;

-- ROLLBACK:
-- Deploy the previous code first; the new code calls these functions.
-- Then re-run the debit_wallet_for_order definition from 20261205000003 (it
-- replaces the one above), and:
-- DROP FUNCTION IF EXISTS public.reserve_consultation(uuid, uuid, text, numeric, integer);
-- DROP FUNCTION IF EXISTS public.extend_consultation_hold(uuid, uuid, integer, integer, integer);
-- DROP FUNCTION IF EXISTS public.settle_consultation(uuid, integer, boolean, integer);
-- DROP FUNCTION IF EXISTS public.record_consultation_capture(uuid, boolean, integer);
-- DROP FUNCTION IF EXISTS public.consultation_earnings_rupees(integer, numeric, integer, double precision);
-- DROP FUNCTION IF EXISTS public.consultation_reserved_paise(uuid, uuid);
-- ALTER TABLE public.wallet_topups DROP COLUMN IF EXISTS extend_consultation_id, DROP COLUMN IF EXISTS extend_to_minutes;
-- ALTER TABLE public.consultations DROP COLUMN IF EXISTS authorized_paise;
