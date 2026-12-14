"use client";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, dateTime, describe, jobError } from "../api";
import { useSession } from "../session";
import { SkeletonRows } from "../ui";

type Ms = number | null;
type Search = {
  count: number;
  outcomes: Record<
    "results" | "empty" | "invalid" | "unavailable" | "error",
    number
  >;
  avgMs: Ms;
  p50Ms: Ms;
  p95Ms: Ms;
};
type Point = {
  at: string;
  ingested: number;
  ingestionErrors: number;
  searches: number;
  searchErrors: number;
  answers: number;
  answerErrors: number;
};
type Report = {
  window: {
    days: number;
    step: "hour" | "day";
    timeZone: string;
    from: string;
    to: string;
  };
  ingestion: {
    queue: {
      pending: number;
      processing: number;
      oldestPendingSeconds: number | null;
    };
    finished: {
      done: number;
      error: number;
      revoked: number;
      retried: number;
      p50Ms: Ms;
      p95Ms: Ms;
    };
    failures: {
      job: string;
      document: { id: string; title: string };
      state: string;
      error: string | null;
      at: string;
    }[];
  };
  search: { app: Search; api: Search };
  chat: {
    answers: number;
    completed: number;
    failed: number;
    revoked: number;
    inProgress: number;
    p50Ms: Ms;
    p95Ms: Ms;
    firstTextP50Ms: Ms;
    firstTextP95Ms: Ms;
    outcomes: Record<string, number>;
  };
  errors: { ingestion: number; search: number; chat: number };
  series: Point[];
};

const windows = [
  [1, "24 horas"],
  [7, "7 días"],
  [30, "30 días"],
] as const;
const zone = () => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
};
const n = (v: number) => v.toLocaleString("es");
const duration = (ms: Ms) =>
  ms == null
    ? "—"
    : ms < 1000
      ? `${Math.round(ms)} ms`
      : ms < 60000
        ? `${(ms / 1000).toLocaleString("es", { maximumFractionDigits: 1 })} s`
        : `${Math.round(ms / 60000)} min`;
const answerOutcome: Record<string, string> = {
  answered: "respondidas",
  insufficient: "sin evidencia suficiente",
  action: "con acción propuesta",
  failed: "fallidas",
  none: "sin resultado",
};

