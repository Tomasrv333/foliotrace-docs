-- H0.1: active version per document and embedding provenance per fragment.
BEGIN;
ALTER TABLE document ADD COLUMN IF NOT EXISTS active_version uuid;
ALTER TABLE document_version ADD COLUMN IF NOT EXISTS label text;
ALTER TABLE fragment
  ADD COLUMN IF NOT EXISTS page int,
  ADD COLUMN IF NOT EXISTS model text,
  ADD COLUMN IF NOT EXISTS dims int,
  ADD COLUMN IF NOT EXISTS pipeline text,
  ADD COLUMN IF NOT EXISTS text_sha256 char(64);
DO $$ BEGIN
  ALTER TABLE document ADD CONSTRAINT document_active_version
    FOREIGN KEY(space,id,active_version) REFERENCES document_version(space,doc,id);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
CREATE INDEX IF NOT EXISTS fragment_by_version ON fragment(space,doc,version);
COMMIT;
