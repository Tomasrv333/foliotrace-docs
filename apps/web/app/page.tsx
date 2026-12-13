"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { Search, File, X, ArrowUpRight, Upload, RotateCw, RefreshCw, Import } from "lucide-react";
import { api, describe, jobError, putFile } from "./api";
import ImportDialog from "./import";
import { OriginIcon, originNote, type Connection, type Imported, type Origin, type Provenance, type SourceList } from "./sources";

const day = (iso: string) => new Date(iso).toLocaleDateString("es", { day: "2-digit", month: "short" });
import { useSession } from "./session";

type Doc = {
  id: string;
  title: string;
  activeVersion: string | null;
  label: string | null;
  updatedAt: string | null;
  versions: number;
  source: string;
  origin: Origin;
  format: Format;
  latest: { version: string; label: string | null; state: string; job: string | null; jobState: string | null; error: string | null; format: Format };
};
type Format = "pdf" | "docx" | "xlsx" | "image";
/** Extensions the library offers (H2.2). The API decides what the instance enables. */
const ACCEPT = ".pdf,.docx,.xlsx,.png,.jpg,.jpeg,.tif,.tiff";
const KNOWN_TYPES = new Set([
  "application/pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "image/png",
  "image/jpeg",
  "image/tiff",
]);
const badge: Record<Format, string> = { pdf: "PDF", docx: "DOCX", xlsx: "XLSX", image: "IMG" };
type UploadSession = { upload: string; url: string; complete: string };
type Uploaded = { document: string; version: string; label: string; job: string | null; reused: boolean };
const working = (doc: Doc) => doc.latest.jobState === "pending" || doc.latest.jobState === "processing";
const appPath = (url: string) => url.replace(/^\/api\/app/, "");
type Formula = { formula: string; cached: boolean; computed?: number; mismatch?: boolean };
type Citation = {
  workspace: string;
  document: string;
  version: string;
  fragment: string;
  page: number;
  region: number[];
  unit?: "pt" | "px" | "cell";
  source?: string;
  sheet?: string;
  range?: string;
  cells?: string[][];
  formulas?: Record<string, Formula>;
  ocr?: boolean;
  confidence?: number;
};
type Hit = { citation: Citation; text: string; title: string; label: string; similarity: number; origin: Origin };
type Results = { query: string; insufficient: boolean; results: Hit[]; parameters: { revision: number; topK: number } };
type Resolved = {
  citation: Citation;
  text: string;
  title: string;
  label: string;
  file: string;
  format: Format;
  view: string | null;
  pageSize: number[];
  origin: Origin;
  provenance: Provenance | null;
};
/** Where the evidence is: a page, or a sheet and range. */
const place = (c: Citation) => (c.unit === "cell" && c.range ? c.range : `p. ${c.page}`);

