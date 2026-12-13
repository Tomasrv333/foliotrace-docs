// H2.1 exit validation: own library uploads with permissions, private storage, versions,
// retries, idempotent import and revocation during an import. Needs the same services as h1.mjs
// plus the worker service with its job loop (docker compose up). The check on revocation stops
// and starts the worker so the imports are still pending when access is withdrawn.
//   node apps/api/e2e/h2.mjs
// Writes out/h2.json.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { API, ORIGIN, PSQL, run, sha, Client, cli, invite, accept, checker } from "./lib.mjs";

const OBJECTS = process.env.FOLIO_OBJECTS_DIR ?? "var/objects";
const STOP_WORKER = process.env.FOLIO_WORKER_STOP ?? "docker compose stop worker";
const START_WORKER = process.env.FOLIO_WORKER_START ?? "docker compose start worker";
const report = { checks: [] };
const check = checker(report);
const v1 = readFileSync("evals/v1.pdf");
const v2 = readFileSync("evals/v2.pdf");
// Bytes after %%EOF keep the PDF valid and change its hash: a distinct revision of the same text.
const variant = (base, tag) => Buffer.concat([base, Buffer.from(`\n% ${tag}\n`)]);
const sql = (query) => run(`${PSQL} -c "${query}"`).trim();

const suffix = randomUUID().slice(0, 8);
const mail = (name, domain) => `${name}.${suffix}@${domain}.example`;
const users = Object.fromEntries(
  [["ana", "norte"], ["eva", "norte"], ["rui", "norte"], ["teo", "norte"], ["uma", "norte"], ["sol", "sur"], ["out", "otra"]]
    .map(([n, d]) => [n, new Client(mail(n, d))]),
);
const norteBoot = cli(`--space-name "Biblioteca Norte ${suffix}" --email ${users.ana.email} --role owner`);
const surBoot = cli(`--space-name "Biblioteca Sur ${suffix}" --email ${users.sol.email} --role owner`);
const NORTE = norteBoot.space, SUR = surBoot.space;
for (const u of Object.values(users)) await u.login();
assert.equal((await accept(users.ana, norteBoot.token)).status, 200);
assert.equal((await accept(users.sol, surBoot.token)).status, 200);
for (const [name, role] of [["eva", "editor"], ["rui", "reader"], ["teo", "editor"], ["uma", "editor"]]) {
  const inv = await invite(users.ana, NORTE, users[name].email, role);
  assert.equal((await accept(users[name], inv.token)).status, 200);
}
const accountOf = async (name) => (await users[name].get("/me")).data.account.id;

const sessionFor = async (client, space, bytes, extra = {}) => {
  const r = await client.call("POST", `/spaces/${space}/uploads`,
    { filename: "Política de viajes.pdf", size: bytes.length, contentType: "application/pdf", ...extra });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  return r.data;
};
const upload = async (client, space, bytes, extra = {}) => {
  const session = await sessionFor(client, space, bytes, extra);
  const put = await client.put(new URL(session.url, API).pathname.replace("/api/app", ""), bytes);
  assert.equal(put.status, 200, JSON.stringify(put.data));
  assert.equal(put.data.sha256, sha(bytes));
  const done = await client.call("POST", `/spaces/${space}/uploads/${session.upload}/complete`);
  assert.equal(done.status, 202, JSON.stringify(done.data));
  return { session, ...done.data };
};
const waitJob = async (client, space, job, timeout = 60000) => {
  const until = Date.now() + timeout;
  for (;;) {
    const r = await client.get(`/spaces/${space}/jobs/${job}`);
    assert.equal(r.status, 200, JSON.stringify(r.data));
    if (["done", "error", "revoked"].includes(r.data.state)) return r.data;
    assert(Date.now() < until, `job ${job} still ${r.data.state}`);
    await new Promise((res) => setTimeout(res, 250));
  }
};
const versions = async (space, doc) => (await users.ana.get(`/spaces/${space}/documents/${doc}/versions`)).data;
const search = async (client, space, q) =>
  (await client.get(`/spaces/${space}/search?q=${encodeURIComponent(q)}`)).data;
