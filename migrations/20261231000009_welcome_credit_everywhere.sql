-- Migration: 20261231000009_welcome_credit_everywhere
-- Description: [P3b]
--   The ₹100 welcome credit could be spent on consultations only. It now pays for
--   document orders and add-ons too, before the wallet, as it does for calls.
--
--   It stays credit. What an order used comes back as welcome credit when the order
--   is refunded, not as purchased coins: ordering and cancelling must not turn one
--   into the other. The client's own money goes back first.
--
--   In the wallet's ledger the credit is moved in and then spent, in one step. The
--   line under the order's own key is then still the whole of what was paid, which
--   is what refunds and "was this ever paid" read.
-- Run just BEFORE deploying the code that uses it, after 20261231000007. Until that
-- deploy, a cancelled order gives any welcome credit it used back as coins, so do not
-- leave the two far apart. Safe to re-run (idempotent). Needs 20261229000001.

CREATE TABLE IF NOT EXISTS public.welcome_credit_spends (
  charge_key            text        PRIMARY KEY, -- wallet_transactions.gateway_ref of the charge
  account_id            uuid        NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  credit_paise          integer     NOT NULL CHECK (credit_paise > 0),
  wallet_paise          integer     NOT NULL CHECK (wallet_paise >= 0),
  -- The part of it that never comes back: the platform fee.
  kept_paise            integer     NOT NULL DEFAULT 0 CHECK (kept_paise >= 0),
  credit_returned_paise integer     NOT NULL DEFAULT 0 CHECK (credit_returned_paise BETWEEN 0 AND credit_paise),
  wallet_returned_paise integer     NOT NULL DEFAULT 0 CHECK (wallet_returned_paise BETWEEN 0 AND wallet_paise),
  created_at            timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_welcome_credit_spends_account ON public.welcome_credit_spends (account_id);
ALTER TABLE public.welcome_credit_spends ENABLE ROW LEVEL SECURITY; -- no policy: the API only

COMMENT ON COLUMN public.accounts.free_credit_paise IS
  'Welcome credit in paise, spendable on anything in the app before the wallet. Not money: never withdrawable, and a refund returns it as credit. Granted to clients on first signup only — see handle_new_auth_user.';

-- ── Paying for an order or an add-on ─────────────────────────────────────────
-- Same signature, idempotency and errors as 20261225000001.
CREATE OR REPLACE FUNCTION public.debit_wallet_for_order(
  p_order_id uuid, p_account_id uuid, p_amount_paise integer, p_idem_key text
) RETURNS numeric LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_catalog AS $$
DECLARE
  w          wallets%ROWTYPE;
  v_free     integer;
  v_balance  bigint;
  v_credit   integer;
  v_after    numeric;
BEGIN
  IF p_amount_paise IS NULL OR p_amount_paise <= 0 THEN
    RAISE EXCEPTION 'amount must be positive';
  END IF;
  IF p_idem_key IS NULL OR length(p_idem_key) = 0 THEN
    RAISE EXCEPTION 'idempotency key required';
  END IF;

  -- Account then wallet, as everywhere, so charges and reservations queue.
  SELECT COALESCE(free_credit_paise, 0) INTO v_free FROM accounts WHERE id = p_account_id FOR UPDATE;
  SELECT * INTO w FROM wallets WHERE account_id = p_account_id FOR UPDATE;
  v_free := COALESCE(v_free, 0);
  v_balance := ROUND(COALESCE(w.balance, 0) * 100)::bigint;

  -- Idempotent: this key has already been charged — return the balance, no-op.
  IF EXISTS (SELECT 1 FROM wallet_transactions WHERE gateway_ref = p_idem_key) THEN
    RETURN w.balance;
  END IF;

  IF v_free + v_balance < p_amount_paise THEN
    RAISE EXCEPTION 'INSUFFICIENT_FUNDS';
  END IF;
  IF v_free + v_balance - consultation_reserved_paise(p_account_id) < p_amount_paise THEN
    RAISE EXCEPTION 'INSUFFICIENT_FUNDS: reserved for a consultation';
  END IF;

  v_credit := LEAST(v_free, p_amount_paise);
  IF v_credit > 0 THEN
    IF w.id IS NULL THEN -- never topped up; the credit covers it all
      INSERT INTO wallets (account_id, balance) VALUES (p_account_id, 0) RETURNING * INTO w;
    END IF;
    UPDATE accounts SET free_credit_paise = free_credit_paise - v_credit WHERE id = p_account_id;
    UPDATE wallets SET balance = balance + v_credit::numeric / 100 WHERE id = w.id RETURNING balance INTO v_after;
    INSERT INTO wallet_transactions (wallet_id, type, amount, balance_after, reference_type, reference_id, gateway_ref, note, created_at)
    VALUES (w.id, 'credit', v_credit::numeric / 100, v_after, 'welcome_credit', p_order_id,
            'welcome_credit:' || p_idem_key, 'Welcome credit used', clock_timestamp());
    INSERT INTO welcome_credit_spends (charge_key, account_id, credit_paise, wallet_paise, kept_paise)
    VALUES (p_idem_key, p_account_id, v_credit, p_amount_paise - v_credit,
            COALESCE((SELECT o.platform_fee_paise FROM service_orders o
                       WHERE o.id = p_order_id AND p_idem_key = 'order_charge:' || o.id), 0));
  END IF;

  UPDATE wallets SET balance = balance - p_amount_paise::numeric / 100, updated_at = now()
   WHERE id = w.id RETURNING balance INTO v_after;
  -- reference_id is the order (a uuid); gateway_ref is the idempotency key
  -- (text), the UNIQUE index on which is the real double-charge guard.
  INSERT INTO wallet_transactions
    (wallet_id, type, amount, balance_after, reference_type, reference_id, gateway_ref, note, created_at)
  VALUES
    (w.id, 'debit', p_amount_paise::numeric / 100, v_after, 'document_order', p_order_id, p_idem_key, 'Document order payment', clock_timestamp());
  RETURN v_after;
END $$;

-- ── Giving it back ───────────────────────────────────────────────────────────
-- credit_wallet for something that was charged under p_charge_key: the client's
-- own money first, less what is kept, and then the welcome credit as credit. Any
-- refund bonus in the amount is a gift of coins, whatever the order was paid with.
-- A repeated p_reference raises unique_violation, as credit_wallet does.
CREATE OR REPLACE FUNCTION public.refund_order_coins(
  p_account_id uuid, p_amount_paise integer, p_reference text, p_note text, p_charge_key text, p_bonus_paise integer DEFAULT 0
) RETURNS numeric LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_catalog AS $$
DECLARE s welcome_credit_spends%ROWTYPE; v_after numeric; v_wallet integer; v_credit integer;
  v_paid integer := p_amount_paise - COALESCE(p_bonus_paise, 0);
BEGIN
  PERFORM 1 FROM accounts WHERE id = p_account_id FOR UPDATE;
  v_after := credit_wallet(p_account_id, p_amount_paise, p_reference, p_note);
  SELECT * INTO s FROM welcome_credit_spends WHERE charge_key = p_charge_key AND account_id = p_account_id FOR UPDATE;
  IF NOT FOUND THEN RETURN v_after; END IF;

  v_wallet := LEAST(v_paid, GREATEST(s.wallet_paise - s.kept_paise - s.wallet_returned_paise, 0));
  v_credit := LEAST(v_paid - v_wallet, s.credit_paise - s.credit_returned_paise);
  UPDATE welcome_credit_spends
     SET wallet_returned_paise = wallet_returned_paise + v_wallet, credit_returned_paise = credit_returned_paise + v_credit
   WHERE charge_key = s.charge_key;
  IF v_credit > 0 THEN
    UPDATE wallets SET balance = balance - v_credit::numeric / 100 WHERE account_id = p_account_id RETURNING balance INTO v_after;
    INSERT INTO wallet_transactions (wallet_id, type, amount, balance_after, reference_type, gateway_ref, note, created_at)
    SELECT id, 'debit', v_credit::numeric / 100, v_after, 'welcome_credit', 'welcome_credit_return:' || p_reference,
           'Returned to your welcome credit', clock_timestamp() FROM wallets WHERE account_id = p_account_id;
    UPDATE accounts SET free_credit_paise = COALESCE(free_credit_paise, 0) + v_credit WHERE id = p_account_id;
  END IF;
  RETURN v_after;
END $$;

-- As in 20261229000001, giving coins back through refund_order_coins.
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
    PERFORM refund_order_coins(o.account_id, v_credit, 'order_offer_credit:' || o.id,
              'Price difference · order ' || COALESCE(o.order_number, o.id::text), 'order_charge:' || o.id);
  END IF;
  INSERT INTO order_status_history (order_id, status, actor_id, note)
  VALUES (o.id, 'accepted', p_lawyer_id, 'Another lawyer accepted the order');
  RETURN jsonb_build_object('ok', true, 'duplicate', false, 'order', to_jsonb(o));
END $$;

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
    PERFORM refund_order_coins(o.account_id, a.amount_paise, 'order_addon_refund:' || a.id,
              'Add-on refund · order ' || COALESCE(o.order_number, o.id::text), 'order_addon:' || a.id);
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

DO $$
DECLARE f text;
BEGIN
  REVOKE ALL ON public.welcome_credit_spends FROM PUBLIC, anon, authenticated;
  GRANT ALL ON public.welcome_credit_spends TO service_role;
  FOREACH f IN ARRAY ARRAY[
    'public.debit_wallet_for_order(uuid, uuid, integer, text)',
    'public.refund_order_coins(uuid, integer, text, text, text, integer)',
    'public.order_offer_accept(uuid, uuid)',
    'public.order_addon_refund(uuid, uuid, text, uuid)'
  ] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', f);
  END LOOP;
EXCEPTION WHEN undefined_object THEN
  RAISE NOTICE 'anon/authenticated/service_role not present — grants left at defaults';
END $$;

NOTIFY pgrst, 'reload schema';

-- ROLLBACK:
-- Deploy the previous code first. Then re-run debit_wallet_for_order from
-- 20261225000001, and order_offer_accept and order_addon_refund from 20261229000001.
-- Keep welcome_credit_spends and refund_order_coins until every order paid with
-- welcome credit is finished: without them its refund becomes purchased coins.
