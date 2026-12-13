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
};

export const describe = (e: unknown) =>
  e instanceof ApiError ? (errorText[e.code] ?? `Error ${e.status}`) : "No se pudo conectar con el servidor.";

export const dateTime = (iso: string) =>
  new Date(iso).toLocaleString("es", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" });