const QUESTION = "¿Qué plazo tengo para registrar gastos?";
const state = {};

await check("carga de PDF: sesión, cuarentena privada, versión pendiente, trabajo y publicación", async () => {
  const session = await sessionFor(users.eva, NORTE, v1);
  assert.equal(session.method, "PUT");
  assert.equal(session.maxBytes, 25 * 1024 * 1024);
  const put = await users.eva.put(`/spaces/${NORTE}/uploads/${session.upload}/content`, v1);
  assert.equal(put.status, 200);
  const quarantined = join(OBJECTS, ".incoming", NORTE, session.upload);
  assert(existsSync(quarantined), "bytes wait in quarantine");
  assert.equal((await users.ana.get(`/spaces/${NORTE}/documents`)).data.length, 0, "nothing listed before completing");
  const done = await users.eva.call("POST", `/spaces/${NORTE}/uploads/${session.upload}/complete`);
  assert.equal(done.status, 202);
  assert.equal(done.data.reused, false);
  assert.equal(done.data.label, "v1");
  assert(!existsSync(quarantined), "left quarantine");
  const key = join(OBJECTS, NORTE, done.data.document, `${done.data.version}.pdf`);
  assert(existsSync(key), "object stored under a key derived from ids");
  const job = await waitJob(users.eva, NORTE, done.data.job);
  assert.deepEqual([job.state, job.versionState, job.attempts], ["done", "ready", 1]);
  const docs = (await users.rui.get(`/spaces/${NORTE}/documents`)).data;
  assert.equal(docs.length, 1);
  assert.equal(docs[0].title, "Política de viajes");
  assert.equal(docs[0].activeVersion, done.data.version);
  assert.equal(docs[0].latest.state, "ready");
  const file = await users.rui.get(`/spaces/${NORTE}/documents/${done.data.document}/versions/${done.data.version}/file`);
  assert.equal(file.status, 200);
  assert.equal(sha(file.data), sha(v1));
  const found = await search(users.rui, NORTE, QUESTION);
  assert(found.results[0].text.includes("10 días"), "uploaded PDF is searchable");
  assert(found.results.every((r) => r.citation.version === done.data.version));
  Object.assign(state, { doc: done.data.document, v1: done.data.version, v1Job: done.data.job, v1Upload: done.data.upload });
  const audit = (await users.ana.get(`/spaces/${NORTE}/audit`)).data.map((e) => e.action);
  for (const a of ["document.uploaded", "ingestion.completed"]) assert(audit.includes(a), a);
});

await check("misma solicitud repetida o concurrente: una sola operación", async () => {
  const again = await users.eva.call("POST", `/spaces/${NORTE}/uploads/${state.v1Upload}/complete`);
  assert.equal(again.status, 202);
  assert.deepEqual([again.data.version, again.data.job], [state.v1, state.v1Job]);
  const session = await sessionFor(users.eva, NORTE, v2, { document: state.doc });
  assert.equal((await users.eva.put(`/spaces/${NORTE}/uploads/${session.upload}/content`, v2)).status, 200);
  const results = await Promise.all([1, 2, 3].map(() =>
    users.eva.call("POST", `/spaces/${NORTE}/uploads/${session.upload}/complete`)));
  assert(results.every((r) => r.status === 202));
  assert.equal(new Set(results.map((r) => r.data.version)).size, 1);
  assert.equal(new Set(results.map((r) => r.data.job)).size, 1);
  assert.equal(results[0].data.label, "v2");
  assert.equal((await versions(NORTE, state.doc)).length, 2);
  await waitJob(users.eva, NORTE, results[0].data.job);
  state.v2 = results[0].data.version;
  state.v2Job = results[0].data.job;
  const found = await search(users.rui, NORTE, QUESTION);
  assert(found.results[0].text.includes("15 días"), "v2 becomes active");
  // A citation of v1 keeps opening v1.
  const fragment = sql(`SELECT id FROM fragment WHERE space='${NORTE}' AND version='${state.v1}' AND body LIKE '%10 días%' LIMIT 1`);
  const cited = await users.rui.get(`/spaces/${NORTE}/citations/${fragment}?document=${state.doc}&version=${state.v1}`);
  assert.equal(cited.status, 200);
  assert(cited.data.text.includes("10 días"));
});

