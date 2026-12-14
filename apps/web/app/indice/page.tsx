"use client";
import { useCallback, useEffect, useState } from "react";
import { RefreshCw, Undo2, X, Zap } from "lucide-react";
import { api, dateTime, describe } from "../api";
import { useSession } from "../session";
import { SkeletonRows } from "../ui";

type Run = {
  id: string;
  model: string;
  fromModel?: string;
  purpose: "reindex" | "rollback";
  state: "queued" | "running" | "ready" | "active" | "replaced" | "cancelled" | "failed";
  activate: boolean;
  total: number;
  done: number;
  error?: string;
  createdAt: string;
  readyAt?: string;
  activatedAt?: string;
  requestedBy?: string;
};
type Model = { name: string; active: boolean; isDefault: boolean; floor: number; kind: "model" | "test-double" };
type Index = {
  active: { model: string; previous?: string; activatedAt?: string; fragments: number; available: boolean };
  prepared: { model: string; vectors: number; available: boolean }[];
  models: Model[];
  floor: { revision: number; configured: number; effective: number };
  progress?: { run: string; model: string; total: number; done: number; missing: number } | null;
  runs: Run[];
};

const stateNames: Record<Run["state"], string> = {
  queued: "En cola",
  running: "Preparando",
  ready: "Listo para activar",
  active: "Activo",
  replaced: "Reemplazado",
  cancelled: "Cancelado",
  failed: "Falló",
};
const errorNames: Record<string, string> = {
  embedder_missing: "el worker no tiene configurado ese modelo",
};
const percent = (done: number, total: number) => (total ? Math.floor((done * 100) / total) : 100);

