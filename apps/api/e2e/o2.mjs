// O2 validation: operation metrics of a space (Operación page) and the instance metrics for
// Prometheus. Owners and admins read the report of their own space only; it counts ingestions
// (done and failed, with the failing document), searches by outcome with latency percentiles,
// chat answers and errors, in hourly or daily series, and never carries query or answer text.
// Needs the same services as h2.mjs (API, Compose worker with its job loop).
//   node apps/api/e2e/o2.mjs            (FOLIO_METRICS_TOKEN for the /metrics check)
// Writes out/o2.json.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { API, Client, cli, invite, accept, checker } from "./lib.mjs";

const report = { checks: [] };
const check = checker(report);
const suffix = randomUUID().slice(0, 8);
const ana = new Client(`ana.${suffix}@norte.example`), eli = new Client(`eli.${suffix}@norte.example`),
  eva = new Client(`eva.${suffix}@norte.example`), sol = new Client(`sol.${suffix}@sur.example`);
const norte = cli(`--space-name "Operación Norte ${suffix}" --email ${ana.email} --role owner`);
const sur = cli(`--space-name "Operación Sur ${suffix}" --email ${sol.email} --role owner`);
const NORTE = norte.space, SUR = sur.space;
for (const u of [ana, eli, eva, sol]) await u.login();
assert.equal((await accept(ana, norte.token)).status, 200);
assert.equal((await accept(sol, sur.token)).status, 200);
for (const [u, role] of [[eli, "admin"], [eva, "editor"]]) assert.equal((await accept(u, (await invite(ana, NORTE, u.email, role)).token)).status, 200);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function upload(client, space, bytes, filename) {
  const s = await client.call("POST", `/spaces/${space}/uploads`, { filename, size: bytes.length, contentType: "application/pdf" });
  assert.equal(s.status, 201, JSON.stringify(s.data));
  assert.equal((await client.put(new URL(s.data.url, API).pathname.replace("/api/app", ""), bytes)).status, 200);
  const done = await client.call("POST", `/spaces/${space}/uploads/${s.data.upload}/complete`);
  assert.equal(done.status, 202, JSON.stringify(done.data));
  for (const until = Date.now() + 60000; ;) {
    const j = await client.get(`/spaces/${space}/jobs/${done.data.job}`);
    if (["done", "error", "revoked"].includes(j.data.state)) return { ...done.data, state: j.data.state };
    assert(Date.now() < until, `job ${j.data.state}`);
    await sleep(250);
  }
}
const operations = async (client = ana, space = NORTE, query = "days=1") => {
  const r = await client.get(`/spaces/${space}/operations?${query}`);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return r.data;
};
const QUESTION = "¿Qué plazo tengo para registrar gastos?";
const search = (client, q) => client.get(`/spaces/${NORTE}/search?q=${encodeURIComponent(q)}`);

let before;
await check("solo propietarios y administradores del espacio leen sus métricas", async () => {
  before = await operations();
  assert.equal((await eli.get(`/spaces/${NORTE}/operations`)).status, 200);
  const editor = await eva.get(`/spaces/${NORTE}/operations`);
  assert.equal(editor.status, 403);
  assert.equal(editor.data.permission, "operations.read");
  assert.equal((await sol.get(`/spaces/${NORTE}/operations`)).status, 404);
  assert.equal((await ana.get(`/spaces/${NORTE}/operations?days=2`)).status, 422);
  assert.equal((await ana.get(`/spaces/${NORTE}/operations?tz=Marte/Olimpo`)).status, 422);
  assert.equal((await ana.get(`/spaces/${NORTE}/operations?tz=${encodeURIComponent("x'; DROP TABLE x;--")}`)).status, 422);
});

await check("ventanas: 24 horas por hora y 7 o 30 días por día, en la zona horaria pedida", async () => {
  assert.equal(before.window.step, "hour");
  assert(before.series.length >= 24 && before.series.length <= 26, `${before.series.length} horas`);
  const week = await operations(ana, NORTE, "days=7&tz=America/Bogota");
  assert.equal(week.window.step, "day");
  assert.equal(week.window.timeZone, "America/Bogota");
  assert(week.series.length >= 7 && week.series.length <= 9);
  // Days start at midnight in Bogotá (UTC-5): 05:00 UTC.
  assert(week.series.every((p) => new Date(p.at).getUTCHours() === 5), JSON.stringify(week.series[0]));
  const month = await operations(ana, NORTE, "days=30");
  assert(month.series.length >= 30 && month.series.length <= 32);
  assert.deepEqual(before.search.app.outcomes, { results: 0, empty: 0, invalid: 0, unavailable: 0, error: 0 });
  assert.equal(before.ingestion.finished.done, 0);
});

