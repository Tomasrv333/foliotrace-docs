// U1 validation: folders as a tree (create, nest, reject cycles and depth, count, filter, move)
// and the ingestion activity of a space (list, filter, paginate, errors and retry), with the RBAC
// of each route and isolation between two companies. Needs the same services as h2.mjs (API,
// simulated issuer and the Compose worker).
//   node apps/api/e2e/u1.mjs
// Writes out/u1.json.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { API, PSQL, run, Client, cli, invite, accept, checker } from "./lib.mjs";

const report = { checks: [] };
const check = checker(report);
const v1 = readFileSync("evals/v1.pdf");
const variant = (tag) => Buffer.concat([v1, Buffer.from(`\n% ${tag}\n`)]);
const sql = (query) => run(`${PSQL} -c "${query}"`).trim();

const suffix = randomUUID().slice(0, 8);
const mail = (name, domain) => `${name}.${suffix}@${domain}.example`;
const users = Object.fromEntries(
  [["ana", "norte"], ["eva", "norte"], ["rui", "norte"], ["adm", "norte"], ["sol", "sur"], ["out", "otra"]]
    .map(([n, d]) => [n, new Client(mail(n, d))]),
);
const norteBoot = cli(`--space-name "Carpetas Norte ${suffix}" --email ${users.ana.email} --role owner`);
const surBoot = cli(`--space-name "Carpetas Sur ${suffix}" --email ${users.sol.email} --role owner`);
const NORTE = norteBoot.space, SUR = surBoot.space;
for (const u of Object.values(users)) await u.login();
assert.equal((await accept(users.ana, norteBoot.token)).status, 200);
assert.equal((await accept(users.sol, surBoot.token)).status, 200);
for (const [name, role] of [["eva", "editor"], ["rui", "reader"], ["adm", "admin"]]) {
  const inv = await invite(users.ana, NORTE, users[name].email, role);
  assert.equal((await accept(users[name], inv.token)).status, 200);
}

const upload = async (client, space, bytes, filename) => {
  const s = await client.call("POST", `/spaces/${space}/uploads`, { filename, size: bytes.length, contentType: "application/pdf" });
  assert.equal(s.status, 201, JSON.stringify(s.data));
  assert.equal((await client.put(new URL(s.data.url, API).pathname.replace("/api/app", ""), bytes)).status, 200);
  const done = await client.call("POST", `/spaces/${space}/uploads/${s.data.upload}/complete`);
  assert.equal(done.status, 202, JSON.stringify(done.data));
  return done.data;
};
const waitJob = async (client, space, job, timeout = 60000) => {
  for (const until = Date.now() + timeout; ;) {
    const r = await client.get(`/spaces/${space}/jobs/${job}`);
    if (["done", "error", "revoked"].includes(r.data.state)) return r.data;
    assert(Date.now() < until, `job ${job} still ${r.data.state}`);
    await new Promise((res) => setTimeout(res, 250));
  }
};
const folder = (client, space, key, label, extra = {}) =>
  client.call("PUT", `/spaces/${space}/catalogs/folders/${key}`, { label, ...extra });
const tree = async (client, space) => (await client.get(`/spaces/${space}/folders`)).data;
const listed = async (client, space, query) =>
  (await client.get(`/spaces/${space}/documents?${query}`)).data.map((d) => d.title + ".pdf").sort();
const move = (client, space, documents, to) => client.call("POST", `/spaces/${space}/documents/move`, { documents, folder: to });
const state = {};

await check("documentos de dos empresas importados por el worker", async () => {
  state.docs = {};
  for (const [title, tag] of [["Contrato marco.pdf", "a"], ["Anexo de precios.pdf", "b"], ["Informe anual.pdf", "c"]]) {
    const r = await upload(users.eva, NORTE, variant(`${suffix}-${tag}`), title);
    assert.equal((await waitJob(users.eva, NORTE, r.job)).state, "done");
    state.docs[title] = r.document;
  }
  const sur = await upload(users.sol, SUR, variant(`${suffix}-a`), "Contrato marco.pdf");
  assert.equal((await waitJob(users.sol, SUR, sur.job)).state, "done");
  state.sur = sur.document;
});

