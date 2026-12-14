-- R3 follow-up: one HNSW index per embedding model, so retrieval stops scanning every fragment.
--
-- An HNSW index needs vectors of a fixed size, and fragment.embedding has none because a space
-- can switch models (R1). Each model gets a partial index on embedding::vector(dims) WHERE
-- model = '<model>'; retrieval orders by exactly that expression (apps/api/Core/VectorQuery.cs).
--
-- The API and the worker have no DDL rights (infra/009.sql), so the worker asks for the index
-- through folio_vector_index(model, dims): when a version is published with a model that has
-- no index yet and right after a reindex switches a space (workers/ingestion/folio/reindex.py).
-- The build is not concurrent (a function runs in a transaction): it blocks writes to fragment,
-- never reads, for as long as it takes (41 s for 97 000 fragments, docs/adr/011-escala-costo-r3.md).
-- Searches keep working while an index is missing: the planner falls back to the exact scan.
--
-- Models with more than 2 000 dimensions (the HNSW limit of pgvector for vector) get no index
-- and keep the exact search.
SET client_min_messages = warning;
BEGIN;

-- Indexes built so far, for operations and tests.
CREATE TABLE IF NOT EXISTS vector_index(
 model text NOT NULL, dims int NOT NULL, name text NOT NULL UNIQUE,
 fragments bigint NOT NULL DEFAULT 0, build_ms bigint NOT NULL DEFAULT 0,
 created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(model, dims));

CREATE OR REPLACE FUNCTION folio_vector_index(p_model text, p_dims int) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER
-- 512 MB keeps the graph of ~150 000 fragments of 768 dimensions in memory; the parallel
-- build places it in /dev/shm, so the db service needs shm_size (compose.yaml, deploy/compose.yaml).
SET search_path = public, pg_temp
SET maintenance_work_mem = '512MB'
AS $$
DECLARE
  idx text;
  started timestamptz;
BEGIN
  IF p_model IS NULL OR p_model !~ '^[A-Za-z0-9._-]{1,120}$' THEN
    RAISE EXCEPTION 'invalid embedding model name' USING ERRCODE = '22023';
  END IF;
  IF p_dims IS NULL OR p_dims < 1 OR p_dims > 2000 THEN
    RETURN NULL;
  END IF;
  idx := 'fragment_hnsw_' || substr(md5(p_model || ':' || p_dims), 1, 16);
  IF to_regclass(idx) IS NOT NULL THEN
    RETURN idx;
  END IF;
  -- Two workers asking at once: the second waits and finds the index built.
  PERFORM pg_advisory_xact_lock(hashtext('folio_vector_index'));
  IF to_regclass(idx) IS NOT NULL THEN
    RETURN idx;
  END IF;
  started := clock_timestamp();
  EXECUTE format('CREATE INDEX %I ON fragment USING hnsw ((embedding::vector(%s)) vector_cosine_ops) '
                 'WITH (m = 16, ef_construction = 64) WHERE model = %L', idx, p_dims, p_model);
  INSERT INTO vector_index(model, dims, name, fragments, build_ms)
  VALUES (p_model, p_dims, idx, (SELECT count(*) FROM fragment WHERE model = p_model),
          (extract(epoch FROM clock_timestamp() - started) * 1000)::bigint)
  ON CONFLICT (model, dims) DO UPDATE SET name = EXCLUDED.name, fragments = EXCLUDED.fragments,
    build_ms = EXCLUDED.build_ms, created_at = now();
  RETURN idx;
END $$;

REVOKE ALL ON FUNCTION folio_vector_index(text, int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION folio_vector_index(text, int) TO folio_worker;
GRANT SELECT ON vector_index TO folio_worker;

-- Models already in use get their index now (listed first: fragment cannot be scanned while
-- an index is created on it in the same statement).
DO $$
DECLARE
  models text[];
  sizes int[];
BEGIN
  SELECT coalesce(array_agg(model), '{}'), coalesce(array_agg(dims), '{}') INTO models, sizes FROM (
    SELECT DISTINCT model, coalesce(dims, vector_dims(embedding)) AS dims FROM fragment
    WHERE model IS NOT NULL AND embedding IS NOT NULL) m;
  FOR i IN 1 .. coalesce(array_length(models, 1), 0) LOOP
    PERFORM folio_vector_index(models[i], sizes[i]);
  END LOOP;
END $$;
COMMIT;
