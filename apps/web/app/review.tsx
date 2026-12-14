"use client";
import { useState } from "react";
import { Download, ListTree, ThumbsDown, ThumbsUp } from "lucide-react";
import { api, describe } from "./api";

/**
 * R2 · under each answer: mark it correct or incorrect, see what the retrieval looked at
 * (rank, similarity, what the generator received and what was cited) and download the answer
 * as an evaluation case. Only the person who asked sees this (the conversation is private).
 */

export type TraceEntry = {
  rank: number;
  document: string;
  version: string;
  fragment: string;
  page: number;
  similarity: number;
  n: number | null;
  reason: "offered" | "below_floor" | "page_cap" | "over_top_k";
  title: string;
  label?: string | null;
  cited: boolean;
  text?: string;
};
export type EvalCase = {
  id: string;
  kind: string | null;
  question: string;
  outcome: string | null;
  answer: string;
  settings: {
    embedder?: string;
    retrieval?: { topK?: number; minSimilarity?: number; method?: string };
    prompt?: string;
    generator?: string | null;
    answerMode?: string;
    policyRevision?: number;
  };
  citations: { n: number; title: string; page: number; quote: string }[];
  retrieved: TraceEntry[];
  hidden: number;
  feedback: { verdict: string; note: string; expected: string; markedAt: string } | null;
};

export const kindNames: Record<string, string> = {
  respondida: "Respondida bien",
  sin_evidencia: "Abstención correcta",
  respuesta_incorrecta: "Respuesta incorrecta",
  abstencion_indebida: "Abstención indebida",
};

export const reasonNames: Record<TraceEntry["reason"], string> = {
  offered: "Enviado al modelo",
  below_floor: "Bajo el piso",
  page_cap: "Límite por página",
  over_top_k: "Fuera del top K",
};

export const score = (n: number) => n.toLocaleString("es", { minimumFractionDigits: 3, maximumFractionDigits: 3 });

