-- Papelera: retirar un documento lo oculta de la biblioteca, la búsqueda, el chat y la API
-- externa sin borrar nada. Quien tenga permiso lo restaura; pasado retention.trashDays la API lo
-- purga con sus versiones, fragmentos, citas y objetos. Cada paso queda en la auditoría.
SET client_min_messages = warning;
BEGIN;
ALTER TABLE document
  ADD COLUMN IF NOT EXISTS deleted_at timestamptz,
  ADD COLUMN IF NOT EXISTS deleted_by uuid REFERENCES account;
CREATE INDEX IF NOT EXISTS document_in_trash ON document(space, deleted_at) WHERE deleted_at IS NOT NULL;

-- La purga corre como folio_app dentro de la transacción del espacio (RLS), así que necesita
-- borrar las filas que cuelgan del documento. Ninguna otra ruta borra estas tablas.
GRANT DELETE ON document, document_version, fragment, ingestion_job, upload_session,
  source_item, source_import, chat_citation TO folio_app;
COMMIT;
