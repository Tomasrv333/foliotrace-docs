// H1 exit validation against the running API, database and simulated OIDC issuer.
// Run from the repository root after migrations, with the simulated issuer (infra/oidc-dev.mjs)
// and the API started as in README (Ensayo H1).
//   node apps/api/e2e/h1.mjs
// Writes out/h1.json (report) and out/h1-fixture.json (accounts for the web smoke test).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { API, ORIGIN, SEED, PSQL, run, sha, Client, cli, invite, accept, checker } from "./lib.mjs";

const report = { checks: [] };
const check = checker(report);

const suffix = randomUUID().slice(0, 8);
const mail = (name, domain) => `${name}.${suffix}@${domain}.example`;
const users = Object.fromEntries(
  [
    ["ana", "norte"], ["elena", "norte"], ["fabio", "norte"], ["bruno", "norte"], ["gabriela", "norte"],
    ["carla", "sur"], ["diego", "otra"], ["helena", "norte"], ["unverified", "norte"],
  ].map(([n, d]) => [n, new Client(mail(n, d))]),
);

// Spaces are created by the operator command with an owner invitation (access is invitation only).
const norteBoot = cli(`--space-name "Estudio Norte ${suffix}" --email ${users.ana.email} --role owner`);
const surBoot = cli(`--space-name "Comercial Sur ${suffix}" --email ${users.carla.email} --role owner`);
const NORTE = norteBoot.space, SUR = surBoot.space;
const seeded = JSON.parse(run(`${SEED} --space ${NORTE} --space ${SUR} --extra ${SUR}`).trim().split("\n").at(-1));
const sample = JSON.parse(readFileSync("evals/ajuste.json", "utf8")).find((c) => c.citation).citation;
const extraVersion = seeded[SUR].at(-1).version;
// A fragment of the first revision ("10 días"), which stops being active once v2 is imported.
sample.fragment = run(`${PSQL} -c "SELECT id FROM fragment WHERE space='${NORTE}' AND version='${sample.version}' ` +
  `AND body LIKE '%10 días%' ORDER BY page, id LIMIT 1"`).trim();
assert.match(sample.fragment, /^[0-9a-f-]{36}$/);

await check("login: código con PKCE S256, state, nonce y redirect URI exacta; sesión persistente", async () => {
  const authorize = await users.ana.login();
  const q = authorize.searchParams;
  assert.equal(q.get("code_challenge_method"), "S256");
  for (const key of ["code_challenge", "state", "nonce"]) assert(q.get(key), key);
  assert.equal(q.get("redirect_uri"), `${ORIGIN}/api/app/auth/callback`);
  assert(users.ana.sessionAttrs.includes("httponly") && users.ana.sessionAttrs.includes("samesite=lax"));
  for (let i = 0; i < 2; i++) assert.equal((await users.ana.get("/me")).status, 200);
  assert.equal((await new Client("x").get("/me")).status, 401);
});

await check("cuenta autenticada sin invitación no tiene acceso", async () => {
  await users.diego.login();
  const me = await users.diego.get("/me");
  assert.deepEqual(me.data.spaces, []);
  for (const space of [NORTE, SUR]) assert.equal((await users.diego.get(`/spaces/${space}/documents`)).status, 404);
});

