"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useState, useRef, useEffect } from "react";
import {
  Building2,
  ChevronRight,
  FileText,
  ArrowUpRight,
  Library,
  Folder,
  Activity,
  Database,
  Tags,
  SlidersHorizontal,
  MessagesSquare,
  X,
  Menu,
  ArrowUp,
} from "lucide-react";

const routes = [
  ["/", "Biblioteca", Library],
  ["/carpetas", "Carpetas", Folder],
  ["/actividad", "Actividad", Activity],
  ["/fuentes", "Fuentes", Database],
  ["/catalogos", "Catálogos", Tags],
  ["/parametros", "Parámetros", SlidersHorizontal],
] as const;

import Preview from "./preview";
export default function Shell({ children }: { children: React.ReactNode }) {
  const path = usePathname();
  const [panel, set] = useState("");
  const [citation, show] = useState(false);

  const trigger = useRef<HTMLButtonElement | null>(null);
  function close() {
    set("");
    trigger.current?.focus();
  }
  useEffect(() => {
    const media = matchMedia("(max-width: 950px)");
    const reset = () => set("");
    media.addEventListener("change", reset);
    if (panel)
      document.querySelector<HTMLButtonElement>(".open .close")?.focus();
    return () => media.removeEventListener("change", reset);
  }, [panel]);
  return (
    <div
      className="shell"
      onKeyDown={(e) => {
        if (e.key === "Escape" && panel && !citation) close();
      }}
    >
      <header inert={!!panel}>
        <button
          aria-label="Menú"
          onClick={(e) => {
            trigger.current = e.currentTarget;
            set("menu");
          }}
        >
          <Menu />
        </button>
        <strong>
          <Logo />
          FolioTrace
        </strong>
        <button
          aria-label="Chat"
          onClick={(e) => {
            trigger.current = e.currentTarget;
            set("chat");
          }}
        >
          <MessagesSquare />
        </button>
      </header>
      <aside className={panel === "menu" ? "open" : ""}>
        <strong className="bar">
          <Logo />
          FolioTrace
          <Close hide={close} />
        </strong>
        <nav>
          {routes.map(([url, name, Icon], i) => (
            <div key={url}>
              {i === 3 && <p>Administración</p>}
              <Link
                href={url}
                aria-current={path === url ? "page" : undefined}
                onClick={close}
              >
                <Icon />
                {name}
              </Link>
            </div>
          ))}
        </nav>
        <footer>
          <span className="avatar">EN</span>
          <div>
            Estudio Norte
            <br />
            <small>Lector</small>
          </div>
        </footer>
      </aside>
      <main inert={!!panel}>
        <div className="bar crumb">
          <Building2 />
          Estudio Norte <ChevronRight />{" "}
          <b>{routes.find((r) => r[0] === path)?.[1]}</b>
          <small>Demostración</small>
        </div>
        <div className="content">{children}</div>
      </main>
      <section
        aria-label="Asistente"
        className={panel === "chat" ? "open" : ""}
      >
        <div className="bar">
          <MessagesSquare />
          <b>Asistente</b>
          <Close hide={close} />
        </div>
        <div className="thread">
          <small>
            <Library /> Toda la biblioteca
          </small>
          <blockquote>¿Cuántos días tengo para registrar un gasto?</blockquote>
          <strong>
            <Logo />
            FolioTrace
          </strong>
          <p>
            Tienes <b>15 días</b> desde la fecha de compra para registrar el
            gasto.{" "}
            <button className="accent" onClick={() => show(true)}>
              [1]
            </button>
          </p>
          <button className="cite" onClick={() => show(true)}>
            <span>
              <FileText />
              Política de gastos
              <ArrowUpRight />
            </span>
            <small>Versión 2 · Página 1</small>
          </button>
          <details>
            <summary>¿Qué cambió en esta versión?</summary>
            <p>
              El plazo pasó de 10 a 15 días. La revisión anterior sigue en la
              biblioteca como v1.
            </p>
          </details>
        </div>
        <div className="composer">
          <div>
            Pregunta a tus documentos…
            <ArrowUp />
          </div>
          Conversación de ejemplo
        </div>
        {citation && <Preview id={0} close={() => show(false)} />}
      </section>
    </div>
  );
}
function Logo() {
  return (
    <svg className="logo" viewBox="0 0 28 28" aria-hidden="true">
      <path
        fill="currentColor"
        d="M2 6 24 1v6L2 12zm0 9 19-4.4v6L2 21zm0 9 10-2.4v4L2 28z"
      />
    </svg>
  );
}
function Close({ hide }: { hide: () => void }) {
  return (
    <button className="close" aria-label="Cerrar" onClick={hide}>
      <X />
    </button>
  );
}