export default function AnswerReview({
  spaceId,
  conversation,
  message,
  initial,
}: {
  spaceId: string;
  conversation: string;
  message: string;
  initial: string | null;
}) {
  const base = `/spaces/${spaceId}/conversations/${conversation}/messages/${message}`;
  const [verdict, setVerdict] = useState<string | null>(initial);
  const [form, setForm] = useState(false);
  const [expected, setExpected] = useState("");
  const [note, setNote] = useState("");
  const [trace, setTrace] = useState<EvalCase | null>(null);
  const [showTrace, setShowTrace] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function load() {
    const t = await api<EvalCase>(`${base}/trace`);
    setTrace(t);
    if (t.feedback) {
      setExpected(t.feedback.expected);
      setNote(t.feedback.note);
    }
    return t;
  }

  async function mark(v: "correct" | "incorrect", detail = { expected: "", note: "" }) {
    setBusy(true);
    setError("");
    try {
      const saved = await api<EvalCase>(`${base}/feedback`, { method: "PUT", body: { verdict: v, ...detail } });
      setVerdict(v);
      setForm(false);
      if (trace) setTrace({ ...trace, kind: saved.kind, feedback: saved.feedback });
    } catch (e) {
      setError(describe(e));
    } finally {
      setBusy(false);
    }
  }

  async function unmark() {
    setBusy(true);
    try {
      await api(`${base}/feedback`, { method: "DELETE" });
      setVerdict(null);
      setForm(false);
      setExpected("");
      setNote("");
      if (trace) setTrace({ ...trace, kind: null, feedback: null });
    } catch (e) {
      setError(describe(e));
    } finally {
      setBusy(false);
    }
  }

  async function toggleTrace() {
    if (!showTrace && !trace) {
      try {
        await load();
      } catch (e) {
        setError(describe(e));
        return;
      }
    }
    setShowTrace(!showTrace);
  }

  async function download() {
    try {
      const t = await load();
      const blob = new Blob([JSON.stringify(t, null, 2) + "\n"], { type: "application/json" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = `caso-${message.slice(0, 8)}.json`;
      a.click();
      URL.revokeObjectURL(a.href);
    } catch (e) {
      setError(describe(e));
    }
  }

  return (
    <div className="review">
      <div className="review-bar" role="group" aria-label="Valorar la respuesta">
        <button
          className="verdict"
          aria-pressed={verdict === "correct"}
          disabled={busy}
          onClick={() => (verdict === "correct" ? unmark() : mark("correct"))}
        >
          <ThumbsUp /> Correcta
        </button>
        <button
          className="verdict"
          aria-pressed={verdict === "incorrect"}
          aria-expanded={form}
          disabled={busy}
          onClick={async () => {
            if (verdict !== "incorrect" && !form) {
              if (!trace) await load().catch(() => null);
              setForm(true);
            } else setForm(!form);
          }}
        >
          <ThumbsDown /> Incorrecta
        </button>
        <button className="verdict trace-toggle" aria-expanded={showTrace} onClick={toggleTrace}>
          <ListTree /> Recuperación
        </button>
      </div>
      {form && (
        <form
          className="review-form"
          onSubmit={(e) => {
            e.preventDefault();
            mark("incorrect", { expected: expected.trim(), note: note.trim() });
          }}
        >
          <label>
            ¿Qué debía responder? <small>Opcional</small>
            <textarea className="field" rows={2} maxLength={2000} value={expected} onChange={(e) => setExpected(e.target.value)} />
          </label>
          <label>
            Nota <small>Opcional, por ejemplo «citó el valor nacional, no el del exterior»</small>
            <input className="field" maxLength={1000} value={note} onChange={(e) => setNote(e.target.value)} />
          </label>
          <span className="review-buttons">
            <button className="primary" type="submit" disabled={busy}>
              Marcar como incorrecta
            </button>
            {verdict === "incorrect" && (
              <button type="button" className="secondary" onClick={unmark} disabled={busy}>
                Quitar valoración
              </button>
            )}
          </span>
        </form>
      )}
      {verdict && (
        <small className="note review-note">
          {verdict === "correct" ? "Marcada como correcta." : "Marcada como incorrecta."} Queda como caso de evaluación del espacio, con la
          pregunta y la recuperación.{" "}
          <button className="link" onClick={download}>
            <Download /> Descargar caso
          </button>
        </small>
      )}
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      {showTrace && trace && <Trace trace={trace} />}
    </div>
  );
}

export function Trace({ trace }: { trace: EvalCase }) {
  const floor = trace.settings.retrieval?.minSimilarity;
  const settings = [
    trace.settings.embedder,
    floor !== undefined && `piso ${score(floor)}`,
    trace.settings.retrieval?.topK !== undefined && `top K ${trace.settings.retrieval.topK}`,
    trace.settings.generator ? `${trace.settings.prompt} · ${trace.settings.generator}` : "extractiva",
  ].filter(Boolean);
  return (
    <div className="trace" role="region" aria-label="Recuperación de la respuesta">
      <small className="note">
        {trace.retrieved.length} candidatos · {settings.join(" · ")}
      </small>
      {trace.retrieved.length === 0 && <p className="note">La búsqueda no devolvió fragmentos para esta pregunta.</p>}
      <ol>
        {trace.retrieved.map((t) => (
          <li key={t.rank} className={t.cited ? "cited" : t.reason === "offered" ? "offered" : "left-out"}>
            <span className="trace-head">
              <span className="trace-rank">#{t.rank}</span>
              <b>{t.title}</b>
              <small>
                {t.label ? `${t.label} · ` : ""}p. {t.page}
              </small>
              <span className="trace-state">
                {t.n !== null && <b className="accent">[{t.n}]</b>} {t.cited ? "Citado" : reasonNames[t.reason]}
              </span>
            </span>
            <span className="trace-score">
              <span className="trace-meter" aria-hidden="true">
                <span style={{ width: `${Math.max(0, Math.min(1, t.similarity)) * 100}%` }} />
                {floor !== undefined && <i style={{ left: `${Math.max(0, Math.min(1, floor)) * 100}%` }} />}
              </span>
              <small>Similitud {score(t.similarity)}</small>
            </span>
            {t.text && <p className="trace-text">{t.text}</p>}
          </li>
        ))}
      </ol>
      {trace.hidden > 0 && (
        <small className="note">
          {trace.hidden === 1 ? "Un candidato es" : `${trace.hidden} candidatos son`} de documentos en la papelera y no se muestra
          {trace.hidden === 1 ? "" : "n"}.
        </small>
      )}
    </div>
  );
}
