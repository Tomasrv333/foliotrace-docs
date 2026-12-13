"use client";
import { useEffect, useRef, useState } from "react";
import { Search, File, HardDrive, X, ArrowUpRight } from "lucide-react";
import { api, describe } from "./api";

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
};
type Citation = { workspace: string; document: string; version: string; fragment: string; page: number; region: number[] };
type Hit = { citation: Citation; text: string; title: string; label: string; similarity: number };
type Results = { query: string; insufficient: boolean; results: Hit[]; parameters: { revision: number; topK: number } };
type Resolved = { citation: Citation; text: string; title: string; label: string; file: string };

export default function Library() {
  const { space } = useSession();
  const [docs, setDocs] = useState<Doc[] | null>(null);
  const [error, setError] = useState("");
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<Results | null>(null);
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState<{ hit: Hit; index: number; trigger: HTMLElement } | null>(null);
  const search = useRef<HTMLInputElement>(null);

  useEffect(() => {
    api<Doc[]>(`/spaces/${space.id}/documents`).then(setDocs).catch((e) => setError(describe(e)));
  }, [space.id]);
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
      setResults(await api<Results>(`/spaces/${space.id}/search?q=${encodeURIComponent(query.trim())}`));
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
      </form>
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      {results && (
        <div className="evidence" role="region" aria-label="Evidencia encontrada">
          <h2>
            Evidencia en {space.name}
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
                    aria-label={`[${i + 1}] ${hit.title} · ${hit.label} · p. ${hit.citation.page}`}
                    onClick={(e) => setOpen({ hit, index: i + 1, trigger: e.currentTarget })}
                  >
                    <span className="ref">[{i + 1}]</span>
                    <span>
                      <b>
                        {hit.title} · {hit.label} · p. {hit.citation.page}
                      </b>
                      <span className="quote">{hit.text}</span>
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
              <span className="format" data-kind="PDF">
                <File />
                <span>PDF</span>
              </span>
              <span>
                {doc.title} <small>{doc.label}</small>
                <small className="sr-only"> · {doc.versions} revisiones</small>
              </span>
            </span>
            <span className="source">
              <HardDrive />
              {doc.source}
            </span>
            <span className="date">
              {doc.updatedAt ? day(doc.updatedAt) : "—"}
            </span>
          </a>
        </div>
      ))}
      {docs && !docs.length && (
        <p role="status">Este espacio todavía no tiene documentos. La carga llega en H2.1.</p>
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
    <dialog ref={ref} onClose={close} aria-labelledby="citation-title">
      <div className="bar">
        Cita [{index}] · {hit.label} · página {c.page}
        <button aria-label="Cerrar vista" onClick={() => ref.current?.close()}>
          <X />
        </button>
      </div>
      <div className="paper">
        <small>Biblioteca propia · {hit.label}</small>
        <h2 id="citation-title">{hit.title}</h2>
        {error && <p role="alert">{error}</p>}
        {resolved && (
          <>
            <mark>{resolved.text}</mark>
            <p className="accent">
              [{index}] Página {c.page}
            </p>
            <a className="open-file" href={`${resolved.file}#page=${c.page}`} target="_blank" rel="noopener">
              Abrir el PDF en la página {c.page} <ArrowUpRight />
            </a>
          </>
        )}
      </div>
    </dialog>
  );
}