await check("invitación de un solo uso, ligada al destinatario y con rotación de sesión", async () => {
  const owner = await accept(users.ana, norteBoot.token);
  assert.equal(owner.status, 200);
  assert.equal(owner.data.role, "owner");
  for (const u of ["elena", "fabio", "bruno", "gabriela", "carla", "helena", "unverified"]) await users[u].login();
  assert.equal((await accept(users.carla, surBoot.token)).status, 200);
  const roles = { elena: "admin", fabio: "editor", bruno: "reader", gabriela: "reader" };
  for (const [name, role] of Object.entries(roles)) {
    const inv = await invite(users.ana, NORTE, users[name].email, role);
    const before = users[name].cookieHeader();
    assert.equal((await accept(users[name], inv.token)).status, 200);
    assert.notEqual(users[name].cookieHeader(), before, "session rotated");
    const stale = new Client(users[name].email);
    stale.jar.set("folio_session", before.split("=")[1]);
    assert.equal((await stale.get("/me")).status, 401, "old session revoked");
    if (name === "bruno") {
      assert.equal((await accept(users.bruno, inv.token)).data.error, "invitation_used");
      assert.equal((await accept(users.carla, inv.token)).status, 410);
    }
  }
  const forFabio = await invite(users.ana, NORTE, mail("otro", "norte"), "editor");
  assert.equal((await accept(users.diego, forFabio.token)).data.error, "invitation_wrongrecipient");
  const revoked = await invite(users.ana, NORTE, users.helena.email, "reader");
  assert.equal((await users.ana.call("DELETE", `/spaces/${NORTE}/invitations/${revoked.id}`)).status, 204);
  assert.equal((await accept(users.helena, revoked.token)).data.error, "invitation_revoked");
  const expiring = await invite(users.ana, NORTE, users.helena.email, "reader", { days: 1 / 86400 });
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal((await accept(users.helena, expiring.token)).data.error, "invitation_expired");
  const unverified = await invite(users.ana, NORTE, users.unverified.email, "reader");
  assert.equal((await accept(users.unverified, unverified.token)).data.error, "invitation_unverifiedemail");
  assert.equal((await accept(users.helena, "no-existe")).status, 404);
  assert.deepEqual((await users.helena.get("/me")).data.spaces, []);
});

