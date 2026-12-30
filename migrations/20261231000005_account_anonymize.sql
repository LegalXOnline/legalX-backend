-- Migration: 20261231000005_account_anonymize
-- Description: [BUG-027]
--   Deleting an account deleted, through cascading foreign keys, every order,
--   payment, message and consultation it had touched: the other side's records
--   and our own accounts went with it.
--
--   A deletion now removes the person and keeps the books. The accounts row stays,
--   emptied of everything personal, so that what points at it still adds up; and
--   it is refused while any order, payment or earning is unfinished.
-- Run BEFORE deploying the code that uses it. With the previous code, deleting an
-- account that has records fails and removes nothing but its login; do not delete
-- accounts in between. Safe to re-run (idempotent).
-- Do NOT re-run 20240908000001 after this: it would bring the cascades back.

-- ── 1. Columns ───────────────────────────────────────────────────────────────
ALTER TABLE public.accounts        ADD COLUMN IF NOT EXISTS deleted_at timestamptz;
ALTER TABLE public.lawyer_profiles ADD COLUMN IF NOT EXISTS deleted_at timestamptz;

-- ── 2. Foreign keys ──────────────────────────────────────────────────────────
-- Read off the live schema, because production predates some of these files.
DO $$
DECLARE fk record; v_rule text;
BEGIN
  -- An account outlives its login. Constraint names differ, so found by target.
  FOR fk IN SELECT conname FROM pg_constraint
             WHERE contype = 'f' AND conrelid = 'public.accounts'::regclass AND confrelid = 'auth.users'::regclass LOOP
    EXECUTE format('ALTER TABLE public.accounts DROP CONSTRAINT %I', fk.conname);
  END LOOP;

  -- The author's name comes off these; the row stays.
  FOR fk IN
    SELECT c.table_name AS tbl, c.column_name AS col FROM information_schema.columns c
     WHERE c.table_schema = 'public' AND (c.table_name, c.column_name) IN
       (('service_orders','account_id'), ('transactions','account_id'), ('reviews','account_id'), ('messages','sender_id'))
  LOOP
    EXECUTE format('ALTER TABLE public.%I ALTER COLUMN %I DROP NOT NULL', fk.tbl, fk.col);
    EXECUTE format('ALTER TABLE public.%I ADD COLUMN IF NOT EXISTS anonymized_at timestamptz', fk.tbl);
  END LOOP;

  FOR fk IN
    SELECT c.conname, c.confdeltype, cl.relname AS tbl, a.attname AS col, c.confrelid::regclass AS parent, pa.attname AS parent_col
      FROM pg_constraint c
      JOIN pg_class cl ON cl.oid = c.conrelid AND cl.relnamespace = 'public'::regnamespace
      JOIN pg_attribute a  ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
      JOIN pg_attribute pa ON pa.attrelid = c.confrelid AND pa.attnum = c.confkey[1]
     WHERE c.contype = 'f' AND array_length(c.conkey, 1) = 1
       AND c.confrelid IN ('public.accounts'::regclass, 'public.lawyer_profiles'::regclass)
  LOOP
    v_rule := CASE
      WHEN (fk.tbl, fk.col) IN (('service_orders','account_id'), ('transactions','account_id'), ('reviews','account_id'), ('messages','sender_id'))
        THEN 'SET NULL'
      -- Anything else that would have been deleted along with an account now stops it.
      WHEN fk.confdeltype = 'c' THEN 'RESTRICT' END;
    CONTINUE WHEN v_rule IS NULL OR (v_rule = 'SET NULL' AND fk.confdeltype = 'n');
    EXECUTE format('ALTER TABLE public.%I DROP CONSTRAINT %I', fk.tbl, fk.conname);
    EXECUTE format('ALTER TABLE public.%I ADD CONSTRAINT %I FOREIGN KEY (%I) REFERENCES %s(%I) ON DELETE %s',
                   fk.tbl, fk.conname, fk.col, fk.parent, fk.parent_col, v_rule);
  END LOOP;
END $$;

