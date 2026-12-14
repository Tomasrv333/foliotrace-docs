// R1 exit validation: reindexing without re-importing. A space imported with the lexical double
// (256 dimensions) is prepared in the background for the second double (512), keeps answering
// with its active index meanwhile, switches in one step, imports with the new model afterwards,
// rolls back reusing the kept vectors and cancels a run without touching the active index.
// Needs the same services as h2.mjs (API, Compose worker with its job loop).
//   node apps/api/e2e/r1.mjs
// Writes out/r1.json.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { API, PSQL, run, Client, cli, invite, accept, checker } from "./lib.mjs";

const V1 = "folio-lexical-hash-v1", V512 = "folio-lexical-hash-v1-512";
const report = { checks: [] };
const check = checker(report);
const sql = (query) => run(`${PSQL} -c "${query}"`).trim();
const suffix = randomUUID().slice(0, 8);
const ana = new Client(`ana.${suffix}@norte.example`), eli = new Client(`eli.${suffix}@norte.example`),
  eva = new Client(`eva.${suffix}@norte.example`), sol = new Client(`sol.${suffix}@sur.example`);
const norte = cli(`--space-name "Reindexación Norte ${suffix}" --email ${ana.email} --role owner`);
const sur = cli(`--space-name "Reindexación Sur ${suffix}" --email ${sol.email} --role owner`);
const NORTE = norte.space, SUR = sur.space;
for (const u of [ana, eli, eva, sol]) await u.login();
assert.equal((await accept(ana, norte.token)).status, 200);
assert.equal((await accept(sol, sur.token)).status, 200);
for (const [u, role] of [[eli, "admin"], [eva, "editor"]]) assert.equal((await accept(u, (await invite(ana, NORTE, u.email, role)).token)).status, 200);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function upload(client, space, file) {
  const bytes = Buffer.concat([readFileSync(file), Buffer.from(`\n% ${randomUUID()}\n`)]);
  const s = await client.call("POST", `/spaces/${space}/uploads`, { filename: "Política de viajes.pdf", size: bytes.length, contentType: "application/pdf" });
  assert.equal(s.status, 201, JSON.stringify(s.data));
  assert.equal((await client.put(new URL(s.data.url, API).pathname.replace("/api/app", ""), bytes)).status, 200);
  const done = await client.call("POST", `/spaces/${space}/uploads/${s.data.upload}/complete`);
  assert.equal(done.status, 202, JSON.stringify(done.data));
  for (const until = Date.now() + 60000; ;) {
    const j = await client.get(`/spaces/${space}/jobs/${done.data.job}`);
    if (j.data.state === "done") return done.data;
    assert(!["error", "revoked"].includes(j.data.state) && Date.now() < until, `job ${j.data.state} ${j.data.error ?? ""}`);
    await sleep(250);
  }
}
const index = async (client = ana, space = NORTE) => {
  const r = await client.get(`/spaces/${space}/index`);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return r.data;
};
async function until(predicate, label, timeout = 60000) {
  for (const end = Date.now() + timeout; ;) {
    const i = await index();
    if (predicate(i)) return i;
    assert(Date.now() < end, `${label}: ${JSON.stringify(i.runs[0])}`);
    await sleep(300);
  }
}
const QUESTION = "¿Qué plazo tengo para registrar gastos?";
const search = async (space = NORTE, client = ana) => {
  const r = await client.get(`/spaces/${space}/search?q=${encodeURIComponent(QUESTION)}`);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return r.data;
};
const models = (space = NORTE) => sql(`SELECT string_agg(DISTINCT model, ',') FROM fragment WHERE space='${space}'`);
const state = {};

await check("estado del índice: modelo activo, modelos de la instancia y permiso index.manage", async () => {
  await upload(eva, NORTE, "evals/v1.pdf");
  await upload(sol, SUR, "evals/v1.pdf");
  const i = await index();
  assert.equal(i.active.model, V1);
  assert(i.active.fragments > 0 && i.active.available);
  assert.equal(i.active.previous, null);
  assert.deepEqual(i.models.map((m) => m.name).sort(), [V1, V512]);
  assert.equal(i.progress, null);
  assert.equal((await index(eli)).active.model, V1, "admins manage the index");
  assert.equal((await eva.get(`/spaces/${NORTE}/index`)).status, 403, "editors do not");
  assert.equal((await sol.get(`/spaces/${NORTE}/index`)).status, 404, "other spaces cannot see it");
  const before = await search();
  assert(before.results.length > 0 && before.parameters.embedder === V1);
  state.top = before.results[0].citation.fragment;
  state.fragments = i.active.fragments;
});

