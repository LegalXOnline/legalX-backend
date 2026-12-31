-- Migration: 20261231000010_wallet_buckets
-- Description: [P4]
--   A client's wallet has three buckets:
--     welcome    accounts.free_credit_paise, once at signup, gone 3 months after it
--     promo      wallet_promo_credits, given by an admin, each gone 30 days after it
--     purchased  wallets.balance, everything the client paid for; never expires
--   Spent in that order, everywhere. What is not used stays where it was, with the
--   same expiry, and a refund puts each part back where it came from.
--
--   Expired credit cannot be spent from the moment it expires; the daily job
--   (wallet_expire_credits) then writes it off and records that. A consultation
--   already running keeps the credit it was placed with.
--
--   An advocate now earns in full on a consultation paid with credit, as they
--   already did on a document. Consultations already settled do not change.
--
--   No refund carries a bonus any more.
-- Run BEFORE deploying the code that uses it, after 20261231000009. The code before it
-- keeps working. Safe to re-run (idempotent). Afterwards never re-run 20261130000001,
-- 20261225000001, 20261229000001 or 20261231000007-9: they would put older functions back.

-- ── The buckets ──────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.wallet_promo_credits (
  id              uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id      uuid        NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  granted_paise   integer     NOT NULL CHECK (granted_paise > 0),
  remaining_paise integer     NOT NULL CHECK (remaining_paise BETWEEN 0 AND granted_paise),
  note            text        NOT NULL,
  granted_by      uuid,
  created_at      timestamptz NOT NULL DEFAULT now(),
  expires_at      timestamptz NOT NULL DEFAULT now() + interval '30 days'
);
CREATE INDEX IF NOT EXISTS idx_wallet_promo_credits_open
  ON public.wallet_promo_credits (account_id, expires_at) WHERE remaining_paise > 0;

