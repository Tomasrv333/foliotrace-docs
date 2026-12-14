"use client";
import { useEffect, useState } from "react";
import { api, dateTime, describe } from "../api";
import { useSession } from "../session";
import { SkeletonRows } from "../ui";

type Event = { id: number; at: string; actorEmail?: string; action: string; target?: string };

const actions: Record<string, string> = {
  "space.created": "Espacio creado",
  "invitation.created": "Invitación creada",
  "invitation.accepted": "Invitación aceptada",
  "invitation.revoked": "Invitación revocada",
  "member.role_changed": "Rol cambiado",
  "member.removed": "Acceso retirado",
  "catalog.created": "Entrada de catálogo creada",
  "catalog.updated": "Entrada de catálogo modificada",
  "parameters.draft_saved": "Borrador de parámetros guardado",
  "parameters.published": "Parámetros publicados",
  "parameters.rolled_back": "Parámetros restaurados",
  "service_client.created": "Integración creada",
  "service_client.rotated": "Secreto de integración rotado",
  "service_client.revoked": "Integración revocada",
  "document.moved": "Documento movido",
  "ingestion.retried": "Importación reintentada",
  "retention.conversations_purged": "Conversaciones borradas por retención",
  "document.trashed": "Documento movido a la papelera",
  "document.restored": "Documento restaurado de la papelera",
  "document.purged": "Documento eliminado definitivamente",
  "retention.documents_purged": "Papelera vaciada por retención",
};

export default function Audit() {
  const { space } = useSession();
  const [events, setEvents] = useState<Event[] | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    api<Event[]>(`/spaces/${space.id}/audit`).then(setEvents).catch((e) => setError(describe(e)));
  }, [space.id]);
  return (
    <>
      <div className="heading">
        <h1>Auditoría</h1>
        {events && <span>{events.length}</span>}
      </div>
      <p className="lead">Cambios administrativos de {space.name}, del más reciente al más antiguo.</p>
      {error && <p role="alert">{error}</p>}
      <div className="settings">
        {events?.map((e) => (
          <div className="row setting" key={e.id}>
            <div>
              <b>{actions[e.action] ?? e.action}</b>
              <small>
                {e.actorEmail ?? "Operador"} · <code>{e.target}</code>
              </small>
            </div>
            <span className="value date">{dateTime(e.at)}</span>
          </div>
        ))}
      </div>
      {!events && !error && <SkeletonRows rows={8} variant="line" label="Cargando la auditoría…" />}
    </>
  );
}