export default function Library() {
  const { space, can } = useSession();
  const [docs, setDocs] = useState<Doc[] | null>(null);
  const [error, setError] = useState("");
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<Results | null>(null);
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState<{ hit: Hit; index: number; trigger: HTMLElement } | null>(null);
  const search = useRef<HTMLInputElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const [target, setTarget] = useState<Doc | null>(null);
  const [uploading, setUploading] = useState(false);
  const [notice, setNotice] = useState("");
  const watching = useRef(new Map<string, string>());
  const [connections, setConnections] = useState<Connection[]>([]);
  const [source, setSource] = useState("");
  const [importing, setImporting] = useState(false);
  const canImport = can("sources.import");
  const readSources = can("sources.read");
  const usable = connections.filter((c) => c.canImport);

  useEffect(() => {
    if (!readSources) return;
    api<SourceList>(`/spaces/${space.id}/sources`)
      .then((d) => setConnections(d.connections))
      .catch(() => setConnections([]));
  }, [space.id, readSources]);

  const load = useCallback(async () => {
    try {
      const list = await api<Doc[]>(`/spaces/${space.id}/documents${source ? `?source=${source}` : ""}`);
      setDocs(list);
      // Announce imports this person started once the worker finishes them.
      for (const doc of list) {
        const name = doc.latest.job && watching.current.get(doc.latest.job);
        if (!name || working(doc)) continue;
        watching.current.delete(doc.latest.job!);
        setNotice(
          doc.latest.state === "ready"
            ? `«${name}» está lista como ${doc.latest.label}.`
            : doc.latest.jobState === "revoked"
              ? `La importación de «${name}» se canceló: se retiró el permiso.`
              : `«${name}» no se pudo importar. ${jobError(doc.latest.error)}`,
        );
      }
    } catch (e) {
      setError(describe(e));
    }
  }, [space.id, source]);

  useEffect(() => {
    load();
  }, [load]);
  // While an import is in progress, refresh its state.
  useEffect(() => {
    if (!docs?.some(working)) return;
    const timer = setTimeout(load, 1500);
    return () => clearTimeout(timer);
  }, [docs, load]);

  function pick(doc: Doc | null) {
    setTarget(doc);
    picker.current?.click();
  }

  async function send(file: File) {
    const into = target;
    setUploading(true);
    setError("");
    setNotice(`Subiendo «${file.name}»…`);
    try {
      const session = await api<UploadSession>(`/spaces/${space.id}/uploads`, {
        method: "POST",
        body: {
          filename: file.name,
          size: file.size,
          contentType: KNOWN_TYPES.has(file.type) ? file.type : undefined,
          document: into?.id,
        },
      });
      await putFile(session.url, file);
      const done = await api<Uploaded>(appPath(session.complete), { method: "POST" });
      if (done.reused) setNotice(`Ese archivo ya es la revisión ${done.label} de «${into?.title}». No se creó otra versión.`);
      else {
        if (done.job) watching.current.set(done.job, into?.title ?? file.name);
        setNotice(`«${file.name}» se cargó como ${done.label}. Procesando…`);
      }
      await load();
    } catch (e) {
      setNotice("");
      setError(describe(e));
    } finally {
      setUploading(false);
      setTarget(null);
      if (picker.current) picker.current.value = "";
    }
  }

  /** Announces what each import did and follows its job like an upload. */
  function imported(results: { item: { name: string }; result?: Imported; error?: string }[]) {
    const lines = results.map(({ item, result, error }) => {
      if (error || !result) return `«${item.name}»: ${error}`;
      if (result.reused) return `«${item.name}» no cambió en la fuente: sigue siendo la revisión ${result.label}.`;
      if (result.job) watching.current.set(result.job, item.name);
      return result.outcome === "new_version"
        ? `«${item.name}» cambió en la fuente: se importó como ${result.label}. Procesando…`
        : `«${item.name}» se importó como ${result.label}. Procesando…`;
    });
    setError("");
    setNotice(lines.join(" "));
    load();
  }

  async function reimport(doc: Doc) {
    if (!doc.origin.connection || !doc.origin.item) return;
    setNotice(`Reimportando «${doc.title}» desde ${doc.origin.name}…`);
    try {
      const result = await api<Imported>(`/spaces/${space.id}/sources/${doc.origin.connection}/imports`, {
        method: "POST",
        body: { request: crypto.randomUUID(), item: doc.origin.item },
      });
      imported([{ item: { name: doc.title }, result }]);
    } catch (e) {
      setNotice("");
      setError(describe(e));
    }
  }

  async function retry(doc: Doc) {
    try {
      await api(`/spaces/${space.id}/jobs/${doc.latest.job}/retry`, { method: "POST" });
      watching.current.set(doc.latest.job!, doc.title);
      setNotice(`Reintentando «${doc.title}»…`);
      await load();
    } catch (e) {
      setError(describe(e));
    }
  }
  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key === "k" && !document.querySelector("dialog[open]")) {
        event.preventDefault();
        search.current?.focus();
      }
    };
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, []);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!query.trim()) return setResults(null);
    setBusy(true);
    try {
      setResults(await api<Results>(`/spaces/${space.id}/search?q=${encodeURIComponent(query.trim())}${source ? `&source=${source}` : ""}`));
      setError("");
    } catch (e) {
      setError(describe(e));
    } finally {
      setBusy(false);
    }
  }

  const file = (doc: string, version: string, page?: number) =>
    `/api/app/spaces/${space.id}/documents/${doc}/versions/${version}/file${page ? `#page=${page}` : ""}`;

  return (
    <>
      <div className="heading">
        <h1>Biblioteca</h1>
        {docs && <span aria-live="polite">{docs.length}</span>}
        <span className="heading-actions">
          {canImport && usable.length > 0 && (
            <button className="secondary" onClick={() => setImporting(true)}>
              <Import />
              Importar
            </button>
          )}
          {can("documents.write") && (
            <button className="secondary upload" disabled={uploading} onClick={() => pick(null)}>
              <Upload />
              Subir archivo
            </button>
          )}
        </span>
        <input
          ref={picker}
          type="file"
          accept={ACCEPT}
          hidden
          aria-label={target ? `Nueva revisión de ${target.title}` : "Subir archivo"}
          onChange={(e) => e.target.files?.[0] && send(e.target.files[0])}
        />
      </div>
      <form className="tools" role="search" onSubmit={submit}>
        <label className="search">
          <Search />
          <input
            ref={search}
            type="search"
            aria-label="Buscar en el contenido"
            placeholder={`Buscar en ${space.name}…`}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              if (!e.target.value) setResults(null);
            }}
          />
          <kbd>Ctrl K</kbd>
        </label>
        <button className="secondary" disabled={busy}>
          Buscar
        </button>
        {connections.length > 0 && (
          <select
            className="field origin-filter"
            aria-label="Fuente"
            value={source}
            onChange={(e) => {
              setSource(e.target.value);
              setResults(null);
            }}
          >
            <option value="">Todas las fuentes</option>
            <option value="library">Biblioteca propia</option>
            {connections.map((c) => (
              <option key={c.id} value={c.id}>
                {c.alias}
              </option>
            ))}
          </select>
        )}
      </form>
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      <p role="status" className="notice" hidden={!notice}>
        {notice}
      </p>
      {results && (
        <div className="evidence" role="region" aria-label="Evidencia encontrada">
          <h2>
            Evidencia en {source ? (source === "library" ? "Biblioteca propia" : connections.find((c) => c.id === source)?.alias) : space.name}
            <small>
              {results.results.length} de {results.parameters.topK} fragmentos · parámetros rev.{" "}
              {results.parameters.revision}
            </small>
          </h2>
          {results.insufficient ? (
            <p role="status">No encontré evidencia suficiente en este espacio para esa búsqueda.</p>
          ) : (
            <ol>
              {results.results.map((hit, i) => (
                <li key={hit.citation.fragment}>
                  <button
                    className="hit"
                    aria-label={`[${i + 1}] ${hit.title} · ${hit.label} · ${place(hit.citation)}`}
                    onClick={(e) => setOpen({ hit, index: i + 1, trigger: e.currentTarget })}
                  >
                    <span className="ref">[{i + 1}]</span>
                    <span>
                      <b>
                        {hit.title} · {hit.label} · {place(hit.citation)}
                      </b>
                      <span className="quote">{hit.text}</span>
                      <small className="hit-origin">
                        <OriginIcon kind={hit.origin.kind} /> {hit.origin.name}
                      </small>
                    </span>
                  </button>
                </li>
              ))}
            </ol>
          )}
        </div>
      )}
      <div className="grid labels">
        <span>Documento</span>
        <span>Fuente</span>
        <span>Revisión activa</span>
      </div>
      {docs?.map((doc) => (
        <div className="record" key={doc.id}>
          <a
            className="grid file"
            href={doc.activeVersion ? file(doc.id, doc.activeVersion) : undefined}
            target="_blank"
            rel="noopener"
          >
            <span className="name">
              <span className="format" data-kind={badge[doc.format]}>
                <File />
                <span>{badge[doc.format]}</span>
              </span>
              <span>
                {doc.title} <small>{doc.label}</small>
                <small className="sr-only"> · {doc.versions} revisiones</small>
                {working(doc) && <small className="state">Procesando {doc.latest.label}…</small>}
                {doc.latest.state === "error" && (
                  <small className="state error">
                    Error en {doc.latest.label}: {jobError(doc.latest.error)}
                  </small>
                )}
              </span>
            </span>
            <span className="source">
              <OriginIcon kind={doc.origin.kind} />
              <span>
                {doc.source}
                {originNote(doc.origin) && <small className="origin-note">{originNote(doc.origin)}</small>}
              </span>
            </span>
            <span className="date">
              {doc.updatedAt ? day(doc.updatedAt) : "—"}
            </span>
          </a>
          {doc.origin.kind !== "library" ? (
            canImport &&
            (doc.latest.state === "error" && doc.latest.job ? (
              <button className="row-action" aria-label={`Reintentar la importación de ${doc.title}`} title="Reintentar" onClick={() => retry(doc)}>
                <RotateCw />
              </button>
            ) : (
              <button
                className="row-action"
                aria-label={`Reimportar ${doc.title} desde ${doc.origin.name}`}
                title={doc.origin.connectionState === "active" ? `Reimportar desde ${doc.origin.name}` : originNote(doc.origin) ?? ""}
                disabled={doc.origin.connectionState !== "active"}
                onClick={() => reimport(doc)}
              >
                <RefreshCw />
              </button>
            ))
          ) : can("documents.write") &&
            (doc.latest.state === "error" && doc.latest.job ? (
              <button className="row-action" aria-label={`Reintentar la importación de ${doc.title}`} title="Reintentar" onClick={() => retry(doc)}>
                <RotateCw />
              </button>
            ) : (
              <button
                className="row-action"
                aria-label={`Subir nueva revisión de ${doc.title}`}
                title="Nueva revisión"
                disabled={uploading}
                onClick={() => pick(doc)}
              >
                <Upload />
              </button>
            ))}
        </div>
      ))}
      {importing && (
        <ImportDialog spaceId={space.id} spaceName={space.name} connections={usable} close={() => setImporting(false)} done={imported} />
      )}
      {docs && !docs.length && source && <p role="status">Ningún documento de esta fuente.</p>}
      {docs && !docs.length && !source && (
        <p role="status">
          Este espacio todavía no tiene documentos.
          {can("documents.write") ? " Sube un PDF, DOCX, XLSX o una imagen para empezar." : ""}
        </p>
      )}
      {open && (
        <CitationDialog
          spaceId={space.id}
          hit={open.hit}
          index={open.index}
          close={() => {
            open.trigger.focus();
            setOpen(null);
          }}
        />
      )}
    </>
  );
}

