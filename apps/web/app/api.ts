"use client";

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    public detail?: unknown,
  ) {
    super(code);
  }
}

/** Same-origin call to /api/app. The session cookie travels automatically. */
export async function api<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const res = await fetch("/api/app" + path, {
    method: init.method ?? "GET",
    headers: init.body === undefined ? undefined : { "content-type": "application/json" },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    credentials: "same-origin",
  });
  if (res.status === 204) return undefined as T;
  const data = (res.headers.get("content-type") ?? "").includes("json") ? await res.json() : null;
  if (!res.ok) throw new ApiError(res.status, data?.error ?? "error", data?.detail);
  return data as T;
}

/** Raw upload of a file's bytes to the URL an upload session returned. */
export async function putFile<T>(url: string, file: Blob, progress?: (percent: number) => void): Promise<T> {
  if (!progress) {
    const res = await fetch(url, {
      method: "PUT",
      headers: { "content-type": file.type || "application/octet-stream" },
      body: file,
      credentials: "same-origin",
    });
    const data = (res.headers.get("content-type") ?? "").includes("json") ? await res.json() : null;
    if (!res.ok) throw new ApiError(res.status, data?.error ?? "error", data?.detail);
    return data as T;
  }
  // fetch cannot report upload progress; XMLHttpRequest can, with the same request.
  return new Promise<T>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", url);
    xhr.withCredentials = true;
    xhr.setRequestHeader("content-type", file.type || "application/octet-stream");
    xhr.upload.onprogress = (e) => e.lengthComputable && progress((e.loaded / e.total) * 100);
    xhr.onerror = () => reject(new ApiError(0, "network"));
    xhr.onload = () => {
      const json = (xhr.getResponseHeader("content-type") ?? "").includes("json");
      let data = null;
      try {
        data = json && xhr.responseText ? JSON.parse(xhr.responseText) : null;
      } catch {}
      if (xhr.status < 200 || xhr.status >= 300) reject(new ApiError(xhr.status, data?.error ?? "error", data?.detail));
      else resolve(data as T);
    };
    xhr.send(file);
  });
}

export const roleNames: Record<string, string> = {
  owner: "Propietario",
  admin: "Administrador",
  editor: "Editor",
  reader: "Lector",
};

