-- Migration: 20261231000011_addon_slots
-- Description: [P4]
--   Paid add-ons get two single-use slots per order: the first up to 75% of the order's
--   price, the second up to 50%. A request uses its slot whether the client accepts or
--   declines; one the lawyer withdraws before an answer frees it. A declined scope
--   cannot be asked for again on that order. Declining needs a reason.
--
--   Revisions past the free ones are the lawyer's choice: do it free, or quote up to the
--   order's price once. If the client declines the quote the lawyer may still do it free,
--   or refuse. The order stays delivered until one of them starts the work.
--
--   Support tickets record who closed them and when.
-- Run BEFORE deploying the code that uses it, after 20261229000001. The code before it
-- keeps working. Safe to re-run (idempotent). Never re-run 20261229000001 afterwards: it
-- would put older functions back.

ALTER TABLE public.order_addon_quotes
  -- 'addon' is extra work; 'revision' is a paid revision and uses no slot.
  ADD COLUMN IF NOT EXISTS kind            text NOT NULL DEFAULT 'addon' CHECK (kind IN ('addon', 'revision')),
  ADD COLUMN IF NOT EXISTS slot            smallint,
  ADD COLUMN IF NOT EXISTS title           text,
  ADD COLUMN IF NOT EXISTS turnaround_days smallint,
  ADD COLUMN IF NOT EXISTS decline_reason  text,
  ADD COLUMN IF NOT EXISTS revision_id     uuid REFERENCES public.order_revisions(id) ON DELETE CASCADE;

-- Requests made before there were slots took theirs in the order they were made. An
-- order that already had more than two keeps them; it just has no slot left.
UPDATE public.order_addon_quotes q SET slot = n.slot
  FROM (SELECT id, (COALESCE(MAX(slot) OVER (PARTITION BY order_id), 0)
                    + row_number() OVER (PARTITION BY order_id, slot IS NULL ORDER BY created_at, id))::smallint AS slot
          FROM public.order_addon_quotes WHERE kind = 'addon' AND status <> 'cancelled') n
 WHERE n.id = q.id AND q.slot IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS order_addon_quotes_slot_uidx
  ON public.order_addon_quotes (order_id, slot) WHERE kind = 'addon' AND status <> 'cancelled';
CREATE UNIQUE INDEX IF NOT EXISTS order_addon_quotes_revision_uidx
  ON public.order_addon_quotes (revision_id) WHERE revision_id IS NOT NULL AND status <> 'cancelled';
CREATE INDEX IF NOT EXISTS order_addon_quotes_created_idx ON public.order_addon_quotes (created_at);

-- 'extra_requested': past the free ones, waiting for the lawyer's choice.
ALTER TABLE public.order_revisions DROP CONSTRAINT IF EXISTS order_revisions_status_check;
ALTER TABLE public.order_revisions ADD CONSTRAINT order_revisions_status_check
  CHECK (status IN ('open', 'replied', 'in_review', 'resolved', 'extra_requested'));
ALTER TABLE public.order_revisions DROP CONSTRAINT IF EXISTS order_revisions_outcome_check;
ALTER TABLE public.order_revisions ADD CONSTRAINT order_revisions_outcome_check
  CHECK (outcome IN ('redelivered', 'superseded', 'approved', 'free_revision', 'refund', 'closed', 'refused'));
-- How the lawyer took on a revision past the free ones: they cannot then answer that
-- the document needs no change.
ALTER TABLE public.order_revisions ADD COLUMN IF NOT EXISTS agreed_as text CHECK (agreed_as IN ('free', 'paid'));

ALTER TABLE public.support_tickets
  ADD COLUMN IF NOT EXISTS closed_at timestamptz,
  ADD COLUMN IF NOT EXISTS closed_by uuid REFERENCES public.accounts(id) ON DELETE SET NULL;

