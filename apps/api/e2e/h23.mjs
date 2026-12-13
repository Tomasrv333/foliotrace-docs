// H2.3 exit validation (and H2 as a whole): external sources through the API. Needs the services of
// h2.mjs plus the simulated Google Drive (node infra/drive-dev.mjs) and the API configured with
// Folio__Drive__* pointing to it, Folio__Sources__Key and Folio__Sources__LocalRoots with the roots
// "compartida" (FOLIO_LOCAL_ROOT, default var/carpeta) and "archivo" (FOLIO_ARCHIVE_ROOT, default var/archivo).
//   node apps/api/e2e/h23.mjs
// A PDF uploaded to the own library, a DOCX picked in Drive and an XLSX from the local folder end up
// in one library with verifiable provenance. Checks connection administration by role, Drive consent
// separate from sign-in, drive.file, idempotent imports and re-imports by version, local path
// safety, one source failing or disconnected while the others keep working, revocation during an
// import (including sources.import alone) and isolation between companies. Writes out/h23.json.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { API, ORIGIN, PSQL, run, Client, cli, accept, invite, checker, zipEntry, rezip } from "./lib.mjs";

const DRIVE = process.env.FOLIO_DRIVE ?? "http://127.0.0.1:5091";
const DRIVE_KEY = process.env.FOLIO_DRIVE_KEY ?? "folio-drive-dev-key";
const ROOT = resolve(process.env.FOLIO_LOCAL_ROOT ?? "var/carpeta");
const ARCHIVE = resolve(process.env.FOLIO_ARCHIVE_ROOT ?? "var/archivo");
const STOP_WORKER = process.env.FOLIO_WORKER_STOP ?? "docker compose stop worker";
const START_WORKER = process.env.FOLIO_WORKER_START ?? "docker compose start worker";
const sql = (query) => run(`${PSQL} -c "${query}"`).trim();
const XLSX = "evals/h2.2/costos.xlsx";

const report = { checks: [] };
const check = checker(report);
const suffix = randomUUID().slice(0, 8);
const users = Object.fromEntries(
  [["ana", "norte"], ["eli", "norte"], ["edu", "norte"], ["lia", "norte"], ["sol", "sur"]]
    .map(([n, d]) => [n, new Client(`${n}.${suffix}@${d}.example`)]));
const driveNorte = `drive.${suffix}@norte.example`;
const driveSur = `drive.${suffix}@sur.example`;
const norteBoot = cli(`--space-name "Fuentes Norte ${suffix}" --email ${users.ana.email} --role owner`);
const surBoot = cli(`--space-name "Fuentes Sur ${suffix}" --email ${users.sol.email} --role owner`);
const NORTE = norteBoot.space, SUR = surBoot.space;
for (const u of Object.values(users)) await u.login();
assert.equal((await accept(users.ana, norteBoot.token)).status, 200);
assert.equal((await accept(users.sol, surBoot.token)).status, 200);
for (const [name, role] of [["eli", "admin"], ["edu", "editor"], ["lia", "reader"]]) {
  const inv = await invite(users.ana, NORTE, users[name].email, role);
  assert.equal((await accept(users[name], inv.token)).status, 200);
}

// Local folder fixtures: this run's own subfolder inside the authorized roots.
const folder = `h23-${suffix}`;
mkdirSync(join(ROOT, folder, "sub"), { recursive: true });
mkdirSync(join(ARCHIVE, folder), { recursive: true });
copyFileSync(XLSX, join(ROOT, folder, "Costos del trimestre.xlsx"));
copyFileSync(XLSX, join(ARCHIVE, folder, "Costos del trimestre.xlsx"));
copyFileSync("evals/v1.pdf", join(ROOT, folder, "sub", "Política de gastos.pdf"));
writeFileSync(join(ROOT, folder, "notas.txt"), "texto plano");
writeFileSync(join(ROOT, folder, "falso.pdf"), "esto no es un PDF");
writeFileSync(join(ROOT, folder, ".oculto.pdf"), "%PDF-1.4 oculto");
const outside = resolve(`out/h23-fuera-${suffix}`);
mkdirSync(outside, { recursive: true });
copyFileSync("evals/v2.pdf", join(outside, "secreto.pdf"));
symlinkSync(join(outside, "secreto.pdf"), join(ROOT, folder, "enlace.pdf"));
symlinkSync(outside, join(ROOT, folder, "afuera"));

