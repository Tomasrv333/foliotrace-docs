"use client";
import { Cloud, FolderOpen, Library } from "lucide-react";

/** H2.3 · external sources as the API describes them. Credentials never reach the browser. */
export type Provider = "google-drive" | "local-folder";
export type Connection = {
  id: string;
  provider: Provider;
  providerName: string;
  alias: string;
  state: "needs_authorization" | "active" | "disabled" | "disconnected";
  account: string | null;
  root: string | null;
  items: number;
  capabilities: { browse: boolean; pick: boolean; originalLink: boolean };
  canImport: boolean;
  lastUsedAt: string | null;
  createdAt: string;
  authorizedAt: string | null;
  lastError: string | null;
  lastErrorAt: string | null;
};
export type ProviderInfo = { key: Provider; name: string; available: boolean; simulated: boolean; roots: string[] | null };
export type SourceList = { library: { name: string; documents: number }; providers: ProviderInfo[]; connections: Connection[] };
export type Origin = {
  kind: "library" | Provider;
  connection: string | null;
  provider: Provider | null;
  name: string;
  connectionState: Connection["state"] | null;
  availability: "available" | "missing" | "unreadable" | null;
  link: string | null;
  importedAt: string | null;
  item: string | null;
};
export type Provenance = {
  provider: Provider;
  connection: string;
  alias: string;
  account: string | null;
  item: string;
  name: string;
  link: string | null;
  sourceMime: string;
  storedMime: string;
  exported: boolean;
  revision: string | null;
  sha256: string;
  size: number;
};
export type Imported = {
  request: string;
  document: string;
  version: string;
  label: string;
  job: string | null;
  reused: boolean;
  outcome: "new_document" | "new_version" | "reuse_version";
  provenance: Provenance;
};

export const stateText: Record<Connection["state"], string> = {
  active: "Activa",
  needs_authorization: "Requiere autorización",
  disabled: "Deshabilitada",
  disconnected: "Desconectada",
};

/** Codes the API records on a connection or answers on an import. Never content. */
export const sourceErrorText: Record<string, string> = {
  source_unavailable: "La fuente no respondió. Las demás fuentes y las copias importadas siguen disponibles.",
  source_rate_limited: "La fuente limitó las solicitudes. Inténtalo en unos minutos.",
  source_error: "La fuente tuvo un error reciente.",
  source_token_rejected: "La fuente rechazó la autorización.",
  authorization_revoked: "Se retiró el acceso en Google. Autoriza de nuevo para importar.",
  authorization_denied: "No se concedió el acceso en Google.",
  authorization_failed: "No se pudo completar la autorización. Vuelve a intentarlo.",
  scope_missing: "Google no concedió acceso a los archivos elegidos (drive.file).",
};

/** How the origin of a copy reads in the library: the connection, and whether the original is still reachable. */
export function originNote(o: Origin): string | null {
  if (o.kind === "library") return null;
  if (o.availability === "missing") return "El original ya no está en la fuente";
  if (o.availability === "unreadable") return "Sin acceso al original";
  if (o.connectionState === "disconnected") return "Fuente desconectada · copia disponible";
  if (o.connectionState === "disabled") return "Fuente deshabilitada · copia disponible";
  if (o.connectionState === "needs_authorization") return "Fuente sin autorizar · copia disponible";
  return null;
}

export function OriginIcon({ kind }: { kind: Origin["kind"] }) {
  if (kind === "google-drive") return <Cloud aria-hidden="true" />;
  if (kind === "local-folder") return <FolderOpen aria-hidden="true" />;
  return <Library aria-hidden="true" />;
}