-- What expired unused, one row per write-off.
CREATE TABLE IF NOT EXISTS public.wallet_credit_write_offs (
  id           uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id   uuid        NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  bucket       text        NOT NULL CHECK (bucket IN ('welcome', 'promo')),
  promo_id     uuid,
  amount_paise integer     NOT NULL CHECK (amount_paise > 0),
  expired_at   timestamptz NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_wallet_credit_write_offs_account ON public.wallet_credit_write_offs (account_id);
ALTER TABLE public.wallet_promo_credits ENABLE ROW LEVEL SECURITY;     -- no policy: the API only
ALTER TABLE public.wallet_credit_write_offs ENABLE ROW LEVEL SECURITY; -- no policy: the API only

ALTER TABLE public.consultations ADD COLUMN IF NOT EXISTS credits_from_promo_paise integer NOT NULL DEFAULT 0;
COMMENT ON COLUMN public.consultations.credits_from_grant_paise IS
  'Welcome and bonus credit together. credits_from_promo_paise is the bonus part of it.';
COMMENT ON COLUMN public.accounts.free_credit_paise IS
  'Welcome bucket in paise. Spendable on anything before the other buckets until 3 months after created_at; read it through wallet_buckets(). Never withdrawable; a refund returns it here.';

-- A charge can now draw on both kinds of credit.
ALTER TABLE public.welcome_credit_spends
  ADD COLUMN IF NOT EXISTS promo_paise          integer NOT NULL DEFAULT 0 CHECK (promo_paise >= 0),
  ADD COLUMN IF NOT EXISTS promo_returned_paise integer NOT NULL DEFAULT 0 CHECK (promo_returned_paise >= 0),
  -- [{"id": ..., "paise": ..., "returned": ...}] in the order they were spent.
  ADD COLUMN IF NOT EXISTS promo_parts          jsonb   NOT NULL DEFAULT '[]';
ALTER TABLE public.welcome_credit_spends DROP CONSTRAINT IF EXISTS welcome_credit_spends_credit_paise_check;
ALTER TABLE public.welcome_credit_spends ADD CONSTRAINT welcome_credit_spends_credit_paise_check
  CHECK (credit_paise >= 0 AND credit_paise + promo_paise > 0);

-- No bonus on refunds. The code before this one reads its bonus from here.
INSERT INTO public.app_settings (key, value) VALUES ('refund_coin_bonus_paise', '0')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value;

-- ── Reading them ─────────────────────────────────────────────────────────────
-- The welcome credit's life. The only place that says three months.
CREATE OR REPLACE FUNCTION public.welcome_credit_expires_at(p_signed_up timestamptz)
RETURNS timestamptz LANGUAGE sql STABLE SET search_path = public, pg_catalog AS $$
  SELECT ((p_signed_up AT TIME ZONE 'UTC') + interval '3 months') AT TIME ZONE 'UTC';
$$;

-- Each bucket as it stands, or as it stood for something placed at p_at.
CREATE OR REPLACE FUNCTION public.wallet_buckets(p_account_id uuid, p_at timestamptz DEFAULT now())
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_catalog AS $$
  SELECT jsonb_build_object(
    'welcome_paise', CASE WHEN welcome_credit_expires_at(a.created_at) > p_at THEN COALESCE(a.free_credit_paise, 0) ELSE 0 END,
    'welcome_expires_at', welcome_credit_expires_at(a.created_at),
    'promo_paise', COALESCE(p.paise, 0),
    'promo_expires_at', p.next_expiry, -- the first of them to go
    'promo_last_expires_at', p.last_expiry,
    'purchased_paise', COALESCE((SELECT ROUND(w.balance * 100)::bigint FROM wallets w WHERE w.account_id = a.id), 0))
    FROM accounts a
    LEFT JOIN LATERAL (SELECT SUM(c.remaining_paise) AS paise, MIN(c.expires_at) AS next_expiry, MAX(c.expires_at) AS last_expiry FROM wallet_promo_credits c
                        WHERE c.account_id = a.id AND c.remaining_paise > 0 AND c.expires_at > p_at) p ON true
   WHERE a.id = p_account_id;
$$;

-- Welcome and bonus credit together: what can be spent before the client's own money.
CREATE OR REPLACE FUNCTION public.wallet_credit_paise(p_account_id uuid, p_at timestamptz DEFAULT now())
RETURNS bigint LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_catalog AS $$
  SELECT COALESCE((b->>'welcome_paise')::bigint + (b->>'promo_paise')::bigint, 0) FROM wallet_buckets(p_account_id, p_at) b;
$$;

-- ── Spending credit ──────────────────────────────────────────────────────────
-- Up to p_max_paise: welcome first, then bonus, soonest to expire first. The caller
-- holds the account's row lock.
CREATE OR REPLACE FUNCTION public.wallet_spend_credit(
  p_account_id uuid, p_max_paise integer, p_at timestamptz DEFAULT now(),
  OUT welcome_paise integer, OUT promo_paise integer, OUT promo_parts jsonb
) LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_catalog AS $$
DECLARE c wallet_promo_credits%ROWTYPE; v_take integer;
BEGIN
  promo_paise := 0; promo_parts := '[]';
  SELECT LEAST(GREATEST(p_max_paise, 0), (wallet_buckets(p_account_id, p_at)->>'welcome_paise')::integer) INTO welcome_paise;
  welcome_paise := COALESCE(welcome_paise, 0);
  IF welcome_paise > 0 THEN
    UPDATE accounts SET free_credit_paise = free_credit_paise - welcome_paise WHERE id = p_account_id;
  END IF;
  FOR c IN SELECT * FROM wallet_promo_credits WHERE account_id = p_account_id AND remaining_paise > 0 AND expires_at > p_at
            ORDER BY expires_at, id FOR UPDATE LOOP
    v_take := LEAST(c.remaining_paise, p_max_paise - welcome_paise - promo_paise);
    EXIT WHEN v_take <= 0;
    UPDATE wallet_promo_credits SET remaining_paise = remaining_paise - v_take WHERE id = c.id;
    promo_paise := promo_paise + v_take;
    promo_parts := promo_parts || jsonb_build_object('id', c.id, 'paise', v_take, 'returned', 0);
  END LOOP;
END $$;

-- ── Consultations ────────────────────────────────────────────────────────────
-- As in 20261231000007, on all the credit there is.
CREATE OR REPLACE FUNCTION public.reserve_consultation(
  p_client_id UUID, p_lawyer_id UUID, p_type TEXT, p_fee_per_minute NUMERIC, p_max_minutes INTEGER
) RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_catalog AS $$
DECLARE
  v_free       BIGINT;
  v_wallet     BIGINT;
  v_reserved   BIGINT;
  v_per_minute BIGINT := ROUND(p_fee_per_minute * 100)::BIGINT;
  a            RECORD;
  v_id         UUID;
  v_superseded JSONB;
BEGIN
  IF v_per_minute IS NULL OR v_per_minute <= 0 OR COALESCE(p_max_minutes, 0) < 1 THEN
    RAISE EXCEPTION 'invalid consultation terms';
  END IF;

  PERFORM 1 FROM consultations
    WHERE client_id = p_client_id AND status IN ('pending', 'in_progress')
    ORDER BY id FOR UPDATE;
  PERFORM 1 FROM accounts WHERE id = p_client_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'account not found'; END IF;
  v_free := wallet_credit_paise(p_client_id);
  SELECT ROUND(balance * 100)::BIGINT INTO v_wallet FROM wallets WHERE account_id = p_client_id FOR UPDATE;
  v_free := COALESCE(v_free, 0);
  v_wallet := COALESCE(v_wallet, 0);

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

  v_reserved := consultation_reserved_paise(p_client_id);
  SELECT * INTO a FROM consultation_affordable(v_free, v_wallet, v_reserved, v_per_minute, p_max_minutes);

  IF a.minutes < 1 THEN
    RETURN jsonb_build_object(
      'ok', false,
      'spendable_paise', v_free + v_wallet,
      'available_paise', GREATEST(v_free + v_wallet - v_reserved, 0),
      -- Enough for a minute, were another consultation not using it.
      'in_use', (SELECT x.minutes >= 1 FROM consultation_affordable(v_free, v_wallet, 0, v_per_minute, 1) x),
      'superseded', v_superseded);
  END IF;

  -- The Agora channel is the consultation's own id, written in the same insert:
  -- /accept refuses a consultation with no room.
  v_id := gen_random_uuid();
  INSERT INTO consultations
    (id, client_id, lawyer_id, type, status, fee_per_minute, payment_status,
     credits_held_paise, platform_fee_held_paise, hms_room_id, hms_session_id)
  VALUES
    (v_id, p_client_id, p_lawyer_id, p_type, 'pending', p_fee_per_minute, 'credits',
     a.minutes * v_per_minute, a.fee_paise, v_id::TEXT, v_id::TEXT);

  RETURN jsonb_build_object(
    'ok', true,
    'consultation_id', v_id,
    'minutes', a.minutes,
    'held_paise', a.minutes * v_per_minute,
    'platform_fee_held_paise', a.fee_paise,
    'spendable_paise', v_free + v_wallet,
    'available_paise', v_free + v_wallet - v_reserved,
    'superseded', v_superseded);
END $$;

CREATE OR REPLACE FUNCTION public.extend_consultation_hold(
  p_consultation_id UUID, p_client_id UUID, p_total_minutes INTEGER, p_max_minutes INTEGER, p_grace_seconds INTEGER
) RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_catalog AS $$
DECLARE
  c            consultations%ROWTYPE;
  v_free       BIGINT;
  v_wallet     BIGINT;
  v_per_minute BIGINT;
  v_held       BIGINT;
  v_fee        INTEGER;
  a            RECORD;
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
  v_fee        := c.platform_fee_held_paise;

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

  PERFORM 1 FROM accounts WHERE id = p_client_id FOR UPDATE;
  v_free := wallet_credit_paise(p_client_id, c.created_at);
  SELECT ROUND(balance * 100)::BIGINT INTO v_wallet FROM wallets WHERE account_id = p_client_id FOR UPDATE;
  SELECT * INTO a FROM consultation_affordable(COALESCE(v_free, 0), COALESCE(v_wallet, 0),
    consultation_reserved_paise(p_client_id, c.id), v_per_minute, LEAST(p_total_minutes, p_max_minutes));

  -- Never lowered: a consultation keeps what it was already promised.
  IF a.minutes * v_per_minute > v_held THEN
    v_held := a.minutes * v_per_minute;
    v_fee  := GREATEST(v_fee, a.fee_paise);
    UPDATE consultations SET credits_held_paise = v_held, platform_fee_held_paise = v_fee WHERE id = c.id;
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'held_paise', v_held,
    'platform_fee_held_paise', v_fee,
    'minutes', v_held / v_per_minute,
    'extended', v_held > COALESCE(c.credits_held_paise, 0));
