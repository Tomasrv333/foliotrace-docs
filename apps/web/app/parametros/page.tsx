"use client";
import { useCallback, useEffect, useState } from "react";
import { ApiError, api, dateTime, describe } from "../api";
import { useSession } from "../session";
import { SkeletonRows } from "../ui";

type Value = string | number;
type Definition = {
  key: string;
  title: string;
  effect: string;
  kind: "integer" | "number" | "choice" | "text";
  default: Value;
  min?: number;
  max?: number;
  choices?: string[];
  maxLength?: number;
};
type Revision = {
  number: number;
  state: string;
  settings: Record<string, Value>;
  basedOn?: number;
  createdBy?: string;
  publishedBy?: string;
  publishedAt?: string;
  createdAt: string;
};
type State = {
  definitions: Definition[];
  active: { number: number; settings: Record<string, Value> };
  draft: Revision | null;
  history: Revision[];
};

const choiceNames: Record<string, string> = {
  space: "Todo el espacio",
  folder: "Carpeta actual",
  document: "Documento actual",
  disabled: "Deshabilitada",
  suggest: "Sugerir",
  confirm: "Pedir confirmación",
  execute: "Ejecutar",
};

export default function ParametersPage() {
  const { space, can } = useSession();
  const [state, setState] = useState<State | null>(null);
  const [values, setValues] = useState<Record<string, Value>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [message, setMessage] = useState("");
  const base = `/spaces/${space.id}/parameters`;
  const writable = can("parameters.write");
  const publisher = can("parameters.publish");

  const load = useCallback(async () => {
    try {
      const s = await api<State>(base);
      setState(s);
      setValues({ ...(s.draft?.settings ?? s.active.settings) });
      setErrors({});
    } catch (e) {
      setMessage(describe(e));
    }
  }, [base]);
  useEffect(() => {
    load();
  }, [load]);

  async function run(work: () => Promise<unknown>, done: string) {
    try {
      await work();
      await load();
      setMessage(done);
    } catch (e) {
      if (e instanceof ApiError && e.code === "invalid_parameters" && Array.isArray(e.detail))
        setErrors(Object.fromEntries((e.detail as { key: string; code: string }[]).map((x) => [x.key, x.code])));
      setMessage(describe(e));
    }
  }

  if (!state) return <h1>Parámetros</h1>;
  const dirty = state.definitions.some((d) => values[d.key] !== (state.draft?.settings ?? state.active.settings)[d.key]);
  return (
    <>
      <h1>Parámetros</h1>
      <p className="lead">
        Revisión activa <b>{state.active.number || "predeterminada"}</b>
        {state.history[0]?.publishedBy && ` · publicada por ${state.history[0].publishedBy}`}
        {state.draft && ` · borrador ${state.draft.number} pendiente de publicar`}
      </p>
      {!writable && <p className="hint">Solo lectura: los cambios requieren permisos de administración.</p>}
      {message && (
        <p role="status" className="notice">
          {message}
        </p>
      )}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          run(
            () => api(`${base}/draft`, { method: "PUT", body: { basedOn: state.active.number, settings: values } }),
            "Borrador guardado.",
          );
        }}
      >
        <fieldset disabled={!writable} className="settings">
          <legend className="sr-only">Valores</legend>
          {state.definitions.map((d) => {
            const id = "p-" + d.key.replace(/\W/g, "-");
            const v = values[d.key] ?? d.default;
            const set = (x: Value) => setValues({ ...values, [d.key]: x });
            return (
              <div className="row setting" key={d.key}>
                <div>
                  <label htmlFor={id}>
                    <b>{d.title}</b>
                  </label>
                  <small id={id + "-effect"}>
                    {d.effect}
                    {d.min !== undefined && d.min !== null && ` Entre ${d.min} y ${d.max}.`}
                  </small>
                  {errors[d.key] && (
                    <small className="error" role="alert">
                      Valor no admitido ({errors[d.key]}).
                    </small>
                  )}
                </div>
                {d.kind === "choice" ? (
                  <select id={id} className="field" aria-describedby={id + "-effect"} value={String(v)} onChange={(e) => set(e.target.value)}>
                    {d.choices!.map((c) => (
                      <option key={c} value={c}>
                        {choiceNames[c] ?? c}
                      </option>
                    ))}
                  </select>
                ) : d.kind === "text" ? (
                  <textarea
                    id={id}
                    className="field"
                    aria-describedby={id + "-effect"}
                    maxLength={d.maxLength}
                    value={String(v)}
                    onChange={(e) => set(e.target.value)}
                  />
                ) : (
                  <input
                    id={id}
                    className="field number"
                    type="number"
                    aria-describedby={id + "-effect"}
                    aria-invalid={!!errors[d.key]}
                    step={d.kind === "integer" ? 1 : 0.01}
                    value={v}
                    onChange={(e) => set(e.target.value === "" ? "" : Number(e.target.value))}
                  />
                )}
              </div>
            );
          })}
        </fieldset>
        {writable && (
          <div className="actions">
            <button className="secondary" disabled={!dirty}>
              Guardar borrador
            </button>
            {publisher && state.draft && !dirty && (
              <button
                type="button"
                className="primary"
                onClick={() =>
                  run(() => api(`${base}/publish`, { method: "POST", body: { draft: state.draft!.number } }), "Revisión publicada.")
                }
              >
                Publicar borrador {state.draft.number}
              </button>
            )}
          </div>
        )}
      </form>
      {state.history.length > 0 && (
        <>
          <h2 className="subhead">Historial</h2>
          <div className="settings">
            {state.history.map((r) => (
              <div className="row setting" key={r.number}>
                <div>
                  <b>Revisión {r.number}</b>
                  <small>
                    {r.publishedAt ? dateTime(r.publishedAt) : dateTime(r.createdAt)} · {r.publishedBy ?? r.createdBy}
                  </small>
                </div>
                <span className="value" data-state={r.state === "published" ? "accepted" : "expired"}>
                  {r.state === "published" ? "Activa" : "Retirada"}
                </span>
                {publisher && r.state !== "published" && (
                  <button
                    className="secondary"
                    onClick={() =>
                      run(
                        () => api(`${base}/rollback`, { method: "POST", body: { to: r.number, current: state.active.number } }),
                        `Se restauraron los valores de la revisión ${r.number}.`,
                      )
                    }
                  >
                    Restaurar
                  </button>
                )}
              </div>
            ))}
          </div>
        </>
      )}
      {!state && <SkeletonRows rows={4} variant="card" label="Cargando los parámetros…" />}
    </>
  );
}
