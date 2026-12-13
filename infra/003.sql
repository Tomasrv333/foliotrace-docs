-- H1: identity, memberships, invitations, administration, audit and row level security.
-- Identity rows (account, app_session) are global. Every space row carries `space` and
-- is protected by RLS for the runtime role folio_app, which the API assumes with
-- SET LOCAL ROLE inside each space-scoped transaction after checking permissions.
SET client_min_messages = warning;
BEGIN;
ALTER TABLE workspace ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now();

CREATE TABLE IF NOT EXISTS account(
 id uuid PRIMARY KEY, issuer text NOT NULL, subject text NOT NULL,
 email text NOT NULL, email_verified boolean NOT NULL, name text,
 created_at timestamptz NOT NULL DEFAULT now(), last_login_at timestamptz,
 UNIQUE(issuer,subject));

CREATE TABLE IF NOT EXISTS app_session(
 token_sha256 char(64) PRIMARY KEY, account uuid NOT NULL REFERENCES account,
 created_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL,
 revoked_at timestamptz);
CREATE INDEX IF NOT EXISTS app_session_by_account ON app_session(account) WHERE revoked_at IS NULL;

CREATE TABLE IF NOT EXISTS membership(
 space uuid REFERENCES workspace ON DELETE CASCADE, account uuid REFERENCES account,
 role text NOT NULL CHECK (role IN ('owner','admin','editor','reader')),
 created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(space,account));
CREATE INDEX IF NOT EXISTS membership_by_account ON membership(account);

CREATE TABLE IF NOT EXISTS invitation(
 space uuid REFERENCES workspace ON DELETE CASCADE, id uuid,
 token_sha256 char(64) NOT NULL UNIQUE, email text NOT NULL,
 role text NOT NULL CHECK (role IN ('owner','admin','editor','reader')),
 created_by uuid REFERENCES account, created_at timestamptz NOT NULL DEFAULT now(),
 expires_at timestamptz NOT NULL, accepted_by uuid REFERENCES account, accepted_at timestamptz,
 revoked_at timestamptz, PRIMARY KEY(space,id));

CREATE TABLE IF NOT EXISTS catalog_entry(
 space uuid REFERENCES workspace ON DELETE CASCADE,
 catalog text NOT NULL CHECK (catalog IN ('tags','document-types')),
 key text NOT NULL CHECK (key ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
 label text NOT NULL, active boolean NOT NULL DEFAULT true, sort int NOT NULL DEFAULT 0,
 updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(space,catalog,key));

CREATE TABLE IF NOT EXISTS parameter_revision(
 space uuid REFERENCES workspace ON DELETE CASCADE, number int NOT NULL CHECK (number > 0),
 state text NOT NULL CHECK (state IN ('draft','published','retired')),
 settings jsonb NOT NULL, based_on int, created_by uuid REFERENCES account,
 created_at timestamptz NOT NULL DEFAULT now(), published_by uuid REFERENCES account,
 published_at timestamptz, PRIMARY KEY(space,number));
CREATE UNIQUE INDEX IF NOT EXISTS parameter_one_draft ON parameter_revision(space) WHERE state='draft';
CREATE UNIQUE INDEX IF NOT EXISTS parameter_one_published ON parameter_revision(space) WHERE state='published';

CREATE TABLE IF NOT EXISTS audit_event(
 space uuid REFERENCES workspace ON DELETE CASCADE, id bigint GENERATED ALWAYS AS IDENTITY,
 at timestamptz NOT NULL DEFAULT now(), actor uuid REFERENCES account,
 action text NOT NULL, target text, detail jsonb NOT NULL DEFAULT '{}', PRIMARY KEY(space,id));

DO $$ BEGIN CREATE ROLE folio_app NOLOGIN NOINHERIT;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
GRANT USAGE ON SCHEMA public TO folio_app;
GRANT SELECT ON workspace, document, document_version, fragment, source_connection, source_item TO folio_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON membership, invitation, catalog_entry, parameter_revision TO folio_app;
GRANT SELECT, INSERT ON audit_event TO folio_app;
GRANT SELECT ON account TO folio_app;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['document','document_version','fragment','source_connection','source_item',
                           'membership','invitation','catalog_entry','parameter_revision','audit_event'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS space_only ON %I', t);
    EXECUTE format('CREATE POLICY space_only ON %I TO folio_app USING (space = nullif(current_setting(''folio.space'', true), '''')::uuid) '
                   'WITH CHECK (space = nullif(current_setting(''folio.space'', true), '''')::uuid)', t);
  END LOOP;
END $$;
ALTER TABLE workspace ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS space_only ON workspace;
CREATE POLICY space_only ON workspace TO folio_app
  USING (id = nullif(current_setting('folio.space', true), '')::uuid);
COMMIT;
