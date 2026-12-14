"use client";
import { useCallback, useEffect, useState } from "react";
import { Copy, KeyRound, Plus, X } from "lucide-react";
import { api, dateTime, describe } from "../api";
import { useSession } from "../session";
import { SkeletonRows } from "../ui";

type Client = {
  id: string;
  name: string;
  scopes: string[];
  createdAt: string;
  rotatedAt?: string;
  previousValidUntil?: string;
  lastUsedAt?: string;
  state: "active" | "revoked";
};
type Secret = { clientId: string; clientSecret: string; name: string; previousValidUntil?: string | null };

const scopeNames: Record<string, [string, string]> = {
  "documents.read": ["Leer documentos", "Lista documentos y versiones del espacio (intranet, ERP)."],
  "search.query": ["Buscar con citas", "Pregunta sobre los documentos y recibe fragmentos citados (bots)."],
};

export default function Integrations() {
  const { space, can } = useSession();
  const [clients, setClients] = useState<Client[] | null>(null);
  const [message, setMessage] = useState("");
  const [secret, setSecret] = useState<Secret | null>(null);
  const [name, setName] = useState("");
  const [scopes, setScopes] = useState<string[]>(["documents.read"]);
  const base = `/spaces/${space.id}/service-clients`;
  const manage = can("integrations.manage");

  const load = useCallback(() => api<Client[]>(base).then(setClients).catch((e) => setMessage(describe(e))), [base]);
  useEffect(() => {
    if (manage) load();
  }, [load, manage]);

  async function act(path: string, body: unknown, done: string, show?: (r: Secret) => Secret) {
    try {
      const r = await api<Secret>(path, { method: "POST", body });
      if (show) setSecret(show(r));
      setMessage(done);
      await load();
    } catch (e) {
      setMessage(describe(e));
    }
  }

  if (!manage)
    return (
      <>
        <h1>Integraciones</h1>
        <p className="hint">Solo un propietario del espacio administra las identidades de servicio.</p>
      </>
    );

  return (
    <>
      <div className="heading">
        <h1>Integraciones</h1>
        {clients && <span>{clients.filter((c) => c.state === "active").length}</span>}
      </div>
      <p className="lead">
        Identidades de servicio para sistemas externos. Cada una pertenece solo a {space.name}, tiene permisos de lectura
        acotados y obtiene tokens de 10 minutos con su secreto (API <code>/api/v1</code>).
      </p>
      {message && (
        <p role="status" className="notice">
          {message}
        </p>
      )}
      {secret && (
        <div className="once" role="region" aria-label="Secreto de la integración">
          <p>
            Secreto de <b>{secret.name}</b>. Se muestra una sola vez: guárdalo en el gestor de secretos del sistema que lo usará.
            {secret.previousValidUntil && <> El secreto anterior sigue válido hasta el {dateTime(secret.previousValidUntil)}.</>}
          </p>
          <code>client_id={secret.clientId}</code>
          <code>client_secret={secret.clientSecret}</code>
          <button className="secondary" onClick={() => navigator.clipboard?.writeText(secret.clientSecret)}>
            <Copy /> Copiar secreto
          </button>
          <button aria-label="Ocultar secreto" onClick={() => setSecret(null)}>
            <X />
          </button>
        </div>
      )}
      <div className="settings">
        {clients?.map((c) => (
          <div className="row setting" key={c.id}>
            <div>
              <b>{c.name}</b>
              <small>
                {c.scopes.map((s) => scopeNames[s]?.[0] ?? s).join(" · ")} · <code>{c.id}</code>
                <br />
                Creada el {dateTime(c.createdAt)}
                {c.rotatedAt && <> · secreto rotado el {dateTime(c.rotatedAt)}</>}
                {c.lastUsedAt ? <> · último token el {dateTime(c.lastUsedAt)}</> : <> · sin uso</>}
              </small>
            </div>
            <span className="value" data-state={c.state === "active" ? "accepted" : "revoked"}>
              {c.state === "active" ? "Activa" : "Revocada"}
            </span>
            {c.state === "active" && (
              <span className="tools">
                <button
                  className="secondary"
                  onClick={() =>
                    act(`${base}/${c.id}/rotate`, {}, "Secreto rotado.", (r) => ({ ...r, name: c.name, clientId: c.id }))
                  }
                >
                  <KeyRound /> Rotar secreto
                </button>
                <button className="secondary" onClick={() => act(`${base}/${c.id}/revoke`, undefined, "Integración revocada: sus tokens dejaron de funcionar.")}>
                  Revocar
                </button>
              </span>
            )}
          </div>
        ))}
        {clients && !clients.length && <p className="hint">Todavía no hay integraciones.</p>}
      </div>
      <form
        className="block"
        onSubmit={(ev) => {
          ev.preventDefault();
          act(base, { name, scopes }, "Integración creada.", (r) => r).then(() => setName(""));
        }}
      >
        <h2 className="subhead">Nueva integración</h2>
        <fieldset className="scopes">
          <legend>Permisos</legend>
          {Object.entries(scopeNames).map(([key, [label, effect]]) => (
            <label key={key}>
              <input
                type="checkbox"
                checked={scopes.includes(key)}
                onChange={(ev) => setScopes(ev.target.checked ? [...scopes, key] : scopes.filter((s) => s !== key))}
              />
              <span>
                <b>{label}</b> <small>{effect}</small>
              </span>
            </label>
          ))}
        </fieldset>
        <div className="tools inline-form">
          <input
            className="field grow"
            aria-label="Nombre de la integración"
            placeholder="Intranet de compras"
            maxLength={80}
            required
            value={name}
            onChange={(ev) => setName(ev.target.value)}
          />
          <button className="primary" disabled={!scopes.length}>
            <Plus /> Crear
          </button>
        </div>
      </form>
      {!clients && <SkeletonRows rows={2} variant="card" label="Cargando las integraciones…" />}
    </>
  );
}