await check("preparación en segundo plano: el espacio sigue respondiendo con el índice activo", async () => {
  assert.equal((await ana.call("POST", `/spaces/${NORTE}/index/runs`, { model: "modelo-inventado" })).status, 422);
  assert.equal((await ana.call("POST", `/spaces/${NORTE}/index/runs`, { model: V1 })).data.error, "already_active");
  const r = await ana.call("POST", `/spaces/${NORTE}/index/runs`, { model: V512 });
  assert.equal(r.status, 202, JSON.stringify(r.data));
  assert.deepEqual([r.data.fromModel, r.data.state, r.data.activate], [V1, "queued", false]);
  state.run = r.data.id;
  const again = await ana.call("POST", `/spaces/${NORTE}/index/runs`, { model: V512 });
  assert.deepEqual([again.status, again.data.error], [409, "run_in_progress"]);
  const ready = await until((i) => i.runs[0].state === "ready", "run ready");
  assert.deepEqual([ready.progress.total, ready.progress.done, ready.progress.missing], [state.fragments, state.fragments, 0]);
  assert.equal(ready.active.model, V1, "not active until asked");
  assert.equal(models(), V1);
  assert.equal((await search()).parameters.embedder, V1);
  assert.equal(sql(`SELECT count(*) FROM fragment_vector WHERE space='${NORTE}' AND model='${V512}'`), String(state.fragments));
  assert.equal(sql(`SELECT count(*) FROM fragment_vector WHERE space='${SUR}'`), "0", "Sur untouched");
});

await check("activación: un solo cambio por espacio, mismas citas y nuevas importaciones con el modelo nuevo", async () => {
  const a = await eli.call("POST", `/spaces/${NORTE}/index/runs/${state.run}/activate`);
  assert.equal(a.status, 202, JSON.stringify(a.data));
  const active = await until((i) => i.active.model === V512, "switch");
  assert.equal(active.active.previous, V1);
  assert.equal(active.runs[0].state, "active");
  assert.equal(active.progress, null);
  assert.equal(models(), V512);
  assert.equal(sql(`SELECT DISTINCT vector_dims(embedding) FROM fragment WHERE space='${NORTE}'`), "512");
  assert.equal(models(SUR), V1, "other spaces keep their index");
  const after = await search();
  assert.equal(after.parameters.embedder, V512);
  assert.equal(after.results[0].citation.fragment, state.top, "the same evidence comes first");
  assert.equal((await search(SUR, sol)).parameters.embedder, V1);
  await upload(eva, NORTE, "evals/v2.pdf");
  assert.equal(models(), V512, "imports after the switch use the active model");
  assert.equal(sql(`SELECT count(*) FROM fragment_vector WHERE space='${NORTE}' AND model='${V1}'`), String(state.fragments),
    "the previous index is kept for a rollback");
});

await check("vuelta atrás: reutiliza los vectores guardados y solo calcula lo importado después", async () => {
  const total = (await index()).active.fragments;
  assert(total > state.fragments);
  const r = await ana.call("POST", `/spaces/${NORTE}/index/rollback`);
  assert.equal(r.status, 202, JSON.stringify(r.data));
  assert.deepEqual([r.data.model, r.data.purpose, r.data.activate], [V1, "rollback", true]);
  const back = await until((i) => i.active.model === V1, "rollback");
  assert.equal(back.active.previous, V512);
  assert.deepEqual(back.runs.map((x) => x.state).slice(0, 2), ["active", "replaced"]);
  assert.equal(models(), V1);
  const answer = await search();
  assert.equal(answer.parameters.embedder, V1);
  assert(answer.results.some((x) => x.citation.fragment === state.top), "the original evidence is still found");
});

await check("cancelar deja intacto el índice activo; todo queda auditado sin texto de documentos", async () => {
  const r = await ana.call("POST", `/spaces/${NORTE}/index/runs`, { model: V512 });
  assert.equal(r.status, 202);
  const c = await ana.call("POST", `/spaces/${NORTE}/index/runs/${r.data.id}/cancel`);
  assert.deepEqual([c.status, c.data.state], [200, "cancelled"]);
  assert.equal((await ana.call("POST", `/spaces/${NORTE}/index/runs/${r.data.id}/cancel`)).data.error, "run_closed");
  assert.equal((await ana.call("POST", `/spaces/${NORTE}/index/runs/${r.data.id}/activate`)).data.error, "run_closed");
  const i = await index();
  assert.equal(i.active.model, V1);
  assert.equal(i.runs[0].state, "cancelled");
  assert.equal(models(), V1);
  const audit = (await ana.get(`/spaces/${NORTE}/audit`)).data.filter((e) => e.action.startsWith("index."));
  const actions = new Set(audit.map((e) => e.action));
  for (const a of ["index.requested", "index.ready", "index.activation_requested", "index.activated", "index.rollback_requested", "index.cancelled"])
    assert(actions.has(a), a);
  assert(!JSON.stringify(audit).includes("plazo"), "audit keeps ids and models, not content");
  report.audit = [...actions];
});

mkdirSync("out", { recursive: true });
writeFileSync("out/r1.json", JSON.stringify(report, null, 2));
console.log(`R1: ${report.checks.length} comprobaciones correctas`);
