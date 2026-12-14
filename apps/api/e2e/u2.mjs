// U2: comparar dos revisiones de un documento. Diferencias de texto palabra por palabra calculadas
// desde los fragmentos guardados, con la región citable de cada cambio en cada revisión, que se
// abre con /citations. Revisa permisos, papelera, revisiones no listas y aislamiento entre
// espacios. Se ejecuta como h2.mjs (worker de Compose activo).
//   node apps/api/e2e/u2.mjs
// Escribe out/u2.json.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { PSQL, run, Client, cli, invite, accept, checker, upload, stage } from "./lib.mjs";

const report = { checks: [] };
const check = checker(report);
const sql = (q) => run(`${PSQL} -c "${q.replace(/"/g, '\\"')}"`).trim();
const tagged = (file, tag) => Buffer.concat([readFileSync(file), Buffer.from(`\n% ${tag}\n`)]);

const suffix = randomUUID().slice(0, 8);
const mail = (name, domain) => `${name}.${suffix}@${domain}.example`;
const users = Object.fromEntries(
  [["ana", "norte"], ["eva", "norte"], ["rui", "norte"], ["sol", "sur"]].map(([n, d]) => [n, new Client(mail(n, d))]),
);
const norteBoot = cli(`--space-name "Comparar Norte ${suffix}" --email ${users.ana.email} --role owner`);
const surBoot = cli(`--space-name "Comparar Sur ${suffix}" --email ${users.sol.email} --role owner`);
const NORTE = norteBoot.space, SUR = surBoot.space;
for (const u of Object.values(users)) await u.login();
assert.equal((await accept(users.ana, norteBoot.token)).status, 200);
assert.equal((await accept(users.sol, surBoot.token)).status, 200);
for (const [name, role] of [["eva", "editor"], ["rui", "reader"]]) {
  const inv = await invite(users.ana, NORTE, users[name].email, role);
  assert.equal((await accept(users[name], inv.token)).status, 200);
}
const state = {};
const compare = (client, from, to, space = NORTE, doc = state.doc) =>
  client.get(`/spaces/${space}/documents/${doc}/compare?from=${from}&to=${to}`);

await check("dos revisiones del mismo documento listas", async () => {
  const a = await upload(users.eva, NORTE, tagged("evals/v1.pdf", suffix), "Política de gastos.pdf");
  const b = await upload(users.eva, NORTE, tagged("evals/v2.pdf", suffix), "Política de gastos.pdf", { document: a.document });
  assert.equal(b.document, a.document);
  Object.assign(state, { doc: a.document, v1: a.version, v2: b.version });
});

await check("el cambio de plazo y la marca de revisión, con su página en cada versión", async () => {
  const r = await compare(users.rui, state.v1, state.v2);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const c = r.data;
  assert.equal(c.from.id, state.v1);
  assert.equal(c.to.id, state.v2);
  assert.equal(c.identical, false);
  const text = (h, op) => h.segments.filter((s) => s.op === op).map((s) => s.text).join(" ");
  const plazo = c.hunks.find((h) => text(h, "delete").includes("10") && text(h, "insert").includes("15"));
  assert(plazo, JSON.stringify(c.hunks.map((h) => h.segments)));
  assert.equal(plazo.kind, "changed");
  assert(plazo.from.exact && plazo.to.exact);
  assert.equal(plazo.from.regions[0].page, 1);
  assert.equal(plazo.to.regions[0].page, 1);
  assert.equal(plazo.from.regions[0].version, state.v1);
  assert.equal(plazo.to.regions[0].version, state.v2);
  // «v1» → «v2» en el encabezado de las dos páginas; el resto del texto es igual.
  assert(c.hunks.every((h) => /\b(v1|10)\b/.test(text(h, "delete")) && /\b(v2|15)\b/.test(text(h, "insert"))), JSON.stringify(c.hunks));
  const pages = (side) => c.hunks.flatMap((h) => h[side].regions.map((r) => r.page));
  assert(pages("from").includes(2) && pages("to").includes(2), "header change on page 2");
  assert.equal(c.stats.changes, c.hunks.length);
  assert.equal(c.stats.removed, c.stats.added);
  state.plazo = plazo;
});

