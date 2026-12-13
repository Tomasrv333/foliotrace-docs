"use client";
import { useCallback, useEffect, useState } from "react";
import { Plus } from "lucide-react";
import { api, describe } from "../api";
import { useSession } from "../session";

type Entry = { key: string; label: string; active: boolean; sort: number; parent?: string | null };
type Catalog = { key: string; name: string; entries: Entry[] };

export default function Catalogs() {
  const { space, can } = useSession();
  const [catalogs, setCatalogs] = useState<Catalog[]>([]);
  const [message, setMessage] = useState("");
  const [draft, setDraft] = useState<Record<string, { key: string; label: string; parent?: string }>>({});
  const base = `/spaces/${space.id}/catalogs`;
  const writable = can("catalogs.write");

  const load = useCallback(() => api<Catalog[]>(base).then(setCatalogs).catch((e) => setMessage(describe(e))), [base]);
  useEffect(() => {
    load();
  }, [load]);

  async function save(catalog: string, entry: Entry, done: string) {
    try {
      await api(`${base}/${catalog}/${encodeURIComponent(entry.key)}`, { method: "PUT", body: entry });
      setMessage(done);
      await load();
    } catch (e) {
      setMessage(describe(e));
    }
  }

  return (
    <>
      <h1>Catálogos</h1>
      <p className="lead">
        Valores que eligen personas y herramientas. Desactivar conserva las referencias históricas.
      </p>
      {!writable && <p className="hint">Solo lectura: editar catálogos requiere el permiso de un administrador.</p>}
      {message && (
        <p role="status" className="notice">
          {message}
        </p>
      )}
      {catalogs.map((c) => {
        const d = draft[c.key] ?? { key: "", label: "" };
        return (
          <div key={c.key} role="group" aria-labelledby={"cat-" + c.key} className="block">
            <h2 className="subhead" id={"cat-" + c.key}>
              {c.name} <small>{c.entries.length}</small>
            </h2>
            <div className="settings">
              {c.entries.map((e) => (
                <div className="row setting" key={e.key}>
                  <div>
                    <b>{e.label}</b>
                    <small>
                      <code>{e.key}</code> · orden {e.sort}
                      {e.parent && <> · dentro de {c.entries.find((p) => p.key === e.parent)?.label ?? e.parent}</>}
                    </small>
                  </div>
                  <span className="value" data-state={e.active ? "accepted" : "revoked"}>
                    {e.active ? "Activa" : "Inactiva"}
                  </span>
                  {writable && (
                    <button
                      className="secondary"
                      onClick={() => save(c.key, { ...e, active: !e.active }, e.active ? "Entrada desactivada." : "Entrada activada.")}
                    >
                      {e.active ? "Desactivar" : "Activar"}
                    </button>
                  )}
                </div>
              ))}
              {!c.entries.length && <p className="hint">Sin entradas.</p>}
            </div>
            {writable && (
              <form
                className="tools inline-form"
                onSubmit={(ev) => {
                  ev.preventDefault();
                  save(c.key, { key: d.key, label: d.label, active: true, sort: c.entries.length, parent: d.parent || null }, "Entrada guardada.").then(() =>
                    setDraft({ ...draft, [c.key]: { key: "", label: "" } }),
                  );
                }}
              >
                <input
                  className="field"
                  aria-label={`Clave nueva en ${c.name}`}
                  placeholder="clave-estable"
                  pattern="[a-z0-9][a-z0-9\-]{0,62}"
                  required
                  value={d.key}
                  onChange={(ev) => setDraft({ ...draft, [c.key]: { ...d, key: ev.target.value } })}
                />
                <input
                  className="field grow"
                  aria-label={`Etiqueta nueva en ${c.name}`}
                  placeholder="Etiqueta visible"
                  maxLength={80}
                  required
                  value={d.label}
                  onChange={(ev) => setDraft({ ...draft, [c.key]: { ...d, label: ev.target.value } })}
                />
                {c.key === "folders" && c.entries.length > 0 && (
                  <select
                    className="field"
                    aria-label="Carpeta superior"
                    value={d.parent ?? ""}
                    onChange={(ev) => setDraft({ ...draft, [c.key]: { ...d, parent: ev.target.value } })}
                  >
                    <option value="">En la raíz</option>
                    {c.entries.filter((e) => e.active).map((e) => (
                      <option key={e.key} value={e.key}>
                        Dentro de {e.label}
                      </option>
                    ))}
                  </select>
                )}
                <button className="primary">
                  <Plus /> Añadir
                </button>
              </form>
            )}
          </div>
        );
      })}
    </>
  );
}
