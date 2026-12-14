"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { ArrowLeft, ArrowLeftRight, X } from "lucide-react";
import { api, ApiError, dateTime, describe } from "../api";
import { SkeletonRows } from "../ui";
import Evidence, { place, type Citation, type Resolved } from "../evidence";
import { useSession } from "../session";

type Version = { id: string; label: string | null; state: string; createdAt: string; active: boolean; format: string };
type Side = { exact: boolean; regions: Citation[] };
type Hunk = {
  n: number;
  kind: "changed" | "added" | "removed";
  removed: number;
  added: number;
  segments: { op: "equal" | "delete" | "insert"; text: string }[];
  from: Side;
  to: Side;
};
type Comparison = {
  title: string;
  from: { id: string; label: string | null; words: number };
  to: { id: string; label: string | null; words: number };
  identical: boolean;
  stats: { removed: number; added: number; changes: number };
  truncated: boolean;
  coarse: boolean;
  hunks: Hunk[];
};
const kindText = { changed: "Modificado", added: "Añadido", removed: "Eliminado" } as const;
const errors: Record<string, string> = {
  version_not_ready: "Una de las revisiones todavía se está procesando o falló.",
  same_version: "Elige dos revisiones distintas.",
};
const words = (n: number) => `${n} ${n === 1 ? "palabra" : "palabras"}`;

/**
 * U2 · Comparar dos revisiones de un documento. Las revisiones son inmutables, así que la
 * comparación sale de los fragmentos ya guardados. Cada cambio lleva a su región en cada revisión.
 */
export default function ComparePage() {
  const { space } = useSession();
  const [doc, setDoc] = useState("");
  const [versions, setVersions] = useState<Version[] | null>(null);
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [result, setResult] = useState<Comparison | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState<{ citation: Citation; label: string; hunk: number; exact: boolean; trigger: HTMLElement } | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    const q = new URLSearchParams(location.search);
    const id = q.get("documento") ?? "";
    setDoc(id);
    if (!id) return;
    api<Version[]>(`/spaces/${space.id}/documents/${id}/versions`)
      .then((list) => {
        const ready = list.filter((v) => v.state === "ready");
        setVersions(ready);
        // Por omisión: la revisión activa contra la anterior a ella (o las dos más recientes).
        const active = Math.max(0, ready.findIndex((v) => v.active));
        const newer = ready[active];
        const older = ready[active + 1] ?? ready[active - 1];
        const a = q.get("de") && ready.some((v) => v.id === q.get("de")) ? q.get("de")! : older?.id ?? "";
        const b = q.get("a") && ready.some((v) => v.id === q.get("a")) ? q.get("a")! : newer?.id ?? "";
        setFrom(a);
        setTo(b);
      })
      .catch((e) => setError(describe(e)));
  }, [space.id]);

  const run = useCallback(async () => {
    if (!doc || !from || !to || from === to) {
      setResult(null);
      return;
    }
    setBusy(true);
    setError("");
    history.replaceState(null, "", `/comparar?documento=${doc}&de=${from}&a=${to}`);
    try {
      setResult(await api<Comparison>(`/spaces/${space.id}/documents/${doc}/compare?from=${from}&to=${to}`));
    } catch (e) {
      setResult(null);
      setError(e instanceof ApiError && errors[e.code] ? errors[e.code] : describe(e));
    } finally {
      setBusy(false);
    }
  }, [space.id, doc, from, to]);
  useEffect(() => {
    run();
  }, [run]);

  const label = (id: string) => versions?.find((v) => v.id === id)?.label ?? "revisión";
  const swap = () => {
    setFrom(to);
    setTo(from);
  };
  const title = result?.title;

  if (!doc)
    return (
      <p role="status">
        Elige un documento con dos o más revisiones en la <Link href="/">Biblioteca</Link>.
      </p>
    );
  return (
    <>
      <Link href="/" className="back">
        <ArrowLeft /> Biblioteca
      </Link>
      <div className="heading">
        <h1 ref={heading} tabIndex={-1}>
          Comparar revisiones
        </h1>
        {title && <span>{title}</span>}
      </div>
      {versions && versions.length < 2 ? (
        <p role="status">Este documento tiene una sola revisión lista. Sube otra para comparar.</p>
      ) : (
        <div className="compare-pick">
          <label>
            <span>Anterior</span>
            <select className="field" value={from} onChange={(e) => setFrom(e.target.value)}>
              {versions?.map((v) => (
                <option key={v.id} value={v.id}>
                  {v.label} · {dateTime(v.createdAt)}
                  {v.active ? " · activa" : ""}
                </option>
              ))}
            </select>
          </label>
          <button className="secondary" aria-label="Intercambiar revisiones" data-tip="Intercambiar" onClick={swap}>
            <ArrowLeftRight />
          </button>
          <label>
            <span>Nueva</span>
            <select className="field" value={to} onChange={(e) => setTo(e.target.value)}>
              {versions?.map((v) => (
                <option key={v.id} value={v.id}>
                  {v.label} · {dateTime(v.createdAt)}
                  {v.active ? " · activa" : ""}
                </option>
              ))}
            </select>
          </label>
        </div>
      )}
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      {from && from === to && <p role="status">Elige dos revisiones distintas.</p>}
      {busy && !result && <SkeletonRows rows={4} variant="card" label="Comparando…" />}
      {result && (
        <div role="region" className="compare" aria-label={`Cambios de ${label(from)} a ${label(to)}`} aria-busy={busy}>
          <p role="status" className="compare-stats">
            {result.identical ? (
              <>El texto de {result.from.label} y {result.to.label} es idéntico.</>
            ) : (
              <>
                <b>
                  {result.stats.changes} {result.stats.changes === 1 ? "cambio" : "cambios"}
                </b>{" "}
                de {result.from.label} a {result.to.label}
                <del>−{words(result.stats.removed)}</del>
                <ins>+{words(result.stats.added)}</ins>
              </>
            )}
          </p>
          {result.truncated && (
            <p className="note">Hay más cambios de los que se muestran. Se listan los primeros {result.hunks.length}.</p>
          )}
          {result.coarse && (
            <p className="note">Algún tramo cambió tanto que se muestra como reemplazo completo, sin detalle palabra por palabra.</p>
          )}
          <ol>
            {result.hunks.map((h) => (
              <li key={h.n} className="hunk" data-kind={h.kind}>
                <div className="hunk-head">
                  <span className="ref">{h.n}</span>
                  <b>{kindText[h.kind]}</b>
                  <span className="jumps">
                    <Jump side={h.from} label={result.from.label ?? ""} onOpen={(c, t) => setOpen({ citation: c, label: result.from.label ?? "", hunk: h.n, exact: h.from.exact, trigger: t })} />
                    <Jump side={h.to} label={result.to.label ?? ""} onOpen={(c, t) => setOpen({ citation: c, label: result.to.label ?? "", hunk: h.n, exact: h.to.exact, trigger: t })} />
                  </span>
                </div>
                <p className="diff">
                  {h.segments.map((s, i) =>
                    s.op === "delete" ? (
                      <del key={i}>{s.text}</del>
                    ) : s.op === "insert" ? (
                      <ins key={i}>{s.text}</ins>
                    ) : (
                      <span key={i}>{s.text}</span>
                    ),
                  )}
                </p>
              </li>
            ))}
          </ol>
        </div>
      )}
      {open && (
        <RegionDialog
          spaceId={space.id}
          citation={open.citation}
          label={open.label}
          hunk={open.hunk}
          exact={open.exact}
          close={() => {
            open.trigger.focus();
            setOpen(null);
          }}
        />
      )}
    </>
  );
}

