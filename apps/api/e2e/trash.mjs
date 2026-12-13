// Papelera: retirar un documento lo oculta de la biblioteca, la búsqueda, las citas, los archivos
// y la API externa sin borrarlo; quien tiene permiso lo restaura; el propietario lo purga antes
// de tiempo y la retención lo purga al vencer retention.trashDays, con sus objetos. Los permisos
// siguen la matriz y nada cruza espacios. Se ejecuta como h2.mjs (worker de Compose activo).
//   node apps/api/e2e/trash.mjs
// Escribe out/trash.json.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { API, PSQL, CLI, run, Client, cli, invite, accept, checker, waitJob, stage } from "./lib.mjs";

const OBJECTS = process.env.FOLIO_OBJECTS_DIR ?? "var/objects";
const report = { checks: [] };
const check = checker(report);
const sql = (q) => run(`${PSQL} -c "${q.replace(/"/g, '\\"')}"`).trim();
// Bytes after %%EOF keep the PDF valid and change its hash.
const variant = (tag) => Buffer.concat([readFileSync("evals/v1.pdf"), Buffer.from(`\n% ${tag}\n`)]);
const QUESTION = "¿Qué plazo tengo para registrar gastos?";

const suffix = randomUUID().slice(0, 8);
const mail = (name, domain) => `${name}.${suffix}@${domain}.example`;
const users = Object.fromEntries(
  [["ana", "norte"], ["eva", "norte"], ["rui", "norte"], ["ada", "norte"], ["sol", "sur"]].map(([n, d]) => [n, new Client(mail(n, d))]),
);
const norteBoot = cli(`--space-name "Papelera Norte ${suffix}" --email ${users.ana.email} --role owner`);
const surBoot = cli(`--space-name "Papelera Sur ${suffix}" --email ${users.sol.email} --role owner`);
const NORTE = norteBoot.space, SUR = surBoot.space;
for (const u of Object.values(users)) await u.login();
assert.equal((await accept(users.ana, norteBoot.token)).status, 200);
assert.equal((await accept(users.sol, surBoot.token)).status, 200);
for (const [name, role] of [["eva", "editor"], ["rui", "reader"], ["ada", "admin"]]) {
  const inv = await invite(users.ana, NORTE, users[name].email, role);
  assert.equal((await accept(users[name], inv.token)).status, 200);
}

const upload = async (client, space, bytes, filename) => {
  const session = await stage(client, space, bytes, filename);
  const done = await client.call("POST", `/spaces/${space}/uploads/${session.upload}/complete`);
  assert.equal(done.status, 202, JSON.stringify(done.data));
  const job = await waitJob(client, space, done.data.job);
  assert.equal(job.state, "done", JSON.stringify(job));
  return done.data;
};
const listed = async (client, space) => (await client.get(`/spaces/${space}/documents`)).data.map((d) => d.id);
const found = async (client, space) =>
  (await client.get(`/spaces/${space}/search?q=${encodeURIComponent(QUESTION)}`)).data.results.map((r) => r.citation.document);
const trash = (client, space) => client.get(`/spaces/${space}/trash`);
const audit = async () => (await users.ana.get(`/spaces/${NORTE}/audit?limit=500`)).data;
const state = {};

await check("un documento cargado aparece en la biblioteca, la búsqueda y la API externa", async () => {
  Object.assign(state, await upload(users.eva, NORTE, variant(`a-${suffix}`), "Política de gastos.pdf"));
  assert(existsSync(join(OBJECTS, NORTE, state.document)), "objects stored");
  assert((await listed(users.rui, NORTE)).includes(state.document));
  assert((await found(users.rui, NORTE)).includes(state.document));
  const client = await users.ana.call("POST", `/spaces/${NORTE}/service-clients`, { name: "Intranet", scopes: ["documents.read", "search.query"] });
  assert.equal(client.status, 201, JSON.stringify(client.data));
  const token = await fetch(API + "/api/v1/oauth/token", {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "client_credentials", client_id: client.data.clientId, client_secret: client.data.clientSecret }),
  }).then((r) => r.json());
  assert(token.access_token, JSON.stringify(token));
  state.bearer = token.access_token;
  state.v1docs = async () => (await fetch(API + "/api/v1/documents", { headers: { authorization: `Bearer ${state.bearer}` } }).then((r) => r.json())).items.map((d) => d.id);
  state.v1doc = () => fetch(API + `/api/v1/documents/${state.document}`, { headers: { authorization: `Bearer ${state.bearer}` } }).then((r) => r.status);
  assert((await state.v1docs()).includes(state.document));
});

