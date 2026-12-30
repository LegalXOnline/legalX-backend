-- Migration: 20261231000001_role_restriction
-- Description: [BUG-001]
--   handle_new_auth_user() took the role from the signup metadata as it came,
--   and that metadata is written by whoever signs up, not by us.
--
--   Signup can now make a client or a lawyer and nothing else; anything else
--   becomes a client. Admins are made by setting accounts.role by hand.
--
--   Only new signups are affected. Review existing admins separately:
--     SELECT id, email, created_at FROM accounts WHERE role = 'admin' ORDER BY created_at;
--
--   Otherwise the body is the one from 20261125000004, and the trigger itself
--   is untouched.
-- Safe to re-run (idempotent).

CREATE OR REPLACE FUNCTION public.handle_new_auth_user()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  _role  account_role;
  _fname TEXT;
  _lname TEXT;
  _grant INTEGER := 0;
BEGIN
  _fname := COALESCE((NEW.raw_user_meta_data->>'first_name')::text, split_part(NEW.email, '@', 1));
  _lname := COALESCE((NEW.raw_user_meta_data->>'last_name')::text, '');

  -- Named one by one, never cast from the text: the enum includes 'admin'.
  _role := CASE NEW.raw_user_meta_data->>'role'
    WHEN 'lawyer' THEN 'lawyer'::account_role
    ELSE 'client'::account_role
  END;

  -- Clients only, and not to an email that has already had one. Deleting an
  -- account and signing up again was a way to collect the grant repeatedly.
  IF _role = 'client' AND NEW.email IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM public.deleted_accounts d WHERE lower(d.email) = lower(NEW.email))
  THEN
    _grant := 10000;
  END IF;

  INSERT INTO public.accounts (id, email, first_name, last_name, role, status, free_credit_paise)
  VALUES (NEW.id, NEW.email, _fname, _lname, _role, 'active', _grant)
  ON CONFLICT (id) DO NOTHING;

  IF _role = 'lawyer' THEN
    INSERT INTO public.lawyer_profiles (account_id)
    VALUES (NEW.id)
    ON CONFLICT (account_id) DO NOTHING;
  END IF;

  RETURN NEW;
END;
$$;

-- ROLLBACK:
-- Puts back the body from 20261125000004. This undoes the restriction above.
-- CREATE OR REPLACE FUNCTION public.handle_new_auth_user()
-- RETURNS trigger
-- LANGUAGE plpgsql
-- SECURITY DEFINER
-- SET search_path = public
-- AS $$
-- DECLARE
--   _role  account_role;
--   _fname TEXT;
--   _lname TEXT;
--   _grant INTEGER := 0;
-- BEGIN
--   _fname := COALESCE((NEW.raw_user_meta_data->>'first_name')::text, split_part(NEW.email, '@', 1));
--   _lname := COALESCE((NEW.raw_user_meta_data->>'last_name')::text, '');
--
--   BEGIN
--     _role := (NEW.raw_user_meta_data->>'role')::account_role;
--   EXCEPTION WHEN invalid_text_representation THEN
--     _role := 'client';
--   END;
--   IF _role IS NULL THEN _role := 'client'; END IF;
--
--   -- Clients only, and not to an email that has already had one. Deleting an
--   -- account and signing up again was a way to collect the grant repeatedly.
--   IF _role = 'client' AND NEW.email IS NOT NULL
--      AND NOT EXISTS (SELECT 1 FROM public.deleted_accounts d WHERE lower(d.email) = lower(NEW.email))
--   THEN
--     _grant := 10000;
--   END IF;
--
--   INSERT INTO public.accounts (id, email, first_name, last_name, role, status, free_credit_paise)
--   VALUES (NEW.id, NEW.email, _fname, _lname, _role, 'active', _grant)
--   ON CONFLICT (id) DO NOTHING;
--
--   IF _role = 'lawyer' THEN
--     INSERT INTO public.lawyer_profiles (account_id)
--     VALUES (NEW.id)
--     ON CONFLICT (account_id) DO NOTHING;
--   END IF;
--
--   RETURN NEW;
-- END;
-- $$;
