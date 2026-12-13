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
export async function putFile<T>(url: string, file: Blob): Promise<T> {
  const res = await fetch(url, {
    method: "PUT",
    headers: { "content-type": file.type || "application/pdf" },
    body: file,
    credentials: "same-origin",
  });
  const data = (res.headers.get("content-type") ?? "").includes("json") ? await res.json() : null;
  if (!res.ok) throw new ApiError(res.status, data?.error ?? "error", data?.detail);
  return data as T;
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
  unsupported_format: "Por ahora la biblioteca acepta PDF. DOCX, XLSX e imágenes llegan en H2.2.",
  invalid_size: "El archivo está vacío.",
  too_large: "El archivo supera el tamaño máximo del espacio.",
  invalid_format: "El archivo no es un PDF, aunque su nombre lo diga.",
  size_mismatch: "La carga se interrumpió. Vuelve a intentarlo.",
  upload_expired: "La carga venció. Vuelve a elegir el archivo.",
  upload_closed: "Esa carga ya terminó.",
  upload_changed: "El archivo cambió durante la carga. Vuelve a intentarlo.",
  upload_empty: "No llegaron los bytes del archivo.",
  not_retryable: "Esa importación no se puede reintentar.",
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
  no_text_layer: "No tiene texto seleccionable. El OCR llega en H2.2.",
  hash_mismatch: "El archivo guardado no coincide con el cargado.",
  object_missing: "No se encontró el archivo guardado.",
  attempts_exhausted: "Se agotaron los intentos.",
  permission_revoked: "Se retiró el permiso de quien lo cargó.",
};
export const jobError = (code?: string | null) =>
  (code && jobErrorText[code]) ?? "La importación falló. Puedes reintentarla.";