await check("permisos: lector y administración no retiran; otro espacio no ve el documento", async () => {
  const path = `/spaces/${NORTE}/documents/${state.document}`;
  assert.equal((await users.rui.call("DELETE", path)).status, 403);
  assert.equal((await users.ada.call("DELETE", path)).status, 403);
  assert.equal((await users.sol.call("DELETE", path)).status, 404, "not a member of Norte");
  assert.equal((await users.sol.call("DELETE", `/spaces/${SUR}/documents/${state.document}`)).status, 404, "id unknown in Sur");
  assert.equal((await trash(users.rui, NORTE)).status, 403);
});

await check("retirar oculta el documento de la biblioteca, la búsqueda, las citas, los archivos y /api/v1", async () => {
  const fragment = sql(`SELECT id FROM fragment WHERE space='${NORTE}' AND doc='${state.document}' LIMIT 1`);
  const citation = `/spaces/${NORTE}/citations/${fragment}?document=${state.document}&version=${state.version}`;
  const file = `/spaces/${NORTE}/documents/${state.document}/versions/${state.version}/file`;
  assert.equal((await users.rui.get(citation)).status, 200);
  assert.equal((await users.rui.get(file)).status, 200);

  const moved = await users.eva.call("DELETE", `/spaces/${NORTE}/documents/${state.document}`);
  assert.equal(moved.status, 200, JSON.stringify(moved.data));
  assert.equal(moved.data.trashDays, 30);
  assert.equal(new Date(moved.data.purgeAt) - new Date(moved.data.deletedAt), 30 * 86400e3);
  assert.equal((await users.eva.call("DELETE", `/spaces/${NORTE}/documents/${state.document}`)).data.error, "already_in_trash");

  assert(!(await listed(users.rui, NORTE)).includes(state.document), "library");
  assert(!(await found(users.rui, NORTE)).includes(state.document), "search");
  assert.equal((await users.rui.get(citation)).status, 404, "citation");
  assert.equal((await users.rui.get(file)).status, 404, "file");
  assert.equal((await users.rui.get(`/spaces/${NORTE}/documents/${state.document}/versions`)).status, 404, "versions");
  assert(!(await state.v1docs()).includes(state.document), "/api/v1/documents");
  assert.equal(await state.v1doc(), 404, "/api/v1/documents/{id}");
  // Carpetas y Actividad (U1) tampoco lo cuentan ni lo listan.
  assert.equal((await users.rui.get(`/spaces/${NORTE}/folders`)).data.all, 0, "folder counts");
  const activity = (await users.rui.get(`/spaces/${NORTE}/jobs`)).data;
  assert(!activity.jobs.some((j) => j.document.id === state.document), "activity");
  assert.equal(activity.counts.done, 0, "activity counts");
  // Nothing was deleted: rows and objects are still there.
  assert.equal(sql(`SELECT count(*) FROM fragment WHERE doc='${state.document}'`) !== "0", true);
  assert(existsSync(join(OBJECTS, NORTE, state.document)), "objects kept while in the trash");
});

await check("un documento en la papelera no recibe revisiones ni reintentos", async () => {
  const bytes = variant(`b-${suffix}`);
  const blocked = await users.eva.call("POST", `/spaces/${NORTE}/uploads`, { filename: "Política de gastos.pdf", size: bytes.length, document: state.document });
  assert.deepEqual([blocked.status, blocked.data.error], [409, "document_in_trash"]);
  assert.equal((await users.eva.call("POST", `/spaces/${NORTE}/jobs/${state.job}/retry`)).status, 409);
});

await check("la papelera lista al documento para editor y administración, con plazo; otro espacio no la ve", async () => {
  for (const who of ["eva", "ada", "ana"]) {
    const r = await trash(users[who], NORTE);
    assert.equal(r.status, 200, who);
    const item = r.data.items.find((i) => i.id === state.document);
    assert(item, who);
    assert.equal(item.deletedBy, users.eva.email);
    assert.equal(item.daysLeft, 29);
    assert.equal(item.title, "Política de gastos");
  }
  assert.equal((await trash(users.sol, SUR)).data.items.length, 0, "Sur has its own trash");
  assert.equal((await trash(users.sol, NORTE)).status, 404);
  const entry = (await audit()).find((e) => e.action === "document.trashed" && e.target === `document:${state.document}`);
  assert(entry && entry.actorEmail === users.eva.email && entry.detail.trashDays === 30);
});

