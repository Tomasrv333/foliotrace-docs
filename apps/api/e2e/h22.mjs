// H2.2 exit validation through the API: formats in the own library. Needs the same services as
// h2.mjs (API, simulated issuer, database and the worker service with OCR and LibreOffice).
//   node apps/api/e2e/h22.mjs
// Uploads the fixtures of evals/h2.2 (scanned PDF, PNG, JPEG with EXIF rotation, TIFF, DOCX and
// XLSX), waits for the worker and checks the labelled questions of evals/h2.2/casos.json against
// search, citations and the fixed views. Writes out/h22.json.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { inflateRawSync } from "node:zlib";
import { API, ORIGIN, sha, Client, cli, accept, invite, checker } from "./lib.mjs";

const report = { checks: [] };
const check = checker(report);
const FIX = "evals/h2.2";
const cases = JSON.parse(readFileSync(`${FIX}/casos.json`, "utf8"));
const TYPES = {
  pdf: "application/pdf", png: "image/png", jpg: "image/jpeg", tiff: "image/tiff",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
};
const typeOf = (name) => TYPES[name.split(".").pop()];

const suffix = randomUUID().slice(0, 8);
const users = Object.fromEntries([["ana", "norte"], ["lia", "norte"], ["sol", "sur"]]
  .map(([n, d]) => [n, new Client(`${n}.${suffix}@${d}.example`)]));
const norteBoot = cli(`--space-name "Formatos Norte ${suffix}" --email ${users.ana.email} --role owner`);
const surBoot = cli(`--space-name "Formatos Sur ${suffix}" --email ${users.sol.email} --role owner`);
const NORTE = norteBoot.space, SUR = surBoot.space;
for (const u of Object.values(users)) await u.login();
assert.equal((await accept(users.ana, norteBoot.token)).status, 200);
assert.equal((await accept(users.sol, surBoot.token)).status, 200);
const lia = await invite(users.ana, NORTE, users.lia.email, "reader");
assert.equal((await accept(users.lia, lia.token)).status, 200);

const upload = async (client, filename, bytes, extra = {}) => {
  const s = await client.call("POST", `/spaces/${NORTE}/uploads`, { filename, size: bytes.length, contentType: typeOf(filename), ...extra });
  assert.equal(s.status, 201, JSON.stringify(s.data));
  const put = await client.put(`/spaces/${NORTE}/uploads/${s.data.upload}/content`, bytes, typeOf(filename) ?? "application/octet-stream");
  if (put.status !== 200) return { session: s.data, put };
  const done = await client.call("POST", `/spaces/${NORTE}/uploads/${s.data.upload}/complete`);
  assert.equal(done.status, 202, JSON.stringify(done.data));
  return { session: s.data, put, ...done.data };
};
const waitJob = async (job, timeout = 180000) => {
  const until = Date.now() + timeout;
  for (;;) {
    const r = await users.ana.get(`/spaces/${NORTE}/jobs/${job}`);
    if (["done", "error", "revoked"].includes(r.data.state)) return r.data;
    assert(Date.now() < until, `job ${job} still ${r.data.state}`);
    await new Promise((res) => setTimeout(res, 300));
  }
};
const inside = (a, b, t = 1) => a[0] >= b[0] - t && a[1] >= b[1] - t && a[2] <= b[2] + t && a[3] <= b[3] + t;
const flat = (s) => s.replace(/\s+/g, " ");
/** Width and height from a PNG header. */
const pngSize = (buf) => [buf.readUInt32BE(16), buf.readUInt32BE(20)];
/** Bytes of one entry of a ZIP (DOCX/XLSX) without dependencies. */
function zipEntry(buf, name) {
  for (let i = 0; i < buf.length - 30; i++) {
    if (buf.readUInt32LE(i) !== 0x04034b50) continue;
    const method = buf.readUInt16LE(i + 8), size = buf.readUInt32LE(i + 18), n = buf.readUInt16LE(i + 26), x = buf.readUInt16LE(i + 28);
    if (buf.toString("utf8", i + 30, i + 30 + n) === name) {
      const data = buf.subarray(i + 30 + n + x, i + 30 + n + x + size);
      return method === 8 ? inflateRawSync(data) : data;
    }
  }
}
const docs = {};