export const errorText: Record<string, string> = {
  forbidden: "Tu rol no permite esta acción.",
  not_found: "No existe o no pertenece a este espacio.",
  last_owner: "El espacio necesita al menos un propietario.",
  stale_revision: "Otra persona publicó cambios. Recarga antes de guardar.",
  no_such_draft: "El borrador cambió. Recarga para ver la versión actual.",
  invalid_email: "Escribe un correo válido.",
  invalid_parameters: "Hay valores fuera de rango.",
  invalid_key: "La clave admite minúsculas, números y guiones.",
  invalid_label: "La etiqueta debe tener entre 1 y 80 caracteres.",
  invitation_invalid: "La invitación no existe.",
  invitation_used: "Esta invitación ya se usó.",
  invitation_expired: "La invitación venció. Pide una nueva.",
  invitation_revoked: "La invitación fue revocada.",
  invitation_wrongrecipient: "La invitación es para otro correo. Entra con la cuenta invitada.",
  invitation_unverifiedemail: "Tu correo no está verificado por Google.",
  origin: "Solicitud rechazada por origen.",
  invalid_filename: "El nombre del archivo no es válido.",
  unsupported_format: "La biblioteca acepta PDF, DOCX, XLSX e imágenes PNG, JPEG o TIFF.",
  invalid_size: "El archivo está vacío.",
  too_large: "El archivo supera el tamaño máximo del espacio.",
  invalid_format: "El contenido del archivo no corresponde a su extensión.",
  size_mismatch: "La carga se interrumpió. Vuelve a intentarlo.",
  upload_expired: "La carga venció. Vuelve a elegir el archivo.",
  upload_closed: "Esa carga ya terminó.",
  upload_changed: "El archivo cambió durante la carga. Vuelve a intentarlo.",
  upload_empty: "No llegaron los bytes del archivo.",
  not_retryable: "Esa importación no se puede reintentar.",
  document_in_trash: "Ese documento está en la papelera. Restáuralo antes de añadirle revisiones.",
  already_in_trash: "Ese documento ya está en la papelera.",
  not_in_trash: "Ese documento ya no está en la papelera.",
  ingestion_running: "El documento se está procesando. Inténtalo de nuevo en unos segundos.",
  source_disabled: "Esa fuente está deshabilitada. Un administrador puede habilitarla en Fuentes.",
  source_not_authorized: "Esa fuente necesita autorización. Un administrador puede autorizarla en Fuentes.",
  source_unavailable: "La fuente no respondió. Las demás fuentes siguen disponibles; inténtalo más tarde.",
  source_rate_limited: "La fuente limitó las solicitudes. Inténtalo en unos minutos.",
  source_item_missing: "El archivo ya no está en la fuente o no se eligió en el selector.",
  source_item_unreadable: "La cuenta conectada no puede leer ese archivo.",
  source_root_unknown: "Esa carpeta no está autorizada en el servidor.",
  invalid_item: "Esa ruta no está permitida dentro de la carpeta.",
  invalid_alias: "El nombre debe tener entre 1 y 80 caracteres.",
  invalid_provider: "Ese tipo de fuente no existe.",
  provider_not_configured: "Esta instancia no tiene Google Drive configurado.",
  sources_key_missing: "Falta la clave que cifra las credenciales de las fuentes (Folio__Sources__Key).",
  not_supported: "Esa fuente no admite esta acción.",
  request_conflict: "Esa solicitud pertenece a otra persona.",
  invalid_name: "El nombre debe tener entre 1 y 80 caracteres.",
  invalid_scope: "Elige al menos un permiso.",
  invalid_grace: "El periodo de gracia debe estar entre 0 y 168 horas.",
  model_unavailable: "Esta instancia no tiene configurado ese modelo de embeddings.",
  already_active: "Ese modelo ya es el índice activo del espacio.",
  run_in_progress: "Ya hay una reindexación en curso en este espacio.",
  run_closed: "Esa reindexación ya terminó.",
  no_previous_index: "No hay un índice anterior al que volver.",
  index_model_unavailable: "El modelo del índice de este espacio no está configurado en la instancia.",
  unknown_folder: "Esa carpeta no existe o está inactiva.",
  unknown_parent: "La carpeta superior no existe en este espacio.",
  folder_cycle: "Una carpeta no puede quedar dentro de sí misma ni de una subcarpeta suya.",
  folder_too_deep: "Se alcanzó la profundidad máxima de carpetas.",
  invalid_parent: "Solo las carpetas pueden tener carpeta superior.",
  invalid_documents: "Elige entre 1 y 100 documentos.",
  invalid_state: "Ese estado no existe.",
  document_from_source: "Este documento viene de una fuente: reimpórtalo desde ella para crear una revisión.",
};

export const describe = (e: unknown) =>
  e instanceof ApiError ? (errorText[e.code] ?? `Error ${e.status}`) : "No se pudo conectar con el servidor.";

export const dateTime = (iso: string) =>
  new Date(iso).toLocaleString("es", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" });

/** Codes stored by the ingestion worker. Never document content. */
export const jobErrorText: Record<string, string> = {
  invalid_pdf: "El PDF no se puede leer.",
  too_many_pages: "Supera el máximo de páginas de la instancia.",
  limits_exceeded: "Superó el tiempo o la memoria permitidos al leerlo.",
  no_text_layer: "No tiene texto seleccionable.",
  no_text: "No se encontró texto, ni siquiera con OCR.",
  invalid_file: "El archivo no se puede leer o no es del formato que indica su extensión.",
  macros_present: "El archivo contiene macros. Guárdalo sin macros (DOCX o XLSX) y vuelve a subirlo.",
  archive_too_large: "El archivo descomprimido supera los límites de la instancia.",
  render_failed: "No se pudo generar la vista fija del documento.",
  too_many_cells: "El libro supera el máximo de celdas de la instancia.",
  unsupported_format: "Ese formato no está habilitado en esta instancia.",
  hash_mismatch: "El archivo guardado no coincide con el cargado.",
  object_missing: "No se encontró el archivo guardado.",
  attempts_exhausted: "Se agotaron los intentos.",
  permission_revoked: "Se retiró el permiso de quien lo cargó.",
};
export const jobError = (code?: string | null) =>
  (code && jobErrorText[code]) ?? "La importación falló. Puedes reintentarla.";
