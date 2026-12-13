BEGIN;
CREATE EXTENSION IF NOT EXISTS vector;
CREATE TABLE IF NOT EXISTS workspace(id uuid PRIMARY KEY, name text NOT NULL);
CREATE TABLE IF NOT EXISTS source_connection(
 space uuid REFERENCES workspace, id uuid, provider text NOT NULL, alias text NOT NULL,
 PRIMARY KEY(space,id));
CREATE TABLE IF NOT EXISTS document(
 space uuid REFERENCES workspace, id uuid, title text NOT NULL, PRIMARY KEY(space,id));
CREATE TABLE IF NOT EXISTS source_item(
 space uuid, connection uuid, external_id text, doc uuid NOT NULL,
 PRIMARY KEY(space,connection,external_id),
 FOREIGN KEY(space,connection) REFERENCES source_connection,
 FOREIGN KEY(space,doc) REFERENCES document);
CREATE TABLE IF NOT EXISTS document_version(
 space uuid, doc uuid, id uuid, sha256 char(64) NOT NULL, object_key text NOT NULL,
 provider text NOT NULL, created_at timestamptz DEFAULT now(),
 PRIMARY KEY(space,doc,id), FOREIGN KEY(space,doc) REFERENCES document);
CREATE TABLE IF NOT EXISTS fragment(
 space uuid, doc uuid, version uuid, id uuid, body text NOT NULL,
 location jsonb NOT NULL, embedding vector,
 PRIMARY KEY(space,doc,version,id),
 FOREIGN KEY(space,doc,version) REFERENCES document_version);
COMMIT;