await check("volver a subir los mismos bytes no duplica la versión", async () => {
  const same = await upload(users.eva, NORTE, v2, { document: state.doc });
  assert.equal(same.reused, true);
  assert.deepEqual([same.version, same.job], [state.v2, state.v2Job]);
  const older = await upload(users.eva, NORTE, v1, { document: state.doc });
  assert.equal(older.reused, true);
  assert.equal(older.version, state.v1);
  assert(!existsSync(join(OBJECTS, ".incoming", NORTE, same.upload)), "duplicate bytes are not kept");
  // Two different upload sessions with the same new bytes, completed at the same time.
  const bytes = variant(v2, "revisión 3");
  const sessions = await Promise.all([1, 2].map(() => sessionFor(users.eva, NORTE, bytes, { document: state.doc })));
  for (const s of sessions) assert.equal((await users.eva.put(`/spaces/${NORTE}/uploads/${s.upload}/content`, bytes)).status, 200);
  const both = await Promise.all(sessions.map((s) => users.eva.call("POST", `/spaces/${NORTE}/uploads/${s.upload}/complete`)));
  assert.equal(new Set(both.map((r) => r.data.version)).size, 1, "one version for equal bytes");
  assert.deepEqual(both.map((r) => r.data.reused).sort(), [false, true]);
  const list = await versions(NORTE, state.doc);
  assert.equal(list.length, 3);
  assert.equal(new Set(list.map((v) => v.sha256)).size, 3);
  await waitJob(users.eva, NORTE, both.find((r) => !r.data.reused).data.job);
  state.v3 = both[0].data.version;
  assert.equal((await versions(NORTE, state.doc)).find((v) => v.active).id, state.v3);
  // Duplicating into another document is explicit: it creates a document and says so.
  const copy = await upload(users.eva, NORTE, v1);
  assert.notEqual(copy.document, state.doc);
  assert.deepEqual(copy.sameContentAs, [state.doc]);
  await waitJob(users.eva, NORTE, copy.job);
  state.copy = copy.document;
});

await check("validación: formato por firma, tamaño, sesión ajena, vencida y permisos", async () => {
  const p = `/spaces/${NORTE}/uploads`;
  const post = (client, body) => client.call("POST", p, body);
  assert.equal((await post(users.eva, { filename: "nota.exe", size: 10 })).data.error, "unsupported_format");
  assert.equal((await post(users.eva, { filename: "nota.pdf", size: 10, contentType: "text/html" })).data.error, "unsupported_format");
  assert.equal((await post(users.eva, { filename: "../nota.pdf", size: 10 })).data.error, "invalid_filename");
  const big = await post(users.eva, { filename: "grande.pdf", size: 25 * 1024 * 1024 + 1 });
  assert.deepEqual([big.status, big.data.error], [422, "too_large"]);
  const fake = Buffer.from("<html>no soy un PDF</html>");
  let s = await sessionFor(users.eva, NORTE, fake);
  let r = await users.eva.put(`${p}/${s.upload}/content`, fake);
  assert.deepEqual([r.status, r.data.error], [422, "invalid_format"]);
  assert.equal((await users.eva.call("POST", `${p}/${s.upload}/complete`)).data.error, "upload_empty");
  s = await sessionFor(users.eva, NORTE, v1);
  assert.equal((await users.eva.put(`${p}/${s.upload}/content`, variant(v1, "más bytes"))).status, 413);
  assert.equal((await users.eva.put(`${p}/${s.upload}/content`, v1.subarray(0, 100))).data.error, "size_mismatch");
  // Another member, even the owner, cannot write or complete someone else's session.
  assert.equal((await users.ana.put(`${p}/${s.upload}/content`, v1)).status, 404);
  assert.equal((await users.ana.call("POST", `${p}/${s.upload}/complete`)).status, 404);
  // Browser writes must come from the web origin.
  const noOrigin = await users.eva.raw(`${API}/api/app${p}/${s.upload}/content`, { method: "PUT", body: v1 });
  assert.equal(noOrigin.status, 403);
  assert.equal((await users.eva.put(`${p}/${s.upload}/content`, v1)).status, 200);
  sql(`UPDATE upload_session SET expires_at=now()-interval '1 second' WHERE id='${s.upload}'`);
  assert.equal((await users.eva.call("POST", `${p}/${s.upload}/complete`)).status, 410);
  assert.equal((await users.eva.put(`${p}/${s.upload}/content`, v1)).status, 410);
  assert.equal((await post(users.rui, { filename: "x.pdf", size: 10 })).status, 403, "reader cannot upload");
  assert.equal((await post(users.out, { filename: "x.pdf", size: 10 })).status, 404, "outsider");
  assert.equal((await post(users.eva, { filename: "x.pdf", size: 10, document: randomUUID() })).status, 404);
  const limit = (await users.ana.get(`/spaces/${NORTE}/parameters`)).data.active;
  assert.equal(limit.settings["limits.uploadMb"], 25);
});

