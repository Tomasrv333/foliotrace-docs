"use client";
/**
 * Shared interface pieces: loaders, empty states, progress, badges, toasts, tooltips and a menu
 * button. Motion lives in style.css (tokens --fast/--base/--ease) and stops with
 * prefers-reduced-motion. Every piece keeps its meaning without animation: text, role and state.
 */
import { createContext, useCallback, useContext, useEffect, useId, useRef, useState } from "react";
import { CheckCircle2, CircleAlert, Info, X, type LucideIcon } from "lucide-react";

/** Indeterminate ring for buttons and short waits. Decorative: the caller says what is happening. */
export function Spinner({ size = 16 }: { size?: number }) {
  return (
    <svg className="spinner" viewBox="0 0 24 24" width={size} height={size} aria-hidden="true">
      <circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" strokeWidth="2.5" opacity="0.2" />
      <path d="M21 12a9 9 0 0 0-9-9" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" />
    </svg>
  );
}

/** Placeholder rows shaped like the list that will load. Announced once as a status. */
export function SkeletonRows({ rows = 4, label, variant = "row" }: { rows?: number; label: string; variant?: "row" | "card" | "line" }) {
  return (
    <div className={`skeleton-list ${variant}`} aria-busy="true">
      <span className="sr-only" role="status">
        {label}
      </span>
      {Array.from({ length: rows }, (_, i) => (
        <div className="skeleton-row" key={i} aria-hidden="true" style={{ "--i": i } as React.CSSProperties}>
          {variant === "row" && <span className="sk sk-icon" />}
          <span className="sk-lines">
            <span className="sk" style={{ width: `${62 - ((i * 13) % 30)}%` }} />
            {variant !== "line" && <span className="sk sk-sub" style={{ width: `${34 + ((i * 7) % 18)}%` }} />}
          </span>
          {variant === "row" && <span className="sk sk-end" />}
        </div>
      ))}
    </div>
  );
}

/** An empty list explained: what is missing and, when the role allows it, how to start. */
export function EmptyState({
  icon: Icon,
  title,
  children,
  action,
  compact,
}: {
  icon: LucideIcon;
  title: string;
  children?: React.ReactNode;
  action?: React.ReactNode;
  compact?: boolean;
}) {
  return (
    <div className={`empty-state${compact ? " compact" : ""}`} role="status">
      <span className="empty-icon" aria-hidden="true">
        <Icon />
      </span>
      <b>{title}</b>
      {children && <span className="empty-text">{children}</span>}
      {action && <span className="empty-action">{action}</span>}
    </div>
  );
}

/** Progress bar; without value it is indeterminate (the work has no known size). */
export function Progress({ value, label, slim }: { value?: number | null; label: string; slim?: boolean }) {
  const known = typeof value === "number";
  return (
    <span
      className={`progress${known ? "" : " indeterminate"}${slim ? " slim" : ""}`}
      role="progressbar"
      aria-label={label}
      aria-valuemin={known ? 0 : undefined}
      aria-valuemax={known ? 100 : undefined}
      aria-valuenow={known ? Math.round(value!) : undefined}
    >
      <span style={known ? { transform: `scaleX(${Math.max(0, Math.min(100, value!)) / 100})` } : undefined} />
    </span>
  );
}

type Tone = "neutral" | "ok" | "warn" | "danger" | "info";
/** Short state label. The tone only reinforces the text, never replaces it. */
export function Badge({ tone = "neutral", children, dot }: { tone?: Tone; children: React.ReactNode; dot?: boolean }) {
  return (
    <span className={`badge ${tone}`} data-dot={dot ? "" : undefined}>
      {children}
    </span>
  );
}

/* ---------- Toasts ---------- */

type ToastKind = "ok" | "info" | "error";
type Toast = { id: number; text: string; kind: ToastKind; leaving?: boolean };
const ToastContext = createContext<(text: string, kind?: ToastKind) => void>(() => undefined);
export const useToast = () => useContext(ToastContext);
const toastIcon: Record<ToastKind, LucideIcon> = { ok: CheckCircle2, info: Info, error: CircleAlert };

/**
 * Brief confirmations that do not need a place in the page (space switched, reference copied,
 * connection lost). Lasting results stay as notices inside the page, where tests and screen readers
 * find them next to the action.
 */