let failed;
await check("ingesta: cuenta las importaciones listas y fallidas, y muestra el documento que falló", async () => {
  await upload(eva, NORTE, Buffer.concat([readFileSync("evals/v1.pdf"), Buffer.from(`\n% ${randomUUID()}\n`)]), "Política de viajes.pdf");
  failed = await upload(eva, NORTE, Buffer.from(`%PDF-1.7\nno es un PDF ${randomUUID()}\n`), "Roto.pdf");
  assert.equal(failed.state, "error");
  const now = await operations();
  assert.equal(now.ingestion.finished.done, 1);
  assert.equal(now.ingestion.finished.error, 1);
  assert(now.ingestion.finished.p50Ms > 0 && now.ingestion.finished.p95Ms >= now.ingestion.finished.p50Ms);
  assert.equal(now.ingestion.queue.pending, 0);
  assert.equal(now.ingestion.failures.length, 1);
  assert.equal(now.ingestion.failures[0].document.title, "Roto");
  assert.equal(now.ingestion.failures[0].error, "invalid_pdf");
  assert.equal(now.errors.ingestion, 1);
  assert.equal(now.series.reduce((a, p) => a + p.ingested, 0), 1);
  assert.equal(now.series.reduce((a, p) => a + p.ingestionErrors, 0), 1);
  // The other space sees nothing of this.
  const other = await operations(sol, SUR);
  assert.equal(other.ingestion.finished.done + other.ingestion.finished.error, 0);
});

await check("búsquedas: por resultado, con latencia p50/p95, sin guardar el texto consultado", async () => {
  for (let i = 0; i < 3; i++) assert.equal((await search(eva, QUESTION)).status, 200);
  const none = await search(eva, "zzzz qqqq xxxx");
  assert.equal(none.status, 200);
  assert.equal((await search(eva, "")).status, 422);
  const now = await operations();
  const app = now.search.app;
  assert.equal(app.count, 5);
  assert.equal(app.outcomes.results + app.outcomes.empty, 4);
  assert.equal(app.outcomes.empty, none.data.insufficient ? 1 : 0);
  assert.equal(app.outcomes.invalid, 1);
  assert(app.p50Ms > 0 && app.p95Ms >= app.p50Ms && app.avgMs > 0);
  assert.equal(app.histogram.counts.reduce((a, b) => a + b, 0), 4);
  assert.equal(app.histogram.counts.length, app.histogram.boundsMs.length + 1);
  assert.equal(now.search.api.count, 0);
  assert.equal(now.series.reduce((a, p) => a + p.searches, 0), 5);
  assert.equal(now.errors.search, 0);
  const text = JSON.stringify(now);
  for (const leak of ["plazo", "gastos", "zzzz", eva.email]) assert(!text.includes(leak), `report leaks ${leak}`);
});

await check("chat: respuestas por resultado y tiempo hasta la última palabra", async () => {
  const c = await eva.call("POST", `/spaces/${NORTE}/conversations`, {});
  assert.equal(c.status, 201);
  const sent = await eva.call("POST", `/spaces/${NORTE}/conversations/${c.data.id}/messages`, { text: QUESTION });
  assert.equal(sent.status, 202, JSON.stringify(sent.data));
  for (const until = Date.now() + 60000; ;) {
    const conv = (await eva.get(`/spaces/${NORTE}/conversations/${c.data.id}`)).data;
    const reply = conv.messages.find((m) => m.id === sent.data.reply);
    if (["completed", "failed"].includes(reply?.state)) break;
    assert(Date.now() < until, `reply ${reply?.state}`);
    await sleep(200);
  }
  const now = await operations();
  assert.equal(now.chat.answers, 1);
  assert.equal(now.chat.completed, 1);
  assert.equal(Object.values(now.chat.outcomes).reduce((a, b) => a + b, 0), 1);
  assert(now.chat.p50Ms > 0);
  assert.equal(now.series.reduce((a, p) => a + p.answers, 0), 1);
  // The chat's own retrieval does not count as a search.
  assert.equal(now.search.app.count, 5);
  report.sample = now;
});

await check("/metrics: búsquedas y cola de ingesta para Prometheus, sin identificadores", async () => {
  const secret = process.env.FOLIO_METRICS_TOKEN;
  if (!secret) return void (report.metrics = "skipped: FOLIO_METRICS_TOKEN unset");
  // The ingestion gauges refresh in the background (Folio:Telemetry:IngestionGaugeSeconds, 15 s).
  let text = "";
  for (const until = Date.now() + 40000; ;) {
    text = await (await fetch(API + "/metrics", { headers: { authorization: `Bearer ${secret}` } })).text();
    if (text.includes("folio_ingestion_jobs{state=\"done\"}")) break;
    assert(Date.now() < until, "folio_ingestion_jobs");
    await sleep(1000);
  }
  assert.match(text, /folio_search_requests_total\{kind="search",outcome="results"\} \d+/);
  assert.match(text, /folio_search_duration_bucket\{kind="search",le="\d+"\} \d+/);
  assert.match(text, /# TYPE folio_ingestion_jobs gauge/);
  for (const leak of [NORTE, SUR, eva.email, "plazo", "Roto"]) assert(!text.includes(leak), `metrics leak ${leak}`);
});

mkdirSync("out", { recursive: true });
writeFileSync("out/o2.json", JSON.stringify(report, null, 2));
console.log(`o2: ${report.checks.length} checks passed`);