await check("árbol de carpetas: anidar, rechazar ciclos, profundidad y padres ajenos", async () => {
  assert.equal((await folder(users.ana, NORTE, "legal", "Legal")).status, 200);
  assert.equal((await folder(users.adm, NORTE, "contratos", "Contratos", { parent: "legal" })).status, 200);
  assert.equal((await folder(users.ana, NORTE, "finanzas", "Finanzas")).status, 200);
  assert.equal((await folder(users.eva, NORTE, "editor", "Del editor")).status, 403, "creating folders needs catalogs.write");
  const err = async (r) => [(await r).status, (await r).data.error];
  assert.deepEqual(await err(folder(users.ana, NORTE, "legal", "Legal", { parent: "contratos" })), [422, "folder_cycle"]);
  assert.deepEqual(await err(folder(users.ana, NORTE, "legal", "Legal", { parent: "legal" })), [422, "folder_cycle"]);
  assert.deepEqual(await err(folder(users.ana, NORTE, "huerfana", "Huérfana", { parent: "no-existe" })), [422, "unknown_parent"]);
  assert.deepEqual(await err(users.ana.call("PUT", `/spaces/${NORTE}/catalogs/tags/clave`, { label: "x", parent: "legal" })), [422, "invalid_parent"]);
  let parent = "contratos";
  for (const n of [3, 4, 5, 6]) {
    assert.equal((await folder(users.ana, NORTE, `nivel-${n}`, `Nivel ${n}`, { parent })).status, 200);
    parent = `nivel-${n}`;
  }
  assert.deepEqual(await err(folder(users.ana, NORTE, "nivel-7", "Nivel 7", { parent })), [422, "folder_too_deep"]);
  // The parent lives in this space's catalog: Sur cannot hang a folder from Norte's.
  assert.deepEqual(await err(folder(users.sol, SUR, "hija", "Hija", { parent: "legal" })), [422, "unknown_parent"]);
  const catalogs = (await users.rui.get(`/spaces/${NORTE}/catalogs`)).data.find((c) => c.key === "folders");
  assert.equal(catalogs.entries.find((e) => e.key === "contratos").parent, "legal");
});

await check("mover documentos: permiso documents.move, todo o nada, auditado", async () => {
  const [a, b, c] = Object.values(state.docs);
  assert.equal((await move(users.rui, NORTE, [a], "contratos")).status, 403, "reader");
  assert.equal((await move(users.adm, NORTE, [a], "contratos")).status, 403, "admin has no documents.move");
  assert.equal((await move(users.out, NORTE, [a], "contratos")).status, 404, "non-member");
  let r = await move(users.eva, NORTE, [a, b], "contratos");
  assert.deepEqual([r.status, r.data.moved, r.data.unchanged, r.data.label], [200, 2, 0, "Contratos"]);
  r = await move(users.eva, NORTE, [a, b, a], "contratos");
  assert.deepEqual([r.data.moved, r.data.unchanged], [0, 2], "idempotent and deduplicated");
  // A document of another company fails the whole request and moves nothing.
  r = await move(users.eva, NORTE, [c, state.sur], "finanzas");
  assert.equal(r.status, 404);
  assert.equal((await users.ana.get(`/spaces/${NORTE}/documents?folder=finanzas`)).data.length, 0);
  assert.deepEqual([(await move(users.eva, NORTE, [c], "no-existe")).data.error], ["unknown_folder"]);
  assert.equal((await folder(users.ana, NORTE, "archivo", "Archivo", { active: false })).status, 200);
  assert.deepEqual([(await move(users.eva, NORTE, [c], "archivo")).data.error], ["unknown_folder"], "inactive folder");
  assert.deepEqual([(await move(users.eva, NORTE, [], "legal")).data.error], ["invalid_documents"]);
  assert.equal((await move(users.eva, NORTE, Array.from({ length: 101 }, () => randomUUID()), "legal")).status, 422);
  r = await move(users.ana, NORTE, [c], "legal");
  assert.equal(r.data.moved, 1);
  const audit = (await users.ana.get(`/spaces/${NORTE}/audit`)).data.filter((e) => e.action === "document.moved");
  assert.equal(audit.length, 3);
  assert.deepEqual(audit.at(-1).detail, { from: "", to: "contratos", by: "person" });
  // The agent's catalog check sees the same folders: the chat moves into the same tree.
  assert.equal(sql(`SELECT folder FROM document WHERE id='${a}' AND space='${NORTE}'`), "contratos");
});

await check("conteos por carpeta y subárbol, filtros directo, profundo y sin carpeta", async () => {
  let t = await tree(users.rui, NORTE);
  const by = (k) => t.folders.find((f) => f.key === k);
  assert.deepEqual([t.all, t.unfiled, t.maxDepth], [3, 0, 6]);
  assert.deepEqual([by("legal").documents, by("legal").total], [1, 3]);
  assert.deepEqual([by("contratos").documents, by("contratos").total, by("contratos").parent], [2, 2, "legal"]);
  assert.deepEqual([by("finanzas").total, by("archivo").active], [0, false]);
  assert.deepEqual(await listed(users.rui, NORTE, "folder=legal"), ["Informe anual.pdf"]);
  assert.deepEqual(await listed(users.rui, NORTE, "folder=legal&deep=true"), ["Anexo de precios.pdf", "Contrato marco.pdf", "Informe anual.pdf"]);
  assert.deepEqual(await listed(users.rui, NORTE, "folder=contratos"), ["Anexo de precios.pdf", "Contrato marco.pdf"]);
  assert.deepEqual(await listed(users.rui, NORTE, "folder=no-existe"), []);
  const c = state.docs["Informe anual.pdf"];
  assert.equal((await move(users.eva, NORTE, [c], null)).data.moved, 1, "out of every folder");
  assert.deepEqual(await listed(users.rui, NORTE, "folder=_none"), ["Informe anual.pdf"]);
  t = await tree(users.rui, NORTE);
  assert.deepEqual([t.unfiled, t.folders.find((f) => f.key === "legal").total], [1, 2]);
});