END $$;

-- As in 20261130000001, by bucket.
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
  v_placed     TIMESTAMPTZ;
  v_charged    INTEGER;
  v_amount     INTEGER;
  v_from_free  INTEGER;
  s            RECORD;
  v_remaining  INTEGER;
  v_wallet_id  UUID;
  v_bal_paise  INTEGER;
  v_from_wall  INTEGER;
  v_after      NUMERIC;
BEGIN
  SELECT client_id, credits_held_paise, credits_charged_paise, created_at
    INTO v_client, v_held, v_charged, v_placed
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

  -- Welcome credit, then bonus credit, as they stood when the call was placed:
  -- credit that ran out mid-call had already been promised to it.
  PERFORM 1 FROM accounts WHERE id = v_client FOR UPDATE;
  SELECT * INTO s FROM wallet_spend_credit(v_client, v_amount, v_placed);
  v_from_free := s.welcome_paise + s.promo_paise;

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
              'consultation', p_consultation_id, 'Consultation charge');
    END IF;
  END IF;

  -- Recorded as what was actually taken, by source, so it reconciles with the ledger.
  UPDATE consultations
     SET credits_charged_paise     = v_from_free + v_from_wall,
         credits_from_grant_paise  = v_from_free,
         credits_from_promo_paise  = s.promo_paise,
         credits_from_wallet_paise = v_from_wall
   WHERE id = p_consultation_id;

  RETURN v_from_free + v_from_wall;