/** Botones para saltar a la región del cambio en una revisión: uno por fragmento tocado. */
function Jump({ side, label, onOpen }: { side: Side; label: string; onOpen: (c: Citation, trigger: HTMLElement) => void }) {
  if (!side.regions.length) return <span className="jump none">{label}: sin texto</span>;
  return (
    <>
      {side.regions.slice(0, 3).map((c) => (
        <button
          key={c.fragment}
          className="jump"
          data-exact={side.exact}
          aria-label={`${side.exact ? "Ver en" : "Ver la posición en"} ${label} · ${place(c)}`}
          onClick={(e) => onOpen(c, e.currentTarget)}
        >
          {label} · {place(c)}
        </button>
      ))}
      {side.regions.length > 3 && <span className="jump none">+{side.regions.length - 3}</span>}
    </>
  );
}

function RegionDialog({
  spaceId,
  citation: c,
  label,
  hunk,
  exact,
  close,
}: {
  spaceId: string;
  citation: Citation;
  label: string;
  hunk: number;
  exact: boolean;
  close: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [resolved, setResolved] = useState<Resolved | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    api<Resolved>(`/spaces/${spaceId}/citations/${c.fragment}?document=${c.document}&version=${c.version}`)
      .then(setResolved)
      .catch((e) => setError(describe(e)));
    return () => dialog.removeAttribute("open");
  }, [spaceId, c.fragment, c.document, c.version]);
  return (
    <dialog ref={ref} onClose={close} aria-labelledby="region-title" className={resolved?.format === "image" ? "wide" : undefined}>
      <div className="bar">
        Cambio {hunk} · {label} · {place(c)}
        <button aria-label="Cerrar vista" onClick={() => ref.current?.close()}>
          <X />
        </button>
      </div>
      <div className="paper">
        <small>{exact ? `Región del cambio en ${label}` : `En ${label} no hay texto de este cambio; esta es la región vecina`}</small>
        <h2 id="region-title">{resolved?.title ?? "…"}</h2>
        {error && <p role="alert">{error}</p>}
        {resolved && <Evidence resolved={resolved} index={hunk} />}
      </div>
    </dialog>
  );
}