// Independent expectation of the RBAC table (Anexo v0.2), not imported from the implementation.
const can = {
  owner: "*",
  admin: ["members.read", "catalogs.read", "catalogs.write", "parameters.read", "parameters.write", "parameters.publish", "documents.read", "audit.read",
    "sources.read", "sources.manage", "trash.read", "index.manage", "evals.read", "operations.read"],
  editor: ["catalogs.read", "documents.read", "documents.write", "documents.move", "sources.read", "sources.import", "agent.actions.confirm",
    "documents.delete", "trash.read"],
  reader: ["catalogs.read", "documents.read", "sources.read"],
};
const doc = `${sample.document}`;
const endpoints = [
  ["GET", "/members", "members.read"],
  ["PUT", `/members/${randomUUID()}`, "roles.assign", { role: "nope" }, "/members/{account}"],
  ["DELETE", `/members/${randomUUID()}`, "members.remove", undefined, "/members/{account}"],
  ["GET", "/invitations", "members.invite"],
  ["POST", "/invitations", "members.invite", { email: "x" }],
  ["DELETE", `/invitations/${randomUUID()}`, "members.invite", undefined, "/invitations/{id}"],
  ["GET", "/catalogs", "catalogs.read"],
  ["PUT", "/catalogs/tags/Clave%20mala", "catalogs.write", { label: "x" }, "/catalogs/{catalog}/{key}"],
  ["GET", "/parameters", "parameters.read"],
  ["PUT", "/parameters/draft", "parameters.write", { basedOn: 0, settings: { "no.existe": 1 } }],
  ["POST", "/parameters/publish", "parameters.publish", { draft: -1 }],
  ["POST", "/parameters/rollback", "parameters.publish", { to: -5, current: -1 }],
  ["GET", "/audit", "audit.read"],
  ["GET", "/documents", "documents.read"],
  ["GET", "/search?q=plazo%20gastos", "documents.read", undefined, "/search"],
  ["GET", `/citations/${sample.fragment}?document=${doc}&version=${sample.version}`, "documents.read", undefined, "/citations/{fragment}"],
  ["GET", `/documents/${doc}/versions/${sample.version}/file`, "documents.read", undefined, "/documents/{document}/versions/{version}/file"],
  ["GET", `/documents/${doc}/versions/${sample.version}/view`, "documents.read", undefined, "/documents/{document}/versions/{version}/view"],
  ["GET", `/documents/${doc}/versions`, "documents.read", undefined, "/documents/{document}/versions"],
  ["GET", `/documents/${doc}/compare?from=${sample.version}&to=${randomUUID()}`, "documents.read", undefined, "/documents/{document}/compare"],
  ["POST", "/uploads", "documents.write", { filename: "notas.txt", size: 10 }],
  ["PUT", `/uploads/${randomUUID()}/content`, "documents.write", {}, "/uploads/{upload}/content"],
  ["POST", `/uploads/${randomUUID()}/complete`, "documents.write", undefined, "/uploads/{upload}/complete"],
  ["GET", `/jobs/${randomUUID()}`, "documents.read", undefined, "/jobs/{job}"],
  ["POST", `/jobs/${randomUUID()}/retry`, "documents.write", undefined, "/jobs/{job}/retry"],
  ["GET", "/sources", "sources.read"],
  ["POST", "/sources", "sources.manage", { provider: "ftp", alias: "x" }],
  ["PATCH", `/sources/${randomUUID()}`, "sources.manage", { alias: "x" }, "/sources/{connection}"],
  ["POST", `/sources/${randomUUID()}/authorize`, "sources.manage", {}, "/sources/{connection}/authorize"],
  ["POST", `/sources/${randomUUID()}/disconnect`, "sources.manage", undefined, "/sources/{connection}/disconnect"],
  ["GET", `/sources/${randomUUID()}/activity`, "sources.manage", undefined, "/sources/{connection}/activity"],
  ["GET", `/sources/${randomUUID()}/items`, "sources.import", undefined, "/sources/{connection}/items"],
  ["POST", `/sources/${randomUUID()}/picker`, "sources.import", undefined, "/sources/{connection}/picker"],
  ["POST", `/sources/${randomUUID()}/imports`, "sources.import", { request: randomUUID(), item: "x" }, "/sources/{connection}/imports"],
  // H4 chat and agent actions
  ["GET", "/conversations", "documents.read"],
  ["POST", "/conversations", "documents.read", { title: "x".repeat(200) }],
  ["GET", `/conversations/${randomUUID()}`, "documents.read", undefined, "/conversations/{conversation}"],
  ["POST", `/conversations/${randomUUID()}/messages`, "documents.read", { text: "hola" }, "/conversations/{conversation}/messages"],
  ["GET", `/conversations/${randomUUID()}/messages/${randomUUID()}/events`, "documents.read", undefined, "/conversations/{conversation}/messages/{message}/events"],
  ["GET", `/chat/citations/${randomUUID()}`, "documents.read", undefined, "/chat/citations/{citation}"],
  ["GET", "/agent/policy", "documents.read"],
  ["POST", `/actions/${randomUUID()}/confirm`, "agent.actions.confirm", undefined, "/actions/{proposal}/confirm"],
  ["POST", `/actions/${randomUUID()}/reject`, "documents.read", undefined, "/actions/{proposal}/reject"],
  // U1 folders and ingestion activity
  ["GET", "/folders", "documents.read"],
  ["POST", "/documents/move", "documents.move", { documents: [] }],
  ["GET", "/jobs", "documents.read"],
  // H5 service identities (external API)
  ["GET", "/service-clients", "integrations.manage"],
  ["POST", "/service-clients", "integrations.manage", { name: "", scopes: [] }],
  ["POST", `/service-clients/${randomUUID()}/rotate`, "integrations.manage", {}, "/service-clients/{client}/rotate"],
  ["POST", `/service-clients/${randomUUID()}/revoke`, "integrations.manage", undefined, "/service-clients/{client}/revoke"],
  // R1 reindexing without re-importing (bodies that change nothing: unknown model, unknown run)
  ["GET", "/index", "index.manage"],
  ["POST", "/index/runs", "index.manage", { model: "no-existe" }],
  ["POST", "/index/rollback", "index.manage"],
  ["POST", `/index/runs/${randomUUID()}/activate`, "index.manage", undefined, "/index/runs/{run}/activate"],
  ["POST", `/index/runs/${randomUUID()}/cancel`, "index.manage", undefined, "/index/runs/{run}/cancel"],
  ["GET", "/operations?days=1", "operations.read", undefined, "/operations"],
  // Papelera (unknown ids: allowed roles get 404, never 403)
  ["DELETE", `/documents/${randomUUID()}`, "documents.delete", undefined, "/documents/{document}"],
  ["GET", "/trash", "trash.read"],
  ["POST", `/trash/${randomUUID()}/restore`, "documents.delete", undefined, "/trash/{document}/restore"],
  ["DELETE", `/trash/${randomUUID()}`, "trash.purge", undefined, "/trash/{document}"],
  // R2 retrieval traces and feedback (unknown answers: allowed roles get 404)
  ["GET", `/conversations/${randomUUID()}/messages/${randomUUID()}/trace`, "documents.read", undefined, "/conversations/{conversation}/messages/{message}/trace"],
  ["PUT", `/conversations/${randomUUID()}/messages/${randomUUID()}/feedback`, "documents.read", { verdict: "correct" }, "/conversations/{conversation}/messages/{message}/feedback"],
  ["DELETE", `/conversations/${randomUUID()}/messages/${randomUUID()}/feedback`, "documents.read", undefined, "/conversations/{conversation}/messages/{message}/feedback"],
  ["GET", "/evals/cases", "evals.read"],
];

