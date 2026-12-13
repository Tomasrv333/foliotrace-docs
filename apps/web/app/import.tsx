"use client";
import { useEffect, useRef, useState } from "react";
import { ChevronRight, File, Folder, X } from "lucide-react";
import { api, describe } from "./api";
import { OriginIcon, type Connection, type Imported } from "./sources";

type Entry = { id: string; name: string; folder: boolean; size: number | null; supported: boolean };
type PickerSession = {
  mode: "google" | "simulated";
  accessToken: string;
  developerKey: string;
  appId: string;
  account: string | null;
  url: string | null;
  origin: string;
};
type Picked = { id: string; name: string; mimeType?: string };
type Item = { id: string; name: string };
/** Types the library can ingest, as Picker filters them (native Docs and Sheets are exported). */
const PICKER_MIMES = [
  "application/vnd.google-apps.document",
  "application/vnd.google-apps.spreadsheet",
  "application/pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "image/png",
  "image/jpeg",
  "image/tiff",
].join(",");

/**
 * Import from a connected source. The person picks (Drive) or browses (local folder), then sees the
 * destination and its sharing scope before confirming, as Anexo v0.3 asks.
 */
export default function ImportDialog({
  spaceId,
  spaceName,
  connections,
  close,
  done,
}: {
  spaceId: string;
  spaceName: string;
  connections: Connection[];
  close: () => void;
  done: (results: { item: Item; result?: Imported; error?: string }[]) => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const suspended = useRef(false);
  const [connection, setConnection] = useState<Connection | null>(connections.length === 1 ? connections[0] : null);
  const [folder, setFolder] = useState("");
  const [entries, setEntries] = useState<Entry[] | null>(null);
  const [selected, setSelected] = useState<Item[]>([]);
  const [picker, setPicker] = useState<PickerSession | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.removeAttribute("open");
  }, []);

  // Local folder: list the current folder.
  useEffect(() => {
    if (!connection?.capabilities.browse) return;
    setEntries(null);
    api<{ entries: Entry[] }>(`/spaces/${spaceId}/sources/${connection.id}/items${folder ? `?folder=${encodeURIComponent(folder)}` : ""}`)
      .then((r) => setEntries(r.entries))
      .catch((e) => setError(describe(e)));
  }, [spaceId, connection, folder]);

  // Simulated picker: it answers like Google Picker, by postMessage from its own origin.
  useEffect(() => {
    if (picker?.mode !== "simulated") return;
    const listen = (event: MessageEvent) => {
      if (event.origin !== picker.origin) return;
      const data = event.data as { action?: string; docs?: Picked[] };
      if (data.action === "picked") setSelected((data.docs ?? []).map((d) => ({ id: d.id, name: d.name })));
      if (data.action === "picked" || data.action === "cancel") setPicker(null);
      if (data.action === "error") {
        setPicker(null);
        setError("El selector de Drive no pudo cargar los archivos.");
      }
    };
    window.addEventListener("message", listen);
    return () => window.removeEventListener("message", listen);
  }, [picker]);

  async function openPicker() {
    if (!connection) return;
    setError("");
    try {
      const session = await api<PickerSession>(`/spaces/${spaceId}/sources/${connection.id}/picker`, { method: "POST" });
      if (session.mode === "simulated") return setPicker(session);
      // Google Picker draws its own overlay: step out of the modal while it is open.
      suspended.current = true;
      ref.current?.close();
      try {
        const docs = await googlePicker(session);
        setSelected(docs.map((d) => ({ id: d.id, name: d.name })));
      } finally {
        suspended.current = false;
        ref.current?.showModal();
      }
    } catch (e) {
      setError(e instanceof Error && e.message === "picker_load" ? "No se pudo cargar Google Picker." : describe(e));
    }
  }

  async function confirm() {
    if (!connection) return;
    setBusy(true);
    setError("");
    const results: { item: Item; result?: Imported; error?: string }[] = [];
    for (const item of selected) {
      try {
        const result = await api<Imported>(`/spaces/${spaceId}/sources/${connection.id}/imports`, {
          method: "POST",
          body: { request: crypto.randomUUID(), item: item.id },
        });
        results.push({ item, result });
      } catch (e) {
        results.push({ item, error: describe(e) });
      }
    }
    setBusy(false);
    done(results);
    ref.current?.close();
  }

  const crumbs = folder ? folder.split("/") : [];
  return (
    <dialog
      ref={ref}
      className="import"
      aria-labelledby="import-title"
      onClose={() => {
        if (!suspended.current) close();
      }}
    >
      <div className="bar">
        <span id="import-title">Importar desde una fuente</span>
        <button aria-label="Cerrar" onClick={() => ref.current?.close()}>
          <X />
        </button>
      </div>
      <div className="paper import-body">
        {error && (
          <p role="alert" className="error">
            {error}
          </p>
        )}
        <div role="radiogroup" aria-label="Fuente" className="pick-source">
          {connections.map((c) => (
            <label key={c.id} className="choice">
              <input
                type="radio"
                name="source"
                checked={connection?.id === c.id}
                onChange={() => {
                  setConnection(c);
                  setFolder("");
                  setSelected([]);
                  setPicker(null);
                  setError("");
                }}
              />
              <OriginIcon kind={c.provider} />
              <span>
                {c.alias}
                <small>
                  {c.providerName}
                  {c.account ? ` · ${c.account}` : ""}
                </small>
              </span>
            </label>
          ))}
        </div>

        {connection?.capabilities.pick && !picker && (
          <button className="secondary" onClick={openPicker}>
            Elegir archivos en Google Drive
          </button>
        )}
        {picker?.url && (
          <iframe className="picker" title="Selector de Google Drive (simulado)" src={picker.url} />
        )}

        {connection?.capabilities.browse && (
          <div className="browser">
            <nav aria-label="Ruta en la carpeta" className="crumbs">
              <button onClick={() => setFolder("")}>{connection.root ?? "Carpeta"}</button>
              {crumbs.map((c, i) => (
                <span key={i}>
                  <ChevronRight aria-hidden="true" />
                  <button onClick={() => setFolder(crumbs.slice(0, i + 1).join("/"))}>{c}</button>
                </span>
              ))}
            </nav>
            <ul aria-label="Contenido de la carpeta">
              {entries?.map((e) => (
                <li key={e.id}>
                  {e.folder ? (
                    <button className="entry" onClick={() => setFolder(e.id)}>
                      <Folder aria-hidden="true" /> {e.name}
                    </button>
                  ) : (
                    <label className={e.supported ? "entry" : "entry unsupported"}>
                      <input
                        type="checkbox"
                        disabled={!e.supported}
                        checked={selected.some((s) => s.id === e.id)}
                        onChange={(ev) =>
                          setSelected(ev.target.checked ? [...selected, { id: e.id, name: e.name }] : selected.filter((s) => s.id !== e.id))
                        }
                      />
                      <File aria-hidden="true" /> {e.name}
                      {!e.supported && <small> · formato no admitido</small>}
                    </label>
                  )}
                </li>
              ))}
              {entries && !entries.length && <li className="hint">Carpeta vacía.</li>}
            </ul>
          </div>
        )}

        {connection && selected.length > 0 && (
          <div className="destination" role="region" aria-label="Destino de la importación">
            <p>
              <b>
                {selected.length === 1 ? `«${selected[0].name}»` : `${selected.length} archivos`} → {spaceName}
              </b>
            </p>
            <p>
              Se crea una copia en la biblioteca de {spaceName}, visible para sus miembros según su rol. El original sigue en{" "}
              {connection.alias}
              {connection.account ? ` (${connection.account})` : ""} con sus propios permisos; los cambios en FolioTrace no
              se publican allí. Si el archivo cambia, vuelve a importarlo para crear una revisión.
            </p>
            <button className="primary" disabled={busy} onClick={confirm}>
              {busy ? "Importando…" : selected.length === 1 ? "Importar copia" : `Importar ${selected.length} copias`}
            </button>
          </div>
        )}
      </div>
    </dialog>
  );
}

