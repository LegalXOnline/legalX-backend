-- Migration: 20261231000002_order_checkouts
-- Description: [BUG-015]
--   A card order's details travelled in the Razorpay order's notes, and Razorpay
--   refuses a note longer than 256 characters: a client who described their
--   matter properly could not pay by card at all.
--
--   The details now wait here, and Razorpay is given only the id. A checkout is
--   not an order: nobody sees it, and it becomes one (with the same id) when the
--   payment lands.
-- Run BEFORE deploying the code that uses it. Safe with the previous code, and
-- safe to re-run (idempotent).

-- Already on production, where no migration recorded it.
ALTER TABLE public.service_orders ADD COLUMN IF NOT EXISTS customer_notes text;

CREATE TABLE IF NOT EXISTS public.order_checkouts (
  id                 uuid        PRIMARY KEY, -- the id the order will have
  account_id         uuid        NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  lawyer_id          uuid        NOT NULL,
  service_slug       text        NOT NULL,
  price_paise        integer     NOT NULL CHECK (price_paise > 0),
  customer_notes     text,
  open_offer_consent boolean     NOT NULL DEFAULT false,
  created_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_order_checkouts_account ON public.order_checkouts (account_id);
CREATE INDEX IF NOT EXISTS idx_order_checkouts_created ON public.order_checkouts (created_at);

-- No policy: only the API, as service_role, reads or writes it.
ALTER TABLE public.order_checkouts ENABLE ROW LEVEL SECURITY;
DO $$ BEGIN
  REVOKE ALL ON public.order_checkouts FROM PUBLIC, anon, authenticated;
  GRANT ALL ON public.order_checkouts TO service_role;
EXCEPTION WHEN undefined_object THEN
  RAISE NOTICE 'anon/authenticated/service_role not present — grants left at defaults';
END $$;

NOTIFY pgrst, 'reload schema';

-- ROLLBACK:
-- Deploy the previous code first. Card payments still open at that moment carry
-- only an id, and the previous code cannot turn them into orders: refund those.
-- DROP TABLE IF EXISTS public.order_checkouts;
-- (service_orders.customer_notes stays: it holds clients' notes.)
