-- H2.1: own library uploads, version states, ingestion jobs (outbox) and the permission table
-- the worker uses to re-authorize an import before publishing it.
SET client_min_messages = warning;
BEGIN;
ALTER TABLE document
  ADD COLUMN IF NOT EXISTS created_by uuid REFERENCES account,
  ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now();

-- Versions seeded before H2.1 were published synchronously, so they start as ready.
ALTER TABLE document_version
  ADD COLUMN IF NOT EXISTS state text NOT NULL DEFAULT 'ready',
  ADD COLUMN IF NOT EXISTS created_by uuid REFERENCES account,
  ADD COLUMN IF NOT EXISTS filename text,
  ADD COLUMN IF NOT EXISTS content_type text,
  ADD COLUMN IF NOT EXISTS size bigint,
  ADD COLUMN IF NOT EXISTS upload uuid;
DO $$ BEGIN
  ALTER TABLE document_version ADD CONSTRAINT document_version_state
    CHECK (state IN ('pending','ready','error','rejected'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
-- The same bytes never make two live versions of one document. A rejected version
-- (import revoked) does not block a later authorized upload of the same file.
CREATE UNIQUE INDEX IF NOT EXISTS document_version_same_bytes
  ON document_version(space,doc,sha256) WHERE state <> 'rejected';

CREATE TABLE IF NOT EXISTS upload_session(
 space uuid REFERENCES workspace ON DELETE CASCADE, id uuid,
 created_by uuid NOT NULL REFERENCES account, doc uuid, title text NOT NULL,
 filename text NOT NULL, content_type text NOT NULL, declared_size bigint NOT NULL,
 max_size bigint NOT NULL, received_size bigint, sha256 char(64),
 state text NOT NULL DEFAULT 'open' CHECK (state IN ('open','completed','expired')),
 created_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL,
 completed_at timestamptz, result jsonb,
 PRIMARY KEY(space,id), FOREIGN KEY(space,doc) REFERENCES document);
CREATE INDEX IF NOT EXISTS upload_session_open ON upload_session(expires_at) WHERE state='open';

CREATE TABLE IF NOT EXISTS ingestion_job(
 space uuid, id uuid, doc uuid NOT NULL, version uuid NOT NULL,
 state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','processing','done','error','revoked')),
 requested_by uuid NOT NULL REFERENCES account, attempts int NOT NULL DEFAULT 0,
 max_attempts int NOT NULL DEFAULT 3 CHECK (max_attempts > 0),
 run_after timestamptz NOT NULL DEFAULT now(), lease_until timestamptz, leased_by text,
 last_error text, created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now(), finished_at timestamptz,
 PRIMARY KEY(space,id), FOREIGN KEY(space,doc,version) REFERENCES document_version);
CREATE INDEX IF NOT EXISTS ingestion_job_ready ON ingestion_job(run_after) WHERE state IN ('pending','processing');
CREATE INDEX IF NOT EXISTS ingestion_job_by_version ON ingestion_job(space,doc,version);

-- Written by the API at startup from Core.Roles, read by the worker. One source of truth.
CREATE TABLE IF NOT EXISTS role_permission(
 role text NOT NULL, permission text NOT NULL, PRIMARY KEY(role,permission));

GRANT INSERT, UPDATE ON document, document_version TO folio_app;
GRANT SELECT, INSERT, UPDATE ON upload_session, ingestion_job TO folio_app;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['upload_session','ingestion_job'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS space_only ON %I', t);
    EXECUTE format('CREATE POLICY space_only ON %I TO folio_app USING (space = nullif(current_setting(''folio.space'', true), '''')::uuid) '
                   'WITH CHECK (space = nullif(current_setting(''folio.space'', true), '''')::uuid)', t);
  END LOOP;
END $$;
COMMIT;
