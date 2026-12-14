"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { Inbox, RotateCw } from "lucide-react";
import { Badge, EmptyState, SkeletonRows, Spinner } from "../ui";
import { api, dateTime, describe, jobError } from "../api";
import { useSession } from "../session";

type JobState = "pending" | "processing" | "done" | "error" | "revoked";
type Job = {
  id: string;
  state: JobState;
  attempts: number;
  maxAttempts: number;
  error: string | null;
  canRetry: boolean;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
  requestedBy: string | null;
  source: string;
  document: { id: string; title: string };
  version: { id: string; label: string | null; filename: string | null; format: string; state: string; active: boolean };
};
type Activity = { counts: Record<JobState, number>; jobs: Job[]; next: string | null };

const names: Record<JobState, string> = {
  pending: "En cola",
  processing: "Procesando",
  done: "Lista",
  error: "Con error",
  revoked: "Cancelada",
};
const order: JobState[] = ["pending", "processing", "error", "done", "revoked"];
const busy = (j: Job) => j.state === "pending" || j.state === "processing";

export default function IngestionActivity() {
  const { space, can } = useSession();
  const [data, setData] = useState<Activity | null>(null);
  const [more, setMore] = useState<Job[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [filter, setFilter] = useState<JobState | "">("");
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const canRetry = can("documents.write");
  const base = `/spaces/${space.id}/jobs`;
  const ticket = useRef(0);

  const load = useCallback(async () => {
    const mine = ++ticket.current;
    try {
      const page = await api<Activity>(`${base}?limit=50${filter ? `&state=${filter}` : ""}`);
      if (mine !== ticket.current) return;
      setData(page);
      setMore([]);
      setNext(page.next);
      setError("");
    } catch (e) {
      if (mine === ticket.current) setError(describe(e));
    }
  }, [base, filter]);
  useEffect(() => {
    load();
  }, [load]);
  // While something is queued or running, refresh the first page.
  useEffect(() => {
    if (!data?.jobs.some(busy)) return;
    const timer = setTimeout(load, 2000);
    return () => clearTimeout(timer);
  }, [data, load]);

  async function older() {
    if (!next) return;
    try {
      const page = await api<Activity>(`${base}?limit=50&before=${next}${filter ? `&state=${filter}` : ""}`);
      setMore((m) => [...m, ...page.jobs]);
      setNext(page.next);
    } catch (e) {
      setError(describe(e));
    }
  }

  async function retry(job: Job) {
    try {
      await api(`${base}/${job.id}/retry`, { method: "POST" });
      setNotice(`Reintentando «${job.document.title}» ${job.version.label ?? ""}…`);
      await load();
    } catch (e) {
      setError(describe(e));
    }
  }

  const jobs = [...(data?.jobs ?? []), ...more];
  const total = data ? Object.values(data.counts).reduce((a, b) => a + b, 0) : 0;
  return (
    <>
      <div className="heading">
        <h1>Actividad</h1>
        {data && <span>{total}</span>}
      </div>
      <p className="lead">
        Importaciones de {space.name}: cada carga o importación desde una fuente crea un trabajo que el worker procesa. Aquí ves
        su estado, los errores y puedes reintentar las fallidas.
      </p>
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      <p role="status" className="notice" hidden={!notice}>
        {notice}
      </p>
      {data && (
        <div className="tabs job-filter" role="group" aria-label="Filtrar por estado">
          <button aria-pressed={filter === ""} onClick={() => setFilter("")}>
            Todas <small>{total}</small>
          </button>
          {order.map((s) => (
            <button key={s} aria-pressed={filter === s} onClick={() => setFilter(s)} disabled={!data.counts[s] && filter !== s}>
              {names[s]} <small>{data.counts[s]}</small>
            </button>
          ))}
        </div>
      )}
      <div className="settings">
        {jobs.map((j) => (
          <div className="row setting job" key={j.id} data-state={j.state}>
            <div>
              <b>
                {j.document.title} <small>{j.version.label}</small>
              </b>
              <small>
                {j.version.filename ?? j.version.format.toUpperCase()} · {j.source}
                {j.requestedBy ? ` · ${j.requestedBy}` : ""}
              </small>
              {j.state === "error" || j.state === "revoked" ? (
                <small className="state error">{jobError(j.error)}</small>
              ) : busy(j) && j.attempts > 0 ? (
                <small className="state">
                  Intento {j.attempts} de {j.maxAttempts}
                  {j.error ? ` · último error: ${jobError(j.error)}` : ""}
                </small>
              ) : null}
            </div>
            <span className="job-state">
              <Badge
                dot={!busy(j)}
                tone={j.state === "done" ? "ok" : j.state === "error" ? "danger" : j.state === "revoked" ? "neutral" : "info"}
              >
                {busy(j) && <Spinner size={12} />}
                {names[j.state]}
              </Badge>
            </span>
            <span className="job-side">
              <span className="value date" title={`Creado ${dateTime(j.createdAt)}`}>
                {dateTime(j.finishedAt ?? j.updatedAt)}
              </span>
              {canRetry && j.canRetry && (
                <button className="row-action" aria-label={`Reintentar ${j.document.title} ${j.version.label ?? ""}`} data-tip="Reintentar" data-tip-side="left" onClick={() => retry(j)}>
                  <RotateCw />
                </button>
              )}
            </span>
          </div>
        ))}
      </div>
      {next && (
        <button className="secondary more" onClick={older}>
          Ver más antiguas
        </button>
      )}
      {!data && !error && <SkeletonRows rows={5} variant="card" label="Cargando la actividad…" />}
      {data && !jobs.length && (
        <EmptyState icon={Inbox} title={filter ? `No hay importaciones en estado «${names[filter]}».` : "Todavía no hay importaciones en este espacio."} compact>
          {filter ? "Quita el filtro para ver todas." : "Cada archivo que se suba o importe aparecerá aquí con su estado."}
        </EmptyState>
      )}
    </>
  );
}
