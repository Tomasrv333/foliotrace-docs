-- Cluster roles of FolioTrace (they live outside the database, so pg_dump does not carry them).
-- Same definitions as infra/003.sql and infra/009.sql. deploy/restore.sh runs this on a new
-- cluster before pg_restore; infra/migrate.sh then sets the login passwords.
SET client_min_messages = warning;
DO $$ BEGIN CREATE ROLE folio_app NOLOGIN NOINHERIT;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE ROLE folio_api LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION BYPASSRLS;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE ROLE folio_worker LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION BYPASSRLS;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
GRANT folio_app TO folio_api;