function CitationDialog({ spaceId, hit, index, close }: { spaceId: string; hit: Hit; index: number; close: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [resolved, setResolved] = useState<Resolved | null>(null);
  const [error, setError] = useState("");
  const c = hit.citation;
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    api<Resolved>(`/spaces/${spaceId}/citations/${c.fragment}?document=${c.document}&version=${c.version}`)
      .then(setResolved)
      .catch((e) => setError(describe(e)));
    return () => dialog.removeAttribute("open");
  }, [spaceId, c.fragment, c.document, c.version]);
  return (
    <dialog ref={ref} onClose={close} aria-labelledby="citation-title" className={resolved?.format === "image" ? "wide" : undefined}>
      <div className="bar">
        Cita [{index}] · {hit.label} · {c.unit === "cell" ? c.range : `página ${c.page}`}
        <button aria-label="Cerrar vista" onClick={() => ref.current?.close()}>
          <X />
        </button>
      </div>
      <div className="paper">
        <small>
          {(resolved?.origin ?? hit.origin).name} · {hit.label}
          {resolved?.provenance?.revision ? ` · revisión de origen ${resolved.provenance.revision}` : ""}
        </small>
        <h2 id="citation-title">{hit.title}</h2>
        {error && <p role="alert">{error}</p>}
        {resolved && <Evidence resolved={resolved} index={index} />}
        {resolved?.provenance?.link && (
          <a className="open-file" href={resolved.provenance.link} target="_blank" rel="noopener noreferrer">
            Abrir el original en {resolved.provenance.provider === "google-drive" ? "Google Drive" : resolved.origin.name} <ArrowUpRight />
          </a>
        )}
      </div>
    </dialog>
  );
}

