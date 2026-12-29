-- Final audit: a consultation is paid out once, and an admin's wallet
-- adjustment cannot overwrite a payment made at the same moment.
--
-- Run BEFORE deploying the code that uses it. Safe with the previous code, and
-- safe to run twice.

-- ── Which payout a consultation is in ────────────────────────────────────────
-- Payouts summed every completed consultation in their period, and nothing said
-- a consultation had been counted. Two overlapping periods paid it twice.
DO $$
DECLARE v_first boolean := to_regclass('public.payout_consultations') IS NULL;
BEGIN
  CREATE TABLE IF NOT EXISTS public.payout_consultations (
    consultation_id uuid PRIMARY KEY REFERENCES public.consultations(id) ON DELETE CASCADE,
    payout_id       uuid NOT NULL REFERENCES public.payouts(id) ON DELETE CASCADE,
    created_at      timestamptz NOT NULL DEFAULT now()
  );
  CREATE INDEX IF NOT EXISTS idx_payout_consultations_payout ON public.payout_consultations(payout_id);
  ALTER TABLE public.payout_consultations ENABLE ROW LEVEL SECURITY;

  -- Once, for payouts made out before this existed: what had ended when the
  -- payout was last written is taken to be in it, the paid one first.
  IF v_first THEN
    INSERT INTO public.payout_consultations (consultation_id, payout_id)
    SELECT DISTINCT ON (c.id) c.id, p.id
      FROM public.consultations c
      JOIN public.payouts p ON p.lawyer_id = c.lawyer_id AND p.status <> 'cancelled'
       AND (c.created_at AT TIME ZONE 'UTC')::date BETWEEN p.period_start AND p.period_end
       AND COALESCE(c.ended_at, c.created_at) <= p.updated_at
     WHERE c.status = 'completed' AND c.lawyer_earnings > 0
     ORDER BY c.id, (p.status IN ('processing', 'paid')) DESC, p.created_at;
  END IF;
END $$;

-- Earned in the period and not in another payout. Being in this lawyer's payout
-- for the same period is fine: that one is being made out again. One row, so
-- the database API's 1000-row page cannot cut it short.
CREATE OR REPLACE FUNCTION public.payout_open_consultations(p_start date, p_end date)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_catalog AS $$
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
           'consultation_id', c.id, 'lawyer_id', c.lawyer_id, 'earnings', c.lawyer_earnings)), '[]'::jsonb)
    FROM consultations c
   WHERE c.status = 'completed' AND c.lawyer_earnings > 0 AND c.lawyer_id IS NOT NULL
     AND (c.created_at AT TIME ZONE 'UTC')::date BETWEEN p_start AND p_end
     AND NOT EXISTS (
       SELECT 1 FROM payout_consultations i JOIN payouts p ON p.id = i.payout_id
        WHERE i.consultation_id = c.id AND p.status <> 'cancelled'
          AND NOT (p.period_start = p_start AND p.period_end = p_end));
$$;

-- payout_save, with the consultations behind the figure checked and recorded in
-- the same transaction.
CREATE OR REPLACE FUNCTION public.payout_commit(p_row jsonb, p_items jsonb, p_consultations jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_catalog AS $$
DECLARE v_ids uuid[]; v_open jsonb; v_saved jsonb; v_payout uuid;
BEGIN
  SELECT COALESCE(array_agg((c->>'consultation_id')::uuid), '{}') INTO v_ids FROM jsonb_array_elements(p_consultations) c;
  -- Two runs over overlapping periods queue here, and the second then sees the first's.
  PERFORM 1 FROM consultations WHERE id = ANY(v_ids) ORDER BY id FOR UPDATE;
  v_open := payout_open_consultations((p_row->>'period_start')::date, (p_row->>'period_end')::date);
  IF EXISTS (
       SELECT 1 FROM jsonb_array_elements(p_consultations) c
        WHERE NOT EXISTS (SELECT 1 FROM jsonb_array_elements(v_open) e
                           WHERE e->>'consultation_id' = c->>'consultation_id'
                             AND (e->>'earnings')::numeric = (c->>'earnings')::numeric
                             AND e->>'lawyer_id' = p_row->>'lawyer_id')) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'ORDERS_CHANGED');
  END IF;

  v_saved := payout_save(p_row, p_items);
  IF NOT (v_saved->>'ok')::boolean THEN RETURN v_saved; END IF;
  v_payout := (v_saved->'payout'->>'id')::uuid;

  DELETE FROM payout_consultations WHERE payout_id = v_payout AND NOT (consultation_id = ANY(v_ids));
  INSERT INTO payout_consultations (consultation_id, payout_id) SELECT unnest(v_ids), v_payout
  ON CONFLICT (consultation_id) DO UPDATE SET payout_id = EXCLUDED.payout_id; -- from a cancelled one
  RETURN v_saved;
