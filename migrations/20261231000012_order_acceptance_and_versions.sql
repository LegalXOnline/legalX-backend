-- Migration: 20261231000012_order_acceptance_and_versions
-- Description: [P5-A] Who does the work, when it is accepted, and when it is paid.
--
--   1. An order its lawyer declined or never answered goes on offer to every verified
--      lawyer of that service. One priced at or below what the client paid takes it at
--      once. A dearer one may ask the client to pay the difference, and paying it gives
--      them the order. The first of any of these wins and closes the rest.
--      If nobody takes it, it is cancelled and refunded. Card money waits up to
--      refund_choice_hours (48) for the client to say wallet or bank, then goes to
--      the wallet.
--   2. A lawyer is paid once the client ACCEPTS the document, not on delivery. A
--      client who says nothing for auto_accept_days (7) has accepted.
--   3. A delivery is one version of up to ten files.
--
--   Orders already delivered: one in a payout that is still open stays in it. Any
--   other waits for the client like a new one, with the full time from today.
--
--   Goes in BEFORE the code. The old code keeps working on it (order_deliver keeps
--   its signature). Generate no payouts between the two. Safe to re-run.

ALTER TABLE public.service_orders
  -- When the earning became payable: the date a payout period is matched against.
  ADD COLUMN IF NOT EXISTS payable_at     timestamptz,
  -- When silence becomes acceptance. Null unless delivered.
  ADD COLUMN IF NOT EXISTS auto_accept_at timestamptz,
  -- Paid on top of price_snapshot_paise to give the order to a dearer lawyer. Its own
  -- payment, with its own refund: the row in order_addon_quotes of kind 'offer'.
  ADD COLUMN IF NOT EXISTS offer_extra_paise integer NOT NULL DEFAULT 0 CHECK (offer_extra_paise >= 0),
  -- Cancelled with card money to return, and the client has until then to say where to.
  ADD COLUMN IF NOT EXISTS refund_choice_until timestamptz;
CREATE INDEX IF NOT EXISTS service_orders_auto_accept_idx
  ON public.service_orders (auto_accept_at) WHERE doc_status = 'delivered';

ALTER TABLE public.order_addon_quotes DROP CONSTRAINT IF EXISTS order_addon_quotes_kind_check;
-- 'offer': a dearer lawyer's request, made while the order is open to others.
ALTER TABLE public.order_addon_quotes ADD CONSTRAINT order_addon_quotes_kind_check CHECK (kind IN ('addon', 'revision', 'offer'));
CREATE UNIQUE INDEX IF NOT EXISTS order_addon_quotes_offer_uidx
  ON public.order_addon_quotes (order_id, created_by) WHERE kind = 'offer' AND status = 'quoted';

INSERT INTO public.app_settings (key, value) VALUES ('auto_accept_days', '7'::jsonb), ('refund_choice_hours', '48'::jsonb) ON CONFLICT (key) DO NOTHING;
-- Only where nobody has chosen another size.
UPDATE public.app_settings SET value = '20'::jsonb WHERE key = 'deliverable_max_mb' AND value = '15'::jsonb AND updated_by IS NULL;

-- ── Files, by version ────────────────────────────────────────────────────────
ALTER TABLE public.order_deliverables ADD COLUMN IF NOT EXISTS version integer;
-- Until now every delivery was one file.
UPDATE public.order_deliverables d SET version = n.v
  FROM (SELECT id, row_number() OVER (PARTITION BY order_id ORDER BY created_at, id) AS v FROM public.order_deliverables) n
 WHERE n.id = d.id AND d.version IS NULL;