/** The cited evidence in the view of its format, with the region marked. */
function Evidence({ resolved, index }: { resolved: Resolved; index: number }) {
  const c = resolved.citation;
  const ocr = c.ocr ? (
    <p className="note">
      Texto reconocido por OCR{c.confidence !== undefined ? ` · confianza ${Math.round(c.confidence)} %` : ""}
    </p>
  ) : null;
  if (resolved.format === "xlsx" && c.cells) {
    const [head, ...rows] = c.cells;
    return (
      <>
        <p className="accent">
          [{index}] {c.range}
        </p>
        <div className="cells">
          <table aria-label={`Celdas citadas ${c.range}`}>
            <thead>
              <tr>
                {head.map((h, i) => (
                  <th key={i}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, r) => (
                <tr key={r}>
                  {row.map((v, i) => (
                    <td key={i}>
                      <mark>{v}</mark>
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {c.formulas && (
          <ul className="formulas">
            {Object.entries(c.formulas).map(([cell, f]) => (
              <li key={cell}>
                <b>{cell}</b> <code>{f.formula}</code> ·{" "}
                {f.cached
                  ? f.mismatch
                    ? `el valor guardado no coincide con el cálculo (${f.computed})`
                    : "valor guardado por Excel"
                  : f.computed !== undefined
                    ? `sin valor guardado; cálculo determinista: ${f.computed}`
                    : "sin valor guardado"}
              </li>
            ))}
          </ul>
        )}
        <a className="open-file" href={resolved.file}>
          Descargar el libro original <ArrowUpRight />
        </a>
      </>
    );
  }
  if (resolved.format === "image" && resolved.view) {
    const [w, h] = resolved.pageSize;
    const [x0, y0, x1, y1] = c.region;
    return (
      <>
        <figure className="shot">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={resolved.view} alt={`Página ${c.page} de ${resolved.title}`} />
          <span
            className="region"
            role="img"
            aria-label={`Región citada [${index}]`}
            style={{
              left: `${(x0 / w) * 100}%`,
              top: `${(y0 / h) * 100}%`,
              width: `${((x1 - x0) / w) * 100}%`,
              height: `${((y1 - y0) / h) * 100}%`,
            }}
          />
        </figure>
        <mark>{resolved.text}</mark>
        <p className="accent">
          [{index}] Página {c.page}
        </p>
        {ocr}
      </>
    );
  }
  const docx = resolved.format === "docx";
  return (
    <>
      <mark>{resolved.text}</mark>
      <p className="accent">
        [{index}] Página {c.page}
        {docx ? " de la vista fija" : ""}
      </p>
      {docx && c.source && <p className="note">Bloque de origen en el DOCX: {c.source}</p>}
      {ocr}
      <a
        className="open-file"
        href={`${docx && resolved.view ? resolved.view.replace(/\?.*$/, "") : resolved.file}#page=${c.page}`}
        target="_blank"
        rel="noopener"
      >
        {docx ? `Abrir la vista fija en la página ${c.page}` : `Abrir el PDF en la página ${c.page}`} <ArrowUpRight />
      </a>
    </>
  );
}