await check("seis archivos de cuatro formatos se importan con su vista y su motor", async () => {
  const files = [...new Set(cases.filter((c) => c.file).map((c) => c.file))];
  const started = [];
  for (const name of files) started.push([name, await upload(users.ana, name, readFileSync(`${FIX}/${name}`))]);
  for (const [name, r] of started) {
    const job = await waitJob(r.job);
    assert.deepEqual([job.state, job.versionState], ["done", "ready"], `${name}: ${job.error}`);
    docs[name] = { document: r.document, version: r.version };
  }
  const list = (await users.lia.get(`/spaces/${NORTE}/documents`)).data;
  const formats = Object.fromEntries(list.map((d) => [d.title, d.format]));
  assert.deepEqual(formats, { "acta-girada": "image", contrato: "docx", costos: "xlsx", escaneo: "pdf", inventario: "image", recibo: "image" });
  const [docx] = (await users.lia.get(`/spaces/${NORTE}/documents/${docs["contrato.docx"].document}/versions`)).data;
  assert.deepEqual([docx.format, docx.pages], ["docx", 3]);
  report.documents = docs;
});

await check("preguntas etiquetadas: búsqueda en el espacio, cita con anclaje del formato y abstención", async () => {
  report.answers = [];
  for (const c of cases) {
    const r = (await users.lia.get(`/spaces/${NORTE}/search?q=${encodeURIComponent(c.question)}`)).data;
    if (c.file === null) {
      assert.equal(r.insufficient, true, `${c.id}: should abstain`);
      report.answers.push({ id: c.id, abstained: true });
      continue;
    }
    const e = c.expect;
    const hit = r.results.find((h) => h.citation.document === docs[c.file].document && h.citation.page === e.page
      && flat(h.text).includes(flat(c.answer)));
    assert(hit, `${c.id}: not among ${r.results.length} results`);
    const cite = hit.citation;
    assert.equal(cite.version, docs[c.file].version);
    assert.equal(cite.unit, e.unit, c.id);
    if (e.region) assert(inside(cite.region, e.region), `${c.id}: region ${cite.region} outside ${e.region}`);
    if (e.source) assert.equal(cite.source, e.source, c.id);
    if (e.range) assert.equal(cite.range, e.range, c.id);
    if (e.ocr) assert.equal(cite.ocr, true, c.id);
    if (e.formula) {
      assert.equal(cite.formulas[e.formula].cached, e.cached);
      assert.equal(cite.formulas[e.formula].computed, e.computed);
    }
    report.answers.push({ id: c.id, rank: r.results.indexOf(hit) + 1, citation: cite });
  }
});

