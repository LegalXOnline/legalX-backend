-- Migration: 20261231000004_reporting_totals
-- Description: [BUG-013] [BUG-044]
--   The dashboards fetched rows and added them up in the API. The database API
--   returns at most 1000 rows, so a busy month was undercounted; months began at
--   midnight UTC, which is half past five in the morning in India; and the
--   filters asked for statuses nothing sets any more, so revenue was always zero.
--
--   The adding up is done here instead, over months that begin at midnight IST.
-- Run BEFORE deploying the code that uses it. Safe with the previous code, and
-- safe to re-run (idempotent).

-- Midnight in India on the first of the month, p_back months ago.
CREATE OR REPLACE FUNCTION public.ist_month_start(p_back integer DEFAULT 0)
RETURNS timestamptz LANGUAGE sql STABLE SET search_path = public, pg_catalog AS $$
  SELECT (date_trunc('month', now() AT TIME ZONE 'Asia/Kolkata') - make_interval(months => p_back)) AT TIME ZONE 'Asia/Kolkata';
$$;

-- One entry per month, oldest first, the current month last and empty months
-- included. Money is in paise.
--
-- Revenue is what clients were charged: the coins a consultation took, and what
-- a completed document order was worth after refunds. The second is
-- order_earning_paise(), the figure the advocate's earning is worked out from,
-- so it includes paid add-ons.
CREATE OR REPLACE FUNCTION public.admin_monthly_totals(p_months integer)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_catalog AS $$
  SELECT jsonb_agg(jsonb_build_object(
      'month', to_char(m.from_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM'),
      'consultation_paise', c.paise,
      'document_paise', COALESCE((SELECT sum(order_earning_paise(o.id)) FROM service_orders o
                                   WHERE o.doc_status = 'completed' AND o.created_at >= m.from_at AND o.created_at < m.to_at), 0),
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

-- An advocate's completed consultations this month.
CREATE OR REPLACE FUNCTION public.lawyer_month_totals(p_lawyer_id uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_catalog AS $$
  SELECT jsonb_build_object('consultations', count(*), 'seconds', COALESCE(sum(duration_seconds), 0),
                            'earnings', COALESCE(sum(lawyer_earnings), 0))
    FROM consultations
   WHERE lawyer_id = p_lawyer_id AND status = 'completed' AND created_at >= ist_month_start();
$$;

CREATE INDEX IF NOT EXISTS idx_consultations_created ON public.consultations (created_at);

DO $$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'public.ist_month_start(integer)', 'public.admin_monthly_totals(integer)', 'public.lawyer_month_totals(uuid)'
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
-- DROP FUNCTION IF EXISTS public.admin_monthly_totals(integer), public.lawyer_month_totals(uuid), public.ist_month_start(integer);
-- DROP INDEX IF EXISTS public.idx_consultations_created;
