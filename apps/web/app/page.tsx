"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { Search, File, X, ArrowUpRight, Upload, RotateCw, RefreshCw, Import, Trash2, Undo2, GitCompareArrows, FileStack, SearchX, FilterX } from "lucide-react";
import { EmptyState, Progress, SkeletonRows, Spinner } from "./ui";
import { api, describe, jobError, putFile } from "./api";
import ImportDialog from "./import";
import Evidence, { place, type Citation, type Format, type Resolved } from "./evidence";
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
  folder: string | null;
  tags: string[];
  latest: { version: string; label: string | null; state: string; job: string | null; jobState: string | null; error: string | null; format: Format };
};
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
type Hit = { citation: Citation; text: string; title: string; label: string; similarity: number; origin: Origin };
type Results = { query: string; insufficient: boolean; results: Hit[]; parameters: { revision: number; topK: number } };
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
  const [sent, setSent] = useState<number | null>(null);
  // Folder keys shown by their visible path ("Recursos humanos", "Operaciones / Turnos").
  const [folders, setFolders] = useState<Map<string, string>>(new Map());
  const watching = useRef(new Map<string, string>());
  const [connections, setConnections] = useState<Connection[]>([]);
  const [source, setSource] = useState("");
  const [importing, setImporting] = useState(false);
  const canImport = can("sources.import");
  const canTrash = can("documents.delete");
  // The last document moved to the trash, with its undo (restore) while the notice is shown.
  const [retired, setRetired] = useState<{ id: string; title: string; purgeAt: string } | null>(null);
  const readSources = can("sources.read");
  const usable = connections.filter((c) => c.canImport);

  useEffect(() => {
    if (!readSources) return;
    api<SourceList>(`/spaces/${space.id}/sources`)
      .then((d) => setConnections(d.connections))
      .catch(() => setConnections([]));
  }, [space.id, readSources]);

  // A folder created elsewhere (Carpetas, the assistant) since the last read triggers a new read.
  const unknownFolders = [...new Set(docs?.map((d) => d.folder).filter((f): f is string => !!f && !folders.has(f)))].sort().join(",");
  useEffect(() => {
    type Row = { key: string; label: string; parent: string | null };
    api<{ folders: Row[] }>(`/spaces/${space.id}/folders`)
      .then(({ folders: rows }) => {
        const byKey = new Map(rows.map((f) => [f.key, f]));
        const path = (key: string) => {
          const names: string[] = [];
          for (let at: string | null = key, guard = 0; at && guard < 10; at = byKey.get(at)?.parent ?? null, guard++)
            names.unshift(byKey.get(at)?.label ?? at);
          return names.join(" / ");
        };
        setFolders(new Map(rows.map((f) => [f.key, path(f.key)])));
      })
      .catch(() => setFolders(new Map()));
  }, [space.id, unknownFolders]);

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
    setSent(0);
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
      await putFile(session.url, file, setSent);
      setSent(null);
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
      setSent(null);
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

  /** Moving to the trash is reversible, so it happens at once and the notice offers to undo it. */
  async function retire(doc: Doc, trigger: HTMLElement) {
    try {
      const moved = await api<{ purgeAt: string }>(`/spaces/${space.id}/documents/${doc.id}`, { method: "DELETE" });
      setError("");
      setNotice("");
      setRetired({ id: doc.id, title: doc.title, purgeAt: moved.purgeAt });
      setResults(null);
      // Keep focus in the list: the next row, the previous one or the search field.
      const row = trigger.closest(".record");
      const next = (row?.nextElementSibling ?? row?.previousElementSibling)?.querySelector<HTMLElement>("a.file");
      await load();
      (next ?? search.current)?.focus();
    } catch (e) {
      setError(describe(e));
    }
  }

  async function undo() {
    if (!retired) return;
    try {
      await api(`/spaces/${space.id}/trash/${retired.id}/restore`, { method: "POST" });
      setNotice(`«${retired.title}» volvió a la biblioteca.`);
      setRetired(null);
      await load();
    } catch (e) {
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

  // H5: the question is read from the field itself (not a possibly stale render) and only the
  // latest request may show its results, so a slow earlier answer cannot replace a newer one.
  const latest = useRef(0);
  async function submit(event: React.FormEvent) {
    event.preventDefault();
    const q = (search.current?.value ?? query).trim();
    const ticket = ++latest.current;
    if (!q) return setResults(null);
    setBusy(true);
    try {
      const found = await api<Results>(`/spaces/${space.id}/search?q=${encodeURIComponent(q)}${source ? `&source=${source}` : ""}`);
      if (ticket !== latest.current) return;
      setResults(found);
      setError("");
    } catch (e) {
      if (ticket === latest.current) setError(describe(e));
    } finally {
      if (ticket === latest.current) setBusy(false);
    }
  }

  // Columnas de acciones por fila: nueva revisión o reimportar, papelera y, si alguna fila tiene
  // dos o más revisiones, comparar (U2).
  const slots = 1 + (canTrash ? 1 : 0) + (docs?.some((d) => d.versions > 1) ? 1 : 0);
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
            <button className="secondary upload" disabled={uploading} aria-busy={uploading} onClick={() => pick(null)}>
              {uploading ? <Spinner /> : <Upload />}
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
        <button className="secondary" disabled={busy} aria-busy={busy}>
          {busy && <Spinner />}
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
        {sent !== null && <Progress value={sent} label="Progreso de la carga" />}
      </p>
      {retired && (
        <p role="status" className="notice trashed">
          <span>
            «{retired.title}» está en la papelera. Se borrará definitivamente el{" "}
            {new Date(retired.purgeAt).toLocaleDateString("es", { day: "numeric", month: "long" })}.
          </span>
          <button className="secondary" onClick={undo}>
            <Undo2 /> Deshacer
          </button>
        </p>
      )}
      {results && (
        <div className="evidence" role="region" aria-label="Evidencia encontrada" data-query={results.query}>
          <h2>
            Evidencia en {source ? (source === "library" ? "Biblioteca propia" : connections.find((c) => c.id === source)?.alias) : space.name}
            <small>
              {results.results.length} de {results.parameters.topK} fragmentos · parámetros rev.{" "}
              {results.parameters.revision}
            </small>
          </h2>
          {results.insufficient ? (
            <EmptyState icon={SearchX} title="No encontré evidencia suficiente en este espacio para esa búsqueda." compact>
              Prueba con otras palabras o amplía la fuente.
            </EmptyState>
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
      <div className="grid labels" data-actions={slots}>
        <span>Documento</span>
        <span>Fuente</span>
        <span>Revisión activa</span>
      </div>
      {docs?.map((doc) => (
        <div className="record" key={doc.id} data-actions={slots}>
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
                {(doc.tags.length > 0 || doc.folder) && (
                  <small className="tags">
                    {doc.folder && <span>Carpeta {folders.get(doc.folder) ?? doc.folder}</span>}
                    {doc.tags.map((t) => (
                      <span key={t}>#{t}</span>
                    ))}
                  </small>
                )}
                {working(doc) && (
                  <small className="state">
                    {doc.latest.jobState === "pending" ? "En cola" : "Procesando"} {doc.latest.label}…
                    <Progress slim label={`Procesando ${doc.title}`} />
                  </small>
                )}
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
              <button className="row-action" aria-label={`Reintentar la importación de ${doc.title}`} data-tip="Reintentar" onClick={() => retry(doc)}>
                <RotateCw />
              </button>
            ) : (
              <button
                className="row-action"
                aria-label={`Reimportar ${doc.title} desde ${doc.origin.name}`}
                data-tip={doc.origin.connectionState === "active" ? `Reimportar desde ${doc.origin.name}` : originNote(doc.origin) ?? undefined}
                disabled={doc.origin.connectionState !== "active"}
                onClick={() => reimport(doc)}
              >
                <RefreshCw />
              </button>
            ))
          ) : can("documents.write") &&
            (doc.latest.state === "error" && doc.latest.job ? (
              <button className="row-action" aria-label={`Reintentar la importación de ${doc.title}`} data-tip="Reintentar" onClick={() => retry(doc)}>
                <RotateCw />
              </button>
            ) : (
              <button
                className="row-action"
                aria-label={`Subir nueva revisión de ${doc.title}`}
                data-tip="Nueva revisión"
                disabled={uploading}
                onClick={() => pick(doc)}
              >
                <Upload />
              </button>
            ))}
          {doc.versions > 1 && (
            <Link
              className="row-action compare"
              style={{ right: canTrash ? 76 : 0 }}
              href={`/comparar?documento=${doc.id}`}
              aria-label={`Comparar revisiones de ${doc.title}`}
              data-tip="Comparar revisiones"
            >
              <GitCompareArrows />
            </Link>
          )}
          {canTrash && (
            <button
              className="row-action trash"
              aria-label={`Mover ${doc.title} a la papelera`}
              data-tip="Mover a la papelera"
              data-tip-side="left"
              disabled={working(doc)}
              onClick={(e) => retire(doc, e.currentTarget)}
            >
              <Trash2 />
            </button>
          )}
        </div>
      ))}
      {importing && (
        <ImportDialog spaceId={space.id} spaceName={space.name} connections={usable} close={() => setImporting(false)} done={imported} />
      )}
      {!docs && !error && <SkeletonRows rows={5} label="Cargando la biblioteca…" />}
      {docs && !docs.length && source && (
        <EmptyState icon={FilterX} title="Ningún documento de esta fuente." compact>
          Elige otra fuente o vuelve a «Todas las fuentes».
        </EmptyState>
      )}
      {docs && !docs.length && !source && (
        <EmptyState
          icon={FileStack}
          title="Este espacio todavía no tiene documentos."
          action={
            can("documents.write") && (
              <button className="secondary" onClick={() => pick(null)}>
                <Upload /> Subir el primero
              </button>
            )
          }
        >
          {can("documents.write") ? "Sube un PDF, DOCX, XLSX o una imagen para empezar." : "Cuando alguien suba un archivo aparecerá aquí."}
        </EmptyState>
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