await check(`RBAC por endpoint: ${endpoints.length} rutas × 5 perfiles`, async () => {
  const contract = JSON.parse(readFileSync("contracts/openapi.json", "utf8")).paths;
  const documented = Object.entries(contract)
    .filter(([p]) => p.startsWith("/api/app/spaces/"))
    .flatMap(([p, ops]) => Object.keys(ops).map((m) => `${m.toUpperCase()} ${p.replace("/api/app/spaces/{space}", "")}`));
  const tested = endpoints.map(([m, p, , , t]) => `${m} ${t ?? p}`);
  assert.deepEqual(tested.sort(), documented.sort(), "matrix covers the contract");
  const profiles = { owner: users.ana, admin: users.elena, editor: users.fabio, reader: users.bruno, none: users.diego };
  const matrix = {};
  for (const [method, path, permission, body] of endpoints) {
    for (const [role, client] of Object.entries(profiles)) {
      const { status } = await client.call(method, `/spaces/${NORTE}${path}`, body);
      const allowed = role !== "none" && (can[role] === "*" || can[role].includes(permission));
      matrix[`${role} ${method} ${path.split("?")[0]}`] = status;
      if (role === "none") assert.equal(status, 404, `${role} ${method} ${path}`);
      else if (allowed) assert(![401, 403].includes(status), `${role} ${method} ${path} -> ${status}`);
      else assert.equal(status, 403, `${role} ${method} ${path}`);
    }
  }
  report.matrix = matrix;
});

