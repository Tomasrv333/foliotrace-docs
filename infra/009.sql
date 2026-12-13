-- H5: least-privilege login roles for the API and the worker, and service identities (M2M)
-- for the external API /api/v1.
--
-- folio_api and folio_worker are not owners, not superusers and cannot create objects, so a
-- compromised process cannot change the schema, its policies or its grants. Both need to read
-- across spaces (sessions, memberships, the job queue), hence BYPASSRLS; every space-scoped
-- query of the API still drops to folio_app (SET LOCAL ROLE), which RLS filters.
-- Passwords are set by infra/migrate.sh from FOLIO_API_DB_PASSWORD and FOLIO_WORKER_DB_PASSWORD;
-- without a password neither role can log in.
SET client_min_messages = warning;
BEGIN;
DO $$ BEGIN CREATE ROLE folio_api LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION BYPASSRLS;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE ROLE folio_worker LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION BYPASSRLS;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
GRANT folio_app TO folio_api;
DO $$ BEGIN EXECUTE format('GRANT CONNECT ON DATABASE %I TO folio_api, folio_worker', current_database()); END $$;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO folio_api, folio_worker;

-- Service identities. A client belongs to one space and holds scopes, never a role. Its secret
-- and its tokens are stored as SHA-256 hashes. During a rotation the previous secret stays
-- valid until previous_expires_at.
CREATE TABLE IF NOT EXISTS service_client(
 space uuid REFERENCES workspace ON DELETE CASCADE, id uuid NOT NULL UNIQUE, name text NOT NULL,
 scopes text[] NOT NULL CHECK (cardinality(scopes) > 0 AND scopes <@ ARRAY['documents.read','search.query']),
 secret_sha256 char(64) NOT NULL, previous_secret_sha256 char(64), previous_expires_at timestamptz,
 created_by uuid REFERENCES account, created_at timestamptz NOT NULL DEFAULT now(),
 rotated_at timestamptz, last_used_at timestamptz, revoked_at timestamptz,
 PRIMARY KEY(space,id));

-- Short-lived bearer tokens (client credentials). Revoking the client invalidates them at once.
CREATE TABLE IF NOT EXISTS service_token(
 token_sha256 char(64) PRIMARY KEY, space uuid NOT NULL, client uuid NOT NULL,
 scopes text[] NOT NULL, audience text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL,
 FOREIGN KEY(space,client) REFERENCES service_client ON DELETE CASCADE);
CREATE INDEX IF NOT EXISTS service_token_expiry ON service_token(expires_at);
CREATE INDEX IF NOT EXISTS service_token_by_client ON service_token(space,client);

-- Retention (D6 proposal): conversations idle for retention.chatDays are deleted with their messages.
GRANT DELETE ON conversation TO folio_app;
GRANT SELECT, INSERT, UPDATE ON service_client TO folio_app;
GRANT SELECT, INSERT, DELETE ON service_token TO folio_app;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['service_client','service_token'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS space_only ON %I', t);
    EXECUTE format('CREATE POLICY space_only ON %I TO folio_app USING (space = nullif(current_setting(''folio.space'', true), '''')::uuid) '
                   'WITH CHECK (space = nullif(current_setting(''folio.space'', true), '''')::uuid)', t);
  END LOOP;
END $$;

-- The API reads and writes rows; it never truncates, alters or owns them.
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO folio_api;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO folio_api;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO folio_api;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO folio_api;

-- The worker only touches the ingestion path: jobs, versions, fragments, uploads it expires, the
-- permission table it re-checks before publishing and the audit it appends to. It cannot read
-- sessions, invitations, source credentials, conversations or service clients.
GRANT SELECT ON workspace, membership, role_permission TO folio_worker;
-- The worker locks the membership row (FOR SHARE) while it publishes; PostgreSQL requires an
-- UPDATE privilege for that, so it gets it on one column that carries no permission.
GRANT UPDATE (created_at) ON membership TO folio_worker;
GRANT SELECT, INSERT, UPDATE, DELETE ON document, document_version, fragment, ingestion_job, upload_session TO folio_worker;
GRANT SELECT, INSERT ON audit_event TO folio_worker;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO folio_worker;
COMMIT;
