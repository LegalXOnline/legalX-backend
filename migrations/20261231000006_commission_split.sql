-- Migration: 20261231000006_commission_split
-- Description: [P3b]
--   The platform keeps 25% of a consultation and 20% of a document order. It was
--   20% of both.
--
--   The percentage is recorded on each consultation when it is settled, so one
--   settled before this change is still paid out at 20% whenever its payout is
--   made. What a payout applied is recorded on its lines, for the audit.
-- Run BEFORE deploying the code that uses it, and do not generate payouts
-- between the two: the previous code takes 20% whatever is recorded. Safe to
-- re-run (idempotent). Needs 20261230000001 and 20261231000004.

-- Set by settle_consultation. NULL is one settled before the split: 20%.
ALTER TABLE public.consultations ADD COLUMN IF NOT EXISTS commission_percent numeric(5,2)
  CHECK (commission_percent BETWEEN 0 AND 100);
COMMENT ON COLUMN public.consultations.commission_percent IS
  'The platform''s commission when this was settled. NULL: settled before the split, 20. See platformFeePercentFor() in src/lib/payout.ts.';

-- Added with the old rate, which is what every row already there was paid at,
-- and only then given the new one for those to come.
ALTER TABLE public.payout_consultations ADD COLUMN IF NOT EXISTS commission_percent numeric(5,2) NOT NULL DEFAULT 20;
ALTER TABLE public.payout_consultations ALTER COLUMN commission_percent SET DEFAULT 25;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 'payout_items' AND column_name = 'commission_percent') THEN
    ALTER TABLE public.payout_items ADD COLUMN commission_percent numeric(5,2) NOT NULL DEFAULT 20;
    UPDATE public.payout_items i SET commission_percent = o.platform_fee_rate_snapshot * 100
      FROM public.service_orders o WHERE o.id = i.order_id AND o.platform_fee_rate_snapshot BETWEEN 0 AND 1;
  END IF;
END $$;

-- As in 20261230000001, with the recorded commission.
CREATE OR REPLACE FUNCTION public.payout_open_consultations(p_start date, p_end date)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_catalog AS $$
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
           'consultation_id', c.id, 'lawyer_id', c.lawyer_id, 'earnings', c.lawyer_earnings,
           'commission_percent', COALESCE(c.commission_percent, 20))), '[]'::jsonb)
    FROM consultations c
   WHERE c.status = 'completed' AND c.lawyer_earnings > 0 AND c.lawyer_id IS NOT NULL
     AND (c.created_at AT TIME ZONE 'UTC')::date BETWEEN p_start AND p_end
     AND NOT EXISTS (
       SELECT 1 FROM payout_consultations i JOIN payouts p ON p.id = i.payout_id
        WHERE i.consultation_id = c.id AND p.status <> 'cancelled'
          AND NOT (p.period_start = p_start AND p.period_end = p_end));
$$;

-- As in 20261230000001, recording the commission on each line.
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
  INSERT INTO payout_consultations (consultation_id, payout_id, commission_percent)
  SELECT c.id, v_payout, COALESCE(c.commission_percent, 20) FROM consultations c WHERE c.id = ANY(v_ids)
  ON CONFLICT (consultation_id) DO UPDATE -- from a cancelled one
    SET payout_id = EXCLUDED.payout_id, commission_percent = EXCLUDED.commission_percent;
  UPDATE payout_items i SET commission_percent = COALESCE(o.platform_fee_rate_snapshot * 100, 20)
    FROM service_orders o WHERE i.payout_id = v_payout AND o.id = i.order_id AND i.released_at IS NULL;
  RETURN v_saved;
END $$;

-- As in 20261231000004, with the earnings also split by commission: a month can
-- hold consultations settled either side of the change.
CREATE OR REPLACE FUNCTION public.lawyer_month_totals(p_lawyer_id uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_catalog AS $$
  WITH m AS (
    SELECT COALESCE(commission_percent, 20) AS pct, count(*) AS n, sum(duration_seconds) AS seconds, sum(lawyer_earnings) AS earnings
      FROM consultations
     WHERE lawyer_id = p_lawyer_id AND status = 'completed' AND created_at >= ist_month_start()
     GROUP BY 1)
  SELECT jsonb_build_object('consultations', COALESCE(sum(n), 0), 'seconds', COALESCE(sum(seconds), 0),
                            'earnings', COALESCE(sum(earnings), 0),
                            'by_commission', COALESCE(jsonb_agg(jsonb_build_object('percent', pct, 'earnings', COALESCE(earnings, 0))), '[]'::jsonb))
    FROM m;
$$;

DO $$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'public.payout_open_consultations(date, date)', 'public.payout_commit(jsonb, jsonb, jsonb)', 'public.lawyer_month_totals(uuid)'
  ] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', f);
  END LOOP;
EXCEPTION WHEN undefined_object THEN
  RAISE NOTICE 'anon/authenticated/service_role not present — grants left at defaults';
END $$;

NOTIFY pgrst, 'reload schema';

-- ROLLBACK:
-- Deploy the previous code first. Then re-run payout_open_consultations and
-- payout_commit from 20261230000001, and lawyer_month_totals from 20261231000004.
-- Leave the columns: they are the record of what each consultation was settled at.
