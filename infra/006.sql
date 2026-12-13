-- H2.3: external sources. A connection is one instance of an adapter (Google Drive, local folder)
-- inside a space, with its own state, linked account and encrypted credential. Every import from a
-- source is recorded with its provenance and is idempotent per request; the ingestion job lists the
-- permissions the worker re-checks before publishing.
SET client_min_messages = warning;
BEGIN;
ALTER TABLE source_connection
  ADD COLUMN IF NOT EXISTS state text NOT NULL DEFAULT 'active',
  ADD COLUMN IF NOT EXISTS settings jsonb NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS account_email text,
  ADD COLUMN IF NOT EXISTS authorized_by uuid REFERENCES account,
  ADD COLUMN IF NOT EXISTS authorized_at timestamptz,
  ADD COLUMN IF NOT EXISTS created_by uuid REFERENCES account,
  ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS last_used_at timestamptz,
  ADD COLUMN IF NOT EXISTS last_error text,
  ADD COLUMN IF NOT EXISTS last_error_at timestamptz;
DO $$ BEGIN
  ALTER TABLE source_connection ADD CONSTRAINT source_connection_state
    CHECK (state IN ('needs_authorization','active','disabled','disconnected'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE source_connection ADD CONSTRAINT source_connection_provider
    CHECK (provider IN ('google-drive','local-folder'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- OAuth tokens of a connection, sealed with AES-GCM by the API (key outside the database).
-- Never returned by any route, never readable by the agent.
CREATE TABLE IF NOT EXISTS source_credential(
 space uuid, connection uuid, sealed bytea NOT NULL, key_id text NOT NULL, scopes text NOT NULL,
 created_by uuid REFERENCES account, created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(space,connection), FOREIGN KEY(space,connection) REFERENCES source_connection ON DELETE CASCADE);

-- Pending authorizations (state, PKCE verifier) between the redirect and the callback.
CREATE TABLE IF NOT EXISTS source_authorization(
 state_sha256 char(64) PRIMARY KEY, space uuid NOT NULL, connection uuid NOT NULL,
 account uuid NOT NULL REFERENCES account, verifier text NOT NULL,
 expires_at timestamptz NOT NULL, used_at timestamptz,
 FOREIGN KEY(space,connection) REFERENCES source_connection ON DELETE CASCADE);

ALTER TABLE source_item
  ADD COLUMN IF NOT EXISTS name text,
  ADD COLUMN IF NOT EXISTS link text,
  ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS last_imported_at timestamptz,
  ADD COLUMN IF NOT EXISTS last_revision text,
  ADD COLUMN IF NOT EXISTS availability text NOT NULL DEFAULT 'available';
DO $$ BEGIN
  ALTER TABLE source_item ADD CONSTRAINT source_item_availability
    CHECK (availability IN ('available','missing','unreadable'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
-- One logical document per source item; a document comes from at most one item.
CREATE UNIQUE INDEX IF NOT EXISTS source_item_by_doc ON source_item(space,doc);

-- One row per import request: provenance of the bytes and the outcome, replayed on repeat.
CREATE TABLE IF NOT EXISTS source_import(
 space uuid, id uuid, connection uuid NOT NULL, external_id text NOT NULL,
 doc uuid NOT NULL, version uuid NOT NULL, outcome text NOT NULL CHECK (outcome IN ('new_document','new_version','reuse_version')),
 provider text NOT NULL, name text NOT NULL, link text, source_mime text NOT NULL, stored_mime text NOT NULL,
 exported boolean NOT NULL, revision text, modified_at timestamptz, sha256 char(64) NOT NULL, size bigint NOT NULL,
 actor uuid NOT NULL REFERENCES account, created_at timestamptz NOT NULL DEFAULT now(), result jsonb NOT NULL,
 PRIMARY KEY(space,id), FOREIGN KEY(space,connection) REFERENCES source_connection,
 FOREIGN KEY(space,doc,version) REFERENCES document_version);
CREATE INDEX IF NOT EXISTS source_import_by_version ON source_import(space,doc,version);

-- Permissions the worker re-checks for the requester before publishing (H2.1 checked only documents.write).
ALTER TABLE ingestion_job ADD COLUMN IF NOT EXISTS permissions text[] NOT NULL DEFAULT '{documents.write}';

GRANT SELECT, INSERT, UPDATE ON source_connection, source_item TO folio_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON source_credential, source_authorization TO folio_app;
GRANT SELECT, INSERT ON source_import TO folio_app;
GRANT INSERT ON document TO folio_app;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['source_credential','source_authorization','source_import'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS space_only ON %I', t);
    EXECUTE format('CREATE POLICY space_only ON %I TO folio_app USING (space = nullif(current_setting(''folio.space'', true), '''')::uuid) '
                   'WITH CHECK (space = nullif(current_setting(''folio.space'', true), '''')::uuid)', t);
  END LOOP;
END $$;
COMMIT;
