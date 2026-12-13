-- U1: folders as a tree and the ingestion activity view. A folder stays an entry of the space's
-- `folders` catalog (H4, migration 008); it gains an optional parent in the same catalog, so the
-- tree is data per space and the agent keeps validating moves against the same catalog. The API
-- rejects cycles and limits depth (Core/Folders.cs); the constraints below keep a parent inside
-- the folders catalog of the same space.
SET client_min_messages = warning;
BEGIN;
ALTER TABLE catalog_entry ADD COLUMN IF NOT EXISTS parent text;
DO $$ BEGIN
  ALTER TABLE catalog_entry ADD CONSTRAINT catalog_entry_parent
    FOREIGN KEY(space,catalog,parent) REFERENCES catalog_entry(space,catalog,key);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE catalog_entry ADD CONSTRAINT catalog_entry_parent_folders
    CHECK (parent IS NULL OR (catalog = 'folders' AND parent <> key));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- Counting and listing a folder's documents, and the activity list newest first.
CREATE INDEX IF NOT EXISTS document_by_folder ON document(space,folder) WHERE folder IS NOT NULL;
CREATE INDEX IF NOT EXISTS ingestion_job_recent ON ingestion_job(space,created_at DESC,id);
COMMIT;