await check("la cita abre la vista fija: PDF, render DOCX guardado, página PNG derecha; hoja sin vista", async () => {
  const resolve = async (c) => {
    const r = (await users.lia.get(`/spaces/${NORTE}/search?q=${encodeURIComponent(c.question)}`)).data;
    const hit = r.results.find((h) => h.citation.document === docs[c.file].document);
    const { citation } = hit;
    const res = await users.lia.get(`/spaces/${NORTE}/citations/${citation.fragment}?document=${citation.document}&version=${citation.version}`);
    assert.equal(res.status, 200);
    return res.data;
  };
  const byId = Object.fromEntries(cases.map((c) => [c.id, c]));
  const view = async (url) => users.lia.raw(API + url).then(async (res) => ({ res, body: Buffer.from(await res.arrayBuffer()) }));

  const scan = await resolve(byId["escaneo-p2"]);
  let v = await view(scan.view);
  assert.equal(v.res.headers.get("content-type"), "application/pdf");
  assert.equal(sha(v.body), sha(readFileSync(`${FIX}/escaneo.pdf`)), "a PDF is its own view");

  const docx = await resolve(byId["docx-terminacion"]);
  assert.equal(docx.format, "docx");
  v = await view(docx.view);
  assert.equal(v.res.headers.get("content-type"), "application/pdf");
  assert.equal(v.res.headers.get("cache-control"), "private, no-store");
  assert.notEqual(sha(v.body), sha(readFileSync(`${FIX}/contrato.docx`)), "the view is the rendition");
  report.docxView = { etag: v.res.headers.get("etag"), sha256: sha(v.body) };
  const original = await view(docx.file);
  assert.match(original.res.headers.get("content-disposition") ?? "", /attachment/);
  assert.equal(sha(original.body), sha(readFileSync(`${FIX}/contrato.docx`)));

  const tiff = await resolve(byId["tiff-p2"]);
  assert.match(tiff.view, /view\?page=2$/);
  v = await view(tiff.view);
  assert.equal(v.res.headers.get("content-type"), "image/png");
  assert.deepEqual(pngSize(v.body), tiff.pageSize, "region unit is the pixels of this view");
  assert.equal((await view(tiff.view.replace("page=2", "page=3"))).res.status, 404);

  const exif = await resolve(byId["jpg-exif"]);
  v = await view(exif.view);
  assert.deepEqual(pngSize(v.body), [900, 1200], "EXIF orientation applied: upright view");

  const sheet = await resolve(byId["xlsx-sin-valor"]);
  assert.equal(sheet.view, null);
  assert.equal((await users.lia.get(`/spaces/${NORTE}/documents/${docs["costos.xlsx"].document}/versions/${docs["costos.xlsx"].version}/view`)).status, 404);
  assert.deepEqual(sheet.citation.cells[0], ["Proyecto", "Horas", "Tarifa", "Subtotal"]);
});

await check("una nueva revisión DOCX repagina sin cambiar la vista ni la página de las citas anteriores", async () => {
  const before = (await users.lia.get(`/spaces/${NORTE}/search?q=${encodeURIComponent("plazo de preaviso terminar contrato")}`)).data
    .results.find((h) => h.citation.document === docs["contrato.docx"].document).citation;
  // Same content with wider margins: LibreOffice paginates it differently.
  const original = readFileSync(`${FIX}/contrato.docx`);
  const xml = zipEntry(original, "word/document.xml").toString("utf8");
  assert(xml.includes('w:left="1417"'));
  const wide = rezip(original, "word/document.xml", Buffer.from(xml.replaceAll('w:left="1417"', 'w:left="3400"').replaceAll('w:right="1417"', 'w:right="3400"')));
  const r = await upload(users.ana, "contrato.docx", wide, { document: docs["contrato.docx"].document });
  assert.equal((await waitJob(r.job)).state, "done");
  const after = (await users.lia.get(`/spaces/${NORTE}/search?q=${encodeURIComponent("plazo de preaviso terminar contrato")}`)).data
    .results.find((h) => h.citation.document === docs["contrato.docx"].document).citation;
  assert.equal(after.version, r.version, "search uses the active revision");
  assert.equal(after.source, before.source, "same source block");
  assert.notDeepEqual([after.page, after.region], [before.page, before.region], "repaginated");
  const old = await users.lia.get(`/spaces/${NORTE}/citations/${before.fragment}?document=${before.document}&version=${before.version}`);
  assert.deepEqual([old.data.citation.page, old.data.citation.region], [before.page, before.region]);
  const res = await users.lia.raw(API + old.data.view);
  assert.equal(sha(Buffer.from(await res.arrayBuffer())), report.docxView.sha256, "the old citation opens the same rendition");
});

