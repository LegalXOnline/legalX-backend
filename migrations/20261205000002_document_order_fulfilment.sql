-- Migration: 20261205000002_document_order_fulfilment
-- Description: [P1b] The document-order fulfilment flow and Order Room.
--
--   Extends the existing service_orders table with the lawyer-priced fulfilment
--   fields, and adds the Order Room tables: chat (masked, with an admin-only
--   store of the original text), masking-attempt log, deliverables, add-on
--   quotes, the filing-details form, in-order call records and a status
--   timeline. RLS on everywhere, no client policies — all access is via the
--   backend. Money MOVEMENT (charging, refunds, earnings, call billing) is NOT
--   in this migration; it is deliberately left to code pending sign-off.
--
--   Idempotent. Additive only — no existing column or row is changed.

-- ── service_orders: the fulfilment fields ────────────────────────────────────
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.tables
             WHERE table_schema='public' AND table_name='service_orders') THEN
    ALTER TABLE public.service_orders
      -- P1b is slug-based (documents.ts); the legacy service_id uuid stays.
      ADD COLUMN IF NOT EXISTS service_slug         text,
      -- The price the client agreed, read from the lawyer's offering at order
      -- time and never from the client thereafter.
      ADD COLUMN IF NOT EXISTS price_snapshot_paise integer,
      ADD COLUMN IF NOT EXISTS pay_method           text,
      -- The P1b state machine. The legacy `status` enum is left untouched.
      ADD COLUMN IF NOT EXISTS doc_status           text NOT NULL DEFAULT 'new',
      ADD COLUMN IF NOT EXISTS accepted_at          timestamptz,
      ADD COLUMN IF NOT EXISTS delivered_at         timestamptz,
      ADD COLUMN IF NOT EXISTS cancelled_at         timestamptz,
      ADD COLUMN IF NOT EXISTS refunded_at          timestamptz,
      -- Accept-by; past this with no acceptance the order auto-cancels + refunds.
      ADD COLUMN IF NOT EXISTS accept_deadline      timestamptz,
      ADD COLUMN IF NOT EXISTS revision_count       integer NOT NULL DEFAULT 0,
      -- A delivered order's earning is held out of payouts until a reported
      -- problem is resolved.
      ADD COLUMN IF NOT EXISTS earning_hold         boolean NOT NULL DEFAULT false,
      ADD COLUMN IF NOT EXISTS earning_paise        integer,
      ADD COLUMN IF NOT EXISTS earning_settled      boolean NOT NULL DEFAULT false,
      -- Rating, shown on the lawyer profile alongside consultation reviews.
      ADD COLUMN IF NOT EXISTS rating               smallint,
      ADD COLUMN IF NOT EXISTS rating_comment       text,
      ADD COLUMN IF NOT EXISTS rated_at             timestamptz,
      -- Refund record (what was returned, how).
      ADD COLUMN IF NOT EXISTS refund_method        text,
      ADD COLUMN IF NOT EXISTS refund_amount_paise  integer,
      ADD COLUMN IF NOT EXISTS refund_bonus_paise   integer;

    -- Guarded constraints (each skipped if already present).
    BEGIN ALTER TABLE public.service_orders ADD CONSTRAINT service_orders_doc_status_check
      CHECK (doc_status IN ('new','accepted','in_progress','awaiting_client','delivered','completed','cancelled','refunded'));
      EXCEPTION WHEN duplicate_object THEN NULL; END;
    BEGIN ALTER TABLE public.service_orders ADD CONSTRAINT service_orders_pay_method_check
      CHECK (pay_method IS NULL OR pay_method IN ('coins','razorpay'));
      EXCEPTION WHEN duplicate_object THEN NULL; END;
    BEGIN ALTER TABLE public.service_orders ADD CONSTRAINT service_orders_revision_cap
      CHECK (revision_count BETWEEN 0 AND 2);
      EXCEPTION WHEN duplicate_object THEN NULL; END;
    BEGIN ALTER TABLE public.service_orders ADD CONSTRAINT service_orders_rating_range
      CHECK (rating IS NULL OR rating BETWEEN 1 AND 5);
      EXCEPTION WHEN duplicate_object THEN NULL; END;
    BEGIN ALTER TABLE public.service_orders ADD CONSTRAINT service_orders_price_min
      CHECK (price_snapshot_paise IS NULL OR price_snapshot_paise >= 9900);
      EXCEPTION WHEN duplicate_object THEN NULL; END;

    CREATE INDEX IF NOT EXISTS service_orders_assigned_lawyer_idx
      ON public.service_orders (assigned_lawyer_id);
    CREATE INDEX IF NOT EXISTS service_orders_doc_status_idx
      ON public.service_orders (doc_status);
  END IF;
END $$;