END $$;

-- As in 20261231000008, the advocate earning on the whole charge.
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
    -- In full, whichever bucket paid: the platform funds the credit, not the advocate.
    v_earned := LEAST(
      consultation_earnings_rupees(v_billed, c.fee_per_minute, p_unpaid_minutes, 1),
      v_charged::NUMERIC / 100);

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

-- ── Orders and add-ons ───────────────────────────────────────────────────────
-- As in 20261231000009, by bucket.
CREATE OR REPLACE FUNCTION public.debit_wallet_for_order(
  p_order_id uuid, p_account_id uuid, p_amount_paise integer, p_idem_key text
) RETURNS numeric LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_catalog AS $$
DECLARE
  w          wallets%ROWTYPE;
  v_free     integer;
  v_balance  bigint;
  v_credit   integer;
  v_after    numeric;
  s          record;
BEGIN
  IF p_amount_paise IS NULL OR p_amount_paise <= 0 THEN
    RAISE EXCEPTION 'amount must be positive';
  END IF;
  IF p_idem_key IS NULL OR length(p_idem_key) = 0 THEN
    RAISE EXCEPTION 'idempotency key required';
  END IF;

  -- Account then wallet, as everywhere, so charges and reservations queue.
  PERFORM 1 FROM accounts WHERE id = p_account_id FOR UPDATE;
  SELECT * INTO w FROM wallets WHERE account_id = p_account_id FOR UPDATE;
  v_free := wallet_credit_paise(p_account_id);
  v_balance := ROUND(COALESCE(w.balance, 0) * 100)::bigint;

  -- Idempotent: this key has already been charged — return the balance, no-op.
  IF EXISTS (SELECT 1 FROM wallet_transactions WHERE gateway_ref = p_idem_key) THEN
    RETURN w.balance;
  END IF;

  IF v_free + v_balance < p_amount_paise THEN
    RAISE EXCEPTION 'INSUFFICIENT_FUNDS';
  END IF;
  IF v_free + v_balance - consultation_reserved_paise(p_account_id) < p_amount_paise THEN
    RAISE EXCEPTION 'INSUFFICIENT_FUNDS: reserved for a consultation';
  END IF;

  v_credit := LEAST(v_free, p_amount_paise);
  IF v_credit > 0 THEN
    IF w.id IS NULL THEN -- never topped up; the credit covers it all
      INSERT INTO wallets (account_id, balance) VALUES (p_account_id, 0) RETURNING * INTO w;
    END IF;
    SELECT * INTO s FROM wallet_spend_credit(p_account_id, v_credit);
    IF s.welcome_paise > 0 THEN
      UPDATE wallets SET balance = balance + s.welcome_paise::numeric / 100 WHERE id = w.id RETURNING balance INTO v_after;
      INSERT INTO wallet_transactions (wallet_id, type, amount, balance_after, reference_type, reference_id, gateway_ref, note, created_at)
      VALUES (w.id, 'credit', s.welcome_paise::numeric / 100, v_after, 'welcome_credit', p_order_id,
              'welcome_credit:' || p_idem_key, 'Welcome credit used', clock_timestamp());
    END IF;
    IF s.promo_paise > 0 THEN
      UPDATE wallets SET balance = balance + s.promo_paise::numeric / 100 WHERE id = w.id RETURNING balance INTO v_after;
      INSERT INTO wallet_transactions (wallet_id, type, amount, balance_after, reference_type, reference_id, gateway_ref, note, created_at)
      VALUES (w.id, 'credit', s.promo_paise::numeric / 100, v_after, 'promo_credit', p_order_id,
              'promo_credit:' || p_idem_key, 'Bonus credit used', clock_timestamp());
    END IF;
    INSERT INTO welcome_credit_spends (charge_key, account_id, credit_paise, promo_paise, promo_parts, wallet_paise, kept_paise)
    VALUES (p_idem_key, p_account_id, s.welcome_paise, s.promo_paise, s.promo_parts, p_amount_paise - v_credit,
            COALESCE((SELECT o.platform_fee_paise FROM service_orders o
                       WHERE o.id = p_order_id AND p_idem_key = 'order_charge:' || o.id), 0));
  END IF;

  UPDATE wallets SET balance = balance - p_amount_paise::numeric / 100, updated_at = now()
   WHERE id = w.id RETURNING balance INTO v_after;
  -- reference_id is the order (a uuid); gateway_ref is the idempotency key
  -- (text), the UNIQUE index on which is the real double-charge guard.
  INSERT INTO wallet_transactions
    (wallet_id, type, amount, balance_after, reference_type, reference_id, gateway_ref, note, created_at)
  VALUES
    (w.id, 'debit', p_amount_paise::numeric / 100, v_after, 'document_order', p_order_id, p_idem_key, 'Document order payment', clock_timestamp());
  RETURN v_after;