await check("dos empresas con archivos idénticos: búsqueda, citas y archivos no cruzan espacios", async () => {
  const norteDocs = (await users.ana.get(`/spaces/${NORTE}/documents`)).data;
  const surDocs = (await users.carla.get(`/spaces/${SUR}/documents`)).data;
  assert.equal(norteDocs.length, 1);
  assert.equal(surDocs.length, 2);
  assert(norteDocs[0].id === sample.document && surDocs.some((d) => d.id === sample.document), "same ids in both");
  const q = "/search?q=" + encodeURIComponent("¿Qué plazo tengo para registrar gastos?");
  const norte = (await users.ana.get(`/spaces/${NORTE}${q}`)).data;
  assert(norte.results.length > 0 && norte.results[0].text.includes("15"), "active v2 answers in Norte");
  assert(norte.results.every((r) => r.citation.workspace === NORTE && r.citation.document === sample.document));
  // carla belongs to both spaces after this invitation; each query stays in its own space.
  const inv = await invite(users.ana, NORTE, users.carla.email, "reader");
  assert.equal((await accept(users.carla, inv.token)).status, 200);
  const both = await users.carla.get("/me");
  assert.equal(both.data.spaces.length, 2);
  for (const space of [NORTE, SUR]) {
    const r = (await users.carla.get(`/spaces/${space}${q}`)).data;
    assert(r.results.length > 0);
    assert(r.results.every((x) => x.citation.workspace === space), "results stay in " + space);
    if (space === NORTE) assert(r.results.every((x) => x.citation.version !== extraVersion));
  }
  assert((await users.carla.get(`/spaces/${SUR}${q}`)).data.results.some((x) => x.citation.version === extraVersion),
    "the document only in Sur is found in Sur");
  // Citation and file of the old version still resolve in their own space only.
  const v1 = `/citations/${sample.fragment}?document=${sample.document}&version=${sample.version}`;
  const cited = await users.ana.get(`/spaces/${NORTE}${v1}`);
  assert.equal(cited.status, 200);
  assert(cited.data.text.includes("10"));
  const file = await users.ana.get(`/spaces/${NORTE}/documents/${sample.document}/versions/${sample.version}/file`);
  assert.equal(file.status, 200);
  assert.equal(sha(file.data), sha(readFileSync("evals/v1.pdf")));
  assert.equal(file.headers.get("cache-control"), "private, no-store");
  for (const path of [`/spaces/${SUR}/documents`, `/spaces/${SUR}${v1}`, `/spaces/${SUR}/documents/${sample.document}/versions/${sample.version}/file`, `/spaces/${SUR}${q}`])
    assert.equal((await users.ana.get(path)).status, 404, "ana -> Sur " + path);
  const extraDoc = surDocs.find((d) => d.id !== sample.document).id;
  assert.equal((await users.ana.get(`/spaces/${NORTE}/documents/${extraDoc}/versions/${extraVersion}/file`)).status, 404);
  // Row level security is a second layer below the API.
  const rls = (space) => run(`${PSQL} -c "BEGIN; SET LOCAL ROLE folio_app; SELECT set_config('folio.space','${space}',true); ` +
    `SELECT count(*) || ':' || count(*) FILTER (WHERE space::text <> '${space}') FROM fragment; ROLLBACK;"`).trim().split("\n");
  assert.match(rls(NORTE).find((l) => l.includes(":")), /^[1-9]\d*:0$/);
  assert.equal(rls("").find((l) => l.includes(":")), "0:0");
});

await check("parámetros tipados: rechazo, concurrencia, publicación, efecto y reversión", async () => {
  const base = `/spaces/${NORTE}/parameters`;
  let r = await users.elena.call("PUT", base + "/draft", { basedOn: 0, settings: { "retrieval.topK": 99 } });
  assert.equal(r.status, 422);
  assert.equal(r.data.detail[0].code, "range");
  r = await users.elena.call("PUT", base + "/draft", { basedOn: 0, settings: { "retrieval.topK": 1, "agent.mode.moveDocument": "suggest" } });
  assert.equal(r.status, 200);
  const draft = r.data.number;
  assert.equal((await users.elena.call("PUT", base + "/draft", { basedOn: 7, settings: {} })).status, 409);
  r = await users.elena.call("POST", base + "/publish", { draft });
  assert.equal(r.status, 200);
  assert.equal((await users.elena.call("POST", base + "/publish", { draft })).status, 409, "draft consumed");
  const search = async () => (await users.bruno.get(`/spaces/${NORTE}/search?q=${encodeURIComponent("plazo para registrar gastos recibos")}`)).data;
  let s = await search();
  assert.equal(s.parameters.revision, draft);
  assert(s.results.length <= 1);
  r = await users.elena.call("POST", base + "/rollback", { to: 0, current: draft });
  assert.equal(r.status, 200);
  s = await search();
  assert.equal(s.parameters.topK, 3);
  const state = (await users.elena.get(base)).data;
  assert.equal(state.active.number, r.data.number);
  assert.deepEqual(state.history.map((h) => h.state), ["published", "retired"]);
});