-- ── 3. Why an account cannot be deleted yet ──────────────────────────────────
CREATE OR REPLACE FUNCTION public.account_deletion_blocker(p_account_id uuid)
RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_catalog AS $$
  SELECT CASE
    WHEN EXISTS (SELECT 1 FROM service_orders o WHERE p_account_id IN (o.account_id, o.assigned_lawyer_id)
                    AND (o.doc_status IN ('new','accepted','in_progress','awaiting_client','delivered') OR o.review_open)) THEN 'OPEN_ORDERS'
    WHEN EXISTS (SELECT 1 FROM consultations c WHERE p_account_id IN (c.client_id, c.lawyer_id)
                    AND c.status IN ('pending','in_progress')) THEN 'LIVE_CONSULTATION'
    WHEN EXISTS (SELECT 1 FROM service_orders o WHERE o.account_id = p_account_id AND o.full_refund_due) THEN 'REFUND_DUE'
    -- A payment page may still be open; paid now, it would have nobody to belong to.
    WHEN EXISTS (SELECT 1 FROM order_checkouts k WHERE k.account_id = p_account_id AND k.created_at > now() - interval '1 hour'
                    AND NOT EXISTS (SELECT 1 FROM service_orders o WHERE o.id = k.id))
      OR EXISTS (SELECT 1 FROM wallet_topups t WHERE t.account_id = p_account_id AND t.status = 'pending'
                    AND t.created_at > now() - interval '1 hour') THEN 'PAYMENT_IN_PROGRESS'
    WHEN EXISTS (SELECT 1 FROM wallets w WHERE w.account_id = p_account_id AND w.balance <> 0) THEN 'WALLET_NOT_EMPTY'
    WHEN EXISTS (SELECT 1 FROM payouts p WHERE p.lawyer_id = p_account_id AND p.status NOT IN ('paid','cancelled'))
      OR EXISTS (SELECT 1 FROM consultations c WHERE c.lawyer_id = p_account_id AND c.status = 'completed' AND c.lawyer_earnings > 0
                    AND NOT EXISTS (SELECT 1 FROM payout_consultations i JOIN payouts p ON p.id = i.payout_id
                                     WHERE i.consultation_id = c.id AND p.status = 'paid'))
      OR EXISTS (SELECT 1 FROM service_orders o WHERE o.assigned_lawyer_id = p_account_id AND o.doc_status = 'completed'
                    AND o.earning_paise > 0 AND NOT o.earning_settled) THEN 'EARNINGS_DUE'
  END;
$$;

