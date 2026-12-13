"use client";
import { useEffect, useRef, useState } from "react";
import {
  Search,
  Star,
  SlidersHorizontal,
  Cloud,
  HardDrive,
  Folder,
  ArrowDown,
  ArrowUp,
  File,
} from "lucide-react";
import { documents, sources } from "./documents";
import Preview from "./preview";

export default function Library() {
  const [query, set] = useState("");
  const [source, filter] = useState("");
  const [stars, save] = useState([0, 2]);
  const [favorites, tab] = useState(false);
  const [selected, open] = useState<number | null>(null);
  const [reverse, sort] = useState(false);
  const search = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      if (
        (event.ctrlKey || event.metaKey) &&
        event.key === "k" &&
        !document.querySelector("dialog[open]")
      ) {
        event.preventDefault();
        search.current?.focus();
      }
    };
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, []);
  const matches = documents
    .map((doc, id) => ({ doc, id }))
    .filter(
      ({ doc: [name, type, s, v], id }) =>
        (!favorites || stars.includes(id)) &&
        (!source || sources[s] === source) &&
        [name, type, sources[s], "v" + v]
          .join(" ")
          .toLowerCase()
          .includes(query.trim().toLowerCase()),
    );
  if (reverse) matches.reverse();
  return (
    <>
      <div className="heading">
        <h1>Biblioteca</h1>
        <span aria-live="polite">{matches.length}</span>
      </div>
      <div className="tools">
        <label className="search">
          <Search />
          <input
            ref={search}
            type="search"
            aria-label="Buscar documentos"
            placeholder="Buscar documentos…"
            value={query}
            onChange={(e) => set(e.target.value)}
          />
          <kbd>Ctrl K</kbd>
        </label>
        <label className="filter">
          <SlidersHorizontal />
          {source || "Fuente"}
          <select
            aria-label="Fuente"
            value={source}
            onChange={(e) => filter(e.target.value)}
          >
            <option value="">Todas las fuentes</option>
            {sources.map((s) => (
              <option key={s}>{s}</option>
            ))}
          </select>
        </label>
      </div>
      <div className="tabs">
        <button aria-pressed={!favorites} onClick={() => tab(false)}>
          Todos
        </button>
        <button aria-pressed={favorites} onClick={() => tab(true)}>
          Favoritos
        </button>
      </div>
      <div className="grid labels">
        <span>Documento</span>
        <span>Fuente</span>
        <button onClick={() => sort(!reverse)}>
          Modificado {reverse ? <ArrowUp /> : <ArrowDown />}
        </button>
      </div>
      {matches.map(({ doc: [title, type, s, v, date], id }) => {
        const Icon = [HardDrive, Cloud, Folder][s];
        const active = stars.includes(id);
        return (
          <div className="record" key={id}>
            <button className="grid file" onClick={() => open(id)}>
              <span className="name">
                <span className="format" data-kind={type}>
                  <File />
                  <span>{type}</span>
                </span>
                <span>
                  {title} <small>v{v}</small>
                </span>
              </span>
              <span className="source">
                <Icon />
                {sources[s]}
              </span>
              <span className="date">{date}</span>
            </button>
            <button
              className="star"
              aria-label={"Favorito " + title + " v" + v}
              aria-pressed={active}
              onClick={() =>
                save(active ? stars.filter((i) => i !== id) : [...stars, id])
              }
            >
              <Star fill={active ? "currentColor" : "none"} />
            </button>
          </div>
        );
      })}
      {!matches.length && (
        <p role="status">
          {favorites && !stars.length
            ? "Marca un documento con la estrella para guardarlo aquí."
            : "Sin resultados. Prueba otra búsqueda o fuente."}
        </p>
      )}
      {selected !== null && <Preview id={selected} close={() => open(null)} />}
    </>
  );
}