await check("saltar a la región: /citations abre el fragmento de cada versión", async () => {
  for (const region of [state.plazo.from.regions[0], state.plazo.to.regions[0]]) {
    const r = await users.rui.get(`/spaces/${NORTE}/citations/${region.fragment}?document=${region.document}&version=${region.version}`);
    assert.equal(r.status, 200);
    assert.equal(r.data.citation.page, region.page);
    assert.deepEqual(r.data.citation.region, region.region);
  }
  assert.match((await users.rui.get(`/spaces/${NORTE}/citations/${state.plazo.from.regions[0].fragment}?document=${state.doc}&version=${state.v1}`)).data.text, /10 días/);
  assert.match((await users.rui.get(`/spaces/${NORTE}/citations/${state.plazo.to.regions[0].fragment}?document=${state.doc}&version=${state.v2}`)).data.text, /15 días/);
});

await check("en sentido inverso los cambios se invierten", async () => {
  const r = (await compare(users.rui, state.v2, state.v1)).data;
  assert.equal(r.stats.removed, r.stats.added);
  assert(r.hunks.some((h) => h.segments.some((s) => s.op === "delete" && s.text.includes("15"))));
});

await check("validaciones: misma revisión, faltantes, ajenas y no listas", async () => {
  assert.deepEqual([(await compare(users.rui, state.v1, state.v1)).status, (await compare(users.rui, state.v1, state.v1)).data.error], [422, "same_version"]);
  assert.equal((await users.rui.get(`/spaces/${NORTE}/documents/${state.doc}/compare?from=${state.v1}`)).status, 422);
  assert.equal((await compare(users.rui, state.v1, randomUUID())).status, 404);
  assert.equal((await compare(users.rui, state.v1, state.v2, NORTE, randomUUID())).status, 404);
  // Una revisión subida pero sin completar no existe aún; una pendiente da 409.
  const staged = await stage(users.eva, NORTE, tagged("evals/v1.pdf", `${suffix}-pendiente`), "Política de gastos.pdf", { document: state.doc });
  const done = await users.eva.call("POST", `/spaces/${NORTE}/uploads/${staged.upload}/complete`);
  assert.equal(done.status, 202);
  sql(`UPDATE document_version SET state='pending' WHERE id='${done.data.version}'`);
  const r = await compare(users.rui, state.v1, done.data.version);
  assert.deepEqual([r.status, r.data.error], [409, "version_not_ready"]);
  sql(`UPDATE document_version SET state='ready' WHERE id='${done.data.version}'`);
});

await check("identidad del texto: dos bytes distintos con el mismo texto no tienen cambios", async () => {
  const sameText = await upload(users.eva, NORTE, tagged("evals/v2.pdf", `${suffix}-otra`), "Política de gastos.pdf", { document: state.doc });
  const r = (await compare(users.rui, state.v2, sameText.version)).data;
  assert.equal(r.identical, true);
  assert.equal(r.hunks.length, 0);
});

await check("aislamiento: otro espacio no ve el documento ni sus revisiones", async () => {
  assert.equal((await compare(users.sol, state.v1, state.v2)).status, 404, "not a member of norte");
  assert.equal((await compare(users.sol, state.v1, state.v2, SUR)).status, 404, "document of norte through sur");
});

await check("papelera: un documento retirado no se compara", async () => {
  assert.equal((await users.eva.call("DELETE", `/spaces/${NORTE}/documents/${state.doc}`)).status, 200);
  assert.equal((await compare(users.rui, state.v1, state.v2)).status, 404);
  assert.equal((await users.eva.call("POST", `/spaces/${NORTE}/trash/${state.doc}/restore`)).status, 200);
  assert.equal((await compare(users.rui, state.v1, state.v2)).status, 200);
});

mkdirSync("out", { recursive: true });
writeFileSync("out/u2.json", JSON.stringify({ ...report, spaces: { norte: NORTE, sur: SUR }, passed: true }, null, 2));
console.log(`U2: ${report.checks.length} comprobaciones correctas`);