const dev = async (path, body) => {
  const res = await fetch(DRIVE + path, body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return res.json();
};
const waitJob = async (client, space, job, timeout = 180000) => {
  const until = Date.now() + timeout;
  for (;;) {
    const r = await client.get(`/spaces/${space}/jobs/${job}`);
    if (["done", "error", "revoked"].includes(r.data.state)) return r.data;
    assert(Date.now() < until, `job ${job} still ${r.data.state}`);
    await new Promise((res) => setTimeout(res, 300));
  }
};
const importItem = (client, space, connection, item, request = randomUUID()) =>
  client.call("POST", `/spaces/${space}/sources/${connection}/imports`, { request, item }).then((r) => ({ ...r, request }));

/** Follows the Drive consent like a browser: authorize URL, simulated Google, API callback. */
async function authorize(client, space, connection, account) {
  const start = await client.call("POST", `/spaces/${space}/sources/${connection}/authorize`, { account });
  assert.equal(start.status, 200, JSON.stringify(start.data));
  const url = new URL(start.data.url);
  const google = await fetch(url, { redirect: "manual" });
  assert.equal(google.status, 302, "simulated consent");
  const callback = new URL(google.headers.get("location"));
  assert.equal(callback.origin + callback.pathname, `${ORIGIN}/api/app/sources/drive/callback`);
  return { url, callback, finish: (who = client) => who.raw(API + callback.pathname + callback.search) };
}

/** What a person does in the picker: list their files and choose some. Returns the picked docs. */
async function pick(client, space, connection, names) {
  const picker = await client.call("POST", `/spaces/${space}/sources/${connection}/picker`);
  assert.equal(picker.status, 200, JSON.stringify(picker.data));
  const auth = { authorization: `Bearer ${picker.data.accessToken}` };
  const files = await (await fetch(`${DRIVE}/picker/files?key=${DRIVE_KEY}`, { headers: auth })).json();
  const ids = names.map((n) => files.find((f) => f.name === n)?.id);
  assert(ids.every(Boolean), `picker lists ${names}`);
  const picked = await (await fetch(`${DRIVE}/picker/select?key=${DRIVE_KEY}`, {
    method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify({ ids }),
  })).json();
  assert.equal(picked.action, "picked");
  return { picker: picker.data, files, docs: picked.docs };
}

const conn = {};
const docs = {};

await check("administración de conexiones según RBAC, sin exponer credenciales", async () => {
  const list = await users.eli.get(`/spaces/${NORTE}/sources`);
  assert.equal(list.status, 200);
  const local = list.data.providers.find((p) => p.key === "local-folder");
  assert.deepEqual(local.roots, ["archivo", "compartida"]);
  assert(list.data.providers.find((p) => p.key === "google-drive").available);
  assert.equal((await users.lia.get(`/spaces/${NORTE}/sources`)).data.providers.find((p) => p.key === "local-folder").roots, null);

  const drive = await users.eli.call("POST", `/spaces/${NORTE}/sources`, { provider: "google-drive", alias: "Drive de Norte" });
  assert.equal(drive.status, 201, JSON.stringify(drive.data));
  assert.equal(drive.data.state, "needs_authorization");
  conn.drive = drive.data.id;
  const folderConn = await users.eli.call("POST", `/spaces/${NORTE}/sources`, { provider: "local-folder", alias: "Carpeta compartida", root: "compartida" });
  assert.equal(folderConn.data.state, "active");
  conn.local = folderConn.data.id;
  const archive = await users.eli.call("POST", `/spaces/${NORTE}/sources`, { provider: "local-folder", alias: "Archivo", root: "archivo" });
  conn.archive = archive.data.id;

  assert.equal((await users.eli.call("POST", `/spaces/${NORTE}/sources`, { provider: "local-folder", alias: "x", root: "/etc" })).data.error, "source_root_unknown");
  assert.equal((await users.eli.call("POST", `/spaces/${NORTE}/sources`, { provider: "ftp", alias: "x" })).data.error, "invalid_provider");
  assert.equal((await users.eli.call("POST", `/spaces/${NORTE}/sources`, { provider: "local-folder", alias: " ", root: "archivo" })).data.error, "invalid_alias");
  assert.equal((await users.edu.call("POST", `/spaces/${NORTE}/sources`, { provider: "local-folder", alias: "x", root: "archivo" })).status, 403);
  assert.equal((await users.lia.call("PATCH", `/spaces/${NORTE}/sources/${conn.local}`, { enabled: false })).status, 403);

  const renamed = await users.eli.call("PATCH", `/spaces/${NORTE}/sources/${conn.archive}`, { alias: "Archivo histórico" });
  assert.equal(renamed.data.alias, "Archivo histórico");
  assert.equal((await users.eli.call("PATCH", `/spaces/${NORTE}/sources/${conn.archive}`, { enabled: false })).data.state, "disabled");
  assert.equal((await users.eli.call("PATCH", `/spaces/${NORTE}/sources/${conn.archive}`, { enabled: true })).data.state, "active");
  const activity = await users.eli.get(`/spaces/${NORTE}/sources/${conn.archive}/activity`);
  assert.deepEqual(activity.data.map((e) => e.action).reverse(), ["source.created", "source.renamed", "source.disabled", "source.enabled"]);
  assert.equal((await users.edu.get(`/spaces/${NORTE}/sources/${conn.archive}/activity`)).status, 403);
  // Editors and readers see and use the allowed sources without credentials.
  const seen = await users.lia.get(`/spaces/${NORTE}/sources`);
  assert.equal(seen.data.connections.length, 3);
  assert(!/sealed|refresh|access_token|secret/i.test(JSON.stringify(seen.data)));
});

await check("Drive se autoriza aparte del inicio de sesión, con PKCE, drive.file y credencial cifrada", async () => {
  const flow = await authorize(users.eli, NORTE, conn.drive, driveNorte);
  const q = flow.url.searchParams;
  assert.deepEqual(q.get("scope").split(" ").sort(), ["email", "https://www.googleapis.com/auth/drive.file", "openid"]);
  assert.equal(q.get("code_challenge_method"), "S256");
  assert.equal(q.get("access_type"), "offline");
  // Someone else cannot finish this consent, and the state is single use.
  const stolen = await flow.finish(users.ana);
  assert.match(stolen.headers.get("location"), /error=authorization_failed/);
  const again = await authorize(users.eli, NORTE, conn.drive, driveNorte);
  const done = await again.finish();
  assert.equal(done.headers.get("location"), `/fuentes?autorizada=${conn.drive}`);
  assert.match((await again.finish()).headers.get("location"), /error=authorization_failed/, "state reused");
  const drive = (await users.lia.get(`/spaces/${NORTE}/sources`)).data.connections.find((c) => c.id === conn.drive);
  assert.deepEqual([drive.state, drive.account], ["active", driveNorte]);
  const sealed = sql(`SELECT encode(sealed,'escape') FROM source_credential WHERE connection='${conn.drive}'`);
  assert(sealed.length > 40 && !sealed.includes("ya29.") && !sealed.includes("1//"), "tokens stored sealed");
  assert.equal((await users.edu.call("POST", `/spaces/${NORTE}/sources/${conn.drive}/authorize`, {})).status, 403);
});

await check("tres orígenes en una biblioteca: PDF propio, DOCX de Drive y XLSX de la carpeta local", async () => {
  // Own library.
  const pdf = readFileSync("evals/v2.pdf");
  const s = await users.edu.call("POST", `/spaces/${NORTE}/uploads`, { filename: "Reglamento.pdf", size: pdf.length });
  await users.edu.put(`/spaces/${NORTE}/uploads/${s.data.upload}/content`, pdf);
  const upload = (await users.edu.call("POST", `/spaces/${NORTE}/uploads/${s.data.upload}/complete`)).data;
  docs.pdf = upload;

  // Drive: drive.file means the API cannot read a file nobody picked.
  const all = await dev(`/dev/files?owner=${encodeURIComponent(driveNorte)}`);
  const contract = all.find((f) => f.name === "Contrato de servicios");
  const sheet = all.find((f) => f.name === "Costos del trimestre");
  const unpicked = await importItem(users.edu, NORTE, conn.drive, sheet.id);
  assert.deepEqual([unpicked.status, unpicked.data.error], [422, "source_item_missing"]);
  const picked = await pick(users.edu, NORTE, conn.drive, ["Contrato de servicios", "Presentación comercial"]);
  assert.equal(picked.picker.mode, "simulated");
  assert.equal(picked.picker.account, driveNorte);
  const slides = await importItem(users.edu, NORTE, conn.drive, picked.docs.find((d) => d.name === "Presentación comercial").id);
  assert.deepEqual([slides.status, slides.data.error], [422, "unsupported_format"]);
  const docx = await importItem(users.edu, NORTE, conn.drive, contract.id);
  assert.equal(docx.status, 202, JSON.stringify(docx.data));
  assert.equal(docx.data.outcome, "new_document");
  const p = docx.data.provenance;
  assert.deepEqual([p.provider, p.item, p.sourceMime, p.storedMime, p.exported, p.revision, p.account],
    ["google-drive", contract.id, "application/vnd.google-apps.document",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document", true, "version:1", driveNorte]);
  assert.match(p.link, /\/file\/d\//);
  docs.docx = { ...docx.data, item: contract.id };

  // Local folder: browse, then import.
  const root = await users.edu.get(`/spaces/${NORTE}/sources/${conn.local}/items`);
  assert(root.data.entries.some((e) => e.id === folder && e.folder));
  const items = await users.edu.get(`/spaces/${NORTE}/sources/${conn.local}/items?folder=${encodeURIComponent(folder)}`);
  const names = items.data.entries.map((e) => `${e.name}${e.folder ? "/" : ""}${e.supported ? "" : " (no admitido)"}`);
  assert.deepEqual(names, ["sub/", "Costos del trimestre.xlsx", "falso.pdf", "notas.txt (no admitido)"], "no hidden files nor links");
  const xlsx = await importItem(users.edu, NORTE, conn.local, `${folder}/Costos del trimestre.xlsx`);
  assert.equal(xlsx.status, 202, JSON.stringify(xlsx.data));
  assert.deepEqual([xlsx.data.provenance.provider, xlsx.data.provenance.exported, xlsx.data.provenance.link], ["local-folder", false, null]);
  docs.xlsx = { ...xlsx.data, item: `${folder}/Costos del trimestre.xlsx` };

  for (const d of [docs.pdf, docs.docx, docs.xlsx]) {
    const job = await waitJob(users.edu, NORTE, d.job);
    assert.deepEqual([job.state, job.versionState], ["done", "ready"], job.error);
  }
  const list = (await users.lia.get(`/spaces/${NORTE}/documents`)).data;
  const kinds = Object.fromEntries(list.map((d) => [d.id, d.origin.kind]));
  assert.deepEqual([kinds[docs.pdf.document], kinds[docs.docx.document], kinds[docs.xlsx.document]], ["library", "google-drive", "local-folder"]);
  const docxRow = list.find((d) => d.id === docs.docx.document);
  assert.deepEqual([docxRow.title, docxRow.source, docxRow.origin.connectionState, docxRow.origin.availability], ["Contrato de servicios", "Drive de Norte", "active", "available"]);
  for (const [source, id] of [["library", docs.pdf.document], [conn.drive, docs.docx.document], [conn.local, docs.xlsx.document]]) {
    const only = (await users.lia.get(`/spaces/${NORTE}/documents?source=${source}`)).data;
    assert.deepEqual(only.map((d) => d.id), [id], `filter ${source}`);
  }
  assert.equal((await users.lia.get(`/spaces/${NORTE}/documents?source=drop`)).status, 422);
});

await check("una consulta reúne evidencia de los tres orígenes y cada cita conserva versión y procedencia", async () => {
  // The lexical embedder (folio-lexical-hash-v1) scores a question that mixes three topics low, so
  // the owner publishes wider retrieval parameters for this space. H3 measures this with a real model.
  const params = (await users.ana.get(`/spaces/${NORTE}/parameters`)).data;
  const draft = await users.ana.call("PUT", `/spaces/${NORTE}/parameters/draft`,
    { basedOn: params.active.number, settings: { ...params.active.settings, "retrieval.topK": 8, "retrieval.minSimilarity": 0.2 } });
  assert.equal((await users.ana.call("POST", `/spaces/${NORTE}/parameters/publish`, { draft: draft.data.number })).status, 200);
  const q = encodeURIComponent("plazo de pago de las facturas, plazo para registrar gastos y valor de la papelería en enero");
  const r = (await users.lia.get(`/spaces/${NORTE}/search?q=${q}`)).data;
  const byOrigin = new Map();
  for (const h of r.results) if (!byOrigin.has(h.origin.kind)) byOrigin.set(h.origin.kind, h);
  assert.deepEqual([...byOrigin.keys()].sort(), ["google-drive", "library", "local-folder"], JSON.stringify(r.results.map((h) => [h.title, h.origin.kind])));
  assert.match(byOrigin.get("library").text, /registrar un gasto/);
  assert.match(byOrigin.get("google-drive").text, /plazo de pago es de 15 días/);
  assert.equal(byOrigin.get("local-folder").citation.range, "Costos!B5:D5");
  for (const hit of byOrigin.values()) {
    const c = hit.citation;
    const resolved = (await users.lia.get(`/spaces/${NORTE}/citations/${c.fragment}?document=${c.document}&version=${c.version}`)).data;
    assert.equal(resolved.origin.kind, hit.origin.kind);
    assert.equal(resolved.provenance?.provider ?? "library", hit.origin.kind);
    assert.equal(resolved.citation.version, c.version);
  }
  report.crossOrigin = r.results.map((h) => ({ title: h.title, origin: h.origin.kind, similarity: h.similarity }));
  const docxHit = byOrigin.get("google-drive");
  assert.match(docxHit.text, /15 días/);
  docs.docx.oldCitation = docxHit.citation;
  const scoped = (await users.lia.get(`/spaces/${NORTE}/search?q=${q}&source=${conn.local}`)).data;
  assert(scoped.results.length > 0 && scoped.results.every((h) => h.origin.connection === conn.local), "search scoped to one source");
  assert.equal(scoped.scope, "source");
});

await check("importación idempotente por solicitud y reimportación por versión", async () => {
  const first = docs.docx;
  const repeat = await importItem(users.edu, NORTE, conn.drive, first.item, first.request);
  assert.equal(repeat.status, 202);
  assert.deepEqual([repeat.data.document, repeat.data.version, repeat.data.job], [first.document, first.version, first.job]);
  assert.equal((await importItem(users.ana, NORTE, conn.drive, first.item, first.request)).data.error, "request_conflict");
  const same = await importItem(users.edu, NORTE, conn.drive, first.item);
  assert.deepEqual([same.data.outcome, same.data.version, same.data.reused], ["reuse_version", first.version, true]);

  // The original changes in Drive: a new import creates v2 in the same document.
  const original = readFileSync("evals/h2.2/contrato.docx");
  const xml = zipEntry(original, "word/document.xml").toString("utf8");
  assert(xml.includes("15 días hábiles"));
  const revised = rezip(original, "word/document.xml", Buffer.from(xml.replace("15 días hábiles", "20 días hábiles")));
  await dev("/dev/files", { id: first.item, contentBase64: revised.toString("base64") });
  const second = await importItem(users.edu, NORTE, conn.drive, first.item);
  assert.equal(second.status, 202, JSON.stringify(second.data));
  assert.deepEqual([second.data.outcome, second.data.document, second.data.label, second.data.provenance.revision],
    ["new_version", first.document, "v2", "version:2"]);
  assert.equal((await waitJob(users.edu, NORTE, second.data.job)).state, "done");

  const now = (await users.lia.get(`/spaces/${NORTE}/search?q=${encodeURIComponent("plazo de pago de las facturas")}&source=${conn.drive}`)).data.results[0];
  assert.equal(now.citation.version, second.data.version);
  assert.match(now.text, /20 días/);
  const old = docs.docx.oldCitation;
  const before = (await users.lia.get(`/spaces/${NORTE}/citations/${old.fragment}?document=${old.document}&version=${old.version}`)).data;
  assert.match(before.text, /15 días/, "the earlier citation still resolves v1");
  assert.equal(before.provenance.revision, "version:1");
  const versions = (await users.lia.get(`/spaces/${NORTE}/documents/${first.document}/versions`)).data;
  assert.deepEqual(versions.map((v) => [v.label, v.provenance.revision]), [["v2", "version:2"], ["v1", "version:1"]]);
  // A Drive document gets revisions from Drive, not from a manual upload.
  const s = await users.edu.call("POST", `/spaces/${NORTE}/uploads`, { filename: "contrato.docx", size: 10, document: first.document });
  assert.deepEqual([s.status, s.data.error], [409, "document_from_source"]);
  // Same item from the local folder: same bytes reuse the version.
  const local = await importItem(users.edu, NORTE, conn.local, docs.xlsx.item);
  assert.deepEqual([local.data.outcome, local.data.version], ["reuse_version", docs.xlsx.version]);
  // The same bytes through another connection stay a separate document with its own provenance.
  const archived = await importItem(users.edu, NORTE, conn.archive, `${folder}/Costos del trimestre.xlsx`);
  assert.equal(archived.data.outcome, "new_document");
  assert.notEqual(archived.data.document, docs.xlsx.document);
  assert.deepEqual(archived.data.sameContentAs, [docs.xlsx.document]);
  docs.archived = archived.data;
  assert.equal((await waitJob(users.edu, NORTE, archived.data.job)).state, "done");
});

await check("la carpeta local se lee en modo lectura dentro de su raíz, sin seguir enlaces", async () => {
  for (const item of ["../etc/passwd", "/etc/passwd", `${folder}/../../x.pdf`, `${folder}/./notas.txt`, "a\\b.pdf", ""]) {
    const r = await importItem(users.edu, NORTE, conn.local, item);
    assert.deepEqual([r.status, r.data.error], [422, "invalid_item"], item);
  }
  for (const item of [`${folder}/enlace.pdf`, `${folder}/afuera/secreto.pdf`, `${folder}/.oculto.pdf`]) {
    const r = await importItem(users.edu, NORTE, conn.local, item);
    assert.deepEqual([r.status, r.data.error], [422, "invalid_item"], item);
  }
  assert.equal((await users.edu.get(`/spaces/${NORTE}/sources/${conn.local}/items?folder=${encodeURIComponent(folder + "/afuera")}`)).data.error, "invalid_item");
  assert.equal((await users.edu.get(`/spaces/${NORTE}/sources/${conn.local}/items?folder=..`)).data.error, "invalid_item");
  assert.equal((await importItem(users.edu, NORTE, conn.local, `${folder}/notas.txt`)).data.error, "unsupported_format");
  assert.equal((await importItem(users.edu, NORTE, conn.local, `${folder}/falso.pdf`)).data.error, "invalid_format");
  assert.equal((await importItem(users.edu, NORTE, conn.local, `${folder}/no-existe.pdf`)).data.error, "source_item_missing");
  assert.equal((await users.edu.get(`/spaces/${NORTE}/sources/${conn.drive}/items`)).data.error, "not_supported");
  // Readers use what was imported but do not import.
  assert.equal((await importItem(users.lia, NORTE, conn.local, `${folder}/sub/Política de gastos.pdf`)).status, 403);
  assert.equal((await users.lia.call("POST", `/spaces/${NORTE}/sources/${conn.drive}/picker`)).status, 403);
  assert.equal((await users.eli.call("POST", `/spaces/${NORTE}/sources/${conn.drive}/picker`)).status, 403, "admin manages but does not import");
});

await check("si Drive falla o se desconecta, la biblioteca y las demás fuentes siguen operando", async () => {
  await dev("/dev/outage", { on: true });
  try {
    const failed = await importItem(users.edu, NORTE, conn.drive, docs.docx.item);
    assert.deepEqual([failed.status, failed.data.error], [502, "source_unavailable"]);
    const ok = await importItem(users.edu, NORTE, conn.local, `${folder}/sub/Política de gastos.pdf`);
    assert.equal(ok.status, 202, "the local folder keeps importing");
    docs.policy = ok.data;
    const list = (await users.lia.get(`/spaces/${NORTE}/documents`)).data;
    assert(list.some((d) => d.id === docs.docx.document), "Drive copies stay in the library");
    const hit = (await users.lia.get(`/spaces/${NORTE}/search?q=${encodeURIComponent("plazo de pago de las facturas")}&source=${conn.drive}`)).data.results[0];
    assert.equal(hit.citation.document, docs.docx.document, "and searchable");
    const admin = (await users.eli.get(`/spaces/${NORTE}/sources`)).data.connections;
    assert.equal(admin.find((c) => c.id === conn.drive).lastError, "source_unavailable");
    assert.equal(admin.find((c) => c.id === conn.local).lastError, null);
    assert.equal((await users.lia.get(`/spaces/${NORTE}/sources`)).data.connections.find((c) => c.id === conn.drive).lastError, "source_error");
  } finally {
    await dev("/dev/outage", { on: false });
  }
  assert.equal((await waitJob(users.edu, NORTE, docs.policy.job)).state, "done");
  const back = await importItem(users.edu, NORTE, conn.drive, docs.docx.item);
  assert.equal(back.data.outcome, "reuse_version");
  assert.equal((await users.eli.get(`/spaces/${NORTE}/sources`)).data.connections.find((c) => c.id === conn.drive).lastError, null);

  // Access revoked at Google: the connection asks for a new consent; the copies remain.
  await dev("/dev/revoke-all", { email: driveNorte });
  const revoked = await importItem(users.edu, NORTE, conn.drive, docs.docx.item);
  assert.deepEqual([revoked.status, revoked.data.error], [409, "source_not_authorized"]);
  let drive = (await users.eli.get(`/spaces/${NORTE}/sources`)).data.connections.find((c) => c.id === conn.drive);
  assert.deepEqual([drive.state, drive.lastError], ["needs_authorization", "authorization_revoked"]);
  await (await authorize(users.eli, NORTE, conn.drive, driveNorte)).finish();
  await pick(users.edu, NORTE, conn.drive, ["Contrato de servicios"]);
  assert.equal((await importItem(users.edu, NORTE, conn.drive, docs.docx.item)).data.outcome, "reuse_version");

  // Disconnect: no new imports from Drive, the grant is revoked at Google, everything else works.
  const before = (await dev("/dev/log")).filter((e) => e.endpoint === "revoke").length;
  drive = (await users.eli.call("POST", `/spaces/${NORTE}/sources/${conn.drive}/disconnect`)).data;
  assert.equal(drive.state, "disconnected");
  assert.equal((await dev("/dev/log")).filter((e) => e.endpoint === "revoke").length, before + 1);
  assert.equal(sql(`SELECT count(*) FROM source_credential WHERE connection='${conn.drive}'`), "0");
  assert.equal((await importItem(users.edu, NORTE, conn.drive, docs.docx.item)).data.error, "source_not_authorized");
  assert.equal((await users.edu.call("POST", `/spaces/${NORTE}/sources/${conn.drive}/picker`)).data.error, "source_not_authorized");
  const row = (await users.lia.get(`/spaces/${NORTE}/documents?source=${conn.drive}`)).data[0];
  assert.deepEqual([row.id, row.origin.connectionState], [docs.docx.document, "disconnected"]);
  assert.equal((await importItem(users.edu, NORTE, conn.local, docs.xlsx.item)).data.outcome, "reuse_version");
  // Disabling the folder stops browsing and imports from it only.
  await users.eli.call("PATCH", `/spaces/${NORTE}/sources/${conn.local}`, { enabled: false });
  assert.equal((await importItem(users.edu, NORTE, conn.local, docs.xlsx.item)).data.error, "source_disabled");
  assert.equal((await users.edu.get(`/spaces/${NORTE}/sources/${conn.local}/items`)).data.error, "source_disabled");
  assert.equal((await importItem(users.edu, NORTE, conn.archive, `${folder}/Costos del trimestre.xlsx`)).data.outcome, "reuse_version");
  await users.eli.call("PATCH", `/spaces/${NORTE}/sources/${conn.local}`, { enabled: true });
});

await check("permisos de FolioTrace retirados durante una importación: nada se publica", async () => {
  copyFileSync("evals/h2.2/contrato.docx", join(ROOT, folder, "Contrato local.docx"));
  copyFileSync("evals/v2.pdf", join(ROOT, folder, "Reglamento local.pdf"));
  run(STOP_WORKER);
  let roleChanged = false, permissionRemoved = false;
  try {
    const byRole = await importItem(users.edu, NORTE, conn.local, `${folder}/Contrato local.docx`);
    assert.equal(byRole.status, 202);
    // Editor loses the role while the import is pending.
    const edu = (await users.ana.get(`/spaces/${NORTE}/members`)).data.find((m) => m.email === users.edu.email).account;
    assert.equal((await users.ana.call("PUT", `/spaces/${NORTE}/members/${edu}`, { role: "reader" })).status, 200);
    roleChanged = true;
    run(START_WORKER);
    let job = await waitJob(users.ana, NORTE, byRole.data.job);
    assert.equal(job.state, "revoked");
    assert.equal(job.versionState, "rejected");
    assert.equal((await users.ana.call("PUT", `/spaces/${NORTE}/members/${edu}`, { role: "editor" })).status, 200);
    roleChanged = false;

    // Only sources.import withdrawn (documents.write kept): the worker checks both for a source import.
    run(STOP_WORKER);
    const byPermission = await importItem(users.edu, NORTE, conn.local, `${folder}/Reglamento local.pdf`);
    assert.equal(byPermission.status, 202);
    sql("DELETE FROM role_permission WHERE role='editor' AND permission='sources.import'");
    permissionRemoved = true;
    run(START_WORKER);
    job = await waitJob(users.ana, NORTE, byPermission.data.job);
    assert.equal(job.state, "revoked");
    const audit = (await users.ana.get(`/spaces/${NORTE}/audit?limit=200`)).data
      .find((e) => e.action === "ingestion.revoked" && e.detail.job === byPermission.data.job);
    assert.deepEqual(audit.detail.permissions, ["documents.write", "sources.import"]);
  } finally {
    if (permissionRemoved) sql("INSERT INTO role_permission(role,permission) VALUES ('editor','sources.import') ON CONFLICT DO NOTHING");
    run(START_WORKER);
    if (roleChanged) {
      const edu = (await users.ana.get(`/spaces/${NORTE}/members`)).data.find((m) => m.email === users.edu.email).account;
      await users.ana.call("PUT", `/spaces/${NORTE}/members/${edu}`, { role: "editor" });
    }
  }
  const visible = (await users.lia.get(`/spaces/${NORTE}/documents`)).data.map((d) => d.title);
  assert(!visible.includes("Contrato local") && !visible.includes("Reglamento local"), "revoked imports are not in the library");
});

await check("otra empresa: conexiones, búsqueda y citas fuera de alcance aun con archivos idénticos", async () => {
  const sur = await users.sol.call("POST", `/spaces/${SUR}/sources`, { provider: "local-folder", alias: "Carpeta Sur", root: "compartida" });
  const surDrive = await users.sol.call("POST", `/spaces/${SUR}/sources`, { provider: "google-drive", alias: "Drive Sur" });
  await (await authorize(users.sol, SUR, surDrive.data.id, driveSur)).finish();
  const same = await importItem(users.sol, SUR, sur.data.id, docs.xlsx.item);
  assert.equal(same.data.outcome, "new_document");
  assert.deepEqual(same.data.sameContentAs, [], "other companies' documents are not revealed");
  assert.equal((await waitJob(users.sol, SUR, same.data.job)).state, "done");
  // Picking the same-named file in another account reads that account's copy only.
  const surPicked = await pick(users.sol, SUR, surDrive.data.id, ["Contrato de servicios"]);
  assert.notEqual(surPicked.docs[0].id, docs.docx.item);
  assert.equal((await importItem(users.sol, SUR, surDrive.data.id, docs.docx.item)).data.error, "source_item_missing", "Norte's file is not in Sur's grant");

  assert.equal((await users.sol.get(`/spaces/${NORTE}/sources`)).status, 404);
  assert.equal((await users.sol.get(`/spaces/${SUR}/sources/${conn.local}/items`)).status, 404, "Norte's connection id under Sur");
  assert.equal((await importItem(users.sol, SUR, conn.local, docs.xlsx.item)).status, 404);
  assert.equal((await users.edu.get(`/spaces/${NORTE}/sources/${sur.data.id}/items`)).status, 404);
  const surIds = (await users.sol.get(`/spaces/${SUR}/sources`)).data.connections.map((c) => c.id);
  assert.deepEqual(surIds.sort(), [sur.data.id, surDrive.data.id].sort());
  const hits = (await users.sol.get(`/spaces/${SUR}/search?q=${encodeURIComponent("papelería enero")}`)).data.results;
  assert(hits.length > 0 && hits.every((h) => h.citation.workspace === SUR));
  const c = docs.docx.oldCitation;
  assert.equal((await users.sol.get(`/spaces/${SUR}/citations/${c.fragment}?document=${c.document}&version=${c.version}`)).status, 404);
  // RLS: without a space, the runtime role sees no source rows.
  const counts = sql("BEGIN; SET LOCAL ROLE folio_app; SELECT (SELECT count(*) FROM source_connection)+(SELECT count(*) FROM source_item)+" +
    "(SELECT count(*) FROM source_import)+(SELECT count(*) FROM source_credential); COMMIT;").split("\n").filter((l) => /^\d+$/.test(l));
  assert.deepEqual(counts, ["0"]);
});

rmSync(join(ROOT, folder), { recursive: true, force: true });
rmSync(join(ARCHIVE, folder), { recursive: true, force: true });
rmSync(outside, { recursive: true, force: true });
mkdirSync("out", { recursive: true });
writeFileSync("out/h23.json", JSON.stringify({ ...report, spaces: { norte: NORTE, sur: SUR }, connections: conn, passed: true }, null, 2));
console.log(`H2.3: ${report.checks.length} comprobaciones correctas (${ORIGIN})`);
