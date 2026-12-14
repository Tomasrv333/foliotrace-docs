"use client";
import { useCallback, useEffect, useState } from "react";
import { Plus, History } from "lucide-react";
import { api, dateTime, describe, errorText } from "../api";
import { useSession } from "../session";
import { OriginIcon, sourceErrorText, stateText, type Connection, type SourceList } from "../sources";
import { SkeletonRows } from "../ui";

type Event = { id: number; at: string; actorEmail: string | null; action: string; detail: Record<string, unknown> };
const actionText: Record<string, string> = {
  "source.created": "Conexión creada",
  "source.renamed": "Nombre cambiado",
  "source.disabled": "Deshabilitada",
  "source.enabled": "Habilitada",
  "source.authorized": "Autorizada",
  "source.disconnected": "Desconectada",
  "source.authorization_revoked": "Acceso retirado en Google",
  "source.failed": "Error",
  "source.imported": "Documento importado",
  "source.reimported": "Nueva revisión importada",
  "source.reused": "Reimportación sin cambios",
};

export default function Sources() {
  const { space, can } = useSession();
  const [data, setData] = useState<SourceList | null>(null);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [draft, setDraft] = useState({ provider: "", alias: "", root: "" });
  const [activity, setActivity] = useState<Record<string, Event[]>>({});
  const [renaming, setRenaming] = useState<Record<string, string>>({});
  const base = `/spaces/${space.id}/sources`;
  const manage = can("sources.manage");

  const load = useCallback(
    () =>
      api<SourceList>(base)
        .then((d) => {
          setData(d);
          setDraft((x) => (x.provider ? x : { ...x, provider: d.providers.find((p) => p.available)?.key ?? "", root: d.providers.find((p) => p.roots?.length)?.roots?.[0] ?? "" }));
        })
        .catch((e) => setError(describe(e))),
    [base],
  );
  useEffect(() => {
    load();
    // Return from Google consent.
    const q = new URLSearchParams(location.search);
    if (q.get("autorizada")) setMessage("Google Drive quedó autorizado. Ya se pueden elegir archivos para importar.");
    const code = q.get("error");
    if (code) setError(sourceErrorText[code] ?? errorText[code] ?? "No se pudo completar la autorización.");
    if (q.size) history.replaceState(null, "", location.pathname);
  }, [load]);

  async function act(run: () => Promise<unknown>, done: string) {
    setError("");
    try {
      await run();
      setMessage(done);
      await load();
    } catch (e) {
      setMessage("");
      setError(describe(e));
    }
  }

  async function authorize(c: Connection) {
    setError("");
    try {
      const { url } = await api<{ url: string }>(`${base}/${c.id}/authorize`, { method: "POST", body: {} });
      location.assign(url);
    } catch (e) {
      setError(describe(e));
    }
  }

  async function toggleActivity(c: Connection) {
    if (activity[c.id]) return setActivity(({ [c.id]: _, ...rest }) => rest);
    try {
      const events = await api<Event[]>(`${base}/${c.id}/activity`);
      setActivity((a) => ({ ...a, [c.id]: events }));
    } catch (e) {
      setError(describe(e));
    }
  }

  const provider = data?.providers.find((p) => p.key === draft.provider);
  return (
    <>
      <h1>Fuentes</h1>
      <p className="lead">
        De dónde llegan los documentos de {space.name}. Importar crea una copia en la biblioteca con su procedencia; el
        original conserva sus permisos y los cambios del gestor no se publican en la fuente.
      </p>
      {!manage && (
        <p className="hint">Puedes ver las fuentes del espacio. Conectarlas, autorizarlas o deshabilitarlas requiere el permiso de un administrador.</p>
      )}
      {message && (
        <p role="status" className="notice">
          {message}
        </p>
      )}
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      <div className="settings sources" aria-label="Conexiones">
        <div className="row setting source-row">
          <div>
            <b className="source-name">
              <OriginIcon kind="library" /> Biblioteca propia
            </b>
            <small>Cargas directas · {data?.library.documents ?? "…"} documentos</small>
          </div>
          <span className="value" data-state="accepted">
            Activa
          </span>
        </div>
        {data?.connections.map((c) => {
          const name = renaming[c.id];
          return (
            <div className="row setting source-row" key={c.id} role="group" aria-label={c.alias}>
              <div>
                {name === undefined ? (
                  <b className="source-name">
                    <OriginIcon kind={c.provider} /> {c.alias}
                  </b>
                ) : (
                  <form
                    className="tools inline-form"
                    onSubmit={(e) => {
                      e.preventDefault();
                      act(() => api(`${base}/${c.id}`, { method: "PATCH", body: { alias: name } }), "Nombre guardado.").then(() =>
                        setRenaming(({ [c.id]: _, ...rest }) => rest),
                      );
                    }}
                  >
                    <input className="field grow" aria-label={`Nombre de ${c.alias}`} maxLength={80} required value={name}
                      onChange={(e) => setRenaming({ ...renaming, [c.id]: e.target.value })} />
                    <button className="secondary">Guardar</button>
                  </form>
                )}
                <small>
                  {c.providerName}
                  {c.account ? ` · ${c.account}` : ""}
                  {c.root ? ` · carpeta «${c.root}» (solo lectura)` : ""} · {c.items} {c.items === 1 ? "documento" : "documentos"}
                  {c.lastUsedAt ? ` · última importación ${dateTime(c.lastUsedAt)}` : ""}
                </small>
                {c.lastError && (
                  <small className="error">
                    {sourceErrorText[c.lastError] ?? errorText[c.lastError] ?? "La fuente tuvo un error."}
                    {c.lastErrorAt ? ` (${dateTime(c.lastErrorAt)})` : ""}
                  </small>
                )}
              </div>
              <span className="value" data-state={c.state === "active" ? "accepted" : "revoked"}>
                {stateText[c.state]}
              </span>
              {manage && (
                <div className="source-actions">
                  {c.provider === "google-drive" && c.state !== "disabled" && (
                    <button className={c.state === "active" ? "secondary" : "primary"} onClick={() => authorize(c)}>
                      {c.authorizedAt ? "Reautorizar" : "Autorizar"}
                    </button>
                  )}
                  {c.state === "disabled" || c.state === "disconnected" ? (
                    <button className="secondary" onClick={() => act(() => api(`${base}/${c.id}`, { method: "PATCH", body: { enabled: true } }), `«${c.alias}» habilitada.`)}>
                      Habilitar
                    </button>
                  ) : (
                    <button className="secondary" onClick={() => act(() => api(`${base}/${c.id}`, { method: "PATCH", body: { enabled: false } }), `«${c.alias}» deshabilitada. Las copias importadas siguen en la biblioteca.`)}>
                      Deshabilitar
                    </button>
                  )}
                  {c.provider === "google-drive" && c.authorizedAt && c.state !== "disconnected" && (
                    <button className="secondary danger" onClick={() => act(() => api(`${base}/${c.id}/disconnect`, { method: "POST" }), `«${c.alias}» desconectada. Se revocó el acceso; las copias siguen en la biblioteca.`)}>
                      Desconectar
                    </button>
                  )}
                  <button className="secondary" onClick={() => setRenaming({ ...renaming, [c.id]: c.alias })} disabled={name !== undefined}>
                    Renombrar
                  </button>
                  <button className="secondary" aria-expanded={!!activity[c.id]} aria-label={`Actividad de ${c.alias}`} title="Actividad" onClick={() => toggleActivity(c)}>
                    <History />
                  </button>
                </div>
              )}
              {activity[c.id] && (
                <ol className="activity" aria-label={`Actividad de ${c.alias}`}>
                  {activity[c.id].map((e) => (
                    <li key={e.id}>
                      <time>{dateTime(e.at)}</time> {actionText[e.action] ?? e.action}
                      {e.actorEmail ? ` · ${e.actorEmail}` : ""}
                      {typeof e.detail.error === "string" ? ` · ${e.detail.error}` : ""}
                    </li>
                  ))}
                  {!activity[c.id].length && <li>Sin actividad.</li>}
                </ol>
              )}
            </div>
          );
        })}
      </div>
      {manage && data && (
        <form
          className="tools inline-form add-source"
          aria-label="Nueva conexión"
          onSubmit={(e) => {
            e.preventDefault();
            act(
              () =>
                api(base, {
                  method: "POST",
                  body: { provider: draft.provider, alias: draft.alias, root: draft.provider === "local-folder" ? draft.root : undefined },
                }),
              draft.provider === "google-drive"
                ? `«${draft.alias}» creada. Autorízala para elegir archivos de Drive.`
                : `«${draft.alias}» creada.`,
            ).then(() => setDraft({ ...draft, alias: "" }));
          }}
        >
          <select className="field" aria-label="Tipo de fuente" value={draft.provider} onChange={(e) => setDraft({ ...draft, provider: e.target.value })}>
            {data.providers.map((p) => (
              <option key={p.key} value={p.key} disabled={!p.available}>
                {p.name}
                {p.simulated ? " (simulado)" : ""}
                {p.available ? "" : " · no configurado"}
              </option>
            ))}
          </select>
          {draft.provider === "local-folder" && (
            <select className="field" aria-label="Carpeta autorizada" value={draft.root} onChange={(e) => setDraft({ ...draft, root: e.target.value })}>
              {provider?.roots?.map((r) => (
                <option key={r} value={r}>
                  {r}
                </option>
              ))}
            </select>
          )}
          <input className="field grow" aria-label="Nombre de la conexión" placeholder="Nombre visible, p. ej. Drive de Finanzas" maxLength={80} required
            value={draft.alias} onChange={(e) => setDraft({ ...draft, alias: e.target.value })} />
          <button className="primary" disabled={!provider?.available}>
            <Plus /> Conectar
          </button>
        </form>
      )}
      {!data && !error && <SkeletonRows rows={3} variant="card" label="Cargando las fuentes…" />}
    </>
  );
}
