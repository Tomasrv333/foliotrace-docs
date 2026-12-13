// H3 exit checks through the API with the real embedding model: semantic search with the
// calibrated floor, a page stored with /Rotate 90, missing evidence and citations that keep
// resolving after a new revision. Needs the embed service (docker compose --profile embed),
// the API with Folio__Embedder__Url/Model and the Compose worker with FOLIO_EMBED_URL/MODEL.
// Writes out/h3-e2e.json.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { API, sha, Client, cli, accept, checker } from "./lib.mjs";

const MODEL = process.env.FOLIO_EMBED_MODEL ?? "embeddinggemma-300m-q8_0";
const frozen = JSON.parse(readFileSync("evals/h3/umbrales.json", "utf8"));
const FLOOR = frozen.embedders[MODEL].vector.min_similarity;
const report = { checks: [], model: MODEL, minSimilarity: FLOOR };
const check = checker(report);
const pdf = (name) => readFileSync(`evals/h3/${name}.pdf`);

const suffix = randomUUID().slice(0, 8);
const owner = new Client(`ines.${suffix}@alameda.example`);
const boot = cli(`--space-name "Alameda ${suffix}" --email ${owner.email} --role owner`);
const SPACE = boot.space;
await owner.login();
assert.equal((await accept(owner, boot.token)).status, 200);

const upload = async (bytes, filename, extra = {}) => {
  const s = await owner.call("POST", `/spaces/${SPACE}/uploads`, { filename, size: bytes.length, contentType: "application/pdf", ...extra });
  assert.equal(s.status, 201, JSON.stringify(s.data));
  const put = await owner.put(new URL(s.data.url, API).pathname.replace("/api/app", ""), bytes);
  assert.equal(put.status, 200, JSON.stringify(put.data));
  assert.equal(put.data.sha256, sha(bytes));
  const done = await owner.call("POST", `/spaces/${SPACE}/uploads/${s.data.upload}/complete`);
  assert.equal(done.status, 202, JSON.stringify(done.data));
  const until = Date.now() + 120000;
  for (;;) {
    const r = await owner.get(`/spaces/${SPACE}/jobs/${done.data.job}`);
    if (r.data.state === "done") return done.data;
    assert.notEqual(r.data.state, "error", JSON.stringify(r.data));
    assert(Date.now() < until, `job ${done.data.job} still ${r.data.state}`);
    await new Promise((res) => setTimeout(res, 250));
  }
};
const search = async (q) => {
  const r = await owner.get(`/spaces/${SPACE}/search?q=${encodeURIComponent(q)}`);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return r.data;
};
const cite = async (c) => {
  const r = await owner.get(`/spaces/${SPACE}/citations/${c.fragment}?document=${c.document}&version=${c.version}`);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return r.data;
};
const flat = (t) => t.replace(/\s+/g, " ");

const docs = {};
for (const [key, title] of [["garantia", "Política de garantía.pdf"], ["teletrabajo", "Reglamento de teletrabajo.pdf"], ["viajes", "Política de viajes.pdf"]])
  docs[key] = await upload(pdf(`${key}-v1`), title);

await check("búsqueda con el modelo real: paráfrasis, piso calibrado y fragmentos del modelo", async () => {
  const r = await search("Si regreso un artículo, ¿a quién le toca pagar el transporte?");
  assert.equal(r.parameters.embedder, MODEL);
  assert.equal(r.parameters.method, "vector");
  assert.equal(r.parameters.minSimilarity, FLOOR, "default floor comes from the frozen calibration");
  assert.equal(r.insufficient, false);
  assert.match(flat(r.results[0].text), /por cuenta del comprador/);
  assert(r.results.every((h) => h.similarity >= FLOOR));
  // No word in common with the evidence: the lexical double could not find it.
  assert(!/regres|artícul|transporte/.test(r.results[0].text));
  report.paraphrase = { similarity: r.results[0].similarity, page: r.results[0].citation.page };
});

await check("documento girado: la cita apunta a la página 2 y su región contiene la respuesta", async () => {
  const r = await search("¿En qué plazo se reportan los accidentes durante la jornada en casa?");
  const top = r.results[0];
  assert.equal(top.citation.document, docs.teletrabajo.document);
  assert.equal(top.citation.page, 2);
  const c = await cite(top.citation);
  // The page is stored with /Rotate 90 (checked by evals/h3/corpus.py); size and region are in
  // the visual space after that rotation, as contracts/citation.json defines.
  const [w, h] = c.pageSize;
  const [x0, y0, x1, y1] = c.citation.region;
  assert(x0 >= 0 && y0 >= 0 && x1 <= w && y1 <= h && x1 > x0 && y1 > y0, JSON.stringify(c.citation.region));
  assert.match(flat(c.text), /veinticuatro horas siguientes/);
  report.rotated = { pageSize: c.pageSize, region: c.citation.region };
});

await check("evidencia ausente: sin resultados ni cita bajo el piso y sin términos útiles", async () => {
  for (const q of ["¿Cuántas personas trabajan en el área de auditoría?", "¿Hay dotación de uniformes para el personal de planta?", "¿Qué es lo que hay?"]) {
    const r = await search(q);
    assert.equal(r.insufficient, true, `${q}: ${JSON.stringify(r.results[0] ?? null)}`);
    assert.deepEqual(r.results, []);
  }
});

await check("citas tras actualizar la versión: la cita anterior sigue en v1 y la nueva búsqueda cita v2", async () => {
  const q = "¿Con cuántos días de anticipación se solicita una comisión de servicio?";
  const before = (await search(q)).results[0];
  assert.equal(before.citation.version, docs.viajes.version);
  assert.match(flat(before.text), /siete días de anticipación/);
  const v2 = await upload(pdf("viajes-v2"), "Política de viajes.pdf", { document: docs.viajes.document });
  assert.equal(v2.document, docs.viajes.document);
  assert.notEqual(v2.version, docs.viajes.version);
  const old = await cite(before.citation);
  assert.equal(old.citation.version, docs.viajes.version);
  assert.match(flat(old.text), /siete días de anticipación/);
  const after = (await search(q)).results;
  assert.equal(after[0].citation.version, v2.version);
  assert.match(flat(after[0].text), /diez días de anticipación/);
  assert(after.every((h) => h.citation.version !== docs.viajes.version), "only the active revision is searched");
  report.versions = { before: before.citation.version, after: after[0].citation.version };
});

await check("diversidad: como máximo dos fragmentos por página", async () => {
  const r = await search("plazos en días para trámites de garantía, viajes y teletrabajo");
  const pages = {};
  for (const h of r.results) {
    const k = `${h.citation.version}/${h.citation.page}`;
    pages[k] = (pages[k] ?? 0) + 1;
  }
  assert(Object.values(pages).every((n) => n <= 2), JSON.stringify(pages));
});

mkdirSync("out", { recursive: true });
writeFileSync("out/h3-e2e.json", JSON.stringify({ ...report, space: SPACE, passed: true }, null, 2));
console.log("H3 e2e passed");