-- Uploaded one at a time, then delivered together: a phone that loses its
-- connection repeats one file, not ten.
CREATE TABLE IF NOT EXISTS public.order_deliverable_uploads (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id     uuid NOT NULL REFERENCES public.service_orders(id) ON DELETE CASCADE,
  uploaded_by  uuid NOT NULL,
  storage_path text NOT NULL,
  file_name    text NOT NULL,
  mime_type    text NOT NULL,
  size_bytes   integer NOT NULL,
  used_at      timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS order_deliverable_uploads_order_idx ON public.order_deliverable_uploads (order_id, created_at);
ALTER TABLE public.order_deliverable_uploads ENABLE ROW LEVEL SECURITY;

-- ── The clocks ───────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.order_auto_accept_from_now()
RETURNS timestamptz LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_catalog AS $$
  SELECT now() + make_interval(days => COALESCE(
    (SELECT (value #>> '{}')::integer FROM app_settings WHERE key = 'auto_accept_days' AND value #>> '{}' ~ '^[0-9]{1,2}$'), 7));
$$;

-- Kept by a trigger because an order is completed, held and released from several
-- places, and each of them has to get the same dates.
CREATE OR REPLACE FUNCTION public.order_clocks()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_catalog AS $$
DECLARE v_entered boolean; v_freed boolean; v_listed boolean;
BEGIN
  v_entered := TG_OP = 'INSERT' OR OLD.doc_status IS DISTINCT FROM NEW.doc_status;
  v_freed := TG_OP = 'UPDATE' AND (OLD.earning_hold OR OLD.review_open) AND NOT (NEW.earning_hold OR NEW.review_open);
  IF NEW.doc_status <> 'delivered' THEN NEW.auto_accept_at := NULL; END IF;
  IF NEW.doc_status NOT IN ('delivered', 'completed') OR NOT (v_entered OR v_freed) THEN RETURN NEW; END IF;

  -- One a payout already lists keeps its date, or generating that period again
  -- would drop it.
  v_listed := NEW.earning_settled
    OR EXISTS (SELECT 1 FROM payout_items i WHERE i.order_id = NEW.id AND i.released_at IS NULL);
  IF NEW.doc_status = 'delivered' THEN
    NEW.auto_accept_at := order_auto_accept_from_now();
    IF NOT v_listed THEN NEW.payable_at := NULL; END IF;
  ELSE
    -- Released late, it is payable from now: its own period may be closed.
    NEW.payable_at := CASE WHEN v_listed THEN COALESCE(NEW.payable_at, NEW.delivered_at, now()) ELSE now() END;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_order_clocks ON public.service_orders;

-- Before the trigger exists, so that it cannot re-date them.
UPDATE public.service_orders o SET payable_at = COALESCE(o.delivered_at, o.completed_at, now())
 WHERE o.payable_at IS NULL AND (o.doc_status = 'completed'
    OR (o.doc_status = 'delivered' AND (o.earning_settled
        OR EXISTS (SELECT 1 FROM public.payout_items i WHERE i.order_id = o.id AND i.released_at IS NULL))));
UPDATE public.service_orders SET auto_accept_at = public.order_auto_accept_from_now()
 WHERE doc_status = 'delivered' AND auto_accept_at IS NULL;

CREATE TRIGGER trg_order_clocks BEFORE INSERT OR UPDATE ON public.service_orders
  FOR EACH ROW EXECUTE FUNCTION public.order_clocks();

-- The client has something new to answer, so gets the full time to answer it: a
-- price for a further revision, or the lawyer's refusal of one.
CREATE OR REPLACE FUNCTION public.order_clock_restart()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_catalog AS $$
BEGIN
  UPDATE service_orders SET auto_accept_at = order_auto_accept_from_now()
   WHERE id = NEW.order_id AND doc_status = 'delivered';
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS trg_order_clock_quote ON public.order_addon_quotes;
CREATE TRIGGER trg_order_clock_quote AFTER INSERT ON public.order_addon_quotes
  FOR EACH ROW WHEN (NEW.kind = 'revision') EXECUTE FUNCTION public.order_clock_restart();
DROP TRIGGER IF EXISTS trg_order_clock_refused ON public.order_revisions;
CREATE TRIGGER trg_order_clock_refused AFTER UPDATE OF outcome ON public.order_revisions
  FOR EACH ROW WHEN (NEW.outcome = 'refused' AND OLD.outcome IS DISTINCT FROM NEW.outcome) EXECUTE FUNCTION public.order_clock_restart();

-- Accepts what the client has left unanswered. Never while it is somebody else's
-- turn: a dispute, a review, a hold, a refund, or a revision the lawyer has not
-- answered. A price the client ignored is the client's turn.
CREATE OR REPLACE FUNCTION public.order_auto_accept(p_limit integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_catalog AS $$
DECLARE o service_orders%ROWTYPE; v_done jsonb := '[]'::jsonb;
BEGIN
  FOR o IN
    SELECT s.* FROM service_orders s
     WHERE s.doc_status = 'delivered' AND s.auto_accept_at <= now()
       AND s.review_open IS NOT TRUE AND s.earning_hold IS NOT TRUE AND s.refund_pending IS NOT TRUE
       AND (s.refund_locked_at IS NULL OR s.refund_locked_at <= now() - interval '10 minutes')
       AND NOT EXISTS (SELECT 1 FROM disputes d WHERE d.service_order_id = s.id AND d.status IN ('open', 'investigating', 'escalated'))
       AND NOT EXISTS (SELECT 1 FROM order_revisions r WHERE r.order_id = s.id AND r.status = 'extra_requested'
                        AND NOT EXISTS (SELECT 1 FROM order_addon_quotes q WHERE q.revision_id = r.id AND q.status = 'quoted'
                                         -- A payment page just opened may still be paid.
                                         AND (q.gateway_opened_at IS NULL OR q.gateway_opened_at <= now() - interval '1 hour')))
     ORDER BY s.auto_accept_at LIMIT p_limit FOR UPDATE OF s SKIP LOCKED
  LOOP
    UPDATE service_orders SET doc_status = 'completed', completed_at = now(), updated_at = now() WHERE id = o.id RETURNING * INTO o;
    INSERT INTO order_status_history (order_id, status, actor_id, note)
    VALUES (o.id, 'completed', NULL, 'Accepted automatically: the client did not answer in time');
    v_done := v_done || jsonb_build_array(to_jsonb(o));
  END LOOP;
  RETURN v_done;
END $$;

-- ── Delivery ─────────────────────────────────────────────────────────────────
-- As order_deliver in 20261229000001, for one version of one or more files.
CREATE OR REPLACE FUNCTION public.order_deliver_version(p_order_id uuid, p_lawyer_id uuid, p_file_ids uuid[], p_file jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_catalog AS $$
DECLARE o service_orders%ROWTYPE; v_version integer; v_first uuid; v_count integer;
BEGIN
  SELECT * INTO o FROM service_orders WHERE id = p_order_id FOR UPDATE;
  IF o.assigned_lawyer_id IS DISTINCT FROM p_lawyer_id THEN
    RETURN jsonb_build_object('ok', false, 'code', 'NOT_PARTICIPANT');
  END IF;
  -- The same files again: the first answer was lost on the way back.
  IF p_file_ids IS NOT NULL AND o.doc_status IN ('delivered', 'completed') AND NOT EXISTS (
       SELECT 1 FROM unnest(p_file_ids) f WHERE NOT EXISTS (
         SELECT 1 FROM order_deliverables d WHERE d.id = f AND d.order_id = o.id
            AND d.version = (SELECT MAX(x.version) FROM order_deliverables x WHERE x.order_id = o.id))) THEN
    RETURN jsonb_build_object('ok', true, 'duplicate', true, 'order', to_jsonb(o), 'deliverable_id', p_file_ids[1],
                              'version', (SELECT MAX(version) FROM order_deliverables WHERE order_id = o.id));
  END IF;
  IF o.review_open THEN RETURN jsonb_build_object('ok', false, 'code', 'UNDER_REVIEW'); END IF;
  IF o.doc_status NOT IN ('in_progress', 'awaiting_client') THEN
    RETURN jsonb_build_object('ok', false, 'code', 'ORDER_NOT_ACTIVE');
  END IF;

  SELECT COALESCE(MAX(version), 0) + 1 INTO v_version FROM order_deliverables WHERE order_id = o.id;
  IF p_file_ids IS NULL THEN
    INSERT INTO order_deliverables (order_id, uploaded_by, storage_path, file_name, mime_type, size_bytes, version)
    VALUES (o.id, p_lawyer_id, p_file->>'path', p_file->>'name', p_file->>'mime', (p_file->>'size')::integer, v_version)
    RETURNING id INTO v_first;
  ELSE
    -- Checked before anything is written: all of them, or none.
    SELECT COUNT(*) INTO v_count FROM order_deliverable_uploads u
     WHERE u.id = ANY(p_file_ids) AND u.order_id = o.id AND u.uploaded_by = p_lawyer_id AND u.used_at IS NULL;
    IF v_count = 0 OR v_count <> (SELECT COUNT(DISTINCT f) FROM unnest(p_file_ids) f) THEN
      RETURN jsonb_build_object('ok', false, 'code', 'FILE_NOT_FOUND');
    END IF;
    -- The upload's id becomes the deliverable's. That is what makes a repeat recognisable.
    INSERT INTO order_deliverables (id, order_id, uploaded_by, storage_path, file_name, mime_type, size_bytes, version, created_at)
    SELECT u.id, o.id, p_lawyer_id, u.storage_path, u.file_name, u.mime_type, u.size_bytes, v_version, now()
      FROM order_deliverable_uploads u WHERE u.id = ANY(p_file_ids);
    UPDATE order_deliverable_uploads SET used_at = now() WHERE id = ANY(p_file_ids);
    v_first := p_file_ids[1];
  END IF;

  UPDATE service_orders
     SET doc_status = 'delivered', delivered_at = now(), updated_at = now(),
         earning_paise = CASE WHEN earning_settled THEN earning_paise ELSE order_earning_paise(id) END
   WHERE id = o.id RETURNING * INTO o;
  UPDATE order_revisions SET status = 'resolved', outcome = 'redelivered', resolved_at = now()
   WHERE order_id = o.id AND status <> 'resolved';
  INSERT INTO order_status_history (order_id, status, actor_id, note)
  VALUES (o.id, 'delivered', p_lawyer_id, 'Lawyer delivered the document');
  RETURN jsonb_build_object('ok', true, 'duplicate', false, 'order', to_jsonb(o), 'deliverable_id', v_first, 'version', v_version);
END $$;

CREATE OR REPLACE FUNCTION public.order_deliver(
  p_order_id uuid, p_lawyer_id uuid, p_path text, p_name text, p_mime text, p_size integer
) RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_catalog AS $$
  SELECT order_deliver_version(p_order_id, p_lawyer_id, NULL,
                               jsonb_build_object('path', p_path, 'name', p_name, 'mime', p_mime, 'size', p_size));
$$;

-- ── Payouts follow acceptance ────────────────────────────────────────────────
-- The delivery date is now only that; payable_at carries what this used to fake.
CREATE OR REPLACE FUNCTION public.order_payable_from(o public.service_orders)
RETURNS timestamptz LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_catalog AS $$
  SELECT COALESCE(o.delivered_at, now());
$$;

-- As in 20261229000001, by payable_at. 'delivered' only for orders a payout listed
-- before this migration.
CREATE OR REPLACE FUNCTION public.payout_orders(p_start date, p_end date)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_catalog AS $$
  SELECT COALESCE(jsonb_agg(jsonb_build_object('order_id', o.id, 'lawyer_id', o.assigned_lawyer_id,
           'amount_paise', o.earning_paise, 'fee_rate', o.platform_fee_rate_snapshot)), '[]'::jsonb)
    FROM service_orders o
   WHERE o.doc_status IN ('delivered', 'completed') AND o.assigned_lawyer_id IS NOT NULL
     AND NOT o.earning_hold AND NOT o.earning_settled AND o.earning_paise > 0
     AND o.payable_at >= p_start::timestamp AT TIME ZONE 'UTC'
     AND o.payable_at < (p_end + 1)::timestamp AT TIME ZONE 'UTC'
     AND NOT EXISTS (SELECT 1 FROM payout_items i JOIN payouts p ON p.id = i.payout_id
                      WHERE i.order_id = o.id AND i.released_at IS NULL
                        AND (p.lawyer_id, p.period_start, p.period_end) IS DISTINCT FROM (o.assigned_lawyer_id, p_start, p_end));
$$;

-- As in 20261229000001; only the date an unlisted order is judged by has changed.
CREATE OR REPLACE FUNCTION public.payout_set_status(
  p_payout_id uuid, p_status text, p_bank_ref text, p_hold_reason text DEFAULT NULL
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_catalog AS $$
DECLARE p payouts%ROWTYPE; v_held jsonb;
BEGIN
  SELECT * INTO p FROM payouts WHERE id = p_payout_id FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'code', 'PAYOUT_NOT_FOUND'); END IF;
  IF p.status = 'paid' AND p_status = 'held' THEN RETURN jsonb_build_object('ok', false, 'code', 'PAYOUT_PAID'); END IF;
  PERFORM 1 FROM service_orders
    WHERE id IN (SELECT order_id FROM payout_items WHERE payout_id = p.id) ORDER BY id FOR UPDATE;

  IF p_status IN ('processing', 'paid') AND p.status NOT IN ('processing', 'paid') THEN
    SELECT jsonb_agg(COALESCE(o.order_number, o.id::text)) INTO v_held
      FROM payout_items i JOIN service_orders o ON o.id = i.order_id
     WHERE i.payout_id = p.id AND i.released_at IS NULL AND o.earning_hold AND NOT o.earning_settled;
    IF v_held IS NOT NULL THEN
      RETURN jsonb_build_object('ok', false, 'code', 'PAYOUT_ORDER_HELD', 'orders', v_held);
    END IF;
    IF EXISTS (SELECT 1 FROM payout_items i JOIN service_orders o ON o.id = i.order_id
                WHERE i.payout_id = p.id AND (i.released_at IS NOT NULL
                   OR o.assigned_lawyer_id IS DISTINCT FROM p.lawyer_id
                   OR COALESCE(i.amount_paise, o.earning_paise) IS DISTINCT FROM o.earning_paise))
       -- An order that was payable when this was made out but is not listed: the
       -- figures may include it without saying so, and it would be paid again.
       OR EXISTS (SELECT 1 FROM jsonb_array_elements(payout_orders(p.period_start, p.period_end)) e
                    JOIN service_orders o ON o.id = (e->>'order_id')::uuid
                   WHERE o.assigned_lawyer_id = p.lawyer_id AND o.payable_at <= p.updated_at
                     AND NOT EXISTS (SELECT 1 FROM payout_items i WHERE i.payout_id = p.id AND i.order_id = o.id)) THEN
      RETURN jsonb_build_object('ok', false, 'code', 'PAYOUT_OUT_OF_DATE');
    END IF;
  END IF;

  IF p.status IN ('processing', 'paid') AND p_status NOT IN ('processing', 'paid') THEN
    -- A refund running now has already decided whether it owes a correction.
    IF EXISTS (SELECT 1 FROM service_orders o JOIN payout_items i ON i.order_id = o.id
                WHERE i.payout_id = p.id AND o.refund_locked_at > now() - interval '10 minutes') THEN
      RETURN jsonb_build_object('ok', false, 'code', 'REFUND_RUNNING');
    END IF;
    -- Never paid after all: corrections written meanwhile are undone, and the
    -- earning follows the refunds instead.
    INSERT INTO order_earning_adjustments (order_id, lawyer_id, amount_paise, reason)
    SELECT a.order_id, p.lawyer_id, -SUM(a.amount_paise), 'Reversed: the payout was not sent'
      FROM order_earning_adjustments a JOIN payout_items i ON i.order_id = a.order_id
     WHERE i.payout_id = p.id AND i.released_at IS NULL
     GROUP BY a.order_id HAVING SUM(a.amount_paise) <> 0;
    UPDATE service_orders o
       SET earning_settled = false, earning_paise = order_earning_paise(o.id), updated_at = now(),
           -- A problem reported on a paid order places no hold, so place it now.
           earning_hold = o.earning_hold OR order_refund_begun(o)
             OR EXISTS (SELECT 1 FROM disputes d WHERE d.service_order_id = o.id
                         AND d.status IN ('open', 'investigating', 'escalated'))
     WHERE o.earning_settled AND o.id IN (SELECT order_id FROM payout_items WHERE payout_id = p.id AND released_at IS NULL);
  END IF;

  UPDATE payouts SET status = p_status, hold_reason = p_hold_reason, updated_at = now(),
         bank_ref = CASE WHEN p_status = 'held' THEN bank_ref ELSE p_bank_ref END,
         paid_at = CASE WHEN p_status = 'paid' THEN COALESCE(paid_at, now()) ELSE paid_at END
   WHERE id = p.id;
  IF p_status IN ('processing', 'paid') THEN
    UPDATE service_orders SET earning_settled = true, updated_at = now()
     WHERE id IN (SELECT order_id FROM payout_items WHERE payout_id = p.id AND released_at IS NULL)
       AND NOT earning_settled;
  ELSIF p_status = 'cancelled' THEN
    UPDATE payout_items i SET released_at = now() FROM service_orders o
     WHERE i.payout_id = p.id AND o.id = i.order_id AND i.released_at IS NULL AND NOT o.earning_settled;
  END IF;
  RETURN jsonb_build_object('ok', true, 'previous', p.status);
END $$;

-- What a lawyer earned on documents this month (IST): accepted, and not on hold.
CREATE OR REPLACE FUNCTION public.lawyer_month_documents(p_lawyer_id uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_catalog AS $$
  SELECT COALESCE(jsonb_agg(jsonb_build_object('amount_paise', o.earning_paise, 'fee_rate', o.platform_fee_rate_snapshot)), '[]'::jsonb)
    FROM service_orders o
   WHERE o.assigned_lawyer_id = p_lawyer_id AND o.doc_status = 'completed' AND NOT o.earning_hold
     AND o.earning_paise > 0 AND o.payable_at >= ist_month_start();
$$;

-- ── Open offers ──────────────────────────────────────────────────────────────
-- What the client has paid for the work: what every cap on further work is judged by.
CREATE OR REPLACE FUNCTION public.order_base_paise(o public.service_orders)
RETURNS integer LANGUAGE sql IMMUTABLE SET search_path = public, pg_catalog AS $$
  SELECT COALESCE(o.price_snapshot_paise, 0) + COALESCE(o.offer_extra_paise, 0);
$$;

-- This lawyer's own price for an order open to others now, or null if it is not for
-- them. Verified, active and offering the service; being online does not matter.
CREATE OR REPLACE FUNCTION public.order_offer_listing(o public.service_orders, p_lawyer_id uuid)
RETURNS integer LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_catalog AS $$
  SELECT f.price_paise
    FROM lawyer_document_offerings f
    JOIN lawyer_profiles l ON l.account_id = f.lawyer_id
    JOIN accounts a ON a.id = f.lawyer_id
   WHERE f.lawyer_id = p_lawyer_id AND f.service_slug = o.service_slug AND f.enabled
     AND l.verification_status::text = 'verified' AND COALESCE(a.status::text, 'active') = 'active'
     AND o.doc_status = 'new' AND o.assigned_lawyer_id IS NULL AND o.open_offer_expires_at > now()
     AND o.original_lawyer_id IS DISTINCT FROM p_lawyer_id AND o.account_id <> p_lawyer_id
     AND NOT order_refund_begun(o);
$$;

-- As in 20261229000001: the price at which they may take it at once.
CREATE OR REPLACE FUNCTION public.order_offer_price(o public.service_orders, p_lawyer_id uuid)
RETURNS integer LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_catalog AS $$
  SELECT p FROM order_offer_listing(o, p_lawyer_id) p WHERE p <= o.price_snapshot_paise;
$$;

-- Whom to tell: everyone it is open to, at their price. (order_offer_lawyers stays for
-- the code before this.) The lease is the one in src/lib/presence.ts.
CREATE OR REPLACE FUNCTION public.order_offer_audience(p_order_id uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_catalog AS $$
  SELECT COALESCE(jsonb_agg(jsonb_build_object('lawyer_id', x.lawyer_id, 'price_paise', x.price,
           'online', COALESCE(x.is_online AND x.last_seen_at >= now() - interval '90 seconds', false))), '[]'::jsonb)
    FROM (SELECT f.lawyer_id, l.is_online, l.last_seen_at, order_offer_listing(o, f.lawyer_id) AS price
            FROM service_orders o
            JOIN lawyer_document_offerings f ON f.service_slug = o.service_slug
            JOIN lawyer_profiles l ON l.account_id = f.lawyer_id
           WHERE o.id = p_order_id) x
   WHERE x.price IS NOT NULL;
$$;

-- The orders this lawyer is too dear to take at once, and whether they have asked.
CREATE OR REPLACE FUNCTION public.order_offers_above(p_lawyer_id uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_catalog AS $$
  SELECT COALESCE(jsonb_agg(jsonb_build_object('id', x.id, 'service_slug', x.service_slug, 'amount_paise', x.price_snapshot_paise,
           'price_paise', COALESCE(x.price_snapshot_paise + q.amount_paise, x.listed_paise), 'expires_at', x.open_offer_expires_at, 'request_id', q.id)
           ORDER BY x.open_offer_expires_at), '[]'::jsonb)
    FROM (SELECT o.*, order_offer_listing(o, p_lawyer_id) AS listed_paise FROM service_orders o
           WHERE o.doc_status = 'new' AND o.assigned_lawyer_id IS NULL AND o.open_offer_expires_at > now()
             -- Less than ₹1 more is less than the gateway can charge.
             AND order_offer_listing(o, p_lawyer_id) >= o.price_snapshot_paise + 100
           ORDER BY o.open_offer_expires_at LIMIT 100) x
    LEFT JOIN order_addon_quotes q ON q.order_id = x.id AND q.created_by = p_lawyer_id AND q.kind = 'offer' AND q.status = 'quoted';
$$;

-- Asking the client to pay the difference up to the lawyer's own listed price. The
-- amount is not theirs to name, so there is nothing to bargain over.
CREATE OR REPLACE FUNCTION public.order_offer_request(p_order_id uuid, p_lawyer_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_catalog AS $$
DECLARE o service_orders%ROWTYPE; a order_addon_quotes%ROWTYPE; v_price integer;
BEGIN
  SELECT * INTO o FROM service_orders WHERE id = p_order_id FOR UPDATE;
  v_price := order_offer_listing(o, p_lawyer_id);
  IF v_price IS NULL THEN RETURN jsonb_build_object('ok', false, 'code', 'OFFER_CLOSED'); END IF;
  SELECT * INTO a FROM order_addon_quotes WHERE order_id = o.id AND created_by = p_lawyer_id AND kind = 'offer' AND status = 'quoted';
  IF FOUND THEN RETURN jsonb_build_object('ok', true, 'duplicate', true, 'order', to_jsonb(o), 'request', to_jsonb(a)); END IF;
  IF v_price <= o.price_snapshot_paise THEN RETURN jsonb_build_object('ok', false, 'code', 'ACCEPT_DIRECTLY'); END IF;
  IF v_price - o.price_snapshot_paise < 100 THEN RETURN jsonb_build_object('ok', false, 'code', 'OFFER_CLOSED'); END IF;
  INSERT INTO order_addon_quotes (order_id, amount_paise, status, created_by, kind, title, turnaround_days)
  SELECT o.id, v_price - o.price_snapshot_paise, 'quoted', p_lawyer_id, 'offer', 'Difference in price', f.turnaround_days
    FROM lawyer_document_offerings f WHERE f.lawyer_id = p_lawyer_id AND f.service_slug = o.service_slug
  RETURNING * INTO a;
  RETURN jsonb_build_object('ok', true, 'duplicate', false, 'order', to_jsonb(o), 'request', to_jsonb(a));
END $$;

-- Taken back before it is paid: paying counts as this lawyer's acceptance.
CREATE OR REPLACE FUNCTION public.order_offer_withdraw(p_order_id uuid, p_lawyer_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_catalog AS $$
DECLARE o service_orders%ROWTYPE; v_id uuid;
BEGIN
  SELECT * INTO o FROM service_orders WHERE id = p_order_id FOR UPDATE;
  UPDATE order_addon_quotes SET status = 'cancelled', closed_at = now()
   WHERE order_id = p_order_id AND created_by = p_lawyer_id AND kind = 'offer' AND status = 'quoted' RETURNING id INTO v_id;
  RETURN jsonb_build_object('ok', true, 'request_id', v_id, 'order', to_jsonb(o));
END $$;

-- Why this request can no longer be paid, or null if it can. The caller holds the
-- order's lock, so of two lawyers only one can ever be let through.
CREATE OR REPLACE FUNCTION public.order_offer_refusal(o public.service_orders, a public.order_addon_quotes)
RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_catalog AS $$
  SELECT CASE
    WHEN o.assigned_lawyer_id IS NOT NULL AND o.doc_status NOT IN ('cancelled', 'refunded') THEN 'OFFER_TAKEN'
    WHEN a.status <> 'quoted' OR order_offer_listing(o, a.created_by) IS NULL THEN 'OFFER_OVER' END;
$$;

-- What the client sees of the requests on their order, each open or closed by the
-- same rule that decides whether it can be paid.
CREATE OR REPLACE FUNCTION public.order_offer_requests(p_order_id uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_catalog AS $$
  SELECT COALESCE(jsonb_agg(jsonb_build_object('id', q.id, 'lawyer_id', q.created_by, 'extra_paise', q.amount_paise,
           'price_paise', COALESCE(o.price_snapshot_paise, 0) + q.amount_paise, 'turnaround_days', q.turnaround_days,
           'created_at', q.created_at, 'returned_paise', q.returned_paise,
           'refusal', CASE WHEN q.status = 'paid' THEN 'PAID' ELSE order_offer_refusal(o, q) END) ORDER BY q.amount_paise, q.created_at), '[]'::jsonb)
    FROM service_orders o JOIN order_addon_quotes q ON q.order_id = o.id AND q.kind = 'offer'
   WHERE o.id = p_order_id;
$$;

-- The difference is paid: the order is this lawyer's, at their price.
CREATE OR REPLACE FUNCTION public.order_offer_take(a public.order_addon_quotes)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_catalog AS $$
BEGIN
  UPDATE service_orders o
     SET assigned_lawyer_id = a.created_by, doc_status = 'accepted', accepted_at = now(), updated_at = now(),
         paid_price_paise = o.price_snapshot_paise, offer_extra_paise = a.amount_paise,
         price = (o.price_snapshot_paise + a.amount_paise)::numeric / 100,
         lawyer_from_seq = COALESCE((SELECT MAX(m.seq) FROM order_room_messages m WHERE m.order_id = o.id), 0)
   WHERE o.id = a.order_id AND o.doc_status = 'new' AND o.assigned_lawyer_id IS NULL;
  IF NOT FOUND THEN RAISE EXCEPTION 'order is not open to take'; END IF;
  INSERT INTO order_status_history (order_id, status, actor_id, note)
  VALUES (a.order_id, 'accepted', a.created_by, 'Another lawyer took the order after the client paid the difference');
END $$;

-- However a lawyer gets the order, every other request on it is over.
CREATE OR REPLACE FUNCTION public.order_offers_close()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_catalog AS $$
BEGIN
  UPDATE order_addon_quotes SET status = 'cancelled', closed_at = now()
   WHERE order_id = NEW.id AND kind = 'offer' AND status = 'quoted';
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS trg_order_offers_close ON public.service_orders;
CREATE TRIGGER trg_order_offers_close AFTER UPDATE OF assigned_lawyer_id ON public.service_orders
  FOR EACH ROW WHEN (OLD.assigned_lawyer_id IS NULL AND NEW.assigned_lawyer_id IS NOT NULL) EXECUTE FUNCTION public.order_offers_close();

-- As in 20261229000001, with the client's choice for card money at the end of an offer.
CREATE OR REPLACE FUNCTION public.order_release(
  p_order_id uuid, p_lawyer_id uuid, p_reason text, p_offer_hours integer
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_catalog AS $$
DECLARE o service_orders%ROWTYPE; v_paid boolean; v_call uuid; v_why text;
BEGIN
  SELECT * INTO o FROM service_orders WHERE id = p_order_id FOR UPDATE;
  IF p_lawyer_id IS NULL THEN
    IF o.id IS NULL OR o.doc_status <> 'new' OR o.accept_deadline IS NULL OR o.accept_deadline > now() THEN
      RETURN jsonb_build_object('ok', true, 'outcome', 'none');
    END IF;
  ELSIF o.assigned_lawyer_id IS NOT DISTINCT FROM p_lawyer_id AND o.doc_status = 'new' THEN
    NULL;
  ELSIF o.declined_by = p_lawyer_id THEN
    RETURN jsonb_build_object('ok', true, 'duplicate', true, 'order', to_jsonb(o),
      'outcome', CASE WHEN o.doc_status IN ('cancelled', 'refunded') AND o.assigned_lawyer_id = p_lawyer_id
                      THEN 'cancelled' ELSE 'offered' END);
  ELSIF o.assigned_lawyer_id IS NOT DISTINCT FROM p_lawyer_id THEN
    RETURN jsonb_build_object('ok', false, 'code', 'ORDER_NOT_ACTIVE');
  ELSE
    RETURN jsonb_build_object('ok', false, 'code', 'NOT_PARTICIPANT');
  END IF;
  v_paid := order_is_paid(o);
  IF p_lawyer_id IS NOT NULL THEN
    IF NOT v_paid THEN RETURN jsonb_build_object('ok', false, 'code', 'ORDER_NOT_FOUND'); END IF;
    UPDATE service_orders SET declined_by = p_lawyer_id, declined_at = now(), decline_reason = p_reason WHERE id = o.id;
  END IF;

  IF o.open_offer_consent AND o.original_lawyer_id IS NULL AND o.assigned_lawyer_id IS NOT NULL
     AND v_paid AND NOT order_refund_begun(o) THEN
    -- The first lawyer leaves the room now, whatever they were in the middle of.
    FOR v_call IN SELECT id FROM order_calls WHERE order_id = o.id AND ended_at IS NULL LOOP
      PERFORM order_call_finish(v_call);
    END LOOP;
    UPDATE service_orders
       SET original_lawyer_id = assigned_lawyer_id, assigned_lawyer_id = NULL, updated_at = now(),
           open_offer_expires_at = now() + make_interval(hours => p_offer_hours),
           accept_deadline = now() + make_interval(hours => p_offer_hours)
     WHERE id = o.id RETURNING * INTO o;
    v_why := CASE WHEN p_lawyer_id IS NULL THEN 'Not accepted in time' ELSE 'The lawyer declined' END
             || ' — now open to other lawyers';
  ELSE
    UPDATE service_orders SET doc_status = 'cancelled', cancelled_at = now(), updated_at = now(),
           -- Offered and nobody took it: the client did not ask for this, so card
           -- money is not sent anywhere until they say, or have had the time to.
           refund_choice_until = CASE WHEN v_paid AND original_lawyer_id IS NOT NULL AND pay_method = 'razorpay' AND NOT order_refund_begun(o)
             THEN now() + make_interval(hours => COALESCE((SELECT (value #>> '{}')::integer FROM app_settings
                    WHERE key = 'refund_choice_hours' AND value #>> '{}' ~ '^[0-9]{1,3}$'), 48)) END
     WHERE id = o.id RETURNING * INTO o;
    v_why := CASE WHEN p_lawyer_id IS NOT NULL THEN 'The lawyer declined the order'
                  WHEN o.assigned_lawyer_id IS NULL THEN 'Auto-cancelled: no other lawyer took the order'
                  ELSE 'Auto-cancelled: not accepted within the window' END;
  END IF;
  INSERT INTO order_status_history (order_id, status, actor_id, note) VALUES (o.id, o.doc_status, p_lawyer_id, v_why);
  RETURN jsonb_build_object('ok', true, 'duplicate', false, 'order', to_jsonb(o), 'paid', v_paid,
    'outcome', CASE WHEN o.doc_status = 'cancelled' THEN 'cancelled' ELSE 'offered' END);
END $$;

-- As in 20261231000011, for the third kind of quote.
CREATE OR REPLACE FUNCTION public.order_addon_checkout(
  p_addon_id uuid, p_order_id uuid, p_client_id uuid, p_expected_paise integer, p_gateway_order_id text DEFAULT NULL
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_catalog AS $$
DECLARE o service_orders%ROWTYPE; a order_addon_quotes%ROWTYPE; v_refusal text;
BEGIN
  SELECT * INTO o FROM service_orders WHERE id = p_order_id FOR UPDATE;
  IF o.account_id IS DISTINCT FROM p_client_id THEN
    RETURN jsonb_build_object('ok', false, 'code', 'NOT_PARTICIPANT');
  END IF;
  SELECT * INTO a FROM order_addon_quotes WHERE id = p_addon_id AND order_id = p_order_id FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'code', 'ADDON_NOT_FOUND'); END IF;
  IF a.status = 'paid' THEN RETURN jsonb_build_object('ok', true, 'paid', true, 'addon', to_jsonb(a)); END IF;
  v_refusal := CASE WHEN a.kind = 'offer' THEN order_offer_refusal(o, a) WHEN a.status <> 'quoted' THEN 'ADDON_NOT_PAYABLE'
                    ELSE order_quote_refusal(o, a.kind) END;
  IF v_refusal IS NOT NULL THEN RETURN jsonb_build_object('ok', false, 'code', v_refusal); END IF;
  IF a.amount_paise IS DISTINCT FROM p_expected_paise THEN
    RETURN jsonb_build_object('ok', false, 'code', 'PRICE_CHANGED', 'amount_paise', a.amount_paise);
  END IF;
  -- Dated on every use, so the job that looks for unreported payments keeps looking.
  IF COALESCE(a.gateway_order_id, p_gateway_order_id) IS NOT NULL THEN
    UPDATE order_addon_quotes SET gateway_order_id = COALESCE(a.gateway_order_id, p_gateway_order_id), gateway_opened_at = now()
     WHERE id = a.id RETURNING * INTO a;
  END IF;
  RETURN jsonb_build_object('ok', true, 'paid', false, 'addon', to_jsonb(a));
END $$;

CREATE OR REPLACE FUNCTION public.order_addon_pay_coins(
  p_addon_id uuid, p_order_id uuid, p_client_id uuid, p_expected_paise integer
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_catalog AS $$
DECLARE r jsonb; a order_addon_quotes%ROWTYPE;
BEGIN
  r := order_addon_checkout(p_addon_id, p_order_id, p_client_id, p_expected_paise);
  IF NOT (r->>'ok')::boolean OR (r->>'paid')::boolean THEN
    RETURN r || jsonb_build_object('duplicate', true);
  END IF;
  PERFORM debit_wallet_for_order(p_order_id, p_client_id, (r->'addon'->>'amount_paise')::integer,
                                 'order_addon:' || p_addon_id);
  UPDATE order_addon_quotes SET status = 'paid', pay_method = 'coins', paid_at = now()
   WHERE id = p_addon_id RETURNING * INTO a;
  IF a.kind = 'revision' THEN PERFORM order_extra_revision_start(p_order_id, a.revision_id, 'paid'); END IF;
  IF a.kind = 'offer' THEN PERFORM order_offer_take(a); END IF;
  RETURN jsonb_build_object('ok', true, 'paid', true, 'duplicate', false, 'addon', to_jsonb(a));
END $$;

CREATE OR REPLACE FUNCTION public.order_addon_settle_card(
  p_addon_id uuid, p_order_id uuid, p_client_id uuid, p_gateway_order_id text, p_paid_paise integer
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_catalog AS $$
DECLARE o service_orders%ROWTYPE; a order_addon_quotes%ROWTYPE;
BEGIN
  SELECT * INTO o FROM service_orders WHERE id = p_order_id FOR UPDATE;
  SELECT * INTO a FROM order_addon_quotes WHERE id = p_addon_id AND order_id = p_order_id FOR UPDATE;
  IF a.id IS NULL OR o.account_id IS DISTINCT FROM p_client_id
     -- No id on record: a checkout opened by the code before this migration.
     OR COALESCE(a.gateway_order_id, p_gateway_order_id) IS DISTINCT FROM p_gateway_order_id OR COALESCE(p_paid_paise, 0) <= 0 THEN
    RETURN jsonb_build_object('ok', false, 'code', 'PAYMENT_MISMATCH');
  END IF;
  IF a.gateway_settled_at IS NOT NULL THEN
    RETURN jsonb_build_object('ok', true, 'duplicate', true, 'returned', a.returned_paise IS NOT NULL, 'addon', to_jsonb(a));
  END IF;

  IF a.status = 'quoted' AND a.amount_paise = p_paid_paise AND (CASE WHEN a.kind = 'offer' THEN order_offer_refusal(o, a) ELSE order_quote_refusal(o, a.kind) END) IS NULL THEN
    UPDATE order_addon_quotes
       SET status = 'paid', pay_method = 'razorpay', paid_at = now(), gateway_settled_at = now(),
           gateway_order_id = p_gateway_order_id
     WHERE id = a.id RETURNING * INTO a;
    IF a.kind = 'revision' THEN PERFORM order_extra_revision_start(o.id, a.revision_id, 'paid'); END IF;
    IF a.kind = 'offer' THEN PERFORM order_offer_take(a); END IF;
    RETURN jsonb_build_object('ok', true, 'duplicate', false, 'returned', false, 'addon', to_jsonb(a));
  END IF;

  PERFORM credit_wallet(p_client_id, p_paid_paise, 'order_addon_return:' || p_gateway_order_id,
                        CASE WHEN a.kind = 'offer' THEN 'Extra payment returned · order ' ELSE 'Add-on payment returned as coins · order ' END || COALESCE(o.order_number, o.id::text));
  UPDATE order_addon_quotes SET gateway_settled_at = now(), returned_paise = p_paid_paise, gateway_order_id = p_gateway_order_id
   WHERE id = a.id RETURNING * INTO a;
  RETURN jsonb_build_object('ok', true, 'duplicate', false, 'returned', true, 'addon', to_jsonb(a));
END $$;

-- As in 20261231000011, with the caps on all that was paid for the work.
CREATE OR REPLACE FUNCTION public.order_addon_request(
  p_order_id uuid, p_lawyer_id uuid, p_amount_paise integer, p_title text, p_note text, p_turnaround_days integer,
  p_client_request_id uuid, p_min_paise integer
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_catalog AS $$
DECLARE o service_orders%ROWTYPE; a order_addon_quotes%ROWTYPE; v_refusal text; v_slot integer; v_cap integer;
BEGIN
  SELECT * INTO o FROM service_orders WHERE id = p_order_id FOR UPDATE;
  IF o.assigned_lawyer_id IS DISTINCT FROM p_lawyer_id THEN
    RETURN jsonb_build_object('ok', false, 'code', 'NOT_PARTICIPANT');
  END IF;
  IF p_client_request_id IS NOT NULL THEN
    SELECT * INTO a FROM order_addon_quotes WHERE order_id = p_order_id AND client_request_id = p_client_request_id;
    IF FOUND THEN RETURN jsonb_build_object('ok', true, 'duplicate', true, 'addon', to_jsonb(a)); END IF;
  END IF;
  v_refusal := order_quote_refusal(o, 'addon');
  IF v_refusal IS NOT NULL THEN RETURN jsonb_build_object('ok', false, 'code', v_refusal); END IF;

  -- The first free slot, provided no more than two requests stand.
  SELECT MIN(n) INTO v_slot FROM generate_series(1, 2) n
   WHERE NOT EXISTS (SELECT 1 FROM order_addon_quotes q
                      WHERE q.order_id = o.id AND q.kind = 'addon' AND q.status <> 'cancelled' AND q.slot = n);
  IF v_slot IS NULL OR (SELECT COUNT(*) FROM order_addon_quotes q
                         WHERE q.order_id = o.id AND q.kind = 'addon' AND q.status <> 'cancelled') >= 2 THEN
    RETURN jsonb_build_object('ok', false, 'code', 'ADDON_LIMIT');
  END IF;
  -- Either the name or the description repeated is the same work asked for again.
  IF EXISTS (SELECT 1 FROM order_addon_quotes q WHERE q.order_id = o.id AND q.kind = 'addon' AND q.status = 'declined'
              AND (addon_scope_key(q.title) = addon_scope_key(p_title) OR addon_scope_key(q.note) = addon_scope_key(p_note))) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'ADDON_ALREADY_DECLINED');
  END IF;
  IF p_amount_paise IS NULL OR p_amount_paise < p_min_paise THEN
    RETURN jsonb_build_object('ok', false, 'code', 'BELOW_MINIMUM');
  END IF;
  v_cap := order_quote_cap_paise('addon', v_slot, order_base_paise(o));
  IF p_amount_paise > v_cap THEN
    RETURN jsonb_build_object('ok', false, 'code', 'ABOVE_CAP', 'slot', v_slot, 'max_paise', v_cap);
  END IF;
  INSERT INTO order_addon_quotes (order_id, amount_paise, note, status, created_by, client_request_id, slot, title, turnaround_days)
  VALUES (p_order_id, p_amount_paise, p_note, 'quoted', p_lawyer_id, p_client_request_id, v_slot, p_title, p_turnaround_days)
  RETURNING * INTO a;
  RETURN jsonb_build_object('ok', true, 'duplicate', false, 'addon', to_jsonb(a));
END $$;

CREATE OR REPLACE FUNCTION public.order_revision_choose(
  p_order_id uuid, p_lawyer_id uuid, p_choice text, p_amount_paise integer, p_note text, p_turnaround_days integer,
  p_client_request_id uuid, p_min_paise integer
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_catalog AS $$
DECLARE o service_orders%ROWTYPE; r order_revisions%ROWTYPE; a order_addon_quotes%ROWTYPE; v_refusal text;
BEGIN
  IF p_choice IS NULL OR p_choice NOT IN ('free', 'quote', 'refuse') THEN RAISE EXCEPTION 'unknown revision choice'; END IF;
  SELECT * INTO o FROM service_orders WHERE id = p_order_id FOR UPDATE;
  IF o.assigned_lawyer_id IS DISTINCT FROM p_lawyer_id THEN
    RETURN jsonb_build_object('ok', false, 'code', 'NOT_PARTICIPANT');
  END IF;
  IF p_client_request_id IS NOT NULL THEN
    SELECT * INTO a FROM order_addon_quotes WHERE order_id = p_order_id AND client_request_id = p_client_request_id;
    IF FOUND THEN RETURN jsonb_build_object('ok', true, 'duplicate', true, 'order', to_jsonb(o), 'addon', to_jsonb(a)); END IF;
  END IF;
  IF o.review_open THEN RETURN jsonb_build_object('ok', false, 'code', 'UNDER_REVIEW'); END IF;
  SELECT * INTO r FROM order_revisions WHERE order_id = o.id AND status = 'extra_requested' FOR UPDATE;
  IF NOT FOUND OR o.doc_status <> 'delivered' THEN RETURN jsonb_build_object('ok', false, 'code', 'NO_OPEN_REVISION'); END IF;
  SELECT * INTO a FROM order_addon_quotes WHERE revision_id = r.id AND status <> 'cancelled' FOR UPDATE;
  v_refusal := order_quote_refusal(o, 'revision');

  IF p_choice = 'quote' THEN
    -- One quote for each request: no bargaining.
    IF a.id IS NOT NULL THEN RETURN jsonb_build_object('ok', false, 'code', 'REVISION_QUOTED'); END IF;
    IF v_refusal IS NOT NULL THEN RETURN jsonb_build_object('ok', false, 'code', v_refusal); END IF;
    IF p_amount_paise IS NULL OR p_amount_paise < p_min_paise THEN RETURN jsonb_build_object('ok', false, 'code', 'BELOW_MINIMUM'); END IF;
    IF p_amount_paise > order_quote_cap_paise('revision', NULL, order_base_paise(o)) THEN
      RETURN jsonb_build_object('ok', false, 'code', 'ABOVE_CAP', 'max_paise', order_quote_cap_paise('revision', NULL, order_base_paise(o)));
    END IF;
    INSERT INTO order_addon_quotes (order_id, amount_paise, note, status, created_by, client_request_id, kind, title, turnaround_days, revision_id)
    VALUES (o.id, p_amount_paise, p_note, 'quoted', p_lawyer_id, p_client_request_id, 'revision', 'Further revision', p_turnaround_days, r.id)
    RETURNING * INTO a;
    RETURN jsonb_build_object('ok', true, 'duplicate', false, 'order', to_jsonb(o), 'revision', to_jsonb(r), 'addon', to_jsonb(a));
  END IF;

  IF p_choice = 'refuse' THEN
    -- Only once the client has turned a price down, or no price could be charged.
    IF a.status IS DISTINCT FROM 'declined' AND v_refusal IS DISTINCT FROM 'ORDER_SETTLED' THEN
      RETURN jsonb_build_object('ok', false, 'code', 'QUOTE_FIRST');
    END IF;
    UPDATE order_revisions SET status = 'resolved', outcome = 'refused', reply = p_note, resolved_at = now() WHERE id = r.id RETURNING * INTO r;
    INSERT INTO order_status_history (order_id, status, actor_id, note)
    VALUES (o.id, o.doc_status, p_lawyer_id, 'Lawyer declined a further revision');
  ELSE
    PERFORM order_extra_revision_start(o.id, r.id, 'free');
    SELECT * INTO r FROM order_revisions WHERE id = r.id;
  END IF;
  -- A quote still open is off. A card payment already on its way comes back as coins.
  UPDATE order_addon_quotes SET status = 'cancelled', closed_at = now() WHERE revision_id = r.id AND status = 'quoted';
  SELECT * INTO o FROM service_orders WHERE id = o.id;
  RETURN jsonb_build_object('ok', true, 'duplicate', false, 'order', to_jsonb(o), 'revision', to_jsonb(r));
END $$;

DO $$
DECLARE f text;
BEGIN
  REVOKE ALL ON public.order_deliverable_uploads FROM PUBLIC, anon, authenticated;
  GRANT ALL ON public.order_deliverable_uploads TO service_role;
  FOREACH f IN ARRAY ARRAY[
    'public.order_auto_accept_from_now()', 'public.order_clocks()', 'public.order_clock_restart()',
    'public.order_auto_accept(integer)', 'public.order_deliver_version(uuid, uuid, uuid[], jsonb)',
    'public.order_deliver(uuid, uuid, text, text, text, integer)', 'public.order_payable_from(public.service_orders)',
    'public.payout_orders(date, date)', 'public.payout_set_status(uuid, text, text, text)',
    'public.lawyer_month_documents(uuid)', 'public.order_base_paise(public.service_orders)',
    'public.order_offer_listing(public.service_orders, uuid)', 'public.order_offer_price(public.service_orders, uuid)',
    'public.order_offer_audience(uuid)', 'public.order_offers_above(uuid)',
    'public.order_offer_request(uuid, uuid)', 'public.order_offer_withdraw(uuid, uuid)',
    'public.order_offer_refusal(public.service_orders, public.order_addon_quotes)',
    'public.order_offer_requests(uuid)', 'public.order_offer_take(public.order_addon_quotes)', 'public.order_offers_close()',
    'public.order_release(uuid, uuid, text, integer)',
    'public.order_addon_checkout(uuid, uuid, uuid, integer, text)', 'public.order_addon_pay_coins(uuid, uuid, uuid, integer)',
    'public.order_addon_settle_card(uuid, uuid, uuid, text, integer)',
    'public.order_addon_request(uuid, uuid, integer, text, text, integer, uuid, integer)',
    'public.order_revision_choose(uuid, uuid, text, integer, text, integer, uuid, integer)'
  ] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', f);
  END LOOP;
EXCEPTION WHEN undefined_object THEN
  RAISE NOTICE 'anon/authenticated/service_role not present — grants left at defaults';
END $$;

NOTIFY pgrst, 'reload schema';

-- ROLLBACK:
-- Deploy the previous code first. Close the requests it does not know:
--   UPDATE order_addon_quotes SET status = 'cancelled', closed_at = now() WHERE kind = 'offer' AND status = 'quoted';
-- DROP TRIGGER IF EXISTS trg_order_clocks ON public.service_orders;
-- DROP TRIGGER IF EXISTS trg_order_offers_close ON public.service_orders;
-- DROP TRIGGER IF EXISTS trg_order_clock_quote ON public.order_addon_quotes;
-- DROP TRIGGER IF EXISTS trg_order_clock_refused ON public.order_revisions;
-- Then re-run order_deliver, order_payable_from, payout_orders, payout_set_status,
-- order_offer_price and order_release from 20261229000001, and order_addon_checkout,
-- order_addon_pay_coins, order_addon_settle_card, order_addon_request and
-- order_revision_choose from 20261231000011. The columns can stay: money paid through
-- an 'offer' quote is refunded and earned like any paid add-on.