/** Loads Google Picker (gapi) and resolves with the chosen files, or none if cancelled. */
async function googlePicker(s: PickerSession): Promise<Picked[]> {
  type G = { load: (name: string, cb: () => void) => void };
  const w = window as unknown as { gapi?: G; google?: { picker: Record<string, any> } };
  if (!w.gapi)
    await new Promise<void>((resolve, reject) => {
      const script = document.createElement("script");
      script.src = "https://apis.google.com/js/api.js";
      script.onload = () => resolve();
      script.onerror = () => reject(new Error("picker_load"));
      document.head.append(script);
    });
  await new Promise<void>((resolve) => w.gapi!.load("picker", resolve));
  const g = w.google!.picker;
  return new Promise((resolve) => {
    const view = new g.DocsView().setIncludeFolders(false).setMimeTypes(PICKER_MIMES);
    new g.PickerBuilder()
      .addView(view)
      .enableFeature(g.Feature.MULTISELECT_ENABLED)
      .setOAuthToken(s.accessToken)
      .setDeveloperKey(s.developerKey)
      .setAppId(s.appId)
      .setCallback((data: { action: string; docs?: Picked[] }) => {
        if (data.action === g.Action.PICKED) resolve(data.docs ?? []);
        else if (data.action === g.Action.CANCEL) resolve([]);
      })
      .build()
      .setVisible(true);
  });
}
