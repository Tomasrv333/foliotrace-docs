"use client";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useState, useRef, useEffect } from "react";
import { api, ApiError, roleNames } from "./api";
import { SessionContext, SPACE_KEY, type Me } from "./session";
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
  Users,
  ScrollText,
  LogOut,
  Lock,
} from "lucide-react";

// [url, name, icon, permission, administration]
const routes = [
  ["/", "Biblioteca", Library, "documents.read", false],
  ["/carpetas", "Carpetas", Folder, "documents.read", false],
  ["/actividad", "Actividad", Activity, "documents.read", false],
  ["/miembros", "Miembros", Users, "members.read", true],
  ["/fuentes", "Fuentes", Database, "sources.read", true],
  ["/catalogos", "Catálogos", Tags, "catalogs.read", true],
  ["/parametros", "Parámetros", SlidersHorizontal, "parameters.read", true],
  ["/auditoria", "Auditoría", ScrollText, "audit.read", true],
] as const;
const publicRoutes = ["/ingresar", "/invitacion"];

import Preview from "./preview";
export default function Shell({ children }: { children: React.ReactNode }) {
  const path = usePathname();
  if (publicRoutes.includes(path)) return <div className="gate">{children}</div>;
  return <Workspace>{children}</Workspace>;
}

function Workspace({ children }: { children: React.ReactNode }) {
  const path = usePathname();
  const router = useRouter();
  const [me, setMe] = useState<Me | null>(null);
  const [spaceId, choose] = useState("");
  const [panel, set] = useState("");
  const [citation, show] = useState(false);
  useEffect(() => {
    api<Me>("/me")
      .then((data) => {
        setMe(data);
        const saved = localStorage.getItem(SPACE_KEY);
        choose(data.spaces.find((s) => s.id === saved)?.id ?? data.spaces[0]?.id ?? "");
      })
      .catch((e) => {
        if (e instanceof ApiError && e.status === 401)
          router.replace("/ingresar?volver=" + encodeURIComponent(location.pathname));
      });
  }, [router]);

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
  async function logout() {
    await api("/auth/logout", { method: "POST" }).catch(() => undefined);
    location.assign("/ingresar");
  }
  if (!me) return <div className="gate" aria-busy="true" />;
  const space = me.spaces.find((s) => s.id === spaceId);
  if (!space)
    return (
      <div className="gate">
        <div className="card">
          <Logo />
          <h1>Sin espacios disponibles</h1>
          <p>
            Entraste como <b>{me.account.email}</b>, pero esta cuenta no tiene una invitación
            aceptada ni una membresía activa. Pide a un propietario que te invite.
          </p>
          <button className="primary" onClick={logout}>
            <LogOut /> Cerrar sesión
          </button>
        </div>
      </div>
    );
  const can = (permission: string) => space.permissions.includes(permission);
  const visible = routes.filter((r) => can(r[3]));
  const current = routes.find((r) => r[0] === path);
  return (
    <SessionContext.Provider value={{ me, space, can }}>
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
          {visible.map(([url, name, Icon, , admin], i) => (
            <div key={url}>
              {admin && !visible[i - 1]?.[4] && <p>Administración</p>}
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
          <span className="avatar" aria-hidden="true">
            {space.name.split(/\s+/).slice(0, 2).map((w) => w[0]).join("").toUpperCase()}
          </span>
          <div className="who">
            {me.spaces.length > 1 ? (
              <label className="switch">
                <span>{space.name}</span>
                <select
                  aria-label="Espacio"
                  value={space.id}
                  onChange={(e) => {
                    localStorage.setItem(SPACE_KEY, e.target.value);
                    choose(e.target.value);
                  }}
                >
                  {me.spaces.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name}
                    </option>
                  ))}
                </select>
              </label>
            ) : (
              <span>{space.name}</span>
            )}
            <small title={me.account.email}>
              {roleNames[space.role]} · {me.account.email}
            </small>
          </div>
          <button aria-label="Cerrar sesión" title="Cerrar sesión" onClick={logout}>
            <LogOut />
          </button>
        </footer>
      </aside>
      <main inert={!!panel}>
        <div className="bar crumb">
          <Building2 />
          {space.name} <ChevronRight /> <b>{current?.[1]}</b>
        </div>
        <div className="content" key={space.id}>
          {!current || can(current[3]) ? (
            children
          ) : (
            <div className="restricted" role="status">
              <Lock />
              <h1>{current[1]}</h1>
              <p>
                Tu rol en {space.name} ({roleNames[space.role]}) no incluye esta sección. Pide acceso a
                un propietario del espacio.
              </p>
            </div>
          )}
        </div>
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
    </SessionContext.Provider>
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