-- ── The rules ────────────────────────────────────────────────────────────────
-- The most each request may ask for. Mirrors addonCapPaise() in src/lib/addonRules.ts.
CREATE OR REPLACE FUNCTION public.order_quote_cap_paise(p_kind text, p_slot integer, p_base_paise integer)
RETURNS integer LANGUAGE sql IMMUTABLE SET search_path = public, pg_catalog AS $$
  SELECT CASE WHEN p_kind = 'revision' THEN p_base_paise
              WHEN p_slot = 1 THEN FLOOR(p_base_paise::bigint * 75 / 100)::integer
              WHEN p_slot = 2 THEN FLOOR(p_base_paise::bigint * 50 / 100)::integer
              ELSE 0 END;
$$;

-- The same words whatever their case, spacing or punctuation.
CREATE OR REPLACE FUNCTION public.addon_scope_key(p_text text)
RETURNS text LANGUAGE sql IMMUTABLE SET search_path = public, pg_catalog AS $$
  SELECT NULLIF(md5(NULLIF(regexp_replace(lower(COALESCE(p_text, '')), '[[:space:][:punct:]]+', '', 'g'), '')), '');
$$;

-- order_addon_refusal, for a request of either kind. A paid revision is asked for and
-- paid while the order is delivered; everything else while it is being worked on.
CREATE OR REPLACE FUNCTION public.order_quote_refusal(o public.service_orders, p_kind text)
RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_catalog AS $$
  SELECT CASE
    WHEN p_kind <> 'revision' THEN order_addon_refusal(o)
    WHEN o.review_open THEN 'UNDER_REVIEW'
    WHEN o.doc_status <> 'delivered' THEN 'ORDER_NOT_ACTIVE'
    -- As order_addon_refusal: what is paid now could no longer reach the lawyer.
    WHEN o.earning_settled OR order_refund_begun(o)
      OR EXISTS (SELECT 1 FROM payout_items p WHERE p.order_id = o.id AND p.released_at IS NULL) THEN 'ORDER_SETTLED'
  END;
$$;

-- ── Paid add-ons ─────────────────────────────────────────────────────────────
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
  v_cap := order_quote_cap_paise('addon', v_slot, o.price_snapshot_paise);
  IF p_amount_paise > v_cap THEN
    RETURN jsonb_build_object('ok', false, 'code', 'ABOVE_CAP', 'slot', v_slot, 'max_paise', v_cap);
  END IF;
  INSERT INTO order_addon_quotes (order_id, amount_paise, note, status, created_by, client_request_id, slot, title, turnaround_days)
  VALUES (p_order_id, p_amount_paise, p_note, 'quoted', p_lawyer_id, p_client_request_id, v_slot, p_title, p_turnaround_days)
  RETURNING * INTO a;
  RETURN jsonb_build_object('ok', true, 'duplicate', false, 'addon', to_jsonb(a));
END $$;

-- The client's no, with the reason. The order goes on as it was.
CREATE OR REPLACE FUNCTION public.order_addon_decline(p_addon_id uuid, p_order_id uuid, p_client_id uuid, p_reason text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_catalog AS $$
DECLARE o service_orders%ROWTYPE; a order_addon_quotes%ROWTYPE;
BEGIN
  SELECT * INTO o FROM service_orders WHERE id = p_order_id FOR UPDATE;
  IF o.account_id IS DISTINCT FROM p_client_id THEN RETURN jsonb_build_object('ok', false, 'code', 'NOT_PARTICIPANT'); END IF;
  SELECT * INTO a FROM order_addon_quotes WHERE id = p_addon_id AND order_id = p_order_id FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'code', 'ADDON_NOT_FOUND'); END IF;
  IF a.status = 'declined' THEN RETURN jsonb_build_object('ok', true, 'duplicate', true, 'addon', to_jsonb(a)); END IF;
  IF a.status <> 'quoted' THEN RETURN jsonb_build_object('ok', false, 'code', 'ADDON_NOT_PAYABLE'); END IF;
  IF length(btrim(COALESCE(p_reason, ''))) < 10 THEN RETURN jsonb_build_object('ok', false, 'code', 'REASON_REQUIRED'); END IF;
  UPDATE order_addon_quotes SET status = 'declined', decline_reason = btrim(p_reason), closed_at = now()
   WHERE id = a.id RETURNING * INTO a;
  RETURN jsonb_build_object('ok', true, 'duplicate', false, 'addon', to_jsonb(a));