await check("firma, macros y paquetes ajenos se rechazan sin reintento", async () => {
  const png = readFileSync(`${FIX}/recibo.png`);
  const disguised = await upload(users.ana, "recibo.jpg", png);
  assert.deepEqual([disguised.put.status, disguised.put.data.error], [422, "invalid_format"]);
  const s = await users.ana.call("POST", `/spaces/${NORTE}/uploads`, { filename: "macros.xlsm", size: 10 });
  assert.equal(s.data.error, "unsupported_format");
  assert(s.data.detail?.formats?.includes(".xlsx") ?? true);
  const sheetAsDoc = await upload(users.ana, "tabla.docx", readFileSync(`${FIX}/costos.xlsx`));
  let job = await waitJob(sheetAsDoc.job);
  assert.deepEqual([job.state, job.error, job.attempts], ["error", "invalid_file", 1]);
  const original = readFileSync(`${FIX}/contrato.docx`);
  const types = zipEntry(original, "[Content_Types].xml").toString("utf8")
    .replace("wordprocessingml.document.main+xml", "wordprocessingml.document.macroEnabled.main+xml");
  const macro = await upload(users.ana, "con macros.docx", rezip(original, "[Content_Types].xml", Buffer.from(types)));
  job = await waitJob(macro.job);
  assert.deepEqual([job.state, job.error], ["error", "macros_present"]);
});

await check("vistas y archivos no cruzan espacios ni se sirven a quien no es miembro", async () => {
  const d = docs["recibo.png"];
  const path = `/documents/${d.document}/versions/${d.version}/view`;
  assert.equal((await users.lia.get(`/spaces/${NORTE}${path}`)).status, 200);
  assert.equal((await users.sol.get(`/spaces/${NORTE}${path}`)).status, 404);
  assert.equal((await users.sol.get(`/spaces/${SUR}${path}`)).status, 404);
});

/** Rebuilds a ZIP with one entry replaced (stored, no compression). Enough for these fixtures. */
function rezip(buf, name, data) {
  const entries = [];
  for (let i = 0; i < buf.length - 30; i++) {
    if (buf.readUInt32LE(i) !== 0x04034b50) continue;
    const method = buf.readUInt16LE(i + 8), size = buf.readUInt32LE(i + 18), n = buf.readUInt16LE(i + 26), x = buf.readUInt16LE(i + 28);
    const entry = buf.toString("utf8", i + 30, i + 30 + n);
    const raw = buf.subarray(i + 30 + n + x, i + 30 + n + x + size);
    entries.push([entry, entry === name ? data : method === 8 ? inflateRawSync(raw) : raw]);
    i += 30 + n + x + size - 1;
  }
  const crcTable = Array.from({ length: 256 }, (_, k) => { let c = k; for (let j = 0; j < 8; j++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (b) => { let c = 0xffffffff; for (const v of b) c = crcTable[(c ^ v) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const locals = [], centrals = [];
  let offset = 0;
  for (const [entry, body] of entries) {
    const fname = Buffer.from(entry), c = crc(body);
    const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4);
    local.writeUInt32LE(c, 14); local.writeUInt32LE(body.length, 18); local.writeUInt32LE(body.length, 22); local.writeUInt16LE(fname.length, 26);
    const central = Buffer.alloc(46); central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6);
    central.writeUInt32LE(c, 16); central.writeUInt32LE(body.length, 20); central.writeUInt32LE(body.length, 24);
    central.writeUInt16LE(fname.length, 28); central.writeUInt32LE(offset, 42);
    locals.push(local, fname, body); centrals.push(central, fname);
    offset += 30 + fname.length + body.length;
  }
  const cd = Buffer.concat(centrals), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

mkdirSync("out", { recursive: true });
writeFileSync("out/h22.json", JSON.stringify({ ...report, spaces: { norte: NORTE, sur: SUR }, passed: true }, null, 2));
console.log(`H2.2: ${report.checks.length} comprobaciones correctas (${ORIGIN})`);