END $$;

-- Gives back money charged from the wallet under p_charge_key, each part to where it
-- came from: the client's own first, less what is kept, then bonus credit, then
-- welcome credit, the reverse of how it was spent. Credit keeps its expiry, so credit
-- that has expired meanwhile comes back expired. With no credit in the charge (or for
-- a card payment going to the wallet) all of it is purchased coins.
-- A repeated p_reference raises unique_violation, as credit_wallet does.
-- p_bonus_paise is for the code before this: a bonus is no longer paid.
DROP FUNCTION IF EXISTS public.refund_order_coins(uuid, integer, text, text, text, integer);
CREATE FUNCTION public.refund_order_coins(
  p_account_id uuid, p_amount_paise integer, p_reference text, p_note text, p_charge_key text, p_bonus_paise integer DEFAULT 0
) RETURNS numeric LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_catalog AS $$
DECLARE
  s welcome_credit_spends%ROWTYPE; v_after numeric; v_wallet integer; v_welcome integer; v_promo integer;
  v_paid integer := p_amount_paise - COALESCE(p_bonus_paise, 0);
  v_left integer; v_give integer; i integer;
BEGIN
  PERFORM 1 FROM accounts WHERE id = p_account_id FOR UPDATE;
  v_after := credit_wallet(p_account_id, v_paid, p_reference, p_note);
  SELECT * INTO s FROM welcome_credit_spends WHERE charge_key = p_charge_key AND account_id = p_account_id FOR UPDATE;
  IF NOT FOUND THEN RETURN v_after; END IF;

  v_wallet  := LEAST(v_paid, GREATEST(s.wallet_paise - s.kept_paise - s.wallet_returned_paise, 0));
  v_promo   := LEAST(v_paid - v_wallet, s.promo_paise - s.promo_returned_paise);
  v_welcome := LEAST(v_paid - v_wallet - v_promo, s.credit_paise - s.credit_returned_paise);

  v_left := v_promo;
  FOR i IN REVERSE jsonb_array_length(s.promo_parts) - 1 .. 0 LOOP
    v_give := LEAST(v_left, (s.promo_parts->i->>'paise')::integer - (s.promo_parts->i->>'returned')::integer);
    CONTINUE WHEN v_give <= 0;
    UPDATE wallet_promo_credits SET remaining_paise = remaining_paise + v_give WHERE id = (s.promo_parts->i->>'id')::uuid;
    s.promo_parts := jsonb_set(s.promo_parts, ARRAY[i::text, 'returned'], to_jsonb((s.promo_parts->i->>'returned')::integer + v_give));
    v_left := v_left - v_give;
  END LOOP;
  UPDATE welcome_credit_spends
     SET wallet_returned_paise = wallet_returned_paise + v_wallet, credit_returned_paise = credit_returned_paise + v_welcome,
         promo_returned_paise = promo_returned_paise + v_promo, promo_parts = s.promo_parts
   WHERE charge_key = s.charge_key;

  IF v_promo > 0 THEN
    UPDATE wallets SET balance = balance - v_promo::numeric / 100 WHERE account_id = p_account_id RETURNING balance INTO v_after;
    INSERT INTO wallet_transactions (wallet_id, type, amount, balance_after, reference_type, gateway_ref, note, created_at)
    SELECT id, 'debit', v_promo::numeric / 100, v_after, 'promo_credit', 'promo_credit_return:' || p_reference,
           'Returned to your bonus credit', clock_timestamp() FROM wallets WHERE account_id = p_account_id;
  END IF;
  IF v_welcome > 0 THEN
    UPDATE wallets SET balance = balance - v_welcome::numeric / 100 WHERE account_id = p_account_id RETURNING balance INTO v_after;
    INSERT INTO wallet_transactions (wallet_id, type, amount, balance_after, reference_type, gateway_ref, note, created_at)
    SELECT id, 'debit', v_welcome::numeric / 100, v_after, 'welcome_credit', 'welcome_credit_return:' || p_reference,
           'Returned to your welcome credit', clock_timestamp() FROM wallets WHERE account_id = p_account_id;
    UPDATE accounts SET free_credit_paise = COALESCE(free_credit_paise, 0) + v_welcome WHERE id = p_account_id;
  END IF;
  RETURN v_after;
