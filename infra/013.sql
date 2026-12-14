-- R2: retrieval traces and answer feedback. Each answered question keeps the candidates that
-- the retrieval looked at (rank, similarity, why each one was offered to the generator or left
-- out); which ones were cited comes from chat_citation. The person who asked can mark the answer
-- correct or incorrect, and a marked answer becomes an evaluation case for the space.
SET client_min_messages = warning;
BEGIN;

-- One row per candidate fragment of one assistant message. `n` is the evidence number shown to
-- the generator (null when the candidate was not offered); `reason` says why it was left out.
CREATE TABLE IF NOT EXISTS chat_retrieval(
 space uuid, message uuid, rank int NOT NULL, doc uuid NOT NULL, version uuid NOT NULL, fragment uuid NOT NULL,
 page int NOT NULL, similarity double precision NOT NULL, n int,
 reason text NOT NULL CHECK (reason IN ('offered','below_floor','page_cap','over_top_k')),
 PRIMARY KEY(space,message,rank), FOREIGN KEY(space,message) REFERENCES chat_message ON DELETE CASCADE,
 FOREIGN KEY(space,doc,version,fragment) REFERENCES fragment(space,doc,version,id) ON DELETE CASCADE);

-- The verdict of the person who asked (conversations are private, so only the owner marks).
-- Marking shares the question, the answer and the trace with whoever holds evals.read.
CREATE TABLE IF NOT EXISTS chat_feedback(
 space uuid, message uuid, account uuid NOT NULL REFERENCES account,
 verdict text NOT NULL CHECK (verdict IN ('correct','incorrect')),
 note text NOT NULL DEFAULT '', expected text NOT NULL DEFAULT '',
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(space,message), FOREIGN KEY(space,message) REFERENCES chat_message ON DELETE CASCADE);
CREATE INDEX IF NOT EXISTS chat_feedback_by_time ON chat_feedback(space,updated_at DESC);

GRANT SELECT, INSERT ON chat_retrieval TO folio_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON chat_feedback TO folio_app;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['chat_retrieval','chat_feedback'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS space_only ON %I', t);
    EXECUTE format('CREATE POLICY space_only ON %I TO folio_app USING (space = nullif(current_setting(''folio.space'', true), '''')::uuid) '
                   'WITH CHECK (space = nullif(current_setting(''folio.space'', true), '''')::uuid)', t);
  END LOOP;
END $$;
COMMIT;
