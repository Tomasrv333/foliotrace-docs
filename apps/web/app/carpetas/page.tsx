"use client";
import { useCallback, useEffect, useMemo, useState } from "react";
import { File, Folder, FolderOpen, FolderPlus, Inbox, Library, MoveRight } from "lucide-react";
import { api, describe } from "../api";
import { EmptyState, SkeletonRows } from "../ui";
import { useSession } from "../session";

type FolderRow = { key: string; label: string; parent: string | null; active: boolean; sort: number; documents: number; total: number };
type Tree = { all: number; unfiled: number; maxDepth: number; folders: FolderRow[] };
type Doc = { id: string; title: string; label: string | null; folder: string | null; format: string; source: string };

// Selection: "" every document, "_none" outside every folder, otherwise a folder key.
const ALL = "";
const UNFILED = "_none";
const badge: Record<string, string> = { pdf: "PDF", docx: "DOCX", xlsx: "XLSX", image: "IMG" };

/** Stable catalog key from a visible name: lowercase ASCII, digits and hyphens. */
const slug = (label: string) =>
  label
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 63);

export default function Folders() {
  const { space, can } = useSession();
  const [tree, setTree] = useState<Tree | null>(null);
  const [docs, setDocs] = useState<Doc[] | null>(null);
  const [selected, select] = useState(ALL);
  const [deep, setDeep] = useState(true);
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const [target, setTarget] = useState("");
  const [name, setName] = useState("");
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const canMove = can("documents.move");
  const canCreate = can("catalogs.write");
  const base = `/spaces/${space.id}`;

  const byKey = useMemo(() => new Map(tree?.folders.map((f) => [f.key, f])), [tree]);
  const children = useMemo(() => {
    const map = new Map<string | null, FolderRow[]>();
    for (const f of tree?.folders ?? []) {
      const parent = f.parent && byKey.has(f.parent) ? f.parent : null;
      map.set(parent, [...(map.get(parent) ?? []), f]);
    }
    return map;
  }, [tree, byKey]);
  const path = (key: string) => {
    const names: string[] = [];
    for (let at: string | null = key, guard = 0; at && guard < 10; at = byKey.get(at)?.parent ?? null, guard++)
      names.unshift(byKey.get(at)?.label ?? at);
    return names.join(" / ");
  };
  const depth = (key: string) => path(key).split(" / ").length;

  const loadTree = useCallback(
    () => api<Tree>(`${base}/folders`).then(setTree).catch((e) => setError(describe(e))),
    [base],
  );
  const loadDocs = useCallback(async () => {
    const query = selected === ALL ? "" : `?folder=${encodeURIComponent(selected)}${deep && selected !== UNFILED ? "&deep=true" : ""}`;
    try {
      setDocs(await api<Doc[]>(`${base}/documents${query}`));
    } catch (e) {
      setError(describe(e));
    }
  }, [base, selected, deep]);
  useEffect(() => {
    loadTree();
  }, [loadTree]);
  useEffect(() => {
    setChecked(new Set());
    loadDocs();
  }, [loadDocs]);

  async function move() {
    const to = target === UNFILED ? null : target;
    try {
      const r = await api<{ moved: number; unchanged: number; label: string | null }>(`${base}/documents/move`, {
        method: "POST",
        body: { documents: [...checked], folder: to },
      });
      const where = to ? `a «${path(to)}»` : "fuera de toda carpeta";
      setNotice(
        r.moved === 0
          ? `Ya estaban ${to ? "en «" + path(to) + "»" : "sin carpeta"}.`
          : `${r.moved === 1 ? "Se movió 1 documento" : `Se movieron ${r.moved} documentos`} ${where}.`,
      );
      setError("");
      setChecked(new Set());
      setTarget("");
      await Promise.all([loadTree(), loadDocs()]);
    } catch (e) {
      setError(describe(e));
    }
  }

  async function create(event: React.FormEvent) {
    event.preventDefault();
    const parent = selected !== ALL && selected !== UNFILED ? selected : null;
    let key = slug(name) || "carpeta";
    for (let n = 2; byKey.has(key); n++) key = `${slug(name) || "carpeta"}-${n}`;
    try {
      await api(`${base}/catalogs/folders/${key}`, {
        method: "PUT",
        body: { label: name.trim(), active: true, sort: tree?.folders.length ?? 0, parent },
      });
      setNotice(`Carpeta «${name.trim()}» creada${parent ? ` dentro de «${path(parent)}»` : ""}.`);
      setError("");
      setName("");
      await loadTree();
    } catch (e) {
      setError(describe(e));
    }
  }

  const current = byKey.get(selected);
  const title = selected === ALL ? "Todos los documentos" : selected === UNFILED ? "Sin carpeta" : path(selected);
  const subfolders = current ? (children.get(current.key) ?? []).length : 0;
  const active = (tree?.folders ?? []).filter((f) => f.active);
  const nestable = !current || depth(current.key) < (tree?.maxDepth ?? 6);

  const node = (f: FolderRow) => (
    <li key={f.key}>
      <button
        className="folder-node"
        aria-current={selected === f.key ? "true" : undefined}
        data-inactive={!f.active || undefined}
        onClick={() => select(f.key)}
      >
        {selected === f.key ? <FolderOpen /> : <Folder />}
        <span className="grow">
          {f.label}
          {!f.active && <small> · inactiva</small>}
        </span>
        <small aria-label={`${f.total} documentos`}>{f.total}</small>
      </button>
      {(children.get(f.key) ?? []).length > 0 && <ul>{children.get(f.key)!.map(node)}</ul>}
    </li>
  );

  return (
    <>
      <div className="heading">
        <h1>Carpetas</h1>
        {tree && <span>{tree.folders.length}</span>}
      </div>
      <p className="lead">
        Organiza los documentos de {space.name} en carpetas y subcarpetas. Mover un documento no cambia sus versiones ni sus
        citas.
      </p>
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      <p role="status" className="notice" hidden={!notice}>
        {notice}
      </p>
      <div className="folders">
        <nav aria-label="Árbol de carpetas" className="folder-tree">
          <ul>
            <li>
              <button className="folder-node" aria-current={selected === ALL ? "true" : undefined} onClick={() => select(ALL)}>
                <Library />
                <span className="grow">Todos los documentos</span>
                <small>{tree?.all ?? ""}</small>
              </button>
            </li>
            <li>
              <button className="folder-node" aria-current={selected === UNFILED ? "true" : undefined} onClick={() => select(UNFILED)}>
                <Inbox />
                <span className="grow">Sin carpeta</span>
                <small>{tree?.unfiled ?? ""}</small>
              </button>
            </li>
          </ul>
          {!tree && !error && <SkeletonRows rows={3} variant="line" label="Cargando carpetas…" />}
          <ul className="folder-root">
            {(children.get(null) ?? []).map(node)}
          </ul>
          {tree && !tree.folders.length && (
            <p className="hint">
              Todavía no hay carpetas.{canCreate ? " Crea la primera abajo." : " Un administrador puede crearlas."}
            </p>
          )}
          {canCreate && (
            <form className="folder-new" onSubmit={create}>
              <label className="sr-only" htmlFor="folder-name">
                Nueva carpeta{current ? ` dentro de ${current.label}` : ""}
              </label>
              <input
                id="folder-name"
                className="field grow"
                placeholder={current ? `Subcarpeta de ${current.label}` : "Nueva carpeta"}
                maxLength={80}
                required
                disabled={!nestable}
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
              <button className="secondary" disabled={!nestable} title={nestable ? "Crear carpeta" : "Profundidad máxima alcanzada"}>
                <FolderPlus /> Crear
              </button>
            </form>
          )}
        </nav>
        <div className="folder-docs" role="region" aria-label={title}>
          <h2 className="subhead">
            {title} <small>{docs?.length ?? ""}</small>
          </h2>
          {current && (
            <div className="tools folder-options">
              {subfolders > 0 && (
                <label className="check">
                  <input type="checkbox" checked={deep} onChange={(e) => setDeep(e.target.checked)} />
                  Incluir {subfolders === 1 ? "1 subcarpeta" : `${subfolders} subcarpetas`}
                </label>
              )}
              {!current.active && <small>Carpeta inactiva: conserva sus documentos, pero no recibe nuevos.</small>}
            </div>
          )}
          {canMove && docs && docs.length > 0 && (
            <div className="tools move-bar" role="group" aria-label="Mover documentos">
              <label className="check">
                <input
                  type="checkbox"
                  aria-label="Seleccionar todos"
                  checked={checked.size > 0 && checked.size === docs.length}
                  onChange={(e) => setChecked(e.target.checked ? new Set(docs.map((d) => d.id)) : new Set())}
                />
                {checked.size ? `${checked.size} seleccionados` : "Seleccionar"}
              </label>
              <select
                className="field"
                aria-label="Carpeta de destino"
                value={target}
                disabled={!checked.size}
                onChange={(e) => setTarget(e.target.value)}
              >
                <option value="">Mover a…</option>
                <option value={UNFILED}>Sin carpeta</option>
                {active.map((f) => (
                  <option key={f.key} value={f.key}>
                    {path(f.key)}
                  </option>
                ))}
              </select>
              <button className="secondary" disabled={!checked.size || !target} onClick={move}>
                <MoveRight /> Mover
              </button>
            </div>
          )}
          {docs?.map((d) => (
            <div className="row folder-doc" key={d.id}>
              {canMove && (
                <input
                  type="checkbox"
                  aria-label={`Seleccionar ${d.title}`}
                  checked={checked.has(d.id)}
                  onChange={(e) => {
                    const next = new Set(checked);
                    if (e.target.checked) next.add(d.id);
                    else next.delete(d.id);
                    setChecked(next);
                  }}
                />
              )}
              <span className="name">
                <span className="format" data-kind={badge[d.format]}>
                  <File />
                  <span>{badge[d.format]}</span>
                </span>
                <span>
                  {d.title} <small>{d.label}</small>
                  <small className="tags">
                    <span>{d.folder ? path(d.folder) : "Sin carpeta"}</span>
                    <span>{d.source}</span>
                  </small>
                </span>
              </span>
            </div>
          ))}
          {!docs && !error && <SkeletonRows rows={4} label="Cargando documentos…" />}
          {docs && !docs.length && (
            <EmptyState icon={FolderOpen} title="No hay documentos aquí." compact>
              {canMove ? "Selecciona documentos en otra carpeta y muévelos a esta." : "Cuando alguien mueva documentos a esta carpeta aparecerán aquí."}
            </EmptyState>
          )}
        </div>
      </div>
    </>
  );
}