-- ── 4. The deletion ──────────────────────────────────────────────────────────
-- Everything or nothing: checked, recorded and emptied in one transaction. The
-- login is removed afterwards by the API, which can be repeated if that fails.
CREATE OR REPLACE FUNCTION public.account_anonymize(
  p_account_id uuid, p_email text, p_reason text, p_deleted_by uuid, p_deleted_by_email text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_catalog AS $$
DECLARE
  a accounts%ROWTYPE; v_found boolean; v_code text; t record; n bigint; v_set text;
  v_removed jsonb := '{}'; v_impact jsonb;
BEGIN
  SELECT * INTO a FROM accounts WHERE id = p_account_id FOR UPDATE;
  v_found := FOUND;
  IF a.deleted_at IS NOT NULL THEN RETURN jsonb_build_object('ok', true, 'removed', v_removed); END IF;
  -- Coins cannot arrive or be spent between the check and the end of this.
  PERFORM 1 FROM wallets WHERE account_id = p_account_id FOR UPDATE;

  v_code := account_deletion_blocker(p_account_id);
  IF v_code IS NOT NULL THEN RETURN jsonb_build_object('ok', false, 'code', v_code); END IF;

  v_impact := COALESCE(admin_account_impact(p_account_id)->'tables', '{}');
  INSERT INTO deleted_accounts AS d (id, email, phone, first_name, last_name, role, status, account_created_at,
                                     snapshot, impact, reason, deleted_by, deleted_by_email, deleted_at)
  VALUES (p_account_id, p_email, a.phone, a.first_name, a.last_name, a.role::text, a.status::text, a.created_at,
          CASE WHEN v_found THEN jsonb_build_object('id', a.id, 'email', a.email, 'phone', a.phone, 'first_name', a.first_name,
            'last_name', a.last_name, 'role', a.role, 'status', a.status, 'created_at', a.created_at) ELSE '{}' END,
          v_impact, p_reason, p_deleted_by, p_deleted_by_email, now())
  ON CONFLICT (id) DO UPDATE SET reason = EXCLUDED.reason, deleted_by = EXCLUDED.deleted_by, impact = EXCLUDED.impact,
    deleted_by_email = EXCLUDED.deleted_by_email, deleted_at = EXCLUDED.deleted_at;

  -- What only ever served this person. Tables an older database lacks are skipped.
  FOR t IN
    SELECT c.table_name AS tbl, c.column_name AS col FROM information_schema.columns c
      JOIN information_schema.tables b ON b.table_schema = c.table_schema AND b.table_name = c.table_name AND b.table_type = 'BASE TABLE'
     WHERE c.table_schema = 'public' AND (c.table_name, c.column_name) IN (
       ('device_push_tokens','account_id'), ('push_subscriptions','account_id'), ('notifications','account_id'),
       ('saved_articles','account_id'), ('saved_lawyers','client_id'), ('saved_lawyers','lawyer_id'), ('support_tickets','account_id'),
       ('consultation_notifications','client_id'), ('consultation_notifications','lawyer_id'), ('oauth_identities','account_id'),
       ('lawyer_document_offerings','lawyer_id'), ('lawyer_bank_details','lawyer_id'), ('lawyer_bank_details','account_id'),
       ('lawyer_documents','account_id'), ('lawyer_practice_areas','account_id'))
  LOOP
    EXECUTE format('DELETE FROM public.%I WHERE %I = $1', t.tbl, t.col) USING p_account_id;
    GET DIAGNOSTICS n = ROW_COUNT;
    IF n > 0 THEN v_removed := v_removed || jsonb_build_object(t.tbl || '.' || t.col, n); END IF;
  END LOOP;
  DELETE FROM pending_signups WHERE lower(email::text) = lower(p_email);

  -- What is also somebody else's record: theirs stays, without the name.
  FOR t IN
    SELECT c.table_name AS tbl, c.column_name AS col FROM information_schema.columns c
     WHERE c.table_schema = 'public' AND (c.table_name, c.column_name) IN
       (('service_orders','account_id'), ('transactions','account_id'), ('reviews','account_id'), ('messages','sender_id'))
  LOOP
    EXECUTE format('UPDATE public.%I SET %I = NULL, anonymized_at = now() WHERE %I = $1', t.tbl, t.col, t.col) USING p_account_id;
  END LOOP;
  UPDATE leads SET account_id = NULL WHERE account_id = p_account_id;
  -- The row stays: a payment made very late must still become an order an admin can refund.
  UPDATE order_checkouts SET customer_notes = NULL WHERE account_id = p_account_id;

  -- The person. Whichever of these columns this database has.
  FOR t IN
    SELECT x.tbl, x.key, string_agg(format('%I = %s', c.column_name,
             CASE WHEN c.is_nullable = 'YES' THEN 'NULL' WHEN c.column_default IS NOT NULL THEN 'DEFAULT' ELSE '''''' END), ', ') AS sets
      FROM (VALUES
        ('accounts', 'id', ARRAY['email','phone','avatar_url','date_of_birth','gender','city','state','address','pincode','last_login_at']),
        ('lawyer_profiles', 'account_id', ARRAY['email','phone','profile_photo_url','enrolment_cert_url','bar_id_front_url','bar_id_back_url',
          'govt_id_url','govt_id_type','bio','firm_name','linkedin_url','website_url','education','expertise','achievements','notable_achievements',
          'certifications','courts_practiced','city','state','availability_slots','upi_id','gst_number','pan_number','document_services',
          'rejection_reason','last_seen_at'])
      ) AS x(tbl, key, cols)
      JOIN information_schema.columns c ON c.table_schema = 'public' AND c.table_name = x.tbl AND c.column_name = ANY(x.cols)
     GROUP BY x.tbl, x.key
  LOOP
    EXECUTE format('UPDATE public.%I SET %s WHERE %I = $1', t.tbl, t.sets, t.key) USING p_account_id;
  END LOOP;
  UPDATE accounts SET first_name = 'Deleted', last_name = 'account', status = 'suspended', free_credit_paise = 0, deleted_at = now()
   WHERE id = p_account_id;
  UPDATE lawyer_profiles SET first_name = 'Deleted', last_name = 'account', bar_council_number = 'deleted-' || p_account_id,
         verification_status = 'suspended', is_online = false, deleted_at = now()
   WHERE account_id = p_account_id;

  RETURN jsonb_build_object('ok', true, 'removed', v_removed);
END $$;

DO $$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'public.account_deletion_blocker(uuid)', 'public.account_anonymize(uuid, text, text, uuid, text)'
  ] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', f);
  END LOOP;
EXCEPTION WHEN undefined_object THEN
  RAISE NOTICE 'anon/authenticated/service_role not present — grants left at defaults';
END $$;

NOTIFY pgrst, 'reload schema';

-- ROLLBACK:
-- Deploy the previous code first. An account already anonymised cannot be restored.
-- DROP FUNCTION IF EXISTS public.account_anonymize(uuid, text, text, uuid, text), public.account_deletion_blocker(uuid);
-- Leave the foreign keys and columns: they only keep records from being deleted.
-- (Re-running 20240908000001_account_deletion.sql is what would restore the cascades.)
