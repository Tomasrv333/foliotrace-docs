"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowUp, ArrowUpRight, Check, Copy, FileText, Library, MessagesSquare, Paperclip, Plus, ShieldAlert, X } from "lucide-react";
import { Badge, Spinner, useToast } from "./ui";
import { api, ApiError, describe, putFile } from "./api";
import Evidence, { type Resolved } from "./evidence";
import AnswerReview from "./review";
import { useSession } from "./session";
import type { SourceList } from "./sources";

/**
 * H4 · the assistant panel. Questions go to the API with an explicit scope; the answer arrives as
 * server-sent events (the browser reconnects with Last-Event-ID). Citations are ids the backend
 * resolves and authorizes. Actions arrive as proposals with their mode; confirming calls the API,
 * which re-validates policy, permissions and target before executing.
 */

type ChatCitation = { id: string; n: number; document: string; version: string; title: string; page: number; quote: string; label?: string | null; trashed?: boolean };
type Proposal = {
  proposal?: string;
  id?: string;
  action: string;
  title: string;
  mode: string;
  state?: string;
  reason?: string | null;
  preview?: Record<string, unknown>;
  args?: Record<string, unknown>;
  expiresAt?: string;
  result?: Record<string, unknown> | null;
  kind: "proposed" | "executed" | "denied";
};
type Message = {
  id: string;
  role: "user" | "assistant";
  body: string;
  state: string;
  scopeLabel?: string;
  citations: ChatCitation[];
  actions: Proposal[];
  attachments?: { filename: string }[];
  error?: string | null;
  insufficient?: boolean;
  outcome?: string;
  feedback?: string | null;
};
type Stored = {
  id: string;
  messages: {
    id: string;
    role: "user" | "assistant";
    body: string;
    state: string;
    error: string | null;
    run: { outcome?: string } | null;
    attachments: { filename: string }[];
    citations: ChatCitation[];
    proposals: (Proposal & { id: string })[];
    feedback?: string | null;
  }[];
};
type Scope = { kind: "space" } | { kind: "source"; source: string } | { kind: "documents"; documents: string[] };
type DocOption = { id: string; title: string };

const CHAT_KEY = (space: string) => `folio.chat.${space}`;
const FOCUS_KEY = "folio.chat.autofocus";

const reasonText: Record<string, string> = {
  forbidden: "Tu rol no tiene el permiso que exige esta acción.",
  policy_disabled: "La política del espacio la tiene deshabilitada.",
  admin_flow_only: "Solo se hace desde Administración, nunca desde el chat.",
  target_unknown: "No se identificó el documento.",
  unknown_tag: "La etiqueta no está en el catálogo.",
  unknown_folder: "La carpeta no está en el catálogo.",
  confirm_not_allowed: "Tu rol no puede confirmar acciones del agente.",
  policy_changed: "La política cambió desde la propuesta. Pide una nueva.",
  target_changed: "El documento cambió desde la propuesta. Pide una nueva.",
  proposal_expired: "La propuesta venció. Pide una nueva.",
  proposal_closed: "La propuesta ya no está pendiente.",
  access_revoked: "Se retiró tu acceso a este espacio durante la respuesta.",
  embedder_unavailable: "La búsqueda no está disponible en este momento.",
};