END $$;

-- Whether a payout about to be paid is still the sum of what is recorded in it.
-- False for one made out before this migration that shares a consultation with
-- another, and for a cancelled one whose consultations have since moved.
CREATE OR REPLACE FUNCTION public.payout_adds_up(p_payout_id uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_catalog AS $$
  SELECT p.status IN ('processing', 'paid') OR p.gross_amount =
         (SELECT COALESCE(sum(c.lawyer_earnings), 0) FROM payout_consultations i
            JOIN consultations c ON c.id = i.consultation_id WHERE i.payout_id = p.id)
       + (SELECT COALESCE(sum(COALESCE(i.amount_paise, o.earning_paise)), 0) / 100.0 FROM payout_items i
            JOIN service_orders o ON o.id = i.order_id WHERE i.payout_id = p.id AND i.released_at IS NULL)
    FROM payouts p WHERE p.id = p_payout_id;
$$;

-- ── An admin's wallet adjustment ─────────────────────────────────────────────
-- The route read the balance, added to it and wrote it back, so a top-up or a
-- charge in between was undone. The ledger row was a separate write that could
-- fail on its own.
CREATE OR REPLACE FUNCTION public.admin_adjust_wallet(p_account_id uuid, p_delta numeric, p_note text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_catalog AS $$
DECLARE w wallets%ROWTYPE;
BEGIN
  INSERT INTO wallets (account_id, balance) SELECT p_account_id, 0
   WHERE NOT EXISTS (SELECT 1 FROM wallets WHERE account_id = p_account_id) ON CONFLICT DO NOTHING;
  SELECT * INTO w FROM wallets WHERE account_id = p_account_id FOR UPDATE;
  IF w.balance + p_delta < 0 THEN
    RETURN jsonb_build_object('ok', false, 'code', 'INSUFFICIENT_BALANCE', 'balance', w.balance);
  END IF;
  UPDATE wallets SET balance = w.balance + p_delta, updated_at = now() WHERE id = w.id;
  INSERT INTO wallet_transactions (wallet_id, type, amount, balance_after, reference_type, note)
  VALUES (w.id, CASE WHEN p_delta >= 0 THEN 'credit' ELSE 'debit' END, abs(p_delta), w.balance + p_delta, 'admin_adjustment', p_note);
  RETURN jsonb_build_object('ok', true, 'previous', w.balance, 'balance', w.balance + p_delta);
END $$;

DO $$
DECLARE f text;
BEGIN
  REVOKE ALL ON public.payout_consultations FROM PUBLIC, anon, authenticated;
  GRANT ALL ON public.payout_consultations TO service_role;
  FOREACH f IN ARRAY ARRAY[
    'public.payout_open_consultations(date, date)',
    'public.payout_commit(jsonb, jsonb, jsonb)',
    'public.payout_adds_up(uuid)',
    'public.admin_adjust_wallet(uuid, numeric, text)'
  ] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', f);
  END LOOP;
EXCEPTION WHEN undefined_object THEN
  RAISE NOTICE 'anon/authenticated/service_role not present — grants left at defaults';
END $$;

NOTIFY pgrst, 'reload schema';

-- ROLLBACK:
-- Deploy the previous code first; the new code calls these functions. Then:
-- DROP FUNCTION IF EXISTS public.payout_commit(jsonb, jsonb, jsonb), public.payout_open_consultations(date, date),
--   public.payout_adds_up(uuid), public.admin_adjust_wallet(uuid, numeric, text);
-- DROP TABLE IF EXISTS public.payout_consultations;
