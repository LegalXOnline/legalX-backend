-- Migration: 20261229000001_order_room
-- Description: [B3] The Order Room: chat read-state and idempotent sends, calls
--   with an enforced free allowance, atomic add-on payments, encrypted filing
--   details, revision replies with an admin review, one notification per event.
--   Also: open offers (an order its lawyer declined or ignored can be taken by
--   another at their own price), refunds that include paid add-ons and lower the
--   earning, and payouts that can neither share an order nor pay a held one.
--
--   Every step that moves money or decides what an advocate is owed is ONE
--   transaction here, not several writes from the API, and each takes the order
--   row's lock first. That lock is what makes "sum the paid add-ons and write
--   the earning" and "pay an add-on" impossible to interleave.
--
--   Lock order, everywhere: payouts → service_orders → its child rows → wallets.
--
--   Additive, except that two CHECK constraints are WIDENED (add-on status gains
--   'declined'; the revision cap moves from a literal 2 to the app_settings
--   value, whose default is still 2). It corrects existing rows, each described
--   where it happens: payout_items listing one order twice, orders paid out but
--   never marked so, unpaid earnings of orders already partly refunded, and card
--   add-ons paid before gateway_settled_at existed. Safe to
--   re-run. The code already deployed keeps working after this is applied; the
--   new code REQUIRES it, so apply it first.
--   Needs 20261214000001 and 20261225000001 to have been applied.
--
--   ROLLOUT: do not generate or mark payouts, and do not refund, between applying
--   this and deploying the code: the old generator cannot save its items against
--   the new one-payout index. After deploying, run this file once more, then
--   generate every unpaid period again. Check any payout already 'processing' that
--   included document orders but lists none (old rows); nothing here can tell:
--     SELECT p.* FROM payouts p WHERE p.status = 'processing'
--       AND NOT EXISTS (SELECT 1 FROM payout_items i WHERE i.payout_id = p.id);

-- ── Business numbers ─────────────────────────────────────────────────────────
INSERT INTO public.app_settings (key, value) VALUES
  ('addon_min_paise',     '100'::jsonb),
  ('chat_max_per_minute', '20'::jsonb),
  ('open_offer_hours',    '24'::jsonb)
ON CONFLICT (key) DO NOTHING;

-- ── Orders ───────────────────────────────────────────────────────────────────
-- True while an admin is deciding a contested revision. A column on the order,
-- not a lookup, so "approve unless under review" is one conditional UPDATE.
ALTER TABLE public.service_orders
  ADD COLUMN IF NOT EXISTS review_open boolean NOT NULL DEFAULT false;

ALTER TABLE public.service_orders DROP CONSTRAINT IF EXISTS service_orders_revision_cap;
ALTER TABLE public.service_orders ADD CONSTRAINT service_orders_revision_cap
  CHECK (revision_count BETWEEN 0 AND 10);

-- Open offers. An order on offer stays 'new' with NO assigned lawyer, so nobody
-- but the client is party to it, and its accept_deadline is the offer's end: the
-- job, the client's cancel and the refund treat it as any order not yet accepted.
ALTER TABLE public.service_orders
  -- The client's own choice when ordering. Never assumed.
  ADD COLUMN IF NOT EXISTS open_offer_consent    boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS open_offer_expires_at timestamptz,
  -- Who it was first placed with. Set when the offer opens, so it opens once.
  ADD COLUMN IF NOT EXISTS original_lawyer_id    uuid,
  ADD COLUMN IF NOT EXISTS declined_by           uuid,
  ADD COLUMN IF NOT EXISTS declined_at           timestamptz,
  ADD COLUMN IF NOT EXISTS decline_reason        text,
  -- What the client paid, once a new lawyer's lower price has replaced it, and
  -- the difference already given back as coins.
  ADD COLUMN IF NOT EXISTS paid_price_paise      integer,
  ADD COLUMN IF NOT EXISTS offer_credit_paise    integer,
  -- The assigned lawyer sees chat after this point only.
  ADD COLUMN IF NOT EXISTS lawyer_from_seq       bigint NOT NULL DEFAULT 0,
  -- Set whenever an order is cancelled, cleared once everything is given back.
  ADD COLUMN IF NOT EXISTS full_refund_due       boolean NOT NULL DEFAULT false,
  -- The hold is only this refund's own, on an order not yet delivered.
  ADD COLUMN IF NOT EXISTS refund_hold           boolean NOT NULL DEFAULT false;
-- refund_pending: true from just before refund money moves until it is recorded.
-- Filled only when the column is new: a refund the old code began and never recorded.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public'
                  AND table_name = 'service_orders' AND column_name = 'refund_pending') THEN
    ALTER TABLE public.service_orders ADD COLUMN refund_pending boolean NOT NULL DEFAULT false;
    UPDATE public.service_orders SET refund_pending = true
     WHERE refund_method IS NOT NULL AND COALESCE(refund_amount_paise, 0) = 0 AND refunded_at IS NULL;
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS service_orders_open_offers_idx ON public.service_orders (service_slug, open_offer_expires_at)
  WHERE doc_status = 'new' AND assigned_lawyer_id IS NULL AND open_offer_expires_at IS NOT NULL;

