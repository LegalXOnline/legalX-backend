-- Migration: 20261231000007_platform_fee
-- Description: [P3b]
--   ₹7 is added once to a consultation or document order the client pays for with
--   their own money. It is the platform's alone. A consultation wholly on welcome
--   credit has no fee, and neither does a top-up.
--
--   A consultation's fee is reserved with its minutes, so that it is always there
--   to take at the end. settle_consultation (20261231000008) takes it.
--
--   0 is the default everywhere, not 700: every row already there was sold
--   without a fee, and a consultation running while this is applied was too.
-- Run BEFORE deploying the code that uses it. Safe to re-run (idempotent).
-- Needs 20261225000001, 20261231000002 and 20261231000004.

ALTER TABLE public.consultations
  ADD COLUMN IF NOT EXISTS platform_fee_held_paise integer NOT NULL DEFAULT 0 CHECK (platform_fee_held_paise >= 0),
  ADD COLUMN IF NOT EXISTS platform_fee_paise      integer NOT NULL DEFAULT 0 CHECK (platform_fee_paise >= 0);
ALTER TABLE public.service_orders
  ADD COLUMN IF NOT EXISTS platform_fee_paise      integer NOT NULL DEFAULT 0 CHECK (platform_fee_paise >= 0);
ALTER TABLE public.order_checkouts
  ADD COLUMN IF NOT EXISTS platform_fee_paise      integer NOT NULL DEFAULT 0 CHECK (platform_fee_paise >= 0);

COMMENT ON COLUMN public.consultations.platform_fee_held_paise IS
  'Reserved for the platform fee on top of credits_held_paise. 0 when welcome credit covers every minute held.';
COMMENT ON COLUMN public.consultations.platform_fee_paise IS
  'The platform fee taken at settlement. Included in credits_charged_paise and total_amount; not in credits_from_wallet_paise or lawyer_earnings.';
COMMENT ON COLUMN public.service_orders.platform_fee_paise IS
  'The platform fee paid on top of price_snapshot_paise. Never refunded and never part of the advocate''s earning.';

-- ── What a client has reserved ───────────────────────────────────────────────
-- As in 20261225000001, with the fee.
CREATE OR REPLACE FUNCTION public.consultation_reserved_paise(p_account_id UUID, p_exclude UUID DEFAULT NULL)
RETURNS BIGINT LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_catalog AS $$
  SELECT COALESCE(SUM(c.credits_held_paise + c.platform_fee_held_paise), 0)::BIGINT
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

-- The most minutes, and the fee to hold with them. Welcome credit is spent
-- first, so minutes it covers alone carry no fee; past that the fee has to fit too.
CREATE OR REPLACE FUNCTION public.consultation_affordable(
  p_free BIGINT, p_wallet BIGINT, p_reserved BIGINT, p_per_minute BIGINT, p_max_minutes BIGINT,
  OUT minutes BIGINT, OUT fee_paise INTEGER
) LANGUAGE sql IMMUTABLE SET search_path = public, pg_catalog AS $$
  SELECT m, CASE WHEN m * p_per_minute > free_left THEN 700 ELSE 0 END
    FROM (SELECT free_left, LEAST(p_max_minutes, GREATEST(free_left / p_per_minute,
                   GREATEST(p_free + p_wallet - p_reserved - 700, 0) / p_per_minute)) AS m
            FROM (SELECT GREATEST(p_free - p_reserved, 0) AS free_left) f) x;
$$;

-- ── Opening a balance-funded consultation ────────────────────────────────────
-- As in 20261225000001, reserving the fee with the minutes.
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
  SELECT free_credit_paise INTO v_free FROM accounts WHERE id = p_client_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'account not found'; END IF;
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

-- ── Extending a running consultation ─────────────────────────────────────────
-- As in 20261225000001. One begun on welcome credit alone takes on the fee when
-- it is extended past it.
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

  SELECT free_credit_paise INTO v_free FROM accounts WHERE id = p_client_id FOR UPDATE;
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

-- ── Revenue ──────────────────────────────────────────────────────────────────
-- As in 20261231000004. A consultation's fee is already in what it was charged; an
-- order's is added here, cancelled orders included, because it is kept on those.
CREATE OR REPLACE FUNCTION public.admin_monthly_totals(p_months integer)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_catalog AS $$
  SELECT jsonb_agg(jsonb_build_object(
      'month', to_char(m.from_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM'),
      'consultation_paise', c.paise,
      'document_paise', COALESCE((SELECT sum(CASE WHEN o.doc_status = 'completed' THEN order_earning_paise(o.id) ELSE 0 END + o.platform_fee_paise)
                                    FROM service_orders o
                                   WHERE (o.doc_status = 'completed' OR (o.doc_status IN ('cancelled', 'refunded') AND o.platform_fee_paise > 0 AND order_is_paid(o)))
                                     AND o.created_at >= m.from_at AND o.created_at < m.to_at), 0),
      'consultations', c.total, 'chat', c.chat, 'voice', c.voice, 'video', c.video,
      'clients', a.clients, 'lawyers', a.lawyers,
      'disputes', (SELECT count(*) FROM disputes d WHERE d.created_at >= m.from_at AND d.created_at < m.to_at)
    ) ORDER BY m.from_at)
    FROM (SELECT ist_month_start(b) AS from_at, ist_month_start(b - 1) AS to_at FROM generate_series(0, p_months - 1) b) m
    CROSS JOIN LATERAL (
      SELECT COALESCE(sum(x.credits_charged_paise), 0) AS paise, count(*) AS total,
             count(*) FILTER (WHERE x.type = 'chat') AS chat, count(*) FILTER (WHERE x.type = 'voice') AS voice,
             count(*) FILTER (WHERE x.type = 'video') AS video
        FROM consultations x WHERE x.created_at >= m.from_at AND x.created_at < m.to_at) c
    CROSS JOIN LATERAL (
      SELECT count(*) FILTER (WHERE x.role::text = 'client') AS clients, count(*) FILTER (WHERE x.role::text = 'lawyer') AS lawyers
        FROM accounts x WHERE x.created_at >= m.from_at AND x.created_at < m.to_at) a;
$$;

DO $$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'public.consultation_reserved_paise(uuid, uuid)',
    'public.consultation_affordable(bigint, bigint, bigint, bigint, bigint)',
    'public.reserve_consultation(uuid, uuid, text, numeric, integer)',
    'public.extend_consultation_hold(uuid, uuid, integer, integer, integer)',
    'public.admin_monthly_totals(integer)'
  ] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', f);
  END LOOP;
EXCEPTION WHEN undefined_object THEN
  RAISE NOTICE 'anon/authenticated/service_role not present — grants left at defaults';
END $$;

NOTIFY pgrst, 'reload schema';

-- ROLLBACK:
-- Deploy the previous code first. Then re-run consultation_reserved_paise,
-- reserve_consultation and extend_consultation_hold from 20261225000001, and
-- admin_monthly_totals from 20261231000004, and:
-- DROP FUNCTION IF EXISTS public.consultation_affordable(bigint, bigint, bigint, bigint, bigint);
-- UPDATE public.consultations SET platform_fee_held_paise = 0 WHERE status IN ('pending', 'in_progress');
-- Leave the columns: they are the record of fees already taken.