await check("reintentos: un PDF ilegible termina en error, visible y reencolable", async () => {
  const broken = Buffer.from("%PDF-1.7\n1 0 obj << /Type /Catalog >> endobj\n%%EOF\n");
  const r = await upload(users.eva, NORTE, broken, { filename: "Acta dañada.pdf" });
  let job = await waitJob(users.eva, NORTE, r.job);
  assert.deepEqual([job.state, job.error, job.attempts, job.versionState], ["error", "invalid_pdf", 1, "error"]);
  const row = (await users.rui.get(`/spaces/${NORTE}/documents`)).data.find((d) => d.id === r.document);
  assert.deepEqual([row.activeVersion, row.latest.state, row.latest.error], [null, "error", "invalid_pdf"]);
  assert.equal((await users.rui.get(`/spaces/${NORTE}/documents/${r.document}/versions/${r.version}/file`)).status, 404);
  assert.equal((await users.rui.call("POST", `/spaces/${NORTE}/jobs/${r.job}/retry`)).status, 403);
  assert.equal((await users.eva.call("POST", `/spaces/${NORTE}/jobs/${state.v1Job}/retry`)).data.error, "not_retryable");
  const retried = await users.eva.call("POST", `/spaces/${NORTE}/jobs/${r.job}/retry`);
  assert.equal(retried.status, 202);
  assert.equal(retried.data.attempts, 0);
  job = await waitJob(users.eva, NORTE, r.job);
  assert.deepEqual([job.state, job.attempts], ["error", 1]);
  const audit = (await users.ana.get(`/spaces/${NORTE}/audit`)).data.map((e) => e.action);
  for (const a of ["ingestion.failed", "ingestion.retried"]) assert(audit.includes(a), a);
});