-- ── Chat ─────────────────────────────────────────────────────────────────────
-- Files uploaded to a room. A message names a file by this id, never by a
-- storage path: a path from the client could point at anyone's document.
CREATE TABLE IF NOT EXISTS public.order_room_files (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id     uuid NOT NULL REFERENCES public.service_orders(id) ON DELETE CASCADE,
  uploaded_by  uuid NOT NULL,
  storage_path text NOT NULL,
  file_name    text NOT NULL,
  mime_type    text NOT NULL,
  size_bytes   integer NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS order_room_files_order_idx ON public.order_room_files (order_id, created_at);

ALTER TABLE public.order_room_messages
  -- Paging and read-state cursor. Sends hold the order lock, so within one room
  -- a higher seq is always committed later: a poller can never skip a message.
  ADD COLUMN IF NOT EXISTS seq               bigint GENERATED BY DEFAULT AS IDENTITY,
  ADD COLUMN IF NOT EXISTS client_message_id uuid,
  ADD COLUMN IF NOT EXISTS file_id           uuid;
CREATE UNIQUE INDEX IF NOT EXISTS order_room_messages_order_seq_uidx
  ON public.order_room_messages (order_id, seq);
-- Plain, not partial: null keys stay unconstrained either way.
CREATE UNIQUE INDEX IF NOT EXISTS order_room_messages_client_key_uidx
  ON public.order_room_messages (order_id, sender_id, client_message_id);

CREATE TABLE IF NOT EXISTS public.order_room_reads (
  order_id      uuid NOT NULL REFERENCES public.service_orders(id) ON DELETE CASCADE,
  user_id       uuid NOT NULL,
  last_read_seq bigint NOT NULL DEFAULT 0,
  updated_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (order_id, user_id)
);

-- ── Calls ────────────────────────────────────────────────────────────────────
ALTER TABLE public.order_calls
  ADD COLUMN IF NOT EXISTS started_by              uuid,
  -- When the free allowance runs out. No token outlives it.
  ADD COLUMN IF NOT EXISTS expires_at              timestamptz,
  -- Each side's latest token expiry. Renewing is the heartbeat: a call whose
  -- token was not renewed is over, so a killed app cannot burn the allowance.
  ADD COLUMN IF NOT EXISTS client_token_expires_at timestamptz,
  ADD COLUMN IF NOT EXISTS lawyer_token_expires_at timestamptz,
  ADD COLUMN IF NOT EXISTS end_reason              text;
CREATE INDEX IF NOT EXISTS order_calls_channel_idx ON public.order_calls (channel);

-- ── Add-on quotes ────────────────────────────────────────────────────────────
ALTER TABLE public.order_addon_quotes
  ADD COLUMN IF NOT EXISTS created_by         uuid,
  ADD COLUMN IF NOT EXISTS client_request_id  uuid,
  ADD COLUMN IF NOT EXISTS closed_at          timestamptz,
  -- One card checkout per quote, reused on every tap, so two can never be paid.
  ADD COLUMN IF NOT EXISTS gateway_order_id   text,
  ADD COLUMN IF NOT EXISTS gateway_opened_at  timestamptz,
  -- Set once the captured card money has been dealt with, whichever way.
  ADD COLUMN IF NOT EXISTS gateway_settled_at timestamptz,
  -- Card money that arrived for a quote no longer payable, given back as coins.
  ADD COLUMN IF NOT EXISTS returned_paise     integer,
  -- A paid add-on given back with a full refund. It stays 'paid', so a repeated
  -- card confirmation still finds it settled. The method is fixed before a card
  -- refund is sent, so a retry can never pay it again another way.
  ADD COLUMN IF NOT EXISTS refund_method      text CHECK (refund_method IN ('coins', 'razorpay')),
  ADD COLUMN IF NOT EXISTS refunded_at        timestamptz;
-- Paid by card before this column: dealt with. A late webhook must not find them
-- unsettled and give the money back as coins.
UPDATE public.order_addon_quotes SET gateway_settled_at = COALESCE(paid_at, now())
 WHERE status = 'paid' AND pay_method = 'razorpay' AND gateway_settled_at IS NULL;
ALTER TABLE public.order_addon_quotes DROP CONSTRAINT IF EXISTS order_addon_quotes_status_check;
ALTER TABLE public.order_addon_quotes ADD CONSTRAINT order_addon_quotes_status_check
  CHECK (status IN ('quoted', 'paid', 'declined', 'cancelled'));
CREATE UNIQUE INDEX IF NOT EXISTS order_addon_quotes_client_request_uidx
  ON public.order_addon_quotes (order_id, client_request_id);
CREATE UNIQUE INDEX IF NOT EXISTS order_addon_quotes_gateway_order_uidx
  ON public.order_addon_quotes (gateway_order_id);
CREATE INDEX IF NOT EXISTS order_addon_quotes_unsettled_idx
  ON public.order_addon_quotes (gateway_opened_at)
  WHERE gateway_order_id IS NOT NULL AND gateway_settled_at IS NULL;

-- ── Filing details: AES-256-GCM ciphertext (lib/crypto.ts) ───────────────────
ALTER TABLE public.order_filing_details ADD COLUMN IF NOT EXISTS data_enc text;
COMMENT ON COLUMN public.order_filing_details.data IS
  'Legacy plaintext. Emptied the next time the row is saved; new data is in data_enc.';

-- ── Revisions ────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.order_revisions (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id            uuid NOT NULL REFERENCES public.service_orders(id) ON DELETE CASCADE,
  -- True when an admin ordered it. Free: it does not use up the client's cap.
  ordered_by_admin    boolean NOT NULL DEFAULT false,
  note                text,
  status              text NOT NULL DEFAULT 'open'
                        CHECK (status IN ('open', 'replied', 'in_review', 'resolved')),
  reply               text,
  document_correct    boolean,
  replied_at          timestamptz,
  review_note         text,
  review_requested_at timestamptz,
  -- Whether the earning was already held before the review held it.
  held_before_review  boolean,
  outcome             text CHECK (outcome IN
                        ('redelivered', 'superseded', 'approved', 'free_revision', 'refund', 'closed')),
  decision_note       text,
  decided_by          uuid,
  resolved_at         timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS order_revisions_order_idx ON public.order_revisions (order_id, created_at);
CREATE INDEX IF NOT EXISTS order_revisions_review_idx ON public.order_revisions (review_requested_at)
  WHERE status = 'in_review';
CREATE UNIQUE INDEX IF NOT EXISTS order_revisions_one_unresolved_uidx
  ON public.order_revisions (order_id) WHERE status <> 'resolved';

-- Revisions already under way get a row, so their lawyer can answer them too.
INSERT INTO public.order_revisions (order_id, created_at)
SELECT o.id, now() FROM public.service_orders o
 WHERE o.revision_count > 0 AND o.doc_status IN ('in_progress', 'awaiting_client')
   AND NOT EXISTS (SELECT 1 FROM public.order_revisions r WHERE r.order_id = o.id);

-- ── Payouts: an order is listed in one at a time ─────────────────────────────
-- A released item is history: the order was taken back out of that payout.
ALTER TABLE public.payout_items ADD COLUMN IF NOT EXISTS released_at timestamptz;
UPDATE public.payout_items i SET released_at = now()
  FROM public.payouts p, public.service_orders o
 WHERE p.id = i.payout_id AND o.id = i.order_id AND p.status = 'cancelled'
   AND NOT o.earning_settled AND i.released_at IS NULL;
-- Orders already listed twice keep the payout that has gone furthest, then the
-- oldest. The other cannot be paid until it is generated again without them.
UPDATE public.payout_items i SET released_at = now()
  FROM (SELECT x.id, row_number() OVER (PARTITION BY x.order_id ORDER BY
               CASE p.status WHEN 'paid' THEN 0 WHEN 'processing' THEN 1 ELSE 2 END, x.created_at, x.id) AS n
          FROM public.payout_items x JOIN public.payouts p ON p.id = x.payout_id
         WHERE x.released_at IS NULL) d
 WHERE d.id = i.id AND d.n > 1;
CREATE UNIQUE INDEX IF NOT EXISTS payout_items_one_payout_uidx
  ON public.payout_items (order_id) WHERE released_at IS NULL;
-- An order's earning is settled once its payout is being sent or was paid. The
-- old code skipped orders on hold, so their later refunds never recorded what the
-- lawyer owes back; those already refunded get that record now.
WITH settled AS (
  UPDATE public.service_orders o SET earning_settled = true
    FROM public.payout_items i JOIN public.payouts p ON p.id = i.payout_id
   WHERE i.order_id = o.id AND i.released_at IS NULL AND p.status IN ('processing', 'paid') AND NOT o.earning_settled
  RETURNING o.id, o.assigned_lawyer_id, o.refund_amount_paise
)
INSERT INTO public.order_earning_adjustments (order_id, lawyer_id, amount_paise, reason)
SELECT id, assigned_lawyer_id, -refund_amount_paise, 'Refunded after it was paid out (recorded by migration 20261229000001)'
  FROM settled WHERE refund_amount_paise > 0;

-- ── One notification per event ───────────────────────────────────────────────
ALTER TABLE public.notifications ADD COLUMN IF NOT EXISTS dedupe_key text;
CREATE UNIQUE INDEX IF NOT EXISTS notifications_account_dedupe_uidx
  ON public.notifications (account_id, dedupe_key);

-- ═════════════════════════════════════════════════════════════════════════════
-- Functions. Expected refusals come back as {ok:false, code}; only faults raise.
-- ═════════════════════════════════════════════════════════════════════════════

-- What the advocate is owed for an order, before fee and TDS: everything the
-- client paid for it less everything given back. Refunding a quarter of what was
-- paid therefore lowers the earning, and the fee and TDS on it, by a quarter.
CREATE OR REPLACE FUNCTION public.order_earning_paise(p_order_id uuid)
RETURNS integer LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_catalog AS $$
  SELECT GREATEST(0, COALESCE(o.price_snapshot_paise, 0) - COALESCE(o.refund_amount_paise, 0)
          + COALESCE((SELECT SUM(a.amount_paise) FROM order_addon_quotes a
                       WHERE a.order_id = o.id AND a.status = 'paid' AND a.refunded_at IS NULL), 0))::integer
    FROM service_orders o WHERE o.id = p_order_id;
$$;

-- Orders partly refunded before earnings followed refunds, and not yet paid out.
-- They are on hold, and would be overpaid the day an admin releases them.
UPDATE public.service_orders SET earning_paise = public.order_earning_paise(id)
 WHERE refund_amount_paise > 0 AND NOT earning_settled AND earning_paise IS NOT NULL
   AND earning_paise IS DISTINCT FROM public.order_earning_paise(id);

-- Whether the client's money ever arrived. A coins order's row is written before
-- its charge; until that lands there is no order.
CREATE OR REPLACE FUNCTION public.order_is_paid(o public.service_orders)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_catalog AS $$
  SELECT o.pay_method IS DISTINCT FROM 'coins'
      OR EXISTS (SELECT 1 FROM wallet_transactions t WHERE t.gateway_ref = 'order_charge:' || o.id);
$$;

-- A refund made, started, or running this minute.
CREATE OR REPLACE FUNCTION public.order_refund_begun(o public.service_orders)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_catalog AS $$
  SELECT COALESCE(o.refund_amount_paise, 0) > 0 OR o.refund_method IS NOT NULL
      OR o.refund_locked_at > now() - interval '10 minutes';
$$;

-- An order that ends takes its unfinished business with it, by whatever path.
CREATE OR REPLACE FUNCTION public.order_room_close()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_catalog AS $$
BEGIN
  NEW.review_open := false;
  -- Every cancellation owes a full refund, whoever makes it and whatever was
  -- given back before. The job keeps trying until this is cleared.
  IF NEW.doc_status = 'cancelled' THEN NEW.full_refund_due := true; END IF;
  UPDATE order_addon_quotes SET status = 'cancelled', closed_at = now()
   WHERE order_id = NEW.id AND status = 'quoted';
  UPDATE order_revisions SET status = 'resolved', outcome = 'closed', resolved_at = now()
   WHERE order_id = NEW.id AND status <> 'resolved';
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_order_room_close ON public.service_orders;
CREATE TRIGGER trg_order_room_close
  BEFORE UPDATE OF doc_status ON public.service_orders
  FOR EACH ROW
  WHEN (NEW.doc_status IN ('completed', 'cancelled', 'refunded') AND OLD.doc_status IS DISTINCT FROM NEW.doc_status)
  EXECUTE FUNCTION public.order_room_close();

-- ── Chat ─────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.order_room_send(
  p_order_id uuid, p_sender_id uuid, p_body_masked text, p_body_original text,
  p_categories text[], p_file_id uuid, p_client_message_id uuid, p_max_per_minute integer
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_catalog AS $$
DECLARE
  o      service_orders%ROWTYPE;
  f      order_room_files%ROWTYPE;
  m      order_room_messages%ROWTYPE;
  v_role text;
BEGIN
  SELECT * INTO o FROM service_orders WHERE id = p_order_id FOR UPDATE;
  v_role := CASE p_sender_id WHEN o.account_id THEN 'client' WHEN o.assigned_lawyer_id THEN 'lawyer' END;
  IF v_role IS NULL THEN RETURN jsonb_build_object('ok', false, 'code', 'NOT_PARTICIPANT'); END IF;
  -- On offer: nobody is there to read it, and the next lawyer never could.
  IF o.assigned_lawyer_id IS NULL THEN RETURN jsonb_build_object('ok', false, 'code', 'NO_LAWYER_YET'); END IF;

  -- A retry of a message that did land, even if the room has closed since.
  IF p_client_message_id IS NOT NULL THEN
    SELECT * INTO m FROM order_room_messages
     WHERE order_id = p_order_id AND sender_id = p_sender_id AND client_message_id = p_client_message_id;
    IF FOUND THEN RETURN jsonb_build_object('ok', true, 'duplicate', true, 'message', to_jsonb(m)); END IF;
  END IF;

  IF o.doc_status IN ('completed', 'cancelled', 'refunded') THEN
    RETURN jsonb_build_object('ok', false, 'code', 'ROOM_CLOSED');
  END IF;
  IF (SELECT count(*) FROM order_room_messages
       WHERE order_id = p_order_id AND sender_id = p_sender_id
         AND created_at > clock_timestamp() - interval '1 minute') >= p_max_per_minute THEN
    RETURN jsonb_build_object('ok', false, 'code', 'RATE_LIMITED');
  END IF;
  IF p_file_id IS NOT NULL THEN
    SELECT * INTO f FROM order_room_files
     WHERE id = p_file_id AND order_id = p_order_id AND uploaded_by = p_sender_id;
    IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'code', 'FILE_NOT_FOUND'); END IF;
  END IF;

  INSERT INTO order_room_messages
    (order_id, sender_id, sender_role, body_masked, file_id, attachment_path, attachment_name,
     attachment_mime, mask_categories, client_message_id, created_at)
  VALUES
    (p_order_id, p_sender_id, v_role, p_body_masked, f.id, f.storage_path, f.file_name,
     f.mime_type, COALESCE(p_categories, '{}'), p_client_message_id, clock_timestamp())
  RETURNING * INTO m;

  IF p_body_original IS NOT NULL THEN
    INSERT INTO order_message_originals (message_id, order_id, body_original)
    VALUES (m.id, p_order_id, p_body_original);
    INSERT INTO order_masking_events (order_id, user_id, categories)
    VALUES (p_order_id, p_sender_id, COALESCE(p_categories, '{}'));
  END IF;
  RETURN jsonb_build_object('ok', true, 'duplicate', false, 'message', to_jsonb(m));
END $$;

-- Moves a read marker forward, never back and never past the last message.
CREATE OR REPLACE FUNCTION public.order_room_mark_read(p_order_id uuid, p_user_id uuid, p_seq bigint)
RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_catalog AS $$
DECLARE v_seq bigint;
BEGIN
  SELECT LEAST(GREATEST(p_seq, 0), COALESCE(MAX(seq), 0)) INTO v_seq
    FROM order_room_messages WHERE order_id = p_order_id;
  INSERT INTO order_room_reads AS r (order_id, user_id, last_read_seq)
  VALUES (p_order_id, p_user_id, v_seq)
  ON CONFLICT (order_id, user_id) DO UPDATE
    SET last_read_seq = GREATEST(r.last_read_seq, EXCLUDED.last_read_seq), updated_at = now()
  RETURNING last_read_seq INTO v_seq;
  RETURN v_seq;
END $$;

-- ── Calls ────────────────────────────────────────────────────────────────────
-- Closes calls that are over without anyone having said so. Caller holds the
-- order lock.
CREATE OR REPLACE FUNCTION public.order_calls_reap(p_order_id uuid, p_ring_seconds integer)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_catalog AS $$
  -- Never answered. Also rows from before this migration, which have no tokens
  -- recorded and so no trustworthy length.
  UPDATE order_calls SET ended_at = now(), duration_seconds = 0, end_reason = 'missed'
   WHERE order_id = p_order_id AND ended_at IS NULL
     AND ((expires_at IS NULL AND created_at <= now() - make_interval(secs => p_ring_seconds))
          OR (client_token_expires_at IS NULL AND lawyer_token_expires_at IS NULL));
  UPDATE order_calls
     SET ended_at = LEAST(client_token_expires_at, lawyer_token_expires_at, expires_at),
         duration_seconds = GREATEST(0, ROUND(EXTRACT(EPOCH FROM
           LEAST(client_token_expires_at, lawyer_token_expires_at, expires_at) - started_at)))::integer,
         end_reason = CASE WHEN LEAST(client_token_expires_at, lawyer_token_expires_at) >= expires_at
                           THEN 'allowance_used' ELSE 'dropped' END
   WHERE order_id = p_order_id AND ended_at IS NULL AND expires_at IS NOT NULL
     AND LEAST(client_token_expires_at, lawyer_token_expires_at, expires_at) <= now();
$$;

-- Starts, answers or renews the room's call. The clock starts when the second
-- side joins, and is the server's: nothing the apps report can lengthen it.
-- With p_call_id it only renews that call, so an app renewing its token just as
-- the other side hangs up does not ring them again.
CREATE OR REPLACE FUNCTION public.order_call_join(
  p_order_id uuid, p_user_id uuid, p_free_seconds integer, p_token_seconds integer, p_ring_seconds integer,
  p_call_id uuid DEFAULT NULL
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_catalog AS $$
DECLARE
  o           service_orders%ROWTYPE;
  c           order_calls%ROWTYPE;
  v_role      text;
  v_remaining integer;
  v_until     timestamptz;
  v_new       boolean := false;
  v_id        uuid;
BEGIN
  SELECT * INTO o FROM service_orders WHERE id = p_order_id FOR UPDATE;
  v_role := CASE p_user_id WHEN o.account_id THEN 'client' WHEN o.assigned_lawyer_id THEN 'lawyer' END;
  IF v_role IS NULL THEN RETURN jsonb_build_object('ok', false, 'code', 'NOT_PARTICIPANT'); END IF;
  IF o.assigned_lawyer_id IS NULL THEN RETURN jsonb_build_object('ok', false, 'code', 'NO_LAWYER_YET'); END IF;
  IF o.doc_status IN ('completed', 'cancelled', 'refunded') THEN
    RETURN jsonb_build_object('ok', false, 'code', 'ROOM_CLOSED');
  END IF;

  PERFORM order_calls_reap(p_order_id, p_ring_seconds);
  SELECT GREATEST(0, p_free_seconds - COALESCE(SUM(duration_seconds), 0))::integer INTO v_remaining
    FROM order_calls WHERE order_id = p_order_id AND ended_at IS NOT NULL;

  SELECT * INTO c FROM order_calls WHERE order_id = p_order_id AND ended_at IS NULL
   ORDER BY created_at DESC LIMIT 1 FOR UPDATE;
  IF p_call_id IS NOT NULL AND c.id IS DISTINCT FROM p_call_id THEN
    RETURN jsonb_build_object('ok', false, 'code', 'CALL_ENDED');
  END IF;
  IF c.id IS NULL THEN
    IF v_remaining < 1 THEN RETURN jsonb_build_object('ok', false, 'code', 'FREE_MINUTES_USED'); END IF;
    -- A channel per call: a token from an earlier call opens nothing here.
    v_id := gen_random_uuid();
    INSERT INTO order_calls (id, order_id, channel, started_by)
    VALUES (v_id, p_order_id, 'order_call_' || v_id, p_user_id) RETURNING * INTO c;
    v_new := true;
  ELSIF c.started_at IS NULL AND c.started_by <> p_user_id THEN
    UPDATE order_calls SET started_at = now(), expires_at = now() + make_interval(secs => v_remaining)
     WHERE id = c.id RETURNING * INTO c;
  END IF;

  v_until := LEAST(now() + make_interval(secs => LEAST(p_token_seconds, v_remaining)), c.expires_at);
  UPDATE order_calls
     SET client_token_expires_at = CASE v_role WHEN 'client' THEN v_until ELSE client_token_expires_at END,
         lawyer_token_expires_at = CASE v_role WHEN 'lawyer' THEN v_until ELSE lawyer_token_expires_at END
   WHERE id = c.id RETURNING * INTO c;

  RETURN jsonb_build_object('ok', true, 'created', v_new, 'role', v_role,
    'call_id', c.id, 'channel', c.channel, 'started_at', c.started_at, 'expires_at', c.expires_at,
    'token_seconds', GREATEST(1, FLOOR(EXTRACT(EPOCH FROM v_until - now())))::integer,
    'remaining_seconds', CASE WHEN c.expires_at IS NULL THEN v_remaining
      ELSE GREATEST(0, FLOOR(EXTRACT(EPOCH FROM c.expires_at - now())))::integer END);
END $$;

-- Read-only view of the same facts, after tidying up calls that are over.
CREATE OR REPLACE FUNCTION public.order_call_state(p_order_id uuid, p_free_seconds integer, p_ring_seconds integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_catalog AS $$
DECLARE c order_calls%ROWTYPE; v_remaining integer;
BEGIN
  PERFORM 1 FROM service_orders WHERE id = p_order_id FOR UPDATE;
  PERFORM order_calls_reap(p_order_id, p_ring_seconds);
  SELECT GREATEST(0, p_free_seconds - COALESCE(SUM(duration_seconds), 0))::integer INTO v_remaining
    FROM order_calls WHERE order_id = p_order_id AND ended_at IS NOT NULL;
  SELECT * INTO c FROM order_calls WHERE order_id = p_order_id AND ended_at IS NULL
   ORDER BY created_at DESC LIMIT 1;
  RETURN jsonb_build_object(
    'remaining_seconds', CASE WHEN c.expires_at IS NULL THEN v_remaining
      ELSE GREATEST(0, FLOOR(EXTRACT(EPOCH FROM c.expires_at - now())))::integer END,
    'call', CASE WHEN c.id IS NULL THEN NULL ELSE jsonb_build_object(
      'id', c.id, 'started_by', c.started_by, 'started_at', c.started_at, 'expires_at', c.expires_at) END);
END $$;

-- Hanging up (p_channel_closed_at null) or Agora reporting the channel empty.
-- The second is the truth about how long they talked, so it may lengthen a call
-- one side had already "ended" — never past what their tokens allowed.
CREATE OR REPLACE FUNCTION public.order_call_finish(p_call_id uuid, p_channel_closed_at timestamptz DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_catalog AS $$
DECLARE c order_calls%ROWTYPE; v_order uuid; v_end timestamptz; v_secs integer;
BEGIN
  SELECT order_id INTO v_order FROM order_calls WHERE id = p_call_id;
  IF v_order IS NULL THEN RETURN jsonb_build_object('ok', false, 'code', 'CALL_NOT_FOUND'); END IF;
  PERFORM 1 FROM service_orders WHERE id = v_order FOR UPDATE;
  SELECT * INTO c FROM order_calls WHERE id = p_call_id FOR UPDATE;

  IF c.ended_at IS NULL OR (p_channel_closed_at IS NOT NULL AND c.expires_at IS NOT NULL) THEN
    v_end := LEAST(COALESCE(p_channel_closed_at, now()), now(),
                   GREATEST(c.client_token_expires_at, c.lawyer_token_expires_at), c.expires_at);
    v_secs := CASE WHEN c.started_at IS NULL THEN 0
                   ELSE GREATEST(0, ROUND(EXTRACT(EPOCH FROM v_end - c.started_at)))::integer END;
    UPDATE order_calls
       SET ended_at = GREATEST(COALESCE(ended_at, v_end), v_end),
           duration_seconds = GREATEST(COALESCE(duration_seconds, 0), v_secs),
           end_reason = COALESCE(end_reason, CASE WHEN started_at IS NULL THEN 'missed' ELSE 'ended' END)
     WHERE id = c.id RETURNING * INTO c;
  END IF;
  RETURN jsonb_build_object('ok', true, 'duration_seconds', COALESCE(c.duration_seconds, 0));
END $$;

-- ── Add-on quotes ────────────────────────────────────────────────────────────
-- Why this order cannot take an add-on now, or null if it can. Before delivery
-- only: that is where the earning is written. A quote paid later could miss a
-- payout that has already been counted.
CREATE OR REPLACE FUNCTION public.order_addon_refusal(o public.service_orders)
RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_catalog AS $$
  SELECT CASE
    WHEN o.review_open THEN 'UNDER_REVIEW'
    WHEN o.doc_status NOT IN ('accepted', 'in_progress', 'awaiting_client') THEN 'ORDER_NOT_ACTIVE'
    -- Once a refund holds the order, the add-ons it gives back are all there are.
    WHEN o.earning_settled OR order_refund_begun(o)
      OR EXISTS (SELECT 1 FROM payout_items p WHERE p.order_id = o.id AND p.released_at IS NULL) THEN 'ORDER_SETTLED'
  END;
$$;

CREATE OR REPLACE FUNCTION public.order_addon_quote(
  p_order_id uuid, p_lawyer_id uuid, p_amount_paise integer, p_note text,
  p_client_request_id uuid, p_min_paise integer
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_catalog AS $$
DECLARE o service_orders%ROWTYPE; a order_addon_quotes%ROWTYPE; v_refusal text;
BEGIN
  SELECT * INTO o FROM service_orders WHERE id = p_order_id FOR UPDATE;
  IF o.assigned_lawyer_id IS DISTINCT FROM p_lawyer_id THEN
    RETURN jsonb_build_object('ok', false, 'code', 'NOT_PARTICIPANT');
  END IF;
  IF p_client_request_id IS NOT NULL THEN
    SELECT * INTO a FROM order_addon_quotes
     WHERE order_id = p_order_id AND client_request_id = p_client_request_id;
    IF FOUND THEN RETURN jsonb_build_object('ok', true, 'duplicate', true, 'addon', to_jsonb(a)); END IF;
  END IF;
  v_refusal := order_addon_refusal(o);
  IF v_refusal IS NOT NULL THEN RETURN jsonb_build_object('ok', false, 'code', v_refusal); END IF;
  IF p_amount_paise IS NULL OR p_amount_paise < p_min_paise THEN
    RETURN jsonb_build_object('ok', false, 'code', 'BELOW_MINIMUM');
  END IF;
  INSERT INTO order_addon_quotes (order_id, amount_paise, note, status, created_by, client_request_id)
  VALUES (p_order_id, p_amount_paise, p_note, 'quoted', p_lawyer_id, p_client_request_id)
  RETURNING * INTO a;
  RETURN jsonb_build_object('ok', true, 'duplicate', false, 'addon', to_jsonb(a));
END $$;

-- The client declining, or the advocate withdrawing. Never a paid one.
CREATE OR REPLACE FUNCTION public.order_addon_close(p_addon_id uuid, p_order_id uuid, p_actor_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_catalog AS $$
DECLARE o service_orders%ROWTYPE; a order_addon_quotes%ROWTYPE; v_to text;
BEGIN
  SELECT * INTO o FROM service_orders WHERE id = p_order_id FOR UPDATE;
  v_to := CASE p_actor_id WHEN o.account_id THEN 'declined' WHEN o.assigned_lawyer_id THEN 'cancelled' END;
  IF v_to IS NULL THEN RETURN jsonb_build_object('ok', false, 'code', 'NOT_PARTICIPANT'); END IF;
  SELECT * INTO a FROM order_addon_quotes WHERE id = p_addon_id AND order_id = p_order_id FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'code', 'ADDON_NOT_FOUND'); END IF;
  IF a.status = v_to THEN RETURN jsonb_build_object('ok', true, 'duplicate', true, 'addon', to_jsonb(a)); END IF;
  IF a.status <> 'quoted' THEN RETURN jsonb_build_object('ok', false, 'code', 'ADDON_NOT_PAYABLE'); END IF;
  UPDATE order_addon_quotes SET status = v_to, closed_at = now() WHERE id = a.id RETURNING * INTO a;
  RETURN jsonb_build_object('ok', true, 'duplicate', false, 'addon', to_jsonb(a));
END $$;

-- Checks a quote can be paid by this client at this price. With a gateway order
-- id, also records it — unless one is already there, which is then the one to use.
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
  v_refusal := order_addon_refusal(o);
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

-- Debit and mark paid together: neither can happen without the other. The debit
-- is debit_wallet_for_order, so purchased coins only — never the free grant.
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
  RETURN jsonb_build_object('ok', true, 'paid', true, 'duplicate', false, 'addon', to_jsonb(a));
END $$;

-- A captured card payment for a quote. Pays the quote if it still can be paid;
-- otherwise (declined, withdrawn, already paid in coins, order moved on) the
-- same amount goes back as coins, in the same transaction. Never neither.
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

  IF a.status = 'quoted' AND a.amount_paise = p_paid_paise AND order_addon_refusal(o) IS NULL THEN
    UPDATE order_addon_quotes
       SET status = 'paid', pay_method = 'razorpay', paid_at = now(), gateway_settled_at = now(),
           gateway_order_id = p_gateway_order_id
     WHERE id = a.id RETURNING * INTO a;
    RETURN jsonb_build_object('ok', true, 'duplicate', false, 'returned', false, 'addon', to_jsonb(a));
  END IF;

  PERFORM credit_wallet(p_client_id, p_paid_paise, 'order_addon_return:' || p_gateway_order_id,
                        'Add-on payment returned as coins · order ' || COALESCE(o.order_number, o.id::text));
  UPDATE order_addon_quotes SET gateway_settled_at = now(), returned_paise = p_paid_paise, gateway_order_id = p_gateway_order_id
   WHERE id = a.id RETURNING * INTO a;
  RETURN jsonb_build_object('ok', true, 'duplicate', false, 'returned', true, 'addon', to_jsonb(a));
END $$;

-- The date a payout period is matched against, when an order becomes payable
-- (again) without a new delivery.
CREATE OR REPLACE FUNCTION public.order_payable_from(o public.service_orders)
RETURNS timestamptz LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_catalog AS $$
  SELECT CASE WHEN o.delivered_at IS NOT NULL
               AND (o.earning_settled OR EXISTS (SELECT 1 FROM payout_items p WHERE p.order_id = o.id AND p.released_at IS NULL))
              THEN o.delivered_at ELSE now() END;
$$;

-- ── Delivery ─────────────────────────────────────────────────────────────────
-- The earning is price + paid add-ons, recomputed under the lock (so an add-on
-- paid at the same moment is either counted or refused, never lost), and never
-- rewritten once it has been paid out.
CREATE OR REPLACE FUNCTION public.order_deliver(
  p_order_id uuid, p_lawyer_id uuid, p_path text, p_name text, p_mime text, p_size integer
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_catalog AS $$
DECLARE o service_orders%ROWTYPE; v_deliverable uuid;
BEGIN
  SELECT * INTO o FROM service_orders WHERE id = p_order_id FOR UPDATE;
  IF o.assigned_lawyer_id IS DISTINCT FROM p_lawyer_id THEN
    RETURN jsonb_build_object('ok', false, 'code', 'NOT_PARTICIPANT');
  END IF;
  IF o.review_open THEN RETURN jsonb_build_object('ok', false, 'code', 'UNDER_REVIEW'); END IF;
  IF o.doc_status NOT IN ('in_progress', 'awaiting_client') THEN
    RETURN jsonb_build_object('ok', false, 'code', 'ORDER_NOT_ACTIVE');
  END IF;
  UPDATE service_orders
     SET doc_status = 'delivered', delivered_at = now(), updated_at = now(),
         earning_paise = CASE WHEN earning_settled THEN earning_paise ELSE order_earning_paise(id) END
   WHERE id = o.id RETURNING * INTO o;
  INSERT INTO order_deliverables (order_id, uploaded_by, storage_path, file_name, mime_type, size_bytes)
  VALUES (o.id, p_lawyer_id, p_path, p_name, p_mime, p_size) RETURNING id INTO v_deliverable;
  UPDATE order_revisions SET status = 'resolved', outcome = 'redelivered', resolved_at = now()
   WHERE order_id = o.id AND status <> 'resolved';
  INSERT INTO order_status_history (order_id, status, actor_id, note)
  VALUES (o.id, 'delivered', p_lawyer_id, 'Lawyer delivered the document');
  RETURN jsonb_build_object('ok', true, 'order', to_jsonb(o), 'deliverable_id', v_deliverable);
END $$;

-- ── Revisions and the admin review ───────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.order_revision_request(
  p_order_id uuid, p_client_id uuid, p_note text, p_max_revisions integer
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_catalog AS $$
DECLARE o service_orders%ROWTYPE; v_revision uuid;
BEGIN
  SELECT * INTO o FROM service_orders WHERE id = p_order_id FOR UPDATE;
  IF o.account_id IS DISTINCT FROM p_client_id THEN
    RETURN jsonb_build_object('ok', false, 'code', 'NOT_PARTICIPANT');
  END IF;
  IF o.review_open THEN RETURN jsonb_build_object('ok', false, 'code', 'UNDER_REVIEW'); END IF;
  IF o.doc_status <> 'delivered' THEN RETURN jsonb_build_object('ok', false, 'code', 'ORDER_NOT_ACTIVE'); END IF;
  IF o.revision_count >= p_max_revisions THEN
    RETURN jsonb_build_object('ok', false, 'code', 'NO_REVISIONS_LEFT');
  END IF;
  UPDATE service_orders SET doc_status = 'in_progress', revision_count = revision_count + 1, updated_at = now()
   WHERE id = o.id RETURNING * INTO o;
  UPDATE order_revisions SET status = 'resolved', outcome = 'superseded', resolved_at = now()
   WHERE order_id = o.id AND status <> 'resolved';
  INSERT INTO order_revisions (order_id, note) VALUES (o.id, p_note) RETURNING id INTO v_revision;
  INSERT INTO order_status_history (order_id, status, actor_id, note)
  VALUES (o.id, 'in_progress', p_client_id,
          'Client requested revision #' || o.revision_count || COALESCE(': ' || NULLIF(p_note, ''), ''));
  RETURN jsonb_build_object('ok', true, 'order', to_jsonb(o), 'revision_id', v_revision);
END $$;

-- "The document is correct" puts the order back to delivered, so the client can
-- approve it or send it to an admin. Like a redelivery it is dated now, or it
-- would fall in a payout period that may already be closed and never be paid —
-- unless a payout already lists it, when moving it could pay it twice.
CREATE OR REPLACE FUNCTION public.order_revision_reply(
  p_order_id uuid, p_lawyer_id uuid, p_reply text, p_document_correct boolean
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_catalog AS $$
DECLARE o service_orders%ROWTYPE; r order_revisions%ROWTYPE;
BEGIN
  SELECT * INTO o FROM service_orders WHERE id = p_order_id FOR UPDATE;
  IF o.assigned_lawyer_id IS DISTINCT FROM p_lawyer_id THEN
    RETURN jsonb_build_object('ok', false, 'code', 'NOT_PARTICIPANT');
  END IF;
  IF o.review_open THEN RETURN jsonb_build_object('ok', false, 'code', 'UNDER_REVIEW'); END IF;
  SELECT * INTO r FROM order_revisions WHERE order_id = o.id AND status <> 'resolved' FOR UPDATE;
  IF NOT FOUND OR o.doc_status NOT IN ('in_progress', 'awaiting_client') THEN
    RETURN jsonb_build_object('ok', false, 'code', 'NO_OPEN_REVISION');
  END IF;
  -- An admin has already ruled that the work must be done.
  IF r.ordered_by_admin AND p_document_correct THEN
    RETURN jsonb_build_object('ok', false, 'code', 'REVISION_ORDERED_BY_ADMIN');
  END IF;
  UPDATE order_revisions
     SET status = 'replied', reply = p_reply, document_correct = p_document_correct, replied_at = now()
   WHERE id = r.id RETURNING * INTO r;
  IF p_document_correct THEN
    UPDATE service_orders
       SET doc_status = 'delivered', updated_at = now(), delivered_at = order_payable_from(o),
           earning_paise = CASE WHEN earning_settled THEN earning_paise ELSE order_earning_paise(id) END
     WHERE id = o.id RETURNING * INTO o;
  END IF;
  INSERT INTO order_status_history (order_id, status, actor_id, note)
  VALUES (o.id, o.doc_status, p_lawyer_id,
          CASE WHEN p_document_correct THEN 'Lawyer says the document is correct' ELSE 'Lawyer replied to the revision request' END);
  RETURN jsonb_build_object('ok', true, 'order', to_jsonb(o), 'revision', to_jsonb(r));
END $$;

-- Holds the earning while an admin decides, like a reported problem does.
CREATE OR REPLACE FUNCTION public.order_review_open(p_order_id uuid, p_client_id uuid, p_note text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_catalog AS $$
DECLARE o service_orders%ROWTYPE; r order_revisions%ROWTYPE;
BEGIN
  SELECT * INTO o FROM service_orders WHERE id = p_order_id FOR UPDATE;
  IF o.account_id IS DISTINCT FROM p_client_id THEN
    RETURN jsonb_build_object('ok', false, 'code', 'NOT_PARTICIPANT');
  END IF;
  SELECT * INTO r FROM order_revisions WHERE order_id = o.id AND status <> 'resolved' FOR UPDATE;
  IF r.status = 'in_review' THEN
    RETURN jsonb_build_object('ok', true, 'duplicate', true, 'order', to_jsonb(o), 'revision', to_jsonb(r));
  END IF;
  IF r.status IS DISTINCT FROM 'replied' OR r.ordered_by_admin
     OR o.doc_status NOT IN ('delivered', 'in_progress', 'awaiting_client') THEN
    RETURN jsonb_build_object('ok', false, 'code', 'REVIEW_NOT_AVAILABLE');
  END IF;
  UPDATE order_revisions
     SET status = 'in_review', review_note = p_note, review_requested_at = now(), held_before_review = o.earning_hold
   WHERE id = r.id RETURNING * INTO r;
  UPDATE service_orders SET review_open = true, earning_hold = true, updated_at = now()
   WHERE id = o.id RETURNING * INTO o;
  INSERT INTO order_status_history (order_id, status, actor_id, note)
  VALUES (o.id, o.doc_status, p_client_id, 'Client asked an admin to review the document');
  RETURN jsonb_build_object('ok', true, 'duplicate', false, 'order', to_jsonb(o), 'revision', to_jsonb(r));
END $$;

-- The admin's ruling. 'refund' only closes the order here; the caller then runs
-- the ordinary refund (lib/refundFlow), and the auto-cancel sweep finishes it if
-- that fails, exactly as for any other cancelled order.
CREATE OR REPLACE FUNCTION public.order_review_decide(
  p_revision_id uuid, p_admin_id uuid, p_decision text, p_note text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_catalog AS $$
DECLARE o service_orders%ROWTYPE; r order_revisions%ROWTYPE; v_order uuid; v_hold boolean; v_revision uuid;
BEGIN
  IF p_decision IS NULL OR p_decision NOT IN ('approve', 'free_revision', 'refund') THEN
    RAISE EXCEPTION 'unknown review decision';
  END IF;
  SELECT order_id INTO v_order FROM order_revisions WHERE id = p_revision_id;
  IF v_order IS NULL THEN RETURN jsonb_build_object('ok', false, 'code', 'REVIEW_NOT_FOUND'); END IF;
  SELECT * INTO o FROM service_orders WHERE id = v_order FOR UPDATE;
  SELECT * INTO r FROM order_revisions WHERE id = p_revision_id FOR UPDATE;
  IF r.status <> 'in_review' OR NOT o.review_open THEN
    RETURN jsonb_build_object('ok', false, 'code', 'REVIEW_CLOSED');
  END IF;

  -- A payout that listed this order may have been paid while it was held, which
  -- leaves it unmarked. It has been paid: say so, or a later payout pays it again
  -- and a refund never takes it back.
  UPDATE service_orders SET earning_settled = true
   WHERE id = o.id AND NOT earning_settled
     AND EXISTS (SELECT 1 FROM payout_items i JOIN payouts p ON p.id = i.payout_id
                  WHERE i.order_id = o.id AND p.status = 'paid');
  SELECT * INTO o FROM service_orders WHERE id = o.id;

  -- Lift only the hold this review placed. One that was there before, an open
  -- dispute, or a refund made or under way each keep it.
  v_hold := COALESCE(r.held_before_review, false)
    OR order_refund_begun(o)
    OR EXISTS (SELECT 1 FROM disputes d WHERE d.service_order_id = o.id
                AND d.status IN ('open', 'investigating', 'escalated'));

  UPDATE order_revisions
     SET status = 'resolved', resolved_at = now(), decided_by = p_admin_id, decision_note = p_note,
         outcome = CASE p_decision WHEN 'approve' THEN 'approved' ELSE p_decision END
   WHERE id = r.id;

  IF p_decision = 'approve' THEN
    UPDATE service_orders
       SET doc_status = 'completed', completed_at = now(), updated_at = now(), earning_hold = v_hold,
           delivered_at = order_payable_from(o),
           earning_paise = CASE WHEN earning_settled THEN earning_paise ELSE order_earning_paise(id) END
     WHERE id = o.id RETURNING * INTO o;
  ELSIF p_decision = 'free_revision' THEN
    UPDATE service_orders
       SET doc_status = 'in_progress', review_open = false, updated_at = now(), earning_hold = v_hold
     WHERE id = o.id RETURNING * INTO o;
    INSERT INTO order_revisions (order_id, ordered_by_admin, note)
    VALUES (o.id, true, p_note) RETURNING id INTO v_revision;
  ELSE
    UPDATE service_orders SET doc_status = 'cancelled', cancelled_at = now(), updated_at = now()
     WHERE id = o.id RETURNING * INTO o;
  END IF;

  INSERT INTO order_status_history (order_id, status, actor_id, note)
  VALUES (o.id, o.doc_status, p_admin_id, CASE p_decision
    WHEN 'approve' THEN 'Admin review: the document was approved'
    WHEN 'free_revision' THEN 'Admin review: a free revision was ordered'
    ELSE 'Admin review: the order was cancelled for a refund' END);
  RETURN jsonb_build_object('ok', true, 'order', to_jsonb(o), 'new_revision_id', v_revision);
END $$;

-- ── Accepting, declining, and open offers ────────────────────────────────────
CREATE OR REPLACE FUNCTION public.order_accept(p_order_id uuid, p_lawyer_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_catalog AS $$
DECLARE o service_orders%ROWTYPE;
BEGIN
  SELECT * INTO o FROM service_orders WHERE id = p_order_id FOR UPDATE;
  IF o.assigned_lawyer_id IS DISTINCT FROM p_lawyer_id THEN
    RETURN jsonb_build_object('ok', false, 'code', 'NOT_PARTICIPANT');
  END IF;
  IF o.doc_status <> 'new' THEN RETURN jsonb_build_object('ok', false, 'code', 'ORDER_NOT_ACTIVE'); END IF;
  IF NOT order_is_paid(o) THEN RETURN jsonb_build_object('ok', false, 'code', 'ORDER_NOT_FOUND'); END IF;
  -- The exact complement of order_release's test, so an order is never both.
  IF o.accept_deadline <= now() THEN RETURN jsonb_build_object('ok', false, 'code', 'ACCEPT_WINDOW_PASSED'); END IF;
  UPDATE service_orders SET doc_status = 'accepted', accepted_at = now(), updated_at = now()
   WHERE id = o.id RETURNING * INTO o;
  INSERT INTO order_status_history (order_id, status, actor_id, note)
  VALUES (o.id, 'accepted', p_lawyer_id, 'Lawyer accepted the order');
  RETURN jsonb_build_object('ok', true, 'order', to_jsonb(o));
END $$;

-- The lawyer declining, or (p_lawyer_id null) the job finding the window over.
-- With the client's consent the order goes on offer, once; otherwise it is
-- cancelled and the caller refunds it, as for any other cancelled order.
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
    UPDATE service_orders SET doc_status = 'cancelled', cancelled_at = now(), updated_at = now()
     WHERE id = o.id RETURNING * INTO o;
    v_why := CASE WHEN p_lawyer_id IS NOT NULL THEN 'The lawyer declined the order'
                  WHEN o.assigned_lawyer_id IS NULL THEN 'Auto-cancelled: no other lawyer took the order'
                  ELSE 'Auto-cancelled: not accepted within the window' END;
  END IF;
  INSERT INTO order_status_history (order_id, status, actor_id, note) VALUES (o.id, o.doc_status, p_lawyer_id, v_why);
  RETURN jsonb_build_object('ok', true, 'duplicate', false, 'order', to_jsonb(o), 'paid', v_paid,
    'outcome', CASE WHEN o.doc_status = 'cancelled' THEN 'cancelled' ELSE 'offered' END);
END $$;

-- The price at which this lawyer may take this order now, or null if they may
-- not. The one rule behind listing an offer, announcing it and accepting it.
CREATE OR REPLACE FUNCTION public.order_offer_price(o public.service_orders, p_lawyer_id uuid)
RETURNS integer LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_catalog AS $$
  SELECT f.price_paise
    FROM lawyer_document_offerings f
    JOIN lawyer_profiles l ON l.account_id = f.lawyer_id
    JOIN accounts a ON a.id = f.lawyer_id
   WHERE f.lawyer_id = p_lawyer_id AND f.service_slug = o.service_slug AND f.enabled
     AND f.price_paise <= o.price_snapshot_paise
     AND l.verification_status::text = 'verified' AND COALESCE(a.status::text, 'active') = 'active'
     AND o.doc_status = 'new' AND o.assigned_lawyer_id IS NULL AND o.open_offer_expires_at > now()
     AND o.original_lawyer_id IS DISTINCT FROM p_lawyer_id AND o.account_id <> p_lawyer_id
     AND NOT order_refund_begun(o);
$$;

-- What a lawyer may know before accepting: service, amount, expiry. Nothing else.
CREATE OR REPLACE FUNCTION public.order_offers_for(p_lawyer_id uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_catalog AS $$
  SELECT COALESCE(jsonb_agg(jsonb_build_object('id', x.id, 'service_slug', x.service_slug,
           'amount_paise', x.price_snapshot_paise, 'expires_at', x.open_offer_expires_at)
           ORDER BY x.open_offer_expires_at), '[]'::jsonb)
    FROM (SELECT o.* FROM service_orders o
           WHERE o.doc_status = 'new' AND o.assigned_lawyer_id IS NULL AND o.open_offer_expires_at > now()
             AND order_offer_price(o, p_lawyer_id) IS NOT NULL
           ORDER BY o.open_offer_expires_at LIMIT 100) x;
$$;

-- Whom to tell about an offer.
CREATE OR REPLACE FUNCTION public.order_offer_lawyers(p_order_id uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_catalog AS $$
  SELECT COALESCE(jsonb_agg(f.lawyer_id), '[]'::jsonb)
    FROM service_orders o JOIN lawyer_document_offerings f ON f.service_slug = o.service_slug
   WHERE o.id = p_order_id AND order_offer_price(o, f.lawyer_id) IS NOT NULL;
$$;

-- First to take the row's lock wins; everyone after finds it assigned. The new
-- price, the credit of the difference and the assignment are one transaction, so
-- no refund can ever see the old price together with the credit.
CREATE OR REPLACE FUNCTION public.order_offer_accept(p_order_id uuid, p_lawyer_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_catalog AS $$
DECLARE o service_orders%ROWTYPE; v_price integer; v_credit integer;
BEGIN
  SELECT * INTO o FROM service_orders WHERE id = p_order_id FOR UPDATE;
  IF o.paid_price_paise IS NOT NULL AND o.assigned_lawyer_id = p_lawyer_id THEN
    RETURN jsonb_build_object('ok', true, 'duplicate', true, 'order', to_jsonb(o));
  END IF;
  v_price := order_offer_price(o, p_lawyer_id);
  IF v_price IS NULL THEN RETURN jsonb_build_object('ok', false, 'code', 'OFFER_CLOSED'); END IF;
  v_credit := o.price_snapshot_paise - v_price;
  UPDATE service_orders
     SET assigned_lawyer_id = p_lawyer_id, doc_status = 'accepted', accepted_at = now(), updated_at = now(),
         paid_price_paise = price_snapshot_paise, offer_credit_paise = v_credit,
         price_snapshot_paise = v_price, price = v_price::numeric / 100,
         lawyer_from_seq = COALESCE((SELECT MAX(m.seq) FROM order_room_messages m WHERE m.order_id = o.id), 0)
   WHERE id = o.id RETURNING * INTO o;
  IF v_credit > 0 THEN
    PERFORM credit_wallet(o.account_id, v_credit, 'order_offer_credit:' || o.id,
                          'Price difference · order ' || COALESCE(o.order_number, o.id::text));
  END IF;
  INSERT INTO order_status_history (order_id, status, actor_id, note)
  VALUES (o.id, 'accepted', p_lawyer_id, 'Another lawyer accepted the order');
  RETURN jsonb_build_object('ok', true, 'duplicate', false, 'order', to_jsonb(o));
END $$;

-- ── Recording refunds ────────────────────────────────────────────────────────
-- Moves the refunded total from what the caller saw to the new one, or refuses
-- if it has moved. An earning not yet paid out follows in the same step.
CREATE OR REPLACE FUNCTION public.order_refund_record(
  p_order_id uuid, p_expected integer, p_total integer, p_method text, p_bonus integer, p_full boolean
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_catalog AS $$
DECLARE o service_orders%ROWTYPE;
BEGIN
  SELECT * INTO o FROM service_orders WHERE id = p_order_id FOR UPDATE;
  IF o.id IS NULL OR COALESCE(o.refund_amount_paise, 0) <> p_expected THEN
    RETURN jsonb_build_object('ok', false, 'code', 'REFUND_MOVED');
  END IF;
  UPDATE service_orders
     SET refund_amount_paise = p_total, refund_method = p_method, refund_bonus_paise = p_bonus,
         refunded_at = CASE WHEN p_full THEN now() END, updated_at = now(), refund_pending = false, refund_hold = false,
         -- Not yet delivered when it began: from here the earning follows the
         -- refund by itself, so nothing is left for an admin to release. If it was
         -- delivered meanwhile, a release must date it into a period still unpaid.
         earning_hold = earning_hold AND NOT (refund_hold AND delivered_at IS NULL AND NOT review_open AND NOT EXISTS (
           SELECT 1 FROM disputes d WHERE d.service_order_id = o.id AND d.status IN ('open', 'investigating', 'escalated')))
   WHERE id = o.id;
  UPDATE service_orders SET earning_paise = order_earning_paise(id)
   WHERE id = o.id AND earning_paise IS NOT NULL AND NOT earning_settled;
  RETURN jsonb_build_object('ok', true);
END $$;

-- Marks one paid add-on refunded, once. For coins it also pays them; for a card
-- the gateway has already sent the money back. Caller holds the refund lock.
CREATE OR REPLACE FUNCTION public.order_addon_refund(
  p_addon_id uuid, p_order_id uuid, p_method text, p_actor_id uuid
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_catalog AS $$
DECLARE o service_orders%ROWTYPE; a order_addon_quotes%ROWTYPE;
BEGIN
  SELECT * INTO o FROM service_orders WHERE id = p_order_id FOR UPDATE;
  SELECT * INTO a FROM order_addon_quotes WHERE id = p_addon_id AND order_id = p_order_id FOR UPDATE;
  IF a.id IS NULL OR a.status <> 'paid' OR COALESCE(a.refund_method, p_method) <> p_method THEN
    RETURN jsonb_build_object('ok', false, 'code', 'ADDON_NOT_REFUNDABLE');
  END IF;
  IF a.refunded_at IS NOT NULL THEN
    RETURN jsonb_build_object('ok', true, 'duplicate', true, 'addon', to_jsonb(a));
  END IF;
  IF p_method = 'coins' THEN
    PERFORM credit_wallet(o.account_id, a.amount_paise, 'order_addon_refund:' || a.id,
                          'Add-on refund · order ' || COALESCE(o.order_number, o.id::text));
  END IF;
  UPDATE order_addon_quotes SET refunded_at = now(), refund_method = p_method WHERE id = a.id RETURNING * INTO a;
  IF o.earning_settled THEN
    INSERT INTO order_earning_adjustments (order_id, lawyer_id, amount_paise, reason, created_by)
    VALUES (o.id, o.assigned_lawyer_id, -a.amount_paise, 'Add-on refunded after settlement [addon:' || a.id || ']', p_actor_id);
  ELSE
    UPDATE service_orders SET earning_paise = order_earning_paise(id), updated_at = now()
     WHERE id = o.id AND earning_paise IS NOT NULL;
  END IF;
  RETURN jsonb_build_object('ok', true, 'duplicate', false, 'addon', to_jsonb(a));
END $$;

-- The lawyer keeps the earning after all. An order no payout lists is payable
-- from now: the period it was delivered in may be closed.
CREATE OR REPLACE FUNCTION public.order_release_earning(p_order_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_catalog AS $$
DECLARE o service_orders%ROWTYPE;
BEGIN
  SELECT * INTO o FROM service_orders WHERE id = p_order_id FOR UPDATE;
  IF o.id IS NULL THEN RETURN jsonb_build_object('ok', false, 'code', 'ORDER_NOT_FOUND'); END IF;
  IF o.review_open THEN RETURN jsonb_build_object('ok', false, 'code', 'UNDER_REVIEW'); END IF;
  IF o.refund_locked_at > now() - interval '10 minutes' THEN
    RETURN jsonb_build_object('ok', false, 'code', 'REFUND_RUNNING');
  END IF;
  -- Started, but no amount recorded: money may have gone back that the earning
  -- does not show. Repeating the refund finds out and records it.
  IF o.refund_pending THEN
    RETURN jsonb_build_object('ok', false, 'code', 'REFUND_UNFINISHED');
  END IF;
  UPDATE service_orders
     SET earning_hold = false, refund_hold = false, updated_at = now(),
         delivered_at = CASE WHEN delivered_at IS NOT NULL THEN order_payable_from(o) END
   WHERE id = o.id AND earning_hold;
  RETURN jsonb_build_object('ok', true);
END $$;

-- ── Payouts ──────────────────────────────────────────────────────────────────
-- The orders a period's payouts may include: delivered in it, not held, not paid,
-- and not already in some other payout.
CREATE OR REPLACE FUNCTION public.payout_orders(p_start date, p_end date)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_catalog AS $$
  SELECT COALESCE(jsonb_agg(jsonb_build_object('order_id', o.id, 'lawyer_id', o.assigned_lawyer_id,
           'amount_paise', o.earning_paise, 'fee_rate', o.platform_fee_rate_snapshot)), '[]'::jsonb)
    FROM service_orders o
   WHERE o.doc_status IN ('delivered', 'completed') AND o.assigned_lawyer_id IS NOT NULL
     AND NOT o.earning_hold AND NOT o.earning_settled AND o.earning_paise > 0
     AND o.delivered_at >= p_start::timestamp AT TIME ZONE 'UTC'
     AND o.delivered_at < (p_end + 1)::timestamp AT TIME ZONE 'UTC'
     AND NOT EXISTS (SELECT 1 FROM payout_items i JOIN payouts p ON p.id = i.payout_id
                      WHERE i.order_id = o.id AND i.released_at IS NULL
                        AND (p.lawyer_id, p.period_start, p.period_end) IS DISTINCT FROM (o.assigned_lawyer_id, p_start, p_end));
$$;

-- Writes one lawyer's payout and exactly the orders its figures were worked out
-- from. If any of them changed since, nothing is written and the caller starts over.
CREATE OR REPLACE FUNCTION public.payout_save(p_row jsonb, p_items jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_catalog AS $$
DECLARE r payouts%ROWTYPE; p payouts%ROWTYPE; v_ids uuid[]; v_open jsonb;
BEGIN
  r := jsonb_populate_record(NULL::payouts, p_row);
  SELECT * INTO p FROM payouts
   WHERE lawyer_id = r.lawyer_id AND period_start = r.period_start AND period_end = r.period_end FOR UPDATE;
  IF p.status IN ('processing', 'paid') OR EXISTS (
       SELECT 1 FROM payout_items i JOIN service_orders o ON o.id = i.order_id
        WHERE i.payout_id = p.id AND i.released_at IS NULL AND o.earning_settled) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'PAYOUT_SETTLED', 'status', p.status);
  END IF;

  SELECT COALESCE(array_agg((i->>'order_id')::uuid), '{}') INTO v_ids FROM jsonb_array_elements(p_items) i;
  PERFORM 1 FROM service_orders WHERE id = ANY(v_ids) ORDER BY id FOR UPDATE;
  v_open := payout_orders(r.period_start, r.period_end);
  IF EXISTS (
       SELECT 1 FROM jsonb_array_elements(p_items) i
        WHERE NOT EXISTS (SELECT 1 FROM jsonb_array_elements(v_open) e
                           WHERE e->>'order_id' = i->>'order_id' AND e->>'amount_paise' = i->>'amount_paise'
                             AND e->>'lawyer_id' = r.lawyer_id::text)) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'ORDERS_CHANGED');
  END IF;

  INSERT INTO payouts AS t (lawyer_id, period_start, period_end, gross_amount, platform_fee, tds_amount, net_amount,
                            transaction_count, status, hold_reason, updated_at)
  VALUES (r.lawyer_id, r.period_start, r.period_end, r.gross_amount, r.platform_fee, r.tds_amount, r.net_amount,
          r.transaction_count, r.status, r.hold_reason, now())
  ON CONFLICT (lawyer_id, period_start, period_end) DO UPDATE
    SET gross_amount = EXCLUDED.gross_amount, platform_fee = EXCLUDED.platform_fee, tds_amount = EXCLUDED.tds_amount,
        net_amount = EXCLUDED.net_amount, transaction_count = EXCLUDED.transaction_count,
        status = EXCLUDED.status, hold_reason = EXCLUDED.hold_reason, updated_at = now()
    WHERE t.status NOT IN ('processing', 'paid')
  RETURNING * INTO p;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'code', 'PAYOUT_SETTLED'); END IF;

  DELETE FROM payout_items WHERE payout_id = p.id AND NOT (order_id = ANY(v_ids));
  INSERT INTO payout_items (payout_id, order_id, amount_paise)
  SELECT p.id, (i->>'order_id')::uuid, (i->>'amount_paise')::integer FROM jsonb_array_elements(p_items) i
  ON CONFLICT (payout_id, order_id) DO UPDATE SET amount_paise = EXCLUDED.amount_paise, released_at = NULL;
  RETURN jsonb_build_object('ok', true, 'payout', jsonb_build_object(
    'id', p.id, 'lawyer_id', p.lawyer_id, 'net_amount', p.net_amount, 'status', p.status));
END $$;

-- Moving a payout on. Sending or paying it is refused while any order in it is
-- held, or no longer worth what the payout says. From 'processing' the money is on
-- its way, so its orders count as paid from then: a later problem or refund is a
-- correction against the lawyer, not a reason to work the payout out again and
-- send part of it twice. Going back from there says the transfer failed.
DROP FUNCTION IF EXISTS public.payout_set_status(uuid, text, text);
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
                   WHERE o.assigned_lawyer_id = p.lawyer_id AND o.delivered_at <= p.updated_at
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

-- ── Server only ──────────────────────────────────────────────────────────────
ALTER TABLE public.order_room_files ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.order_room_reads ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.order_revisions  ENABLE ROW LEVEL SECURITY;

DO $$
DECLARE f text;
BEGIN
  REVOKE ALL ON public.order_room_files, public.order_room_reads, public.order_revisions FROM PUBLIC, anon, authenticated;
  GRANT ALL ON public.order_room_files, public.order_room_reads, public.order_revisions TO service_role;
  FOREACH f IN ARRAY ARRAY[
    'public.order_earning_paise(uuid)',
    'public.order_room_close()',
    'public.order_room_send(uuid, uuid, text, text, text[], uuid, uuid, integer)',
    'public.order_room_mark_read(uuid, uuid, bigint)',
    'public.order_calls_reap(uuid, integer)',
    'public.order_call_join(uuid, uuid, integer, integer, integer, uuid)',
    'public.order_call_state(uuid, integer, integer)',
    'public.order_call_finish(uuid, timestamptz)',
    'public.order_addon_refusal(public.service_orders)',
    'public.order_payable_from(public.service_orders)',
    'public.order_addon_quote(uuid, uuid, integer, text, uuid, integer)',
    'public.order_addon_close(uuid, uuid, uuid)',
    'public.order_addon_checkout(uuid, uuid, uuid, integer, text)',
    'public.order_addon_pay_coins(uuid, uuid, uuid, integer)',
    'public.order_addon_settle_card(uuid, uuid, uuid, text, integer)',
    'public.order_deliver(uuid, uuid, text, text, text, integer)',
    'public.order_revision_request(uuid, uuid, text, integer)',
    'public.order_revision_reply(uuid, uuid, text, boolean)',
    'public.order_review_open(uuid, uuid, text)',
    'public.order_review_decide(uuid, uuid, text, text)',
    'public.order_is_paid(public.service_orders)',
    'public.order_refund_begun(public.service_orders)',
    'public.order_accept(uuid, uuid)',
    'public.order_release(uuid, uuid, text, integer)',
    'public.order_offer_price(public.service_orders, uuid)',
    'public.order_offers_for(uuid)',
    'public.order_offer_lawyers(uuid)',
    'public.order_offer_accept(uuid, uuid)',
    'public.order_refund_record(uuid, integer, integer, text, integer, boolean)',
    'public.order_addon_refund(uuid, uuid, text, uuid)',
    'public.order_release_earning(uuid)',
    'public.payout_orders(date, date)',
    'public.payout_save(jsonb, jsonb)',
    'public.payout_set_status(uuid, text, text, text)'
  ] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', f);
  END LOOP;
EXCEPTION WHEN undefined_object THEN
  RAISE NOTICE 'anon/authenticated/service_role not present — grants left at defaults';
END $$;

-- PostgREST caches the schema; without this the new functions 404 until it reloads.
NOTIFY pgrst, 'reload schema';

-- ROLLBACK:
-- Deploy the previous code first; the new code calls these functions. Then:
-- DROP TRIGGER IF EXISTS trg_order_room_close ON public.service_orders;
-- DROP FUNCTION IF EXISTS public.order_room_close(), public.order_earning_paise(uuid),
--   public.order_room_send(uuid, uuid, text, text, text[], uuid, uuid, integer),
--   public.order_room_mark_read(uuid, uuid, bigint), public.order_calls_reap(uuid, integer),
--   public.order_call_join(uuid, uuid, integer, integer, integer, uuid), public.order_call_state(uuid, integer, integer),
--   public.order_call_finish(uuid, timestamptz), public.order_addon_quote(uuid, uuid, integer, text, uuid, integer),
--   public.order_addon_close(uuid, uuid, uuid), public.order_addon_checkout(uuid, uuid, uuid, integer, text),
--   public.order_addon_pay_coins(uuid, uuid, uuid, integer),
--   public.order_addon_settle_card(uuid, uuid, uuid, text, integer),
--   public.order_addon_refusal(public.service_orders),
--   public.order_payable_from(public.service_orders),
--   public.order_deliver(uuid, uuid, text, text, text, integer),
--   public.order_revision_request(uuid, uuid, text, integer), public.order_revision_reply(uuid, uuid, text, boolean),
--   public.order_review_open(uuid, uuid, text), public.order_review_decide(uuid, uuid, text, text),
--   public.order_accept(uuid, uuid), public.order_release(uuid, uuid, text, integer),
--   public.order_offers_for(uuid), public.order_offer_lawyers(uuid), public.order_offer_accept(uuid, uuid),
--   public.order_offer_price(public.service_orders, uuid),
--   public.order_refund_record(uuid, integer, integer, text, integer, boolean),
--   public.order_addon_refund(uuid, uuid, text, uuid), public.order_release_earning(uuid),
--   public.payout_orders(date, date), public.payout_save(jsonb, jsonb), public.payout_set_status(uuid, text, text, text),
--   public.order_is_paid(public.service_orders), public.order_refund_begun(public.service_orders);
-- DROP INDEX IF EXISTS public.payout_items_one_payout_uidx;
-- DROP INDEX IF EXISTS public.notifications_account_dedupe_uidx;
-- ALTER TABLE public.notifications DROP COLUMN IF EXISTS dedupe_key;
-- ALTER TABLE public.service_orders DROP COLUMN IF EXISTS review_open;
-- DELETE FROM public.app_settings WHERE key IN ('addon_min_paise', 'chat_max_per_minute', 'open_offer_hours');
-- Keep the rest. The new tables and columns hold clients' records: order_revisions,
-- order_room_files, order_room_reads, and order_filing_details.data_enc (the only
-- copy of filing details saved since), payout_items.released_at, and the offer and
-- refund columns (paid_price_paise and offer_credit_paise explain a wallet credit).
-- The two widened CHECKs accept every old value.