-- ── Status timeline ───────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.order_status_history (
  id         uuid DEFAULT gen_random_uuid() PRIMARY KEY,
  order_id   uuid NOT NULL REFERENCES public.service_orders(id) ON DELETE CASCADE,
  status     text NOT NULL,
  actor_id   uuid,
  note       text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS order_status_history_order_idx ON public.order_status_history (order_id, created_at);

-- ── Chat: the delivered (masked) message ─────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.order_room_messages (
  id              uuid DEFAULT gen_random_uuid() PRIMARY KEY,
  order_id        uuid NOT NULL REFERENCES public.service_orders(id) ON DELETE CASCADE,
  sender_id       uuid NOT NULL,
  sender_role     text NOT NULL CHECK (sender_role IN ('client','lawyer','admin')),
  body_masked     text,
  attachment_path text,
  attachment_name text,
  attachment_mime text,
  mask_categories text[] NOT NULL DEFAULT '{}',
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS order_room_messages_order_idx ON public.order_room_messages (order_id, created_at);

-- Admin-only original text of masked messages. Never returned to client/lawyer.
-- Purged after 90 days unless the order has an open dispute (enforced in code).
CREATE TABLE IF NOT EXISTS public.order_message_originals (
  message_id uuid PRIMARY KEY REFERENCES public.order_room_messages(id) ON DELETE CASCADE,
  order_id   uuid NOT NULL REFERENCES public.service_orders(id) ON DELETE CASCADE,
  body_original text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS order_message_originals_created_idx ON public.order_message_originals (created_at);

-- Per-attempt masking log, for admin counts and the flag-at-3 rule.
CREATE TABLE IF NOT EXISTS public.order_masking_events (
  id         uuid DEFAULT gen_random_uuid() PRIMARY KEY,
  order_id   uuid NOT NULL REFERENCES public.service_orders(id) ON DELETE CASCADE,
  user_id    uuid NOT NULL,
  categories text[] NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS order_masking_events_user_idx ON public.order_masking_events (user_id, created_at);

-- ── Deliverables (PDF/JPG/PNG ≤ 15 MB; private bucket, signed on read) ────────
CREATE TABLE IF NOT EXISTS public.order_deliverables (
  id           uuid DEFAULT gen_random_uuid() PRIMARY KEY,
  order_id     uuid NOT NULL REFERENCES public.service_orders(id) ON DELETE CASCADE,
  uploaded_by  uuid NOT NULL,
  storage_path text NOT NULL,
  file_name    text NOT NULL,
  mime_type    text NOT NULL,
  size_bytes   integer NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS order_deliverables_order_idx ON public.order_deliverables (order_id, created_at);

-- ── Add-on quotes (extra work; ≥ ₹1; paid in-app, same 20% fee) ───────────────
CREATE TABLE IF NOT EXISTS public.order_addon_quotes (
  id          uuid DEFAULT gen_random_uuid() PRIMARY KEY,
  order_id    uuid NOT NULL REFERENCES public.service_orders(id) ON DELETE CASCADE,
  amount_paise integer NOT NULL CHECK (amount_paise >= 100),
  note        text,
  status      text NOT NULL DEFAULT 'quoted' CHECK (status IN ('quoted','paid','cancelled')),
  pay_method  text CHECK (pay_method IS NULL OR pay_method IN ('coins','razorpay')),
  created_at  timestamptz NOT NULL DEFAULT now(),
  paid_at     timestamptz
);
CREATE INDEX IF NOT EXISTS order_addon_quotes_order_idx ON public.order_addon_quotes (order_id, created_at);

-- ── Filing details (client PII the filing needs) — lawyer/admin only, audited ─
CREATE TABLE IF NOT EXISTS public.order_filing_details (
  order_id   uuid PRIMARY KEY REFERENCES public.service_orders(id) ON DELETE CASCADE,
  data       jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- ── In-order calls (metadata only; audio is NEVER stored) ─────────────────────
CREATE TABLE IF NOT EXISTS public.order_calls (
  id               uuid DEFAULT gen_random_uuid() PRIMARY KEY,
  order_id         uuid NOT NULL REFERENCES public.service_orders(id) ON DELETE CASCADE,
  channel          text NOT NULL,
  started_at       timestamptz,
  ended_at         timestamptz,
  duration_seconds integer,
  billed_seconds   integer NOT NULL DEFAULT 0,
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS order_calls_order_idx ON public.order_calls (order_id, created_at);

-- RLS on every new table, no policies (service_role only).
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'order_status_history','order_room_messages','order_message_originals',
    'order_masking_events','order_deliverables','order_addon_quotes',
    'order_filing_details','order_calls'
  ] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
  END LOOP;
END $$;

-- ROLLBACK:
-- DROP TABLE IF EXISTS public.order_calls, public.order_filing_details,
--   public.order_addon_quotes, public.order_deliverables, public.order_masking_events,
--   public.order_message_originals, public.order_room_messages, public.order_status_history;
-- ALTER TABLE public.service_orders
--   DROP COLUMN IF EXISTS service_slug, DROP COLUMN IF EXISTS price_snapshot_paise, ... (see columns above);