END $$;

-- ── Giving bonus credit, and writing off what expired ────────────────────────
CREATE OR REPLACE FUNCTION public.admin_grant_promo(p_account_id uuid, p_amount_paise integer, p_note text, p_admin_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_catalog AS $$
DECLARE v_before bigint; c wallet_promo_credits%ROWTYPE;
BEGIN
  PERFORM 1 FROM accounts WHERE id = p_account_id FOR UPDATE;
  v_before := (wallet_buckets(p_account_id)->>'promo_paise')::bigint;
  INSERT INTO wallet_promo_credits (account_id, granted_paise, remaining_paise, note, granted_by)
  VALUES (p_account_id, p_amount_paise, p_amount_paise, p_note, p_admin_id) RETURNING * INTO c;
  RETURN jsonb_build_object('previous_paise', v_before, 'promo_paise', v_before + p_amount_paise, 'expires_at', c.expires_at);
END $$;

-- Credit promised to a consultation still open is left until that is settled.
CREATE OR REPLACE FUNCTION public.wallet_expire_credits(p_limit integer DEFAULT 1000)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_catalog AS $$
DECLARE v_id uuid; a accounts%ROWTYPE; c wallet_promo_credits%ROWTYPE;
  v_accounts integer := 0; v_welcome bigint := 0; v_promo bigint := 0;
BEGIN
  FOR v_id IN
    SELECT x.id FROM accounts x
     WHERE ((x.free_credit_paise > 0 AND welcome_credit_expires_at(x.created_at) <= now())
            OR EXISTS (SELECT 1 FROM wallet_promo_credits p WHERE p.account_id = x.id AND p.remaining_paise > 0 AND p.expires_at <= now()))
       AND consultation_reserved_paise(x.id) = 0
     ORDER BY x.id LIMIT p_limit
  LOOP
    SELECT * INTO a FROM accounts WHERE id = v_id FOR UPDATE;
    CONTINUE WHEN consultation_reserved_paise(v_id) > 0; -- placed while waiting for the lock
    v_accounts := v_accounts + 1;
    IF a.free_credit_paise > 0 AND welcome_credit_expires_at(a.created_at) <= now() THEN
      INSERT INTO wallet_credit_write_offs (account_id, bucket, amount_paise, expired_at)
      VALUES (a.id, 'welcome', a.free_credit_paise, welcome_credit_expires_at(a.created_at));
      UPDATE accounts SET free_credit_paise = 0 WHERE id = a.id;
      v_welcome := v_welcome + a.free_credit_paise;
    END IF;
    FOR c IN SELECT * FROM wallet_promo_credits WHERE account_id = v_id AND remaining_paise > 0 AND expires_at <= now() FOR UPDATE LOOP
      INSERT INTO wallet_credit_write_offs (account_id, bucket, promo_id, amount_paise, expired_at)
      VALUES (v_id, 'promo', c.id, c.remaining_paise, c.expires_at);
      UPDATE wallet_promo_credits SET remaining_paise = 0 WHERE id = c.id;
      v_promo := v_promo + c.remaining_paise;
    END LOOP;
  END LOOP;
  RETURN jsonb_build_object('accounts', v_accounts, 'welcome_paise', v_welcome, 'promo_paise', v_promo);
END $$;

-- A deleted account's welcome credit is emptied by account_anonymize; this is the rest.
CREATE OR REPLACE FUNCTION public.wallet_drop_promo() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_catalog AS $$
BEGIN
  UPDATE wallet_promo_credits SET remaining_paise = 0 WHERE account_id = NEW.id AND remaining_paise > 0;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS trg_wallet_drop_promo ON public.accounts;
CREATE TRIGGER trg_wallet_drop_promo AFTER UPDATE OF deleted_at ON public.accounts
  FOR EACH ROW WHEN (NEW.deleted_at IS NOT NULL AND OLD.deleted_at IS NULL) EXECUTE FUNCTION public.wallet_drop_promo();

DO $$
DECLARE f text;
BEGIN
  REVOKE ALL ON public.wallet_promo_credits, public.wallet_credit_write_offs FROM PUBLIC, anon, authenticated;
  GRANT ALL ON public.wallet_promo_credits, public.wallet_credit_write_offs TO service_role;
  FOREACH f IN ARRAY ARRAY[
    'public.welcome_credit_expires_at(timestamptz)',
    'public.wallet_buckets(uuid, timestamptz)',
    'public.wallet_credit_paise(uuid, timestamptz)',
    'public.wallet_spend_credit(uuid, integer, timestamptz)',
    'public.reserve_consultation(uuid, uuid, text, numeric, integer)',
    'public.extend_consultation_hold(uuid, uuid, integer, integer, integer)',
    'public.charge_consultation_credits(uuid, integer)',
    'public.settle_consultation(uuid, integer, boolean, integer)',
    'public.debit_wallet_for_order(uuid, uuid, integer, text)',
    'public.refund_order_coins(uuid, integer, text, text, text, integer)',
    'public.admin_grant_promo(uuid, integer, text, uuid)',
    'public.wallet_expire_credits(integer)',
    'public.wallet_drop_promo()'
  ] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', f);
  END LOOP;
EXCEPTION WHEN undefined_object THEN
  RAISE NOTICE 'anon/authenticated/service_role not present — grants left at defaults';
END $$;

NOTIFY pgrst, 'reload schema';

-- ROLLBACK:
-- Deploy the previous code first. Then DROP TRIGGER trg_wallet_drop_promo ON public.accounts and
-- re-run charge_consultation_credits from 20261130000001, then 20261231000007, 8 and 9 in full.
-- Keep the two tables and the new columns: bonus credit still unspent is recorded only there.