await check("dos empresas: carpetas con la misma clave, conteos y movimientos no cruzan espacios", async () => {
  assert.equal((await folder(users.sol, SUR, "legal", "Legal Sur")).status, 200);
  const sur = await tree(users.sol, SUR);
  assert.deepEqual(sur.folders.map((f) => [f.key, f.label, f.total]), [["legal", "Legal Sur", 0]]);
  assert.deepEqual([sur.all, sur.unfiled], [1, 1]);
  assert.equal((await move(users.sol, SUR, [state.docs["Contrato marco.pdf"]], "legal")).status, 404, "Norte's document from Sur");
  assert.equal((await move(users.sol, SUR, [state.sur], "legal")).data.moved, 1);
  assert.deepEqual(await listed(users.sol, SUR, "folder=legal"), ["Contrato marco.pdf"]);
  assert.equal((await tree(users.ana, NORTE)).folders.find((f) => f.key === "legal").total, 2, "Norte unchanged");
  for (const path of ["/folders", "/jobs"]) assert.equal((await users.sol.get(`/spaces/${NORTE}${path}`)).status, 404);
});

await check("actividad de ingestión: lista, conteos, filtro, paginación, error y reintento", async () => {
  const broken = Buffer.from(`%PDF-1.7\n1 0 obj << /Type /Catalog >> endobj\n%% ${suffix}\n%%EOF\n`);
  const bad = await upload(users.eva, NORTE, broken, "Acta dañada.pdf");
  assert.equal((await waitJob(users.eva, NORTE, bad.job)).state, "error");
  let r = await users.rui.get(`/spaces/${NORTE}/jobs`);
  assert.equal(r.status, 200);
  assert.deepEqual(r.data.counts, { pending: 0, processing: 0, done: 3, error: 1, revoked: 0 });
  assert.equal(r.data.jobs.length, 4);
  const [latest] = r.data.jobs;
  assert.deepEqual(
    [latest.id, latest.state, latest.error, latest.canRetry, latest.document.title, latest.version.label, latest.version.filename,
      latest.requestedBy, latest.source, latest.attempts],
    [bad.job, "error", "invalid_pdf", true, "Acta dañada", "v1", "Acta dañada.pdf", users.eva.email, "Biblioteca propia", 1],
  );
  assert(r.data.jobs.every((j, i, all) => i === 0 || j.createdAt <= all[i - 1].createdAt), "newest first");
  assert(r.data.jobs.slice(1).every((j) => j.state === "done" && j.version.active && !j.canRetry));
  // Pages of two with no overlap.
  const p1 = (await users.rui.get(`/spaces/${NORTE}/jobs?limit=2`)).data;
  const p2 = (await users.rui.get(`/spaces/${NORTE}/jobs?limit=2&before=${p1.next}`)).data;
  assert.equal(p1.jobs.length, 2);
  assert.equal(p2.jobs.length, 2);
  assert.equal(p2.next, null);
  assert.deepEqual([...p1.jobs, ...p2.jobs].map((j) => j.id), r.data.jobs.map((j) => j.id));
  assert.deepEqual((await users.rui.get(`/spaces/${NORTE}/jobs?state=error`)).data.jobs.map((j) => j.id), [bad.job]);
  assert.equal((await users.rui.get(`/spaces/${NORTE}/jobs?state=rara`)).data.error, "invalid_state");
  // Retry from the activity view: same route and permission as the library.
  assert.equal((await users.rui.call("POST", `/spaces/${NORTE}/jobs/${bad.job}/retry`)).status, 403);
  assert.equal((await users.eva.call("POST", `/spaces/${NORTE}/jobs/${bad.job}/retry`)).status, 202);
  const job = await waitJob(users.eva, NORTE, bad.job);
  assert.equal(job.state, "error");
  r = (await users.ana.get(`/spaces/${NORTE}/jobs?state=error`)).data.jobs[0];
  assert.equal(r.requestedBy, users.eva.email);
  // Each company sees only its own jobs, also at the database (RLS on ingestion_job).
  const sur = (await users.sol.get(`/spaces/${SUR}/jobs`)).data;
  assert.deepEqual([sur.jobs.length, sur.counts.done, sur.jobs[0].document.id], [1, 1, state.sur]);
  const visible = (space) => sql(`BEGIN; SET LOCAL ROLE folio_app; SELECT set_config('folio.space','${space}',true); ` +
    `SELECT (SELECT count(*) FROM ingestion_job WHERE space::text<>'${space}') || ':' || (SELECT count(*) FROM ingestion_job); ROLLBACK;`)
    .split("\n").find((l) => l.includes(":"));
  assert.equal(visible(SUR), "0:1");
  assert.equal(visible(NORTE), "0:4");
});

mkdirSync("out", { recursive: true });
writeFileSync("out/u1.json", JSON.stringify({ ...report, spaces: { norte: NORTE, sur: SUR }, passed: true }, null, 2));
console.log(`U1: ${report.checks.length} comprobaciones correctas`);
