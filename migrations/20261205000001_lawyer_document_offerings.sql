-- Migration: 20261205000001_lawyer_document_offerings
-- Description: [P1b] Per-lawyer pricing for the 8 document services.
--
--   LegalX no longer sets a fixed document price. Each verified lawyer enables a
--   service and sets their own price (minimum ₹99, no maximum) and a turnaround
--   in days. Government fees / stamp duty are separate (documents.ts.govtDutyNote)
--   and never part of this price. Price stored in paise.
--
--   Price is nullable so a lawyer can have a known-but-unpriced row, but an
--   ENABLED offering must have a price (founder decision): a disabled, price-less
--   row never appears in a public list.
--
--   RLS on, no client policies — every read/write goes through the backend with
--   the service_role key. Safe to re-run (idempotent).

CREATE TABLE IF NOT EXISTS public.lawyer_document_offerings (
  lawyer_id       uuid NOT NULL REFERENCES public.lawyer_profiles(account_id) ON DELETE CASCADE,
  service_slug    text NOT NULL,
  enabled         boolean NOT NULL DEFAULT false,
  price_paise     integer,
  turnaround_days smallint,
  updated_at      timestamp with time zone NOT NULL DEFAULT now(),
  PRIMARY KEY (lawyer_id, service_slug),
  -- ₹99 floor, no ceiling. NULL allowed only while the offering is disabled.
  CONSTRAINT lawyer_document_offerings_price_min
    CHECK (price_paise IS NULL OR price_paise >= 9900),
  CONSTRAINT lawyer_document_offerings_enabled_needs_price
    CHECK (NOT enabled OR price_paise IS NOT NULL),
  CONSTRAINT lawyer_document_offerings_turnaround_range
    CHECK (turnaround_days IS NULL OR (turnaround_days BETWEEN 1 AND 60))
);

CREATE INDEX IF NOT EXISTS lawyer_document_offerings_enabled_idx
  ON public.lawyer_document_offerings (service_slug)
  WHERE enabled;

ALTER TABLE public.lawyer_document_offerings ENABLE ROW LEVEL SECURITY;
-- No policies on purpose: service_role bypasses RLS; anon/authenticated (the
-- publishable key shipped in the apps) can reach nothing here directly.

-- Backfill from the legacy lawyer_profiles.document_services text[]: each listed
-- real service slug becomes a disabled, price-less offering the lawyer completes
-- by setting a price. Category markers like 'drafting'/'verification' are ignored.
DO $$
DECLARE r record;
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'lawyer_profiles'
       AND column_name = 'document_services'
  ) THEN
    FOR r IN
      SELECT account_id AS lawyer_id, unnest(document_services) AS slug
        FROM public.lawyer_profiles
       WHERE document_services IS NOT NULL
    LOOP
      IF r.slug IN (
        'gst-registration','gst-return-filing','trademark-registration',
        'udyam-registration','dpiit-startup-recognition','legal-notice-drafting',
        'rent-agreement-drafting','affidavit-drafting'
      ) THEN
        INSERT INTO public.lawyer_document_offerings (lawyer_id, service_slug, enabled, price_paise)
        VALUES (r.lawyer_id, r.slug, false, NULL)
        ON CONFLICT (lawyer_id, service_slug) DO NOTHING;
      END IF;
    END LOOP;
  END IF;
END $$;

-- ROLLBACK:
-- DROP TABLE IF EXISTS public.lawyer_document_offerings;
