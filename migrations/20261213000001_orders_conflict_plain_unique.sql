-- Migration: 20261213000001_orders_conflict_plain_unique
-- Description: [B3] Make the document-order idempotency indexes usable by the
--   create path's upserts.
--
--   WHAT BROKE: POST /api/orders (coins) returned 500 "Could not place the
--   order" every time, debiting nothing and creating no row. The create path
--   inserts the order with
--       .upsert(row, { onConflict: 'account_id,client_request_id' })   (coins)
--       .upsert(row, { onConflict: 'gateway_order_id' })               (card)
--   but the unique indexes those name are PARTIAL:
--       ... (account_id, client_request_id) WHERE client_request_id IS NOT NULL
--       ... (gateway_order_id)              WHERE gateway_order_id   IS NOT NULL
--   PostgreSQL will not infer a partial unique index for ON CONFLICT unless the
--   statement repeats the index's WHERE predicate, and supabase-js's upsert
--   sends no predicate. So Postgres raises
--       42P10  there is no unique or exclusion constraint matching the
--              ON CONFLICT specification
--   before any row is written or any wallet debited. Reads were unaffected,
--   which is why GET /api/orders and the wallet worked while create 500'd. The
--   card path (Razorpay settle + webhook) has the identical fault.
--
--   THE FIX: replace each partial unique index with a PLAIN (non-partial) unique
--   index on the same columns. ON CONFLICT infers a plain index with no
--   predicate, so the upserts settle.
--
--   WHY THIS CHANGES NO MONEY RULE AND NO BEHAVIOUR: a plain unique index on
--   nullable columns still treats NULLs as distinct, so the only rows the
--   partial index deliberately left unconstrained — orders with no idempotency
--   key (client_request_id IS NULL) and coins orders with no gateway id
--   (gateway_order_id IS NULL) — stay exactly as unconstrained as before. The
--   one order per (account, key) guarantee and the settle-once-per-gateway-order
--   guarantee are preserved identically; only the WHERE clause (which the index
--   did not need — the columns are already nullable) is dropped.
--
--   SAFE TO RE-RUN. The new indexes are created BEFORE the old ones are dropped,
--   so a unique guard is in force at every moment of the migration. There are no
--   duplicate non-NULL values to block creation, because the partial indexes
--   already forbade them. The document-order feature is newly live, so the table
--   is tiny and a plain (non-CONCURRENT) build locks it only momentarily.

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.tables
             WHERE table_schema = 'public' AND table_name = 'service_orders') THEN

    -- 1. New plain unique indexes (no WHERE predicate), same columns.
    CREATE UNIQUE INDEX IF NOT EXISTS service_orders_client_request_id_uidx
      ON public.service_orders (account_id, client_request_id);
    CREATE UNIQUE INDEX IF NOT EXISTS service_orders_gateway_order_id_uidx
      ON public.service_orders (gateway_order_id);

    -- 2. Drop the partial indexes the upserts could not infer. The plain indexes
    --    above already cover them, so the uniqueness guard is never absent.
    DROP INDEX IF EXISTS public.service_orders_client_request_id_key;
    DROP INDEX IF EXISTS public.service_orders_gateway_order_id_key;

  END IF;
END $$;

-- ROLLBACK:
-- DO $$
-- BEGIN
--   IF EXISTS (SELECT 1 FROM information_schema.tables
--              WHERE table_schema='public' AND table_name='service_orders') THEN
--     CREATE UNIQUE INDEX IF NOT EXISTS service_orders_client_request_id_key
--       ON public.service_orders (account_id, client_request_id) WHERE client_request_id IS NOT NULL;
--     CREATE UNIQUE INDEX IF NOT EXISTS service_orders_gateway_order_id_key
--       ON public.service_orders (gateway_order_id) WHERE gateway_order_id IS NOT NULL;
--     DROP INDEX IF EXISTS public.service_orders_client_request_id_uidx;
--     DROP INDEX IF EXISTS public.service_orders_gateway_order_id_uidx;
--   END IF;
-- END $$;
