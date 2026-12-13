"use client";
import { useEffect, useRef } from "react";
import { X } from "lucide-react";
import { documents, sources } from "./documents";

export default function Preview({
  id,
  close,
}: {
  id: number;
  close: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [title, type, source, v, , text] = documents[id];
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.removeAttribute("open");
  }, []);
  return (
    <dialog ref={ref} onClose={close} aria-labelledby="preview-title">
      <div className="bar">
        Vista de ejemplo · {type}
        <button aria-label="Cerrar vista" onClick={() => ref.current?.close()}>
          <X />
        </button>
      </div>
      <div className="paper">
        <small>
          {sources[source]} · v{v}
        </small>
        <h2 id="preview-title">{title}</h2>
        {id === 0 ? (
          <>
            <mark>{text}</mark>
            <p className="accent">[1] Página 1</p>
          </>
        ) : (
          text
        )}
      </div>
    </dialog>
  );
}
