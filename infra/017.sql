-- O2: operation metrics per space for the Operación page. Searches (app and /api/v1) leave no
-- trace of their own, so the API adds them up here per hour: count, total time and a latency
-- histogram by outcome. Never the query text, the caller, the scope or the results.
-- Ingestion and chat metrics are read from ingestion_job and chat_message, which already hold them.
-- Rows older than 90 days are deleted by the retention sweep.
SET client_min_messages = warning;
BEGIN;

CREATE TABLE IF NOT EXISTS operation_stat(
 space uuid REFERENCES workspace ON DELETE CASCADE, hour timestamptz NOT NULL,
 kind text NOT NULL CHECK (kind IN ('search','api.search')),
 outcome text NOT NULL CHECK (outcome IN ('results','empty','invalid','unavailable','error')),
 count bigint NOT NULL DEFAULT 0, total_ms double precision NOT NULL DEFAULT 0,
 -- Counts per latency bucket, upper bounds in milliseconds (Operations.BoundsMs) plus overflow.
 buckets bigint[] NOT NULL,
 PRIMARY KEY(space,hour,kind,outcome));

GRANT SELECT, INSERT, UPDATE, DELETE ON operation_stat TO folio_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON operation_stat TO folio_api;

ALTER TABLE operation_stat ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS space_only ON operation_stat;
CREATE POLICY space_only ON operation_stat TO folio_app USING (space = nullif(current_setting('folio.space', true), '')::uuid)
  WITH CHECK (space = nullif(current_setting('folio.space', true), '')::uuid);

-- The chat panel groups answers by when they were asked.
CREATE INDEX IF NOT EXISTS chat_message_by_time ON chat_message(space, created_at) WHERE role='assistant';
CREATE INDEX IF NOT EXISTS ingestion_job_by_time ON ingestion_job(space, created_at);
COMMIT;
