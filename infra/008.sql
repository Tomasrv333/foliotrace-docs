-- H4: integrated chat. Conversations, messages and their durable event log (the SSE stream is
-- replayed from it after a reconnection), citations bound to the cited version, agent action
-- proposals with their policy revision, and the document metadata that actions can change
-- (tags and folder, both validated against the space catalogs).
SET client_min_messages = warning;
BEGIN;
ALTER TABLE catalog_entry DROP CONSTRAINT IF EXISTS catalog_entry_catalog_check;
ALTER TABLE catalog_entry ADD CONSTRAINT catalog_entry_catalog_check
  CHECK (catalog IN ('tags','document-types','folders'));

ALTER TABLE document ADD COLUMN IF NOT EXISTS folder text;
CREATE TABLE IF NOT EXISTS document_tag(
 space uuid, doc uuid, tag text NOT NULL, created_by uuid REFERENCES account,
 created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(space,doc,tag), FOREIGN KEY(space,doc) REFERENCES document ON DELETE CASCADE);

-- A conversation belongs to the member who started it; nobody else in the space reads it.
CREATE TABLE IF NOT EXISTS conversation(
 space uuid REFERENCES workspace ON DELETE CASCADE, id uuid, owner uuid NOT NULL REFERENCES account,
 title text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(space,id));
CREATE INDEX IF NOT EXISTS conversation_by_owner ON conversation(space,owner,updated_at DESC);

CREATE TABLE IF NOT EXISTS chat_message(
 space uuid, conversation uuid, id uuid, seq bigint GENERATED ALWAYS AS IDENTITY,
 role text NOT NULL CHECK (role IN ('user','assistant')),
 body text NOT NULL DEFAULT '',
 state text NOT NULL CHECK (state IN ('pending','streaming','completed','failed','revoked')),
 -- What the question searched: space, a source, documents. Shown with the answer.
 scope jsonb NOT NULL DEFAULT '{}',
 -- Upload sessions or documents attached to a user message.
 attachments jsonb NOT NULL DEFAULT '[]',
 -- Assistant: parameter revision, models, retrieval settings and outcome (answered, insufficient, action).
 run jsonb NOT NULL DEFAULT '{}',
 reply_to uuid, client_request uuid, error text,
 created_at timestamptz NOT NULL DEFAULT now(), completed_at timestamptz,
 PRIMARY KEY(space,id), FOREIGN KEY(space,conversation) REFERENCES conversation ON DELETE CASCADE);
CREATE INDEX IF NOT EXISTS chat_message_by_conversation ON chat_message(space,conversation,seq);
-- The same client request id answers with the same messages.
CREATE UNIQUE INDEX IF NOT EXISTS chat_message_request ON chat_message(space,conversation,client_request)
  WHERE client_request IS NOT NULL;

CREATE TABLE IF NOT EXISTS chat_event(
 space uuid, message uuid, seq int NOT NULL, type text NOT NULL, data jsonb NOT NULL DEFAULT '{}',
 at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(space,message,seq), FOREIGN KEY(space,message) REFERENCES chat_message ON DELETE CASCADE);

-- A citation names the exact version and fragment, and the literal quote that the backend
-- verified against that fragment before showing the answer.
CREATE TABLE IF NOT EXISTS chat_citation(
 space uuid, id uuid, message uuid NOT NULL, n int NOT NULL, doc uuid NOT NULL, version uuid NOT NULL,
 fragment uuid NOT NULL, quote text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(space,id), FOREIGN KEY(space,message) REFERENCES chat_message ON DELETE CASCADE,
 FOREIGN KEY(space,doc,version) REFERENCES document_version);

CREATE TABLE IF NOT EXISTS action_proposal(
 space uuid, id uuid, conversation uuid NOT NULL, message uuid NOT NULL, action text NOT NULL,
 mode text NOT NULL CHECK (mode IN ('suggest','confirm','execute')),
 state text NOT NULL CHECK (state IN ('proposed','executed','rejected','expired','stale','failed')),
 -- Target document and the version it had when proposed; re-checked at confirmation.
 doc uuid, version uuid, args jsonb NOT NULL DEFAULT '{}', preview jsonb NOT NULL DEFAULT '{}',
 policy_revision int NOT NULL, created_by uuid NOT NULL REFERENCES account,
 created_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL,
 decided_by uuid REFERENCES account, decided_at timestamptz, result jsonb,
 PRIMARY KEY(space,id), FOREIGN KEY(space,message) REFERENCES chat_message ON DELETE CASCADE);

GRANT UPDATE ON document TO folio_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON document_tag TO folio_app;
GRANT SELECT, INSERT, UPDATE ON conversation, chat_message, action_proposal TO folio_app;
GRANT SELECT, INSERT ON chat_event, chat_citation TO folio_app;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['document_tag','conversation','chat_message','chat_event','chat_citation','action_proposal'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS space_only ON %I', t);
    EXECUTE format('CREATE POLICY space_only ON %I TO folio_app USING (space = nullif(current_setting(''folio.space'', true), '''')::uuid) '
                   'WITH CHECK (space = nullif(current_setting(''folio.space'', true), '''')::uuid)', t);
  END LOOP;
END $$;
COMMIT;
