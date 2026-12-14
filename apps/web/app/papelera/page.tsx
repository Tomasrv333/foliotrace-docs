"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { File, RotateCcw, Trash2, X } from "lucide-react";
import { api, dateTime, describe } from "../api";
import { useSession } from "../session";
import { EmptyState, SkeletonRows, Spinner } from "../ui";

type Item = {
  id: string;
  title: string;
  deletedAt: string;
  deletedBy: string | null;
  folder: string | null;
  versions: number;
  format: "pdf" | "docx" | "xlsx" | "image";
  label: string | null;
  source: string;
  purgeAt: string;
  daysLeft: number;
};
type Trash = { trashDays: number; items: Item[] };
const badge = { pdf: "PDF", docx: "DOCX", xlsx: "XLSX", image: "IMG" } as const;
const day = (iso: string) => new Date(iso).toLocaleDateString("es", { day: "numeric", month: "long" });
const left = (n: number) => (n === 0 ? "hoy" : n === 1 ? "en 1 día" : `en ${n} días`);

/**
 * Papelera del espacio: lo retirado de la biblioteca, cuánto le queda antes de borrarse y quién lo
 * retiró. Restaurar es inmediato; eliminar definitivamente pide confirmación porque no se deshace.
 */
export default function TrashPage() {
  const { space, can } = useSession();
  const [trash, setTrash] = useState<Trash | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [purging, setPurging] = useState<{ item: Item; trigger: HTMLElement } | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const canRestore = can("documents.delete");
  const canPurge = can("trash.purge");

  const load = useCallback(
    () =>
      api<Trash>(`/spaces/${space.id}/trash`)
        .then((t) => {
          setTrash(t);
          setError("");
        })
        .catch((e) => setError(describe(e))),
    [space.id],
  );
  useEffect(() => {
    load();
  }, [load]);

  async function restore(item: Item) {
    try {
      await api(`/spaces/${space.id}/trash/${item.id}/restore`, { method: "POST" });
      setNotice(`«${item.title}» volvió a la biblioteca${item.versions === 1 ? "" : ` con sus ${item.versions} revisiones`}.`);
      await load();
      heading.current?.focus();
    } catch (e) {
      setError(describe(e));
    }
  }

  async function purge(item: Item) {
    try {
      await api(`/spaces/${space.id}/trash/${item.id}`, { method: "DELETE" });
      setNotice(`«${item.title}» se eliminó definitivamente.`);
      setPurging(null);
      await load();
      heading.current?.focus();
    } catch (e) {
      setPurging(null);
      setError(describe(e));
    }
  }

  return (
    <>
      <div className="heading">
        <h1 ref={heading} tabIndex={-1}>
          Papelera
        </h1>
        {trash && <span aria-live="polite">{trash.items.length}</span>}
      </div>
      <p className="lead">
        Lo que se retira de la biblioteca deja de aparecer en la búsqueda, el chat y las integraciones, pero se puede
        restaurar durante {trash ? `${trash.trashDays} días` : "el plazo del espacio"}. Después se borra con sus
        revisiones y archivos.
        {!canRestore && " Tu rol permite consultarla, no restaurar."}
      </p>
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      <p role="status" className="notice" hidden={!notice}>
        {notice}
      </p>
      <div className="trash-list">
        {trash?.items.map((item) => (
          <div className="record" key={item.id}>
            <span className="name">
              <span className="format" data-kind={badge[item.format]}>
                <File />
                <span>{badge[item.format]}</span>
              </span>
              <span>
                {item.title} {item.label && <small>{item.label}</small>}
                <span className="when">
                  Retirado {dateTime(item.deletedAt)}
                  {item.deletedBy ? ` por ${item.deletedBy}` : ""} · {item.source} · se borra{" "}
                  <b className={item.daysLeft <= 3 ? "soon" : undefined}>{left(item.daysLeft)}</b>
                  <span className="sr-only"> ({day(item.purgeAt)})</span>
                </span>
              </span>
            </span>
            {(canRestore || canPurge) && (
              <span className="trash-actions">
                {canRestore && (
                  <button className="secondary" aria-label={`Restaurar ${item.title}`} onClick={() => restore(item)}>
                    <RotateCcw /> Restaurar
                  </button>
                )}
                {canPurge && (
                  <button
                    className="secondary danger"
                    aria-label={`Eliminar definitivamente ${item.title}`}
                    onClick={(e) => setPurging({ item, trigger: e.currentTarget })}
                  >
                    <Trash2 /> Eliminar
                  </button>
                )}
              </span>
            )}
          </div>
        ))}
      </div>
      {!trash && !error && <SkeletonRows rows={3} label="Cargando la papelera…" />}
      {trash && trash.items.length === 0 && (
        <EmptyState icon={Trash2} title="La papelera está vacía.">
          Lo que retires de la biblioteca quedará aquí {trash.trashDays} días antes de borrarse.
        </EmptyState>
      )}
      {purging && (
        <ConfirmPurge
          item={purging.item}
          confirm={() => purge(purging.item)}
          close={() => {
            purging.trigger.isConnected ? purging.trigger.focus() : heading.current?.focus();
            setPurging(null);
          }}
        />
      )}
    </>
  );
}

function ConfirmPurge({ item, confirm, close }: { item: Item; confirm: () => void; close: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [busy, setBusy] = useState(false);
  const cancel = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    cancel.current?.focus();
    return () => dialog.removeAttribute("open");
  }, []);
  return (
    <dialog ref={ref} onClose={close} aria-labelledby="purge-title" aria-describedby="purge-text">
      <div className="bar">
        <span id="purge-title">Eliminar definitivamente</span>
        <button aria-label="Cerrar" onClick={() => ref.current?.close()}>
          <X />
        </button>
      </div>
      <div className="paper">
        <p id="purge-text">
          Se borrarán «{item.title}», {item.versions === 1 ? "su revisión" : `sus ${item.versions} revisiones`}, sus archivos
          y las citas de chats que lo mencionan. Esta acción no se puede deshacer.
        </p>
        <div className="confirm-actions">
          <button ref={cancel} className="secondary" onClick={() => ref.current?.close()}>
            Cancelar
          </button>
          <button
            className="primary danger-fill"
            disabled={busy}
            aria-busy={busy}
            onClick={() => {
              setBusy(true);
              confirm();
            }}
          >
            {busy && <Spinner />}
            Eliminar definitivamente
          </button>
        </div>
      </div>
    </dialog>
  );
}
