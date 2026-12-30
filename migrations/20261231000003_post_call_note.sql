-- Migration: 20261231000003_post_call_note
-- Description: [BUG-030] Somewhere to keep the note an advocate writes after a
--   consultation. The portal has always had the box; nothing ever saved it.
-- Run BEFORE deploying the code that uses it. Safe with the previous code, and
-- safe to re-run (idempotent).

ALTER TABLE public.consultations ADD COLUMN IF NOT EXISTS post_call_note text;

DO $$ BEGIN
  ALTER TABLE public.consultations ADD CONSTRAINT consultations_post_call_note_length
    CHECK (char_length(post_call_note) <= 2000);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

NOTIFY pgrst, 'reload schema';

-- ROLLBACK:
-- Deploy the previous code first. This deletes the notes written since.
-- ALTER TABLE public.consultations DROP COLUMN IF EXISTS post_call_note;
