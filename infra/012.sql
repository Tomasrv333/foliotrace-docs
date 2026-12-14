-- R1: reindexing without re-importing. Changing the embedding model of a space builds the new
-- index in the background from the stored fragment text (never from the originals) and switches
-- it on in one transaction per space, with the previous index kept for a rollback.
--
-- fragment.embedding stays the active index, so retrieval queries do not change. Vectors of
-- another model (the index being prepared, or the previous one kept for a rollback) live in
-- fragment_vector. The switch swaps both sides under a lock on the space's index_state row,
-- which every publication of the worker takes in share mode: no fragment of the old model can
-- be published into a space that already switched.
SET client_min_messages = warning;
BEGIN;

-- Active model per space. A space without a row uses the instance's configured model.
CREATE TABLE IF NOT EXISTS index_state(
 space uuid PRIMARY KEY REFERENCES workspace ON DELETE CASCADE,
 model text NOT NULL, previous_model text,
 activated_at timestamptz NOT NULL DEFAULT now(), activated_by uuid REFERENCES account);

CREATE TABLE IF NOT EXISTS fragment_vector(
 space uuid, doc uuid, version uuid, fragment uuid, model text NOT NULL, dims int NOT NULL,
 embedding vector NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(space,model,doc,version,fragment),
 FOREIGN KEY(space,doc,version,fragment) REFERENCES fragment(space,doc,version,id) ON DELETE CASCADE);
CREATE INDEX IF NOT EXISTS fragment_vector_by_fragment ON fragment_vector(space,doc,version,fragment);

-- One run prepares one model for one space. States: queued -> running -> ready -> active, or
-- cancelled / failed. `activate` asks the worker to switch as soon as the index is complete.
-- `replaced` marks the run whose index a later activation superseded.
CREATE TABLE IF NOT EXISTS reindex_run(
 space uuid REFERENCES workspace ON DELETE CASCADE, id uuid NOT NULL,
 model text NOT NULL, from_model text, purpose text NOT NULL DEFAULT 'reindex' CHECK (purpose IN ('reindex','rollback')),
 state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued','running','ready','active','replaced','cancelled','failed')),
 activate boolean NOT NULL DEFAULT false,
 total int NOT NULL DEFAULT 0, done int NOT NULL DEFAULT 0, last_error text,
 leased_by text, lease_until timestamptz,
 requested_by uuid REFERENCES account, created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now(), ready_at timestamptz, activated_at timestamptz, finished_at timestamptz,
 PRIMARY KEY(space,id));
-- At most one open run per space.
CREATE UNIQUE INDEX IF NOT EXISTS reindex_run_open ON reindex_run(space) WHERE state IN ('queued','running','ready');

-- Spaces that already hold fragments keep the model most of them were embedded with.
INSERT INTO index_state(space, model)
SELECT space, mode() WITHIN GROUP (ORDER BY model) FROM fragment WHERE model IS NOT NULL GROUP BY space
ON CONFLICT DO NOTHING;

-- The API reads the index state and queues, activates or cancels runs; it never writes vectors.
GRANT SELECT ON index_state, fragment_vector TO folio_app;
GRANT SELECT, INSERT, UPDATE ON reindex_run TO folio_app;
-- The worker builds the vectors and performs the switch.
GRANT SELECT, INSERT, UPDATE, DELETE ON index_state, fragment_vector, reindex_run TO folio_worker;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['index_state','fragment_vector','reindex_run'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS space_only ON %I', t);
    EXECUTE format('CREATE POLICY space_only ON %I TO folio_app USING (space = nullif(current_setting(''folio.space'', true), '''')::uuid) '
                   'WITH CHECK (space = nullif(current_setting(''folio.space'', true), '''')::uuid)', t);
  END LOOP;
END $$;
COMMIT;