END $$;

-- ── Revisions past the free ones ─────────────────────────────────────────────
-- As in 20261229000001; past the free ones it asks the lawyer instead of refusing.
CREATE OR REPLACE FUNCTION public.order_revision_request(
  p_order_id uuid, p_client_id uuid, p_note text, p_max_revisions integer
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_catalog AS $$
DECLARE o service_orders%ROWTYPE; v_revision uuid; v_extra boolean;
BEGIN
  SELECT * INTO o FROM service_orders WHERE id = p_order_id FOR UPDATE;
  IF o.account_id IS DISTINCT FROM p_client_id THEN
    RETURN jsonb_build_object('ok', false, 'code', 'NOT_PARTICIPANT');
  END IF;
  IF o.review_open THEN RETURN jsonb_build_object('ok', false, 'code', 'UNDER_REVIEW'); END IF;
  IF o.doc_status <> 'delivered' THEN RETURN jsonb_build_object('ok', false, 'code', 'ORDER_NOT_ACTIVE'); END IF;
  IF EXISTS (SELECT 1 FROM order_revisions r WHERE r.order_id = o.id AND r.status = 'extra_requested') THEN
    RETURN jsonb_build_object('ok', false, 'code', 'REVISION_PENDING');
  END IF;
  v_extra := o.revision_count >= p_max_revisions;
  UPDATE order_revisions SET status = 'resolved', outcome = 'superseded', resolved_at = now()
   WHERE order_id = o.id AND status <> 'resolved';
  IF v_extra THEN
    INSERT INTO order_revisions (order_id, note, status) VALUES (o.id, p_note, 'extra_requested') RETURNING id INTO v_revision;
  ELSE
    UPDATE service_orders SET doc_status = 'in_progress', revision_count = revision_count + 1, updated_at = now()
     WHERE id = o.id RETURNING * INTO o;
    INSERT INTO order_revisions (order_id, note) VALUES (o.id, p_note) RETURNING id INTO v_revision;
  END IF;
  INSERT INTO order_status_history (order_id, status, actor_id, note)
  VALUES (o.id, o.doc_status, p_client_id,
          CASE WHEN v_extra THEN 'Client asked for a further revision' ELSE 'Client requested revision #' || o.revision_count END
            || COALESCE(': ' || NULLIF(p_note, ''), ''));
  RETURN jsonb_build_object('ok', true, 'order', to_jsonb(o), 'revision_id', v_revision, 'extra', v_extra);
END $$;

-- The work on a further revision begins. The caller holds the order's lock.
CREATE OR REPLACE FUNCTION public.order_extra_revision_start(p_order_id uuid, p_revision_id uuid, p_agreed_as text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_catalog AS $$
BEGIN
  UPDATE order_revisions SET status = 'open', agreed_as = p_agreed_as WHERE id = p_revision_id AND status = 'extra_requested';
  IF NOT FOUND THEN RAISE EXCEPTION 'revision is not waiting to start'; END IF;
  UPDATE service_orders SET doc_status = 'in_progress', revision_count = revision_count + 1, updated_at = now() WHERE id = p_order_id;
  INSERT INTO order_status_history (order_id, status, actor_id, note)
  SELECT o.id, 'in_progress', CASE p_agreed_as WHEN 'free' THEN o.assigned_lawyer_id ELSE o.account_id END,
         CASE p_agreed_as WHEN 'free' THEN 'Lawyer is doing the further revision free' ELSE 'Client paid for the further revision' END
    FROM service_orders o WHERE o.id = p_order_id;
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
    IF p_amount_paise > order_quote_cap_paise('revision', NULL, o.price_snapshot_paise) THEN
      RETURN jsonb_build_object('ok', false, 'code', 'ABOVE_CAP', 'max_paise', order_quote_cap_paise('revision', NULL, o.price_snapshot_paise));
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

-- ── Paying, for either kind ──────────────────────────────────────────────────
-- As in 20261229000001; paying for a further revision starts it, in the same step.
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
  IF a.status <> 'quoted' THEN RETURN jsonb_build_object('ok', false, 'code', 'ADDON_NOT_PAYABLE'); END IF;
  v_refusal := order_quote_refusal(o, a.kind);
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

  IF a.status = 'quoted' AND a.amount_paise = p_paid_paise AND order_quote_refusal(o, a.kind) IS NULL THEN
    UPDATE order_addon_quotes
       SET status = 'paid', pay_method = 'razorpay', paid_at = now(), gateway_settled_at = now(),
           gateway_order_id = p_gateway_order_id
     WHERE id = a.id RETURNING * INTO a;
    IF a.kind = 'revision' THEN PERFORM order_extra_revision_start(o.id, a.revision_id, 'paid'); END IF;
    RETURN jsonb_build_object('ok', true, 'duplicate', false, 'returned', false, 'addon', to_jsonb(a));
  END IF;

  PERFORM credit_wallet(p_client_id, p_paid_paise, 'order_addon_return:' || p_gateway_order_id,
                        'Add-on payment returned as coins · order ' || COALESCE(o.order_number, o.id::text));
  UPDATE order_addon_quotes SET gateway_settled_at = now(), returned_paise = p_paid_paise, gateway_order_id = p_gateway_order_id
   WHERE id = a.id RETURNING * INTO a;
  RETURN jsonb_build_object('ok', true, 'duplicate', false, 'returned', true, 'addon', to_jsonb(a));
END $$;

-- ── What the admins watch ────────────────────────────────────────────────────
-- Add-on requests per lawyer since p_since: how many clients were asked, and how many
-- said no. One the lawyer took back was never answered, so it is not counted.
CREATE OR REPLACE FUNCTION public.admin_addon_declines(p_since timestamptz)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_catalog AS $$
  SELECT COALESCE(jsonb_agg(to_jsonb(x) ORDER BY x.declined DESC, x.sent DESC, x.lawyer_id), '[]') FROM (
    SELECT q.created_by AS lawyer_id, NULLIF(btrim(concat_ws(' ', a.first_name, a.last_name)), '') AS lawyer_name,
           COUNT(*)::integer AS sent, (COUNT(*) FILTER (WHERE q.status = 'declined'))::integer AS declined,
           MAX(q.closed_at) FILTER (WHERE q.status = 'declined') AS last_declined_at
      FROM order_addon_quotes q LEFT JOIN accounts a ON a.id = q.created_by
     WHERE q.kind = 'addon' AND q.status <> 'cancelled' AND q.created_by IS NOT NULL AND q.created_at >= p_since
     GROUP BY q.created_by, a.first_name, a.last_name) x;
$$;

DO $$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'public.order_quote_cap_paise(text, integer, integer)',
    'public.addon_scope_key(text)',
    'public.order_quote_refusal(public.service_orders, text)',
    'public.order_addon_request(uuid, uuid, integer, text, text, integer, uuid, integer)',
    'public.order_addon_decline(uuid, uuid, uuid, text)',
    'public.order_revision_request(uuid, uuid, text, integer)',
    'public.order_extra_revision_start(uuid, uuid, text)',
    'public.order_revision_choose(uuid, uuid, text, integer, text, integer, uuid, integer)',
    'public.order_addon_checkout(uuid, uuid, uuid, integer, text)',
    'public.order_addon_pay_coins(uuid, uuid, uuid, integer)',
    'public.order_addon_settle_card(uuid, uuid, uuid, text, integer)',
    'public.admin_addon_declines(timestamptz)'
  ] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', f);
  END LOOP;
EXCEPTION WHEN undefined_object THEN
  RAISE NOTICE 'anon/authenticated/service_role not present — grants left at defaults';
END $$;

NOTIFY pgrst, 'reload schema';

-- ROLLBACK:
-- Deploy the previous code first. Close what it does not know:
--   UPDATE order_revisions SET status = 'resolved', outcome = 'closed', resolved_at = now() WHERE status = 'extra_requested';
--   UPDATE order_addon_quotes SET status = 'cancelled', closed_at = now() WHERE kind = 'revision' AND status = 'quoted';
-- Then re-run order_revision_request, order_addon_checkout, order_addon_pay_coins and
-- order_addon_settle_card from 20261229000001. The new columns can stay.