export default function IndexPage() {
  const { space, can } = useSession();
  const [index, setIndex] = useState<Index | null>(null);
  const [message, setMessage] = useState("");
  const [model, setModel] = useState("");
  const [activate, setActivate] = useState(true);
  const base = `/spaces/${space.id}/index`;
  const manage = can("index.manage");

  const load = useCallback(() => api<Index>(base).then(setIndex).catch((e) => setMessage(describe(e))), [base]);
  useEffect(() => {
    if (manage) load();
  }, [load, manage]);
  const open = index?.runs.find((r) => ["queued", "running", "ready"].includes(r.state));
  // While a run is open the worker advances it in the background: refresh its progress.
  useEffect(() => {
    if (!open) return;
    const timer = setInterval(load, 2000);
    return () => clearInterval(timer);
  }, [open, load]);

  async function act(path: string, body: unknown, done: string) {
    try {
      await api(path, { method: "POST", body });
      setMessage(done);
      await load();
    } catch (e) {
      setMessage(describe(e));
    }
  }

  if (!manage)
    return (
      <>
        <h1>Índice de búsqueda</h1>
        <p className="hint">Solo un propietario o un administrador del espacio cambia el modelo del índice.</p>
      </>
    );
  if (!index) return <h1>Índice de búsqueda</h1>;

  const choices = index.models.filter((m) => !m.active);
  const progress = index.progress;
  const shown = progress ?? (open && { done: open.done, total: open.total });
  return (
    <>
      <div className="heading">
        <h1>Índice de búsqueda</h1>
      </div>
      <p className="lead">
        El índice guarda un vector por fragmento con el modelo de embeddings del espacio. Cambiar de modelo prepara un índice
        nuevo desde el texto ya extraído, sin volver a importar los originales. {space.name} sigue respondiendo con el índice
        activo hasta el cambio, que ocurre de una vez para todo el espacio.
      </p>
      {message && (
        <p role="status" className="notice">
          {message}
        </p>
      )}
      <div className="settings">
        <div className="row setting">
          <div>
            <b>Modelo activo</b>
            <small>
              <code>{index.active.model}</code> · {index.active.fragments} fragmentos
              {index.active.activatedAt && <> · activo desde el {dateTime(index.active.activatedAt)}</>}
              {!index.active.available && <> · esta instancia no lo tiene configurado: la búsqueda no responde</>}
            </small>
          </div>
          <span className="value" data-state="accepted">
            Similitud mínima {index.floor.effective}
          </span>
        </div>
        {index.active.previous && (
          <div className="row setting">
            <div>
              <b>Índice anterior</b>
              <small>
                <code>{index.active.previous}</code> · se conserva para volver atrás; solo se calculan los fragmentos importados
                después del cambio
              </small>
            </div>
            <span className="tools">
              <button
                className="secondary"
                disabled={!!open}
                onClick={() => act(`${base}/rollback`, undefined, "Vuelta atrás en curso: el índice anterior se activará al completarse.")}
              >
                <Undo2 /> Volver al anterior
              </button>
            </span>
          </div>
        )}
        {open && (
          <div className="row setting" aria-live="polite">
            <div>
              <b>
                {open.purpose === "rollback" ? "Volviendo a" : "Preparando"} <code>{open.model}</code>
              </b>
              <small>
                {stateNames[open.state]} · {shown?.done ?? 0} de {shown?.total ?? 0} fragmentos (
                {percent(shown?.done ?? 0, shown?.total ?? 0)} %)
                {open.activate ? " · se activará al terminar" : " · se activa cuando lo pidas"}
                {open.error && <> · reintentando: {errorNames[open.error] ?? open.error}</>}
              </small>
              <progress max={shown?.total || 1} value={shown?.done ?? 0} aria-label="Progreso de la reindexación" />
            </div>
            <span className="tools">
              {!open.activate && (
                <button className="primary" onClick={() => act(`${base}/runs/${open.id}/activate`, undefined, "El índice se activará en cuanto esté completo.")}>
                  <Zap /> {open.state === "ready" ? "Activar ahora" : "Activar al terminar"}
                </button>
              )}
              <button className="secondary" onClick={() => act(`${base}/runs/${open.id}/cancel`, undefined, "Reindexación cancelada. El índice activo no cambió.")}>
                <X /> Cancelar
              </button>
            </span>
          </div>
        )}
      </div>
      {!open && (
        <form
          className="block"
          onSubmit={(ev) => {
            ev.preventDefault();
            act(`${base}/runs`, { model, activate }, "Reindexación en cola.").then(() => setModel(""));
          }}
        >
          <h2 className="subhead">Cambiar de modelo</h2>
          {choices.length ? (
            <fieldset className="scopes">
              <legend>Modelos configurados en esta instancia</legend>
              {choices.map((m) => (
                <label key={m.name}>
                  <input type="radio" name="model" value={m.name} checked={model === m.name} onChange={() => setModel(m.name)} />
                  <span>
                    <b>{m.name}</b>{" "}
                    <small>
                      {m.kind === "test-double" ? "Doble de prueba determinista" : "Modelo de embeddings"} · similitud mínima
                      calibrada {m.floor}
                      {m.isDefault && " · predeterminado de la instancia"}
                    </small>
                  </span>
                </label>
              ))}
            </fieldset>
          ) : (
            <p className="hint">Esta instancia solo tiene configurado el modelo activo. Añade otro en Folio__Embedder__Others.</p>
          )}
          <fieldset className="scopes">
            <legend>Cambio</legend>
            <label>
              <input type="checkbox" checked={activate} onChange={(ev) => setActivate(ev.target.checked)} />
              <span>
                <b>Activar al terminar</b> <small>Si no, el índice queda listo y lo activas tú desde esta página.</small>
              </span>
            </label>
          </fieldset>
          <div className="tools inline-form">
            <button className="primary" disabled={!model}>
              <RefreshCw /> Preparar índice
            </button>
          </div>
        </form>
      )}
      <h2 className="subhead">Historial</h2>
      <div className="settings">
        {index.runs.map((r) => (
          <div className="row setting" key={r.id}>
            <div>
              <b>
                {r.fromModel ?? "—"} → {r.model}
              </b>
              <small>
                {r.purpose === "rollback" ? "Vuelta atrás" : "Reindexación"} pedida el {dateTime(r.createdAt)}
                {r.requestedBy && <> por {r.requestedBy}</>} · {r.done} de {r.total} fragmentos
                {r.activatedAt && <> · activada el {dateTime(r.activatedAt)}</>}
                {r.state === "failed" && r.error && <> · {errorNames[r.error] ?? r.error}</>}
              </small>
            </div>
            <span className="value" data-state={r.state === "active" ? "accepted" : undefined}>
              {stateNames[r.state]}
            </span>
          </div>
        ))}
        {!index.runs.length && <p className="hint">Todavía no hubo cambios de modelo en este espacio.</p>}
      </div>
      {!index && <SkeletonRows rows={3} variant="card" label="Cargando el índice…" />}
    </>
  );
}
