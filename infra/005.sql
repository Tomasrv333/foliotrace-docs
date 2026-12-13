-- H2.2: formats. Each version records its format, the page count of what citations open, the
-- derived view (DOCX rendition or image pages) with its hash, and the engines that produced it.
SET client_min_messages = warning;
BEGIN;
ALTER TABLE document_version
  ADD COLUMN IF NOT EXISTS format text NOT NULL DEFAULT 'pdf',
  ADD COLUMN IF NOT EXISTS pages int,
  ADD COLUMN IF NOT EXISTS view_key text,
  ADD COLUMN IF NOT EXISTS view_sha256 char(64),
  ADD COLUMN IF NOT EXISTS engine jsonb;
DO $$ BEGIN
  ALTER TABLE document_version ADD CONSTRAINT document_version_format
    CHECK (format IN ('pdf','docx','xlsx','image'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
ALTER TABLE upload_session ADD COLUMN IF NOT EXISTS format text NOT NULL DEFAULT 'pdf';
COMMIT;