export default function Operations() {
  const { space } = useSession();
  const [days, setDays] = useState<number>(7);
  const [data, setData] = useState<Report | null>(null);
  const [error, setError] = useState("");
  const ticket = useRef(0);

  const load = useCallback(async () => {
    const mine = ++ticket.current;
    try {
      const report = await api<Report>(
        `/spaces/${space.id}/operations?days=${days}&tz=${encodeURIComponent(zone())}`,
      );
      if (mine !== ticket.current) return;
      setData(report);
      setError("");
    } catch (e) {
      if (mine === ticket.current) setError(describe(e));
    }
  }, [space.id, days]);
  useEffect(() => {
    load();
  }, [load]);
  // While something is queued, keep the queue fresh.
  useEffect(() => {
    if (
      !data ||
      data.ingestion.queue.pending + data.ingestion.queue.processing === 0
    )
      return;
    const timer = setTimeout(load, 5000);
    return () => clearTimeout(timer);
  }, [data, load]);

  const label = (at: string) =>
    data?.window.step === "hour"
      ? new Date(at).toLocaleTimeString("es", {
          hour: "2-digit",
          minute: "2-digit",
        })
      : new Date(at).toLocaleDateString("es", {
          day: "numeric",
          month: "short",
        });

  const q = data?.ingestion.queue;
  const f = data?.ingestion.finished;
  const searches = data ? data.search.app.count + data.search.api.count : 0;
  return (
    <>
      <div className="heading">
        <h1>Operación</h1>
      </div>
      <p className="lead">
        Cómo trabaja {space.name}: importaciones, búsquedas y respuestas del
        asistente, con su latencia y sus errores. Solo cifras agregadas; no se
        guarda el texto de las consultas.
      </p>
      <div className="tabs" role="group" aria-label="Periodo">
        {windows.map(([d, name]) => (
          <button key={d} aria-pressed={days === d} onClick={() => setDays(d)}>
            {name}
          </button>
        ))}
      </div>
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      {data && q && f && (
        <>
          <div className="op-tiles">
            <Tile title="Importaciones listas" value={n(f.done)}>
              {f.error + f.revoked > 0
                ? `${n(f.error + f.revoked)} con error`
                : "Sin errores"}
              {f.retried > 0 ? ` · ${n(f.retried)} reintentadas` : ""}
            </Tile>
            <Tile title="En cola ahora" value={n(q.pending + q.processing)}>
              {q.pending + q.processing === 0
                ? "Nada pendiente"
                : `${n(q.processing)} procesando${q.oldestPendingSeconds != null ? ` · la más antigua espera ${duration(q.oldestPendingSeconds * 1000)}` : ""}`}
            </Tile>
            <Tile title="Búsquedas" value={n(searches)}>
              {data.search.app.p95Ms != null
                ? `p95 ${duration(data.search.app.p95Ms)}`
                : "Sin búsquedas"}
              {data.search.api.count > 0
                ? ` · ${n(data.search.api.count)} por la API`
                : ""}
            </Tile>
            <Tile title="Respuestas del asistente" value={n(data.chat.answers)}>
              {data.chat.p95Ms != null
                ? `p95 ${duration(data.chat.p95Ms)}`
                : "Sin preguntas"}
              {data.chat.failed > 0 ? ` · ${n(data.chat.failed)} fallidas` : ""}
            </Tile>
          </div>

          <h2 className="subhead">Actividad</h2>
          <p className="op-legend" aria-hidden="true">
            <span className="op-key ok" /> Correctas{" "}
            <span className="op-key bad" /> Con error
            <small>
              Por {data.window.step === "hour" ? "hora" : "día"}, hora local (
              {data.window.timeZone})
            </small>
          </p>
          <Bars
            title="Importaciones"
            series={data.series}
            ok={(p) => p.ingested}
            bad={(p) => p.ingestionErrors}
            label={label}
          />
          <Bars
            title="Búsquedas"
            series={data.series}
            ok={(p) => p.searches - p.searchErrors}
            bad={(p) => p.searchErrors}
            label={label}
          />
          <Bars
            title="Respuestas"
            series={data.series}
            ok={(p) => p.answers - p.answerErrors}
            bad={(p) => p.answerErrors}
            label={label}
          />
          <details className="op-table">
            <summary>Ver como tabla</summary>
            <table>
              <thead>
                <tr>
                  <th scope="col">
                    {data.window.step === "hour" ? "Hora" : "Día"}
                  </th>
                  <th scope="col">Importaciones</th>
                  <th scope="col">con error</th>
                  <th scope="col">Búsquedas</th>
                  <th scope="col">con error</th>
                  <th scope="col">Respuestas</th>
                  <th scope="col">fallidas</th>
                </tr>
              </thead>
              <tbody>
                {data.series.map((p) => (
                  <tr key={p.at}>
                    <th scope="row">{label(p.at)}</th>
                    <td>{p.ingested + p.ingestionErrors}</td>
                    <td>{p.ingestionErrors}</td>
                    <td>{p.searches}</td>
                    <td>{p.searchErrors}</td>
                    <td>{p.answers}</td>
                    <td>{p.answerErrors}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </details>

          <h2 className="subhead">Latencia</h2>
          <div className="settings">
            <Latency
              title="Búsqueda en la biblioteca"
              effect="Desde la consulta hasta los resultados"
              p50={data.search.app.p50Ms}
              p95={data.search.app.p95Ms}
              count={
                data.search.app.outcomes.results +
                data.search.app.outcomes.empty
              }
            />
            <Latency
              title="Búsqueda por la API externa"
              effect="Integraciones con /api/v1"
              p50={data.search.api.p50Ms}
              p95={data.search.api.p95Ms}
              count={
                data.search.api.outcomes.results +
                data.search.api.outcomes.empty
              }
            />
            <Latency
              title="Primer texto del asistente"
              effect="Desde la pregunta hasta la primera palabra"
              p50={data.chat.firstTextP50Ms}
              p95={data.chat.firstTextP95Ms}
              count={data.chat.completed}
            />
            <Latency
              title="Respuesta completa del asistente"
              effect="Desde la pregunta hasta la última palabra"
              p50={data.chat.p50Ms}
              p95={data.chat.p95Ms}
              count={data.chat.completed}
            />
            <Latency
              title="Importación"
              effect="Desde la carga hasta que el documento está listo, con la espera en cola"
              p50={f.p50Ms}
              p95={f.p95Ms}
              count={f.done}
            />
          </div>
          {data.chat.completed > 0 && (
            <p className="hint">
              Respuestas:{" "}
              {Object.entries(data.chat.outcomes)
                .sort((a, b) => b[1] - a[1])
                .map(([k, v]) => `${n(v)} ${answerOutcome[k] ?? k}`)
                .join(" · ")}
              .
            </p>
          )}

          <h2 className="subhead">
            Errores{" "}
            <small>
              {n(data.errors.ingestion + data.errors.search + data.errors.chat)}
            </small>
          </h2>
          <div className="settings">
            <div className="row setting">
              <div>
                <b>Importaciones</b>
                <small>
                  {data.errors.ingestion
                    ? "Fallidas o canceladas en el periodo"
                    : "Ninguna falló en el periodo"}
                </small>
              </div>
              <span className="value">{n(data.errors.ingestion)}</span>
              <Link className="value" href="/actividad">
                Ver actividad
              </Link>
            </div>
            {data.ingestion.failures.map((x) => (
              <div className="row setting op-failure" key={x.job}>
                <div>
                  <b>{x.document.title}</b>
                  <small className="state error">{jobError(x.error)}</small>
                </div>
                <span className="value date">{dateTime(x.at)}</span>
                <span />
              </div>
            ))}
            <div className="row setting">
              <div>
                <b>Búsquedas</b>
                <small>
                  {data.search.app.outcomes.unavailable +
                    data.search.api.outcomes.unavailable >
                  0
                    ? "El modelo de búsqueda no respondió"
                    : "Errores del servidor o del modelo de búsqueda"}
                  {data.search.app.outcomes.invalid +
                    data.search.api.outcomes.invalid >
                  0
                    ? ` · ${n(data.search.app.outcomes.invalid + data.search.api.outcomes.invalid)} consultas inválidas, no cuentan como error`
                    : ""}
                </small>
              </div>
              <span className="value">{n(data.errors.search)}</span>
              <span />
            </div>
            <div className="row setting">
              <div>
                <b>Respuestas del asistente</b>
                <small>Respuestas que fallaron antes de terminar</small>
              </div>
              <span className="value">{n(data.errors.chat)}</span>
              <span />
            </div>
          </div>
        </>
      )}
      {!data && !error && <SkeletonRows rows={4} variant="card" label="Cargando las métricas…" />}
    </>
  );
}

function Tile({
  title,
  value,
  children,
}: {
  title: string;
  value: string;
  children: React.ReactNode;
}) {
  return (
    <div className="op-tile">
      <span>{title}</span>
      <b>{value}</b>
      <small>{children}</small>
    </div>
  );
}

function Latency({
  title,
  effect,
  p50,
  p95,
  count,
}: {
  title: string;
  effect: string;
  p50: Ms;
  p95: Ms;
  count: number;
}) {
  return (
    <div className="row setting">
      <div>
        <b>{title}</b>
        <small>
          {effect}
          {count > 0 ? ` · ${n(count)} medidas` : ""}
        </small>
      </div>
      <span className="value" title="Mediana">
        p50 {duration(p50)}
      </span>
      <span className="value" title="El 95 % tardó menos que esto">
        p95 {duration(p95)}
      </span>
    </div>
  );
}

const H = 88,
  TOP = 6;

/** One measure per chart (small multiples on a shared time axis): correct and failed stacked. */
function Bars({
  title,
  series,
  ok,
  bad,
  label,
}: {
  title: string;
  series: Point[];
  ok: (p: Point) => number;
  bad: (p: Point) => number;
  label: (at: string) => string;
}) {
  const [hover, setHover] = useState<number | null>(null);
  // Drawn in CSS pixels of the real width, so bars, rounding and labels keep their size on a phone.
  const box = useRef<HTMLDivElement>(null);
  const [W, setW] = useState(720);
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const observer = new ResizeObserver(([entry]) =>
      setW(Math.max(120, Math.round(entry.contentRect.width))),
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  const max = Math.max(1, ...series.map((p) => ok(p) + bad(p)));
  const slot = W / series.length;
  const bar = Math.max(2, Math.min(28, slot - 4));
  const y = (v: number) => ((H - TOP) * v) / max;
  const total = series.reduce((a, p) => a + ok(p) + bad(p), 0);
  const point = hover != null ? series[hover] : null;
  const ticks = [0, Math.floor((series.length - 1) / 2), series.length - 1];
  return (
    <figure className="op-chart">
      <figcaption>
        <b>{title}</b>
        <span aria-live="polite">
          {point
            ? `${label(point.at)}: ${n(ok(point) + bad(point))}${bad(point) ? ` · ${n(bad(point))} con error` : ""}`
            : `${n(total)} en el periodo · máx. ${n(max)}`}
        </span>
      </figcaption>
      <div ref={box}>
        <svg
          width={W}
          height={H + 18}
          style={{ width: W, height: H + 18 }}
          viewBox={`0 0 ${W} ${H + 18}`}
          role="img"
          aria-label={`${title}: ${n(total)} en el periodo`}
          onMouseLeave={() => setHover(null)}
        >
          <line x1="0" x2={W} y1={H} y2={H} className="op-base" />
          {series.map((p, i) => {
            const x = i * slot + (slot - bar) / 2;
            const good = ok(p),
              failed = bad(p);
            const hg = y(good),
              hb = y(failed);
            return (
              <g
                key={p.at}
                onMouseEnter={() => setHover(i)}
                className={hover === i ? "on" : undefined}
              >
                <rect
                  x={i * slot}
                  y={0}
                  width={slot}
                  height={H}
                  className="op-hit"
                />
                {good > 0 && (
                  <rect
                    x={x}
                    y={H - hg}
                    width={bar}
                    height={hg}
                    rx={Math.min(4, bar / 2)}
                    className="op-ok"
                  />
                )}
                {failed > 0 && (
                  <rect
                    x={x}
                    y={H - hg - hb - (good > 0 ? 2 : 0)}
                    width={bar}
                    height={Math.max(hb, 2)}
                    rx={Math.min(4, bar / 2)}
                    className="op-bad"
                  />
                )}
              </g>
            );
          })}
          {ticks
            .filter((t, i) => ticks.indexOf(t) === i)
            .map((t) => (
              <text
                key={t}
                x={
                  t === 0
                    ? 0
                    : t === series.length - 1
                      ? W
                      : t * slot + slot / 2
                }
                y={H + 14}
                textAnchor={
                  t === 0 ? "start" : t === series.length - 1 ? "end" : "middle"
                }
              >
                {label(series[t].at)}
              </text>
            ))}
        </svg>
      </div>
    </figure>
  );
}
