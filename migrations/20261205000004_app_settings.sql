-- Migration: 20261205000004_app_settings
-- Description: [P1b] Admin-editable business numbers, and per-order snapshots.
--
--   app_settings holds the business numbers that used to be hardcoded, so an
--   admin can change them without a deploy. Server-only (RLS on, no policies);
--   the backend reads them through a 60-second cache (src/lib/settings.ts) and
--   always falls back to the code default if a row is missing or unreadable.
--
--   Every order snapshots the money-relevant values at creation
--   (price_snapshot_paise + accept_deadline already exist; this adds the fee
--   rate and free-call minutes), so a later settings change applies to NEW
--   orders only and an order's payout always uses its own fee rate.
--
--   Idempotent / additive.

CREATE TABLE IF NOT EXISTS public.app_settings (
  key        text PRIMARY KEY,
  value      jsonb NOT NULL,
  updated_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.app_settings ENABLE ROW LEVEL SECURITY;

-- Seed defaults. ON CONFLICT DO NOTHING so a later run never overwrites a value
-- an admin has changed.
INSERT INTO public.app_settings (key, value) VALUES
  ('order_call_free_minutes',  '15'::jsonb),
  ('refund_coin_bonus_paise',  '1000'::jsonb),
  ('accept_window_hours',      '48'::jsonb),
  ('max_revisions',            '2'::jsonb),
  ('document_min_price_paise', '9900'::jsonb),
  ('platform_fee_rate',        '0.20'::jsonb),
  ('deliverable_max_mb',       '15'::jsonb),
  ('mask_flag_threshold',      '3'::jsonb)
ON CONFLICT (key) DO NOTHING;

-- Per-order money snapshots (price + accept_deadline already exist).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.tables
             WHERE table_schema='public' AND table_name='service_orders') THEN
    ALTER TABLE public.service_orders
      ADD COLUMN IF NOT EXISTS platform_fee_rate_snapshot numeric,
      ADD COLUMN IF NOT EXISTS free_call_minutes_snapshot integer;
  END IF;
END $$;

-- ROLLBACK:
-- ALTER TABLE public.service_orders
--   DROP COLUMN IF EXISTS platform_fee_rate_snapshot,
--   DROP COLUMN IF EXISTS free_call_minutes_snapshot;
-- DROP TABLE IF EXISTS public.app_settings;