await check("revocación durante la importación: baja y cambio de rol antes de publicar", async () => {
  run(STOP_WORKER);
  let teo, uma;
  try {
    teo = await upload(users.teo, NORTE, variant(v1, "teo"), { filename: "Borrador de Teo.pdf" });
    uma = await upload(users.uma, NORTE, variant(v2, "uma"), { document: state.doc });
    assert.equal((await users.ana.get(`/spaces/${NORTE}/jobs/${teo.job}`)).data.state, "pending");
    const pendingSession = await sessionFor(users.teo, NORTE, v1);
    assert.equal((await users.ana.call("DELETE", `/spaces/${NORTE}/members/${await accountOf("teo")}`)).status, 204);
    assert.equal((await users.ana.call("PUT", `/spaces/${NORTE}/members/${await accountOf("uma")}`, { role: "reader" })).status, 200);
    assert.equal((await users.teo.get(`/spaces/${NORTE}/jobs/${teo.job}`)).status, 404, "removed member loses the status too");
    assert.equal((await users.teo.put(`/spaces/${NORTE}/uploads/${pendingSession.upload}/content`, v1)).status, 404);
    assert.equal((await users.uma.call("POST", `/spaces/${NORTE}/uploads`, { filename: "x.pdf", size: 10 })).status, 403);
  } finally {
    run(START_WORKER);
  }
  for (const r of [teo, uma]) {
    const job = await waitJob(users.ana, NORTE, r.job);
    assert.deepEqual([job.state, job.versionState, job.error], ["revoked", "rejected", "permission_revoked"]);
    assert.equal(sql(`SELECT count(*) FROM fragment WHERE space='${NORTE}' AND version='${r.version}'`), "0");
    assert(!existsSync(join(OBJECTS, NORTE, r.document, `${r.version}.pdf`)), "object deleted");
    assert.equal((await users.ana.get(`/spaces/${NORTE}/documents/${r.document}/versions/${r.version}/file`)).status, 404);
  }
  const docs = (await users.ana.get(`/spaces/${NORTE}/documents`)).data;
  assert(!docs.some((d) => d.id === teo.document), "a document whose only version was rejected is hidden");
  assert.equal(docs.find((d) => d.id === state.doc).activeVersion, state.v3, "active version unchanged");
  const found = await search(users.ana, NORTE, QUESTION);
  assert(found.results.every((x) => ![teo.version, uma.version].includes(x.citation.version)));
  const revoked = (await users.ana.get(`/spaces/${NORTE}/audit`)).data.filter((e) => e.action === "ingestion.revoked");
  assert.deepEqual(revoked.map((e) => e.detail.requestedBy).sort(), [await accountOf("teo"), await accountOf("uma")].sort());
  // The same bytes uploaded by an authorized editor are not blocked by the rejected version.
  const again = await upload(users.eva, NORTE, variant(v2, "uma"), { document: state.doc });
  assert.equal(again.reused, false);
  assert.equal((await waitJob(users.eva, NORTE, again.job)).state, "done");
  state.jobs = [teo.job, uma.job, again.job];
});

await check("otra empresa no ve cargas, trabajos ni versiones (API y RLS)", async () => {
  for (const path of [`/spaces/${NORTE}/documents`, `/spaces/${NORTE}/jobs/${state.v1Job}`, `/spaces/${NORTE}/documents/${state.doc}/versions`])
    assert.equal((await users.sol.get(path)).status, 404, path);
  for (const path of [`/jobs/${state.v1Job}`, `/documents/${state.doc}/versions`, `/documents/${state.doc}/versions/${state.v1}/file`])
    assert.equal((await users.sol.get(`/spaces/${SUR}${path}`)).status, 404, "Sur " + path);
  assert.equal((await users.sol.call("POST", `/spaces/${SUR}/uploads/${state.v1Upload}/complete`)).status, 404);
  const rls = (space) => sql(`BEGIN; SET LOCAL ROLE folio_app; SELECT set_config('folio.space','${space}',true); ` +
    `SELECT (SELECT count(*) FROM upload_session WHERE space::text<>'${space}') + (SELECT count(*) FROM ingestion_job WHERE space::text<>'${space}') ` +
    `|| ':' || (SELECT count(*) FROM ingestion_job); ROLLBACK;`).split("\n").find((l) => l.includes(":"));
  assert.match(rls(NORTE), /^0:[1-9]\d*$/);
  assert.equal(rls(SUR), "0:0");
  assert.equal(rls(""), "0:0");
});

mkdirSync("out", { recursive: true });
writeFileSync("out/h2.json", JSON.stringify({ ...report, spaces: { norte: NORTE, sur: SUR }, document: state.doc, passed: true }, null, 2));
console.log(`H2.1: ${report.checks.length} comprobaciones correctas (${ORIGIN})`);