await check("catálogos y membresías: cambios auditados, último propietario protegido", async () => {
  const put = await users.elena.call("PUT", `/spaces/${NORTE}/catalogs/tags/contrato`, { label: "Contrato", sort: 1 });
  assert.equal(put.status, 200);
  assert.equal((await users.elena.call("PUT", `/spaces/${NORTE}/catalogs/tags/contrato`, { label: "Contrato", active: false })).status, 200);
  const tags = (await users.bruno.get(`/spaces/${NORTE}/catalogs`)).data.find((c) => c.key === "tags");
  assert.equal(tags.entries[0].active, false);
  const me = (await users.ana.get("/me")).data.account.id;
  assert.equal((await users.ana.call("PUT", `/spaces/${NORTE}/members/${me}`, { role: "admin" })).data.error, "last_owner");
  const fabio = (await users.fabio.get("/me")).data.account.id;
  assert.equal((await users.ana.call("PUT", `/spaces/${NORTE}/members/${fabio}`, { role: "admin" })).status, 200);
  assert.equal((await users.fabio.get(`/spaces/${NORTE}/audit`)).status, 200, "new role applies on next request");
  assert.equal((await users.ana.call("PUT", `/spaces/${NORTE}/members/${fabio}`, { role: "editor" })).status, 200);
  assert.equal((await users.fabio.get(`/spaces/${NORTE}/audit`)).status, 403);
  const events = (await users.ana.get(`/spaces/${NORTE}/audit?limit=500`)).data;
  const actions = new Set(events.map((e) => e.action));
  for (const a of ["space.created", "invitation.created", "invitation.accepted", "invitation.revoked", "member.role_changed",
    "catalog.created", "catalog.updated", "parameters.draft_saved", "parameters.published", "parameters.rolled_back"])
    assert(actions.has(a), a);
  assert(events.filter((e) => e.action !== "space.created" && !(e.action === "invitation.created" && e.detail.by === "cli"))
    .every((e) => e.actorEmail), "every change has an actor");
  assert((await users.carla.get(`/spaces/${SUR}/audit`)).data.every((e) => !String(e.target).includes(fabio)), "audit stays in space");
});

await check("revocación de membresía, cierre de sesión y verificación de origen", async () => {
  const bruno = (await users.bruno.get("/me")).data.account.id;
  assert.equal((await users.bruno.get(`/spaces/${NORTE}/documents`)).status, 200);
  assert.equal((await users.ana.call("DELETE", `/spaces/${NORTE}/members/${bruno}`)).status, 204);
  assert.equal((await users.bruno.get(`/spaces/${NORTE}/documents`)).status, 404);
  assert.equal((await users.bruno.get(`/spaces/${NORTE}/search?q=gastos`)).status, 404);
  const events = (await users.ana.get(`/spaces/${NORTE}/audit`)).data;
  assert(events.some((e) => e.action === "member.removed" && e.target === `account:${bruno}`));
  assert.equal((await users.ana.call("POST", `/spaces/${NORTE}/invitations`, { email: "x@y.example", role: "reader" }, { origin: null })).status, 403);
  assert.equal((await users.ana.call("POST", `/spaces/${NORTE}/invitations`, { email: "x@y.example", role: "reader" }, { origin: "https://evil.example" })).status, 403);
  const old = users.diego.cookieHeader();
  assert.equal((await users.diego.call("POST", "/auth/logout")).status, 204);
  const replay = new Client(users.diego.email);
  replay.jar.set("folio_session", old.split("=")[1]);
  assert.equal((await replay.get("/me")).status, 401);
});

mkdirSync("out", { recursive: true });
writeFileSync("out/h1.json", JSON.stringify({ ...report, spaces: { norte: NORTE, sur: SUR }, passed: true }, null, 2));
writeFileSync("out/h1-fixture.json", JSON.stringify({
  norte: NORTE, sur: SUR, owner: users.ana.email, reader: users.gabriela.email, outsider: users.diego.email,
}, null, 2));
console.log(`H1: ${report.checks.length} comprobaciones correctas`);
