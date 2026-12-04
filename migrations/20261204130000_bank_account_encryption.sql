-- Migration: 20261204130000_bank_account_encryption
-- Description: [G2] Masked-display column for encrypted lawyer bank accounts.
--
--   lawyer_bank_details.account_number_enc already exists in production and is
--   NOT NULL, but no migration ever created it and the API wrote a plaintext
--   `account_number` column that does not exist — so the write path was broken
--   and nothing encrypted anything. The schema baseline captures the existing
--   column; this migration adds the one piece the display path needs:
--   account_number_last4, so a screen can show ••••5678 without the server ever
--   decrypting the stored number.
--
--   Encryption/decryption live in src/lib/crypto.ts (AES-256-GCM, key in the
--   FIELD_ENCRYPTION_KEY env var; stored form "v1:iv:tag:data"). The full number
--   is decrypted ONLY in the admin payout export (src/routes/admin.ts).
--
--   Guarded so it is safe whatever order it runs in: on a fresh database the
--   schema baseline creates the table first; on production the column is simply
--   added. Safe to re-run (idempotent).

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.tables
     WHERE table_schema = 'public' AND table_name = 'lawyer_bank_details'
  ) THEN
    ALTER TABLE public.lawyer_bank_details
      ADD COLUMN IF NOT EXISTS account_number_last4 text;
    EXECUTE $c$
      COMMENT ON COLUMN public.lawyer_bank_details.account_number_last4 IS
        'Last four digits of the account number, for masked display. The full number lives encrypted in account_number_enc (src/lib/crypto.ts); it is decrypted only in the admin payout export.'
    $c$;
  END IF;
END $$;

-- ROLLBACK:
-- ALTER TABLE public.lawyer_bank_details DROP COLUMN IF EXISTS account_number_last4;