export default function Assistant() {
  const { space, can } = useSession();
  const [conversation, setConversation] = useState<string | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [text, setText] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [scope, setScope] = useState<Scope>({ kind: "space" });
  const [docs, setDocs] = useState<DocOption[]>([]);
  const [sources, setSources] = useState<{ id: string; alias: string }[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [autofocus, setAutofocus] = useState(false);
  const [open, setOpen] = useState<{ citation: ChatCitation; trigger: HTMLElement | null } | null>(null);
  const streams = useRef(new Map<string, EventSource>());
  const picker = useRef<HTMLInputElement>(null);
  const end = useRef<HTMLDivElement>(null);
  const autofocusRef = useRef(false);

  useEffect(() => {
    const on = localStorage.getItem(FOCUS_KEY) === "1";
    setAutofocus(on);
    autofocusRef.current = on;
  }, []);

  // Conversation kept per space across navigation and reloads.
  useEffect(() => {
    const saved = localStorage.getItem(CHAT_KEY(space.id));
    setMessages([]);
    setConversation(null);
    if (!saved) return;
    api<Stored>(`/spaces/${space.id}/conversations/${saved}`)
      .then((c) => {
        setConversation(c.id);
        setMessages(
          c.messages.map((m) => ({
            id: m.id,
            role: m.role,
            body: m.body,
            state: m.state,
            error: m.error,
            insufficient: m.run?.outcome === "insufficient",
            outcome: m.run?.outcome,
            feedback: m.feedback ?? null,
            attachments: m.attachments,
            citations: m.citations,
            actions: m.proposals.map((p) => ({
              ...p,
              proposal: p.id,
              kind: p.state === "executed" && p.mode === "execute" ? "executed" : "proposed",
            })),
          })),
        );
        for (const m of c.messages)
          if (m.role === "assistant" && (m.state === "pending" || m.state === "streaming"))
            follow(c.id, m.id);
      })
      .catch(() => localStorage.removeItem(CHAT_KEY(space.id)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [space.id]);

  useEffect(() => {
    api<{ id: string; title: string }[]>(`/spaces/${space.id}/documents`)
      .then((d) => setDocs(d.map(({ id, title }) => ({ id, title }))))
      .catch(() => setDocs([]));
    if (can("sources.read"))
      api<SourceList>(`/spaces/${space.id}/sources`)
        .then((s) => setSources(s.connections.map((c) => ({ id: c.id, alias: c.alias }))))
        .catch(() => setSources([]));
  }, [space.id, can]);

  useEffect(() => {
    const all = streams.current;
    return () => {
      for (const s of all.values()) s.close();
      all.clear();
    };
  }, [space.id]);

  useEffect(() => {
    end.current?.scrollIntoView({ block: "end" });
  }, [messages]);

  const update = useCallback((id: string, change: (m: Message) => Message) => {
    setMessages((list) => list.map((m) => (m.id === id ? change(m) : m)));
  }, []);

  /** Follows an answer. EventSource reconnects by itself and sends Last-Event-ID. */
  function follow(conv: string, reply: string) {
    if (streams.current.has(reply)) return;
    const source = new EventSource(`/api/app/spaces/${space.id}/conversations/${conv}/messages/${reply}/events`);
    streams.current.set(reply, source);
    const on = <T,>(type: string, handle: (data: T) => void) =>
      source.addEventListener(type, (e) => handle(JSON.parse((e as MessageEvent).data) as T));
    on("message.started", (d: { scope: { label: string; documents?: { title: string }[] } }) =>
      update(reply, (m) => ({
        ...m,
        state: "streaming",
        body: "",
        citations: [],
        actions: [],
        scopeLabel: d.scope.documents?.length ? d.scope.documents.map((x) => x.title).join(", ") : d.scope.label,
      })),
    );
    on("message.delta", (d: { text: string }) => update(reply, (m) => ({ ...m, body: m.body + d.text })));
    on("citation.added", (d: ChatCitation) =>
      update(reply, (m) => (m.citations.some((c) => c.id === d.id) ? m : { ...m, citations: [...m.citations, d] })),
    );
    on("navigation.suggested", (d: { citationId: string }) => {
      if (!autofocusRef.current) return;
      setMessages((list) => {
        const c = list.find((m) => m.id === reply)?.citations.find((x) => x.id === d.citationId);
        if (c) setOpen({ citation: c, trigger: null });
        return list;
      });
    });
    const action = (kind: Proposal["kind"]) => (d: Proposal) =>
      update(reply, (m) => ({ ...m, actions: [...m.actions.filter((a) => !a.proposal || a.proposal !== d.proposal), { ...d, kind }] }));
    on("action.proposed", action("proposed"));
    on("action.executed", action("executed"));
    on("action.denied", action("denied"));
    on("message.completed", (d: { body: string; run: { outcome?: string } }) => {
      update(reply, (m) => ({ ...m, body: d.body, state: "completed", insufficient: d.run.outcome === "insufficient", outcome: d.run.outcome }));
      source.close();
      streams.current.delete(reply);
    });
    on("message.failed", (d: { error: string }) => {
      update(reply, (m) => ({ ...m, state: "failed", error: d.error }));
      source.close();
      streams.current.delete(reply);
    });
    source.onerror = () => {
      // The server ends the stream when access is lost; a reconnection then answers 404.
      if (source.readyState === EventSource.CLOSED) {
        update(reply, (m) => (m.state === "completed" ? m : { ...m, state: "failed", error: m.error ?? "access_revoked" }));
        streams.current.delete(reply);
      }
    };
  }

  async function send(event: React.FormEvent) {
    event.preventDefault();
    const question = text.trim();
    if ((!question && !file) || busy) return;
    setBusy(true);
    setError("");
    try {
      let conv = conversation;
      if (!conv) {
        conv = (await api<{ id: string }>(`/spaces/${space.id}/conversations`, { method: "POST", body: {} })).id;
        localStorage.setItem(CHAT_KEY(space.id), conv);
        setConversation(conv);
      }
      const attachments: string[] = [];
      if (file) {
        // Same upload session and checks as the library; the agent policy decides whether it is completed.
        const session = await api<{ upload: string; url: string }>(`/spaces/${space.id}/uploads`, {
          method: "POST",
          body: { filename: file.name, size: file.size, contentType: file.type || undefined },
        });
        await putFile(session.url, file);
        attachments.push(session.upload);
      }
      const sent = await api<{ message: string; reply: string }>(`/spaces/${space.id}/conversations/${conv}/messages`, {
        method: "POST",
        body: { text: question, scope, attachments, request: crypto.randomUUID() },
      });
      setMessages((list) => [
        ...list,
        { id: sent.message, role: "user", body: question, state: "completed", citations: [], actions: [], attachments: file ? [{ filename: file.name }] : [] },
        { id: sent.reply, role: "assistant", body: "", state: "pending", citations: [], actions: [] },
      ]);
      setText("");
      setFile(null);
      follow(conv, sent.reply);
    } catch (e) {
      setError(describe(e));
    } finally {
      setBusy(false);
    }
  }

  async function decide(reply: string, proposal: string, verb: "confirm" | "reject") {
    try {
      const r = await api<{ state: string; result?: Record<string, unknown> }>(`/spaces/${space.id}/actions/${proposal}/${verb}`, { method: "POST" });
      update(reply, (m) => ({
        ...m,
        actions: m.actions.map((a) => (a.proposal === proposal ? { ...a, state: r.state, result: r.result ?? null, reason: null } : a)),
      }));
    } catch (e) {
      const code = e instanceof ApiError ? e.code : "";
      update(reply, (m) => ({
        ...m,
        actions: m.actions.map((a) =>
          a.proposal === proposal ? { ...a, state: ["policy_changed", "target_changed"].includes(code) ? "stale" : code === "proposal_expired" ? "expired" : a.state, reason: code || describe(e) } : a,
        ),
      }));
    }
  }

  function reset() {
    for (const s of streams.current.values()) s.close();
    streams.current.clear();
    localStorage.removeItem(CHAT_KEY(space.id));
    setConversation(null);
    setMessages([]);
  }

  const scopeValue = scope.kind === "space" ? "space" : scope.kind === "source" ? `source:${scope.source}` : `doc:${scope.documents[0]}`;
  const scopeName =
    scope.kind === "space"
      ? "Toda la biblioteca"
      : scope.kind === "source"
        ? scope.source === "library"
          ? "Biblioteca propia"
          : sources.find((s) => s.id === scope.source)?.alias ?? "Fuente"
        : docs.find((d) => d.id === scope.documents[0])?.title ?? "Documento";

  return (
    <>
      <div className="chat-tools">
        <label className="scope">
          <Library />
          <span className="sr-only">Alcance de la consulta</span>
          <select
            aria-label="Alcance de la consulta"
            value={scopeValue}
            onChange={(e) => {
              const v = e.target.value;
              setScope(
                v === "space" ? { kind: "space" } : v.startsWith("source:") ? { kind: "source", source: v.slice(7) } : { kind: "documents", documents: [v.slice(4)] },
              );
            }}
          >
            <option value="space">Toda la biblioteca</option>
            <optgroup label="Fuente">
              <option value="source:library">Biblioteca propia</option>
              {sources.map((s) => (
                <option key={s.id} value={`source:${s.id}`}>
                  {s.alias}
                </option>
              ))}
            </optgroup>
            {docs.length > 0 && (
              <optgroup label="Documento">
                {docs.map((d) => (
                  <option key={d.id} value={`doc:${d.id}`}>
                    {d.title}
                  </option>
                ))}
              </optgroup>
            )}
          </select>
        </label>
        <button className="ghost" onClick={reset} data-tip="Nueva conversación" data-tip-side="left" aria-label="Nueva conversación" disabled={messages.length === 0}>
          <Plus />
        </button>
      </div>
      <div className="thread" aria-live="polite">
        {messages.length === 0 && (
          <div className="empty">
            <span className="empty-icon" aria-hidden="true">
              <MessagesSquare />
            </span>
            <p>
              Pregunta a los documentos de {space.name}. Cada respuesta cita la versión y la página de su evidencia; si no la encuentra,
              lo dice.
            </p>
          </div>
        )}
        {messages.map((m) =>
          m.role === "user" ? (
            <div key={m.id} className="question">
              {m.body && <blockquote>{m.body}</blockquote>}
              {m.attachments?.map((a) => (
                <small key={a.filename} className="attachment">
                  <Paperclip /> {a.filename}
                </small>
              ))}
            </div>
          ) : (
            <article key={m.id} className="answer" aria-busy={m.state === "pending" || m.state === "streaming"}>
              {m.scopeLabel && (
                <small className="scope-label">
                  <Library /> {m.scopeLabel}
                </small>
              )}
              {(m.state === "pending" || m.state === "streaming") && !m.body && (
                <p className="note typing">
                  <i aria-hidden="true">
                    <span />
                    <span />
                    <span />
                  </i>
                  {m.state === "pending" ? "Buscando evidencia…" : "Redactando con la evidencia…"}
                </p>
              )}
              {m.body && <p className={m.insufficient ? "insufficient" : undefined}>{m.body}</p>}
              {m.citations.length > 0 && (
                <ul className="cites" aria-label="Fuentes de la respuesta">
                  {m.citations.map((c) => (
                    <li key={c.id}>
                      <button
                        className="cite"
                        disabled={c.trashed}
                        onClick={(e) => setOpen({ citation: c, trigger: e.currentTarget })}
                      >
                        <span>
                          <b className="accent">[{c.n}]</b>
                          <FileText />
                          {c.title}
                          {!c.trashed && <ArrowUpRight />}
                        </span>
                        <small>
                          {c.label ? `${c.label} · ` : ""}Página {c.page}
                          {c.trashed ? " · En la papelera" : ""}
                        </small>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              {m.actions.map((a, i) => (
                <ActionCard key={a.proposal ?? `${a.action}-${i}`} action={a} decide={(verb) => decide(m.id, a.proposal!, verb)} />
              ))}
              {m.state === "completed" && conversation && (m.outcome === "answered" || m.outcome === "insufficient") && (
                <AnswerReview spaceId={space.id} conversation={conversation} message={m.id} initial={m.feedback ?? null} />
              )}
              {m.state === "failed" && (
                <p role="alert" className="error">
                  {reasonText[m.error ?? ""] ?? "No se pudo completar la respuesta."}
                </p>
              )}
            </article>
          ),
        )}
        <div ref={end} />
      </div>
      <form className="composer" onSubmit={send}>
        <small className="scope-now">
          Alcance: <b>{scopeName}</b>
        </small>
        {file && (
          <small className="attachment">
            <Paperclip /> {file.name}
            <button type="button" aria-label="Quitar adjunto" onClick={() => setFile(null)}>
              <X />
            </button>
          </small>
        )}
        <div>
          {can("documents.write") && (
            <>
              <input
                ref={picker}
                type="file"
                hidden
                aria-label="Adjuntar archivo"
                accept=".pdf,.docx,.xlsx,.png,.jpg,.jpeg,.tif,.tiff"
                onChange={(e) => {
                  setFile(e.target.files?.[0] ?? null);
                  e.target.value = "";
                }}
              />
              <button type="button" className="ghost" aria-label="Adjuntar archivo" data-tip="Adjuntar archivo" onClick={() => picker.current?.click()}>
                <Paperclip />
              </button>
            </>
          )}
          <textarea
            aria-label="Pregunta o instrucción"
            placeholder="Pregunta a tus documentos…"
            rows={2}
            value={text}
            maxLength={2000}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                e.currentTarget.form?.requestSubmit();
              }
            }}
          />
          <button type="submit" className="primary" aria-label="Enviar" aria-busy={busy} disabled={busy || (!text.trim() && !file)}>
            {busy ? <Spinner /> : <ArrowUp />}
          </button>
        </div>
        <label className="check">
          <input
            type="checkbox"
            checked={autofocus}
            onChange={(e) => {
              setAutofocus(e.target.checked);
              autofocusRef.current = e.target.checked;
              localStorage.setItem(FOCUS_KEY, e.target.checked ? "1" : "0");
            }}
          />
          Abrir la primera evidencia automáticamente
        </label>
        {error && (
          <p role="alert" className="error">
            {error}
          </p>
        )}
      </form>
      {open && (
        <ChatCitationDialog
          spaceId={space.id}
          citation={open.citation}
          close={() => {
            open.trigger?.focus();
            setOpen(null);
          }}
        />
      )}
    </>
  );
}

const actionVerb: Record<string, string> = {
  "metadata.tag": "Etiquetar",
  "metadata.rename": "Renombrar",
  "document.move": "Mover",
  "upload.file": "Cargar",
  "metadata.suggest": "Sugerencia",
};

function ActionCard({ action: a, decide }: { action: Proposal; decide: (verb: "confirm" | "reject") => void }) {
  const p = (a.preview ?? {}) as Record<string, string | string[] | null>;
  const detail = [
    p.document && `«${p.document}»`,
    p.tag && `etiqueta «${p.tag}»`,
    p.folder && `carpeta «${p.folder}»`,
    p.title && `nombre «${p.title}»`,
    Array.isArray(p.tags) && p.tags.length > 0 && `etiquetas ${p.tags.map((t) => `«${t}»`).join(", ")}`,
    (a.args?.filename as string | undefined) && `«${a.args!.filename as string}»`,
  ]
    .filter(Boolean)
    .join(" · ");
  const state =
    a.kind === "denied"
      ? "Denegada"
      : a.kind === "executed" || a.state === "executed"
        ? "Aplicada"
        : a.state === "rejected"
          ? "Descartada"
          : a.state === "expired"
            ? "Vencida"
            : a.state === "stale"
              ? "Desactualizada"
              : a.mode === "confirm"
                ? "Pendiente de confirmación"
                : "Sugerencia";
  const pending = a.kind === "proposed" && a.mode === "confirm" && (a.state ?? "proposed") === "proposed";
  return (
    <div className={`action ${a.kind}`} role="group" aria-label={`${a.title}: ${state}`}>
      <span className="action-head">
        {a.kind === "denied" ? <ShieldAlert /> : <Check />}
        <b>{actionVerb[a.action] ?? a.title}</b>
        <Badge
          dot
          tone={
            a.kind === "denied" ? "danger" : state === "Aplicada" ? "ok" : state === "Pendiente de confirmación" ? "warn" : "neutral"
          }
        >
          {state}
        </Badge>
      </span>
      {detail && <span>{detail}</span>}
      {a.reason && <small className="note">{reasonText[a.reason] ?? a.reason}</small>}
      {pending && a.expiresAt && (
        <small className="note">Vence a las {new Date(a.expiresAt).toLocaleTimeString("es", { hour: "2-digit", minute: "2-digit" })}</small>
      )}
      {pending && (
        <span className="action-buttons">
          <button className="primary" onClick={() => decide("confirm")}>
            Confirmar
          </button>
          <button onClick={() => decide("reject")}>Descartar</button>
        </span>
      )}
    </div>
  );
}

function ChatCitationDialog({ spaceId, citation, close }: { spaceId: string; citation: ChatCitation; close: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const toast = useToast();
  const [resolved, setResolved] = useState<(Resolved & { quote: string }) | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    api<Resolved & { quote: string }>(`/spaces/${spaceId}/chat/citations/${citation.id}`)
      .then(setResolved)
      .catch((e) => setError(describe(e)));
    return () => dialog.removeAttribute("open");
  }, [spaceId, citation.id]);
  return (
    <dialog ref={ref} onClose={close} aria-labelledby="chat-citation-title" className={resolved?.format === "image" ? "wide" : undefined}>
      <div className="bar">
        Cita [{citation.n}] · {resolved?.label ?? ""} · página {citation.page}
        <button aria-label="Cerrar vista" onClick={() => ref.current?.close()}>
          <X />
        </button>
      </div>
      <div className="paper">
        <small>
          {resolved?.origin?.name ?? ""} {resolved ? `· ${resolved.label}` : ""}
        </small>
        <h2 id="chat-citation-title">{citation.title}</h2>
        {error && <p role="alert">{error}</p>}
        {resolved && (
          <>
            <p className="note">Frase verificada: «{resolved.quote}»</p>

            <Evidence resolved={resolved} index={citation.n} />
            <div className="copy-row">
            <button
              className="secondary copy-ref"
              onClick={() => {
                const reference = `[${citation.n}] ${citation.title} · ${resolved.label} · p. ${citation.page}: «${resolved.quote}»`;
                navigator.clipboard
                  ?.writeText(reference)
                  .then(() => toast("Referencia copiada."))
                  .catch(() => toast("No se pudo copiar la referencia.", "error"));
              }}
            >
              <Copy /> Copiar referencia
            </button>
            </div>
          </>
        )}
      </div>
    </dialog>
  );
}