await check("restaurar devuelve el documento con su búsqueda; solo quien puede retirar restaura", async () => {
  const path = `/spaces/${NORTE}/trash/${state.document}/restore`;
  assert.equal((await users.ada.call("POST", path)).status, 403);
  assert.equal((await users.rui.call("POST", path)).status, 403);
  assert.equal((await users.sol.call("POST", `/spaces/${SUR}/trash/${state.document}/restore`)).status, 404);
  assert.equal((await users.eva.call("POST", path)).status, 200);
  assert.equal((await users.eva.call("POST", path)).data.error, "not_in_trash");
  assert((await listed(users.rui, NORTE)).includes(state.document));
  assert((await found(users.rui, NORTE)).includes(state.document));
  assert((await state.v1docs()).includes(state.document));
  assert((await audit()).some((e) => e.action === "document.restored" && e.target === `document:${state.document}`));
});

await check("vaciar a mano: solo el propietario, solo desde la papelera, borra filas y objetos", async () => {
  const path = `/spaces/${NORTE}/trash/${state.document}`;
  assert.equal((await users.ana.call("DELETE", path)).data.error, "not_in_trash");
  assert.equal((await users.eva.call("DELETE", `/spaces/${NORTE}/documents/${state.document}`)).status, 200);
  assert.equal((await users.eva.call("DELETE", path)).status, 403);
  assert.equal((await users.ada.call("DELETE", path)).status, 403);
  assert.equal((await users.ana.call("DELETE", path)).status, 204);
  for (const table of ["document WHERE id", "document_version WHERE doc", "fragment WHERE doc", "ingestion_job WHERE doc", "upload_session WHERE doc"])
    assert.equal(sql(`SELECT count(*) FROM ${table}='${state.document}'`), "0", table);
  assert(!existsSync(join(OBJECTS, NORTE, state.document)), "objects deleted");
  assert(!(await trash(users.ana, NORTE)).data.items.some((i) => i.id === state.document));
  const entry = (await audit()).find((e) => e.action === "document.purged" && e.target === `document:${state.document}`);
  assert(entry && entry.detail.by === "person" && entry.detail.versions >= 1);
});

await check("la retención purga lo vencido según retention.trashDays y deja lo reciente", async () => {
  const old = await upload(users.eva, NORTE, variant(`c-${suffix}`), "Vencido.pdf");
  const recent = await upload(users.eva, NORTE, variant(`d-${suffix}`), "Reciente.pdf");
  const inSur = await upload(users.sol, SUR, variant(`e-${suffix}`), "Vencido en Sur.pdf");
  for (const [client, space, doc] of [[users.eva, NORTE, old], [users.eva, NORTE, recent], [users.sol, SUR, inSur]])
    assert.equal((await client.call("DELETE", `/spaces/${space}/documents/${doc.document}`)).status, 200);
  // Sur keeps its trash for 365 days; both old ones were retired 40 days ago.
  const params = await users.sol.get(`/spaces/${SUR}/parameters`);
  const draft = await users.sol.call("PUT", `/spaces/${SUR}/parameters/draft`, { basedOn: params.data.active.number, settings: { "retention.trashDays": 365 } });
  assert.equal(draft.status, 200, JSON.stringify(draft.data));
  assert.equal((await users.sol.call("POST", `/spaces/${SUR}/parameters/publish`, { draft: draft.data.number })).status, 200);
  sql(`UPDATE document SET deleted_at = now() - interval '40 days' WHERE id IN ('${old.document}','${inSur.document}')`);
  const out = JSON.parse(run(`${CLI} retention`).trim().split("\n").at(-1));
  const norte = out.find((s) => s.space === NORTE), sur = out.find((s) => s.space === SUR);
  assert.deepEqual([norte.trashDays, norte.documentsPurged], [30, 1]);
  assert.deepEqual([sur.trashDays, sur.documentsPurged], [365, 0]);
  assert.equal(sql(`SELECT count(*) FROM document WHERE id='${old.document}'`), "0");
  assert(!existsSync(join(OBJECTS, NORTE, old.document)), "objects of the purged document");
  assert.equal(sql(`SELECT count(*) FROM document WHERE id IN ('${recent.document}','${inSur.document}')`), "2");
  assert(existsSync(join(OBJECTS, NORTE, recent.document)));
  const events = await audit();
  assert(events.some((e) => e.action === "document.purged" && e.target === `document:${old.document}` && e.detail.by === "retention" && e.actor === null));
  assert.equal(events.find((e) => e.action === "retention.documents_purged").detail.count, 1);
});

mkdirSync("out", { recursive: true });
writeFileSync("out/trash.json", JSON.stringify(report, null, 2));
console.log(`Papelera: ${report.checks.length} comprobaciones correctas`);