export function Toaster({ children }: { children: React.ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const next = useRef(0);
  const dismiss = useCallback((id: number) => {
    setToasts((list) => list.map((t) => (t.id === id ? { ...t, leaving: true } : t)));
    setTimeout(() => setToasts((list) => list.filter((t) => t.id !== id)), 180);
  }, []);
  const push = useCallback(
    (text: string, kind: ToastKind = "ok") => {
      const id = ++next.current;
      setToasts((list) => [...list.slice(-2), { id, text, kind }]);
      setTimeout(() => dismiss(id), kind === "error" ? 7000 : 4200);
    },
    [dismiss],
  );
  // A modal dialog lives in the top layer; re-raising the region as a manual popover keeps
  // toasts visible above it.
  const region = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = region.current;
    if (!el?.showPopover) return;
    if (el.matches(":popover-open")) el.hidePopover();
    if (toasts.length) el.showPopover();
  }, [toasts.length]);
  // Connection changes are worth a toast anywhere in the workspace.
  useEffect(() => {
    const offline = () => push("Sin conexión. Los cambios se enviarán cuando vuelva la red.", "error");
    const online = () => push("Conexión restablecida.", "info");
    addEventListener("offline", offline);
    addEventListener("online", online);
    return () => {
      removeEventListener("offline", offline);
      removeEventListener("online", online);
    };
  }, [push]);
  return (
    <ToastContext.Provider value={push}>
      {children}
      <div ref={region} popover="manual" className="toasts" role="region" aria-label="Notificaciones">
        {toasts.map((t) => {
          const Icon = toastIcon[t.kind];
          return (
            <div key={t.id} className={`toast ${t.kind}`} data-leaving={t.leaving ? "" : undefined} role={t.kind === "error" ? "alert" : "status"}>
              <Icon />
              <span>{t.text}</span>
              <button aria-label="Cerrar notificación" onClick={() => dismiss(t.id)}>
                <X />
              </button>
            </div>
          );
        })}
      </div>
    </ToastContext.Provider>
  );
}

/* ---------- Menu button ---------- */

export type MenuItem = { label: string; icon?: LucideIcon; onSelect: () => void; checked?: boolean; danger?: boolean; hint?: string };

/**
 * Menu button (WAI-ARIA pattern): Enter, Space or ArrowDown open it, arrows move, Home/End jump,
 * Escape or Tab close it and focus returns to the button.
 */
export function MenuButton({
  label,
  children,
  items,
  className,
  placement = "up",
  heading,
}: {
  label: string;
  children: React.ReactNode;
  items: (MenuItem | "separator")[];
  className?: string;
  placement?: "up" | "down";
  heading?: string;
}) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const id = useId();
  const entries = () => Array.from(menu.current?.querySelectorAll<HTMLButtonElement>("[role^=menuitem]") ?? []);
  const close = useCallback((focus = true) => {
    setOpen(false);
    if (focus) button.current?.focus();
  }, []);
  useEffect(() => {
    if (!open) return;
    entries()[0]?.focus();
    const outside = (e: PointerEvent) => {
      if (!menu.current?.contains(e.target as Node) && !button.current?.contains(e.target as Node)) close(false);
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [open, close]);
  function keys(e: React.KeyboardEvent) {
    const list = entries();
    const at = list.indexOf(document.activeElement as HTMLButtonElement);
    const move = (i: number) => list[(i + list.length) % list.length]?.focus();
    if (e.key === "ArrowDown") move(at + 1);
    else if (e.key === "ArrowUp") move(at - 1);
    else if (e.key === "Home") move(0);
    else if (e.key === "End") move(list.length - 1);
    else if (e.key === "Escape") {
      e.stopPropagation();
      close();
    } else if (e.key === "Tab") close(false);
    else return;
    if (e.key !== "Tab") e.preventDefault();
  }
  return (
    <span className="menu-anchor">
      <button
        ref={button}
        className={className}
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => setOpen((o) => !o)}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            setOpen(true);
          }
        }}
      >
        {children}
      </button>
      {open && (
        <div ref={menu} id={id} role="menu" aria-label={label} className={`menu ${placement}`} onKeyDown={keys}>
          {heading && (
            <small className="menu-heading" aria-hidden="true">
              {heading}
            </small>
          )}
          {items.map((item, i) =>
            item === "separator" ? (
              <hr key={i} />
            ) : (
              <button
                key={item.label}
                role={item.checked === undefined ? "menuitem" : "menuitemradio"}
                aria-checked={item.checked}
                tabIndex={-1}
                className={item.danger ? "danger" : undefined}
                onClick={() => {
                  close();
                  item.onSelect();
                }}
              >
                {item.icon && <item.icon />}
                <span>{item.label}</span>
                {item.hint && <small>{item.hint}</small>}
              </button>
            ),
          )}
        </div>
      )}
    </span>
  );
}
