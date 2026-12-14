"use client";
import { useEffect, useState } from "react";
import { ChevronRight, Download } from "lucide-react";
import { api, dateTime, describe } from "../api";
import { useSession } from "../session";
import { Trace, kindNames, type EvalCase } from "../review";
import { SkeletonRows } from "../ui";

type Cases = { total: number; kinds: Record<string, number>; cases: EvalCase[] };
const filters = [
  ["", "Todas"],
  ["correct", "Correctas"],
  ["incorrect", "Incorrectas"],
] as const;

/**
 * R2 · the answers that members marked correct or incorrect, as evaluation cases. Each case keeps
 * the question, the answer, the settings it ran with and the retrieval trace; the JSON Lines
 * download is what evals/r2/replay.mjs runs again after a change of model, prompt or parameters.
 */
export default function Evaluation() {
  const { space } = useSession();
  const [verdict, setVerdict] = useState("");
  const [data, setData] = useState<Cases | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    api<Cases>(`/spaces/${space.id}/evals/cases${verdict ? `?verdict=${verdict}` : ""}`)
      .then((d) => {
        setData(d);
        setError("");
      })
      .catch((e) => setError(describe(e)));
  }, [space.id, verdict]);

  const download = `/api/app/spaces/${space.id}/evals/cases?format=jsonl${verdict ? `&verdict=${verdict}` : ""}`;
  return (
    <>
      <div className="heading">
        <h1>Evaluación</h1>
        {data && <span>{data.total}</span>}
      </div>
      <p className="lead">
        Respuestas del asistente que las personas de {space.name} marcaron como correctas o incorrectas. Cada caso guarda la pregunta, la
        respuesta, los parámetros con que se respondió y lo que recuperó la búsqueda, para volver a medirlo después de un cambio.
      </p>
      <div className="eval-tools">
        <div className="tabs" role="group" aria-label="Filtrar por valoración">
          {filters.map(([v, name]) => (
            <button key={v} aria-pressed={verdict === v} onClick={() => setVerdict(v)}>
              {name}
            </button>
          ))}
        </div>
        <a className="secondary" href={download} download aria-disabled={!data?.total}>
          <Download /> Descargar casos (JSONL)
        </a>
      </div>
      {data && data.total > 0 && (
        <ul className="eval-kinds" aria-label="Casos por tipo">
          {Object.entries(kindNames).map(([k, name]) => (
            <li key={k}>
              <b>{data.kinds[k] ?? 0}</b> {name}
            </li>
          ))}
        </ul>
      )}
      {error && <p role="alert">{error}</p>}
      {data?.total === 0 && (
        <p className="hint">
          Todavía no hay casos{verdict ? " con este filtro" : ""}. Se crean cuando alguien marca una respuesta del asistente como correcta o
          incorrecta.
        </p>
      )}
      <ul className="eval-cases">
        {data?.cases.map((c) => (
          <li key={c.id} className="row">
            <button className="eval-case" aria-expanded={open === c.id} onClick={() => setOpen(open === c.id ? null : c.id)}>
              <ChevronRight aria-hidden="true" />
              <span className="eval-question">{c.question}</span>
              <span className={`eval-kind ${c.feedback?.verdict}`}>{kindNames[c.kind ?? ""] ?? c.kind}</span>
              <small>{c.feedback ? dateTime(c.feedback.markedAt) : ""}</small>
            </button>
            {open === c.id && (
              <div className="eval-detail">
                <span className="eval-answer">{c.answer}</span>
                {c.feedback?.expected && (
                  <span>
                    <b>Debía responder:</b> {c.feedback.expected}
                  </span>
                )}
                {c.feedback?.note && (
                  <span>
                    <b>Nota:</b> {c.feedback.note}
                  </span>
                )}
                {c.citations.length > 0 && (
                  <span>
                    <b>Citó:</b> {c.citations.map((x) => `[${x.n}] ${x.title} · p. ${x.page}`).join("; ")}
                  </span>
                )}
                <Trace trace={c} />
              </div>
            )}
          </li>
        ))}
      </ul>
      {!data && !error && <SkeletonRows rows={4} variant="row" label="Cargando los casos…" />}
    </>
  );
}
