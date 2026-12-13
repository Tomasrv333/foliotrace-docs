// H5 exit validation against the running API: least-privilege database roles, service identities
// (M2M) and the external API with the example consumer, telemetry and retention.
// Run like h1.mjs (simulated issuer, migrations with infra/migrate.sh, API as folio_api).
// The API must have Folio__Telemetry__MetricsToken set; FOLIO_METRICS_TOKEN gives it to this test.
//   node apps/api/e2e/h5.mjs
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { API, SEED, PSQL, run, Client, cli, accept, checker, CLI } from "./lib.mjs";
import { FolioClient } from "../../../examples/consumer/consumer.mjs";

const report = { checks: [] };
const check = checker(report);
const suffix = randomUUID().slice(0, 8);
const ana = new Client(`ana.${suffix}@norte.example`);
const carla = new Client(`carla.${suffix}@sur.example`);
const bruno = new Client(`bruno.${suffix}@norte.example`);
const norteBoot = cli(`--space-name "Norte H5 ${suffix}" --email ${ana.email} --role owner`);
const surBoot = cli(`--space-name "Sur H5 ${suffix}" --email ${carla.email} --role owner`);
const NORTE = norteBoot.space, SUR = surBoot.space;
// Identical documents (same ids) in both spaces, plus one only in Sur.
const seeded = JSON.parse(run(`${SEED} --space ${NORTE} --space ${SUR} --extra ${SUR}`).trim().split("\n").at(-1));
const surOnly = seeded[SUR].at(-1).document ?? run(`${PSQL} -c "SELECT id FROM document WHERE space='${SUR}' AND title='Manual de viáticos'"`).trim();
for (const [client, boot] of [[ana, norteBoot], [carla, surBoot]]) {
  await client.login();
  assert.equal((await accept(client, boot.token)).status, 200);
}
const sql = (q) => run(`${PSQL} -c "${q.replace(/"/g, '\\"')}"`).trim();
const asRole = (role, q) => {
  try {
    run(`${PSQL} -c "SET ROLE ${role}; ${q}" 2>&1`);
    return "allowed";
  } catch (e) {
    return /permission denied|must be owner/.test(String(e.stdout ?? "") + String(e.stderr ?? "") + e.message) ? "denied" : "error: " + e.message;
  }
};
const post = (path, body, headers = {}) => fetch(API + path, {
  method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", ...headers }, body: new URLSearchParams(body),
});
const token = async (body, headers) => {
  const res = await post("/api/v1/oauth/token", body, headers);
  return { status: res.status, data: await res.json(), headers: res.headers };
};
const v1 = async (method, path, bearer, body) => {
  const res = await fetch(API + "/api/v1" + path, {
    method, headers: { ...(bearer ? { authorization: `Bearer ${bearer}` } : {}), ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json().catch(() => null), headers: res.headers };
};
const newClient = async (owner, space, name, scopes) => {
  const r = await owner.call("POST", `/spaces/${space}/service-clients`, { name, scopes });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  return r.data;
};

await check("la API y el worker usan roles sin propiedad ni DDL; el worker no lee sesiones ni credenciales", async () => {
  const users = sql("SELECT DISTINCT usename FROM pg_stat_activity WHERE application_name='foliotrace-api'");
  assert.equal(users, "folio_api", "API connects as folio_api");
  const described = JSON.parse(run(`${CLI} db-check`).trim().split("\n").at(-1));
  assert.deepEqual([described.user, described.superuser, described.ownedTables, described.createInSchema, described.createRole],
    ["folio_api", false, 0, false, false]);
  for (const role of ["folio_api", "folio_worker"]) {
    assert.equal(asRole(role, "CREATE TABLE intruso(x int)"), "denied", `${role} create`);
    assert.equal(asRole(role, "ALTER TABLE document ADD COLUMN x int"), "denied", `${role} alter`);
    assert.equal(asRole(role, "TRUNCATE audit_event"), "denied", `${role} truncate`);
    assert.equal(asRole(role, "DROP POLICY space_only ON document"), "denied", `${role} policy`);
  }
  for (const table of ["app_session", "source_credential", "invitation", "conversation", "service_client", "service_token"])
    assert.equal(asRole("folio_worker", `SELECT 1 FROM ${table} LIMIT 1`), "denied", `worker ${table}`);
  assert.equal(asRole("folio_worker", "UPDATE membership SET role='owner'"), "denied", "worker cannot change roles");
  // Space work of the API still drops to folio_app, which RLS filters.
  assert.equal(sql(`SET ROLE folio_api; SET ROLE folio_app; SELECT count(*) FROM document`).split("\n").at(-1), "0");
  assert.equal(sql("SELECT rolsuper OR rolcreaterole OR rolcreatedb FROM pg_roles WHERE rolname='folio_api'"), "f");
});

let reader, searcher;
await check("identidades de servicio: solo propietarios las crean, el secreto se muestra una vez y queda auditado", async () => {
  // A reader of the space cannot manage integrations.
  const inv = await ana.call("POST", `/spaces/${NORTE}/invitations`, { email: bruno.email, role: "admin" });
  await bruno.login();
  assert.equal((await accept(bruno, inv.data.token)).status, 200);
  assert.equal((await bruno.call("POST", `/spaces/${NORTE}/service-clients`, { name: "x", scopes: ["documents.read"] })).status, 403);
  assert.equal((await bruno.get(`/spaces/${NORTE}/service-clients`)).status, 403);
  assert.equal((await ana.call("POST", `/spaces/${NORTE}/service-clients`, { name: "x", scopes: ["documents.write"] })).status, 422);
  assert.equal((await ana.call("POST", `/spaces/${NORTE}/service-clients`, { name: " ", scopes: ["documents.read"] })).status, 422);
  reader = await newClient(ana, NORTE, "Intranet Norte", ["documents.read"]);
  searcher = await newClient(ana, NORTE, "Bot de preguntas", ["search.query", "documents.read"]);
  assert.match(reader.clientSecret, /^fts_[A-Za-z0-9_-]{43}$/);
  const list = await ana.get(`/spaces/${NORTE}/service-clients`);
  assert.equal(list.data.length, 2);
  assert(!JSON.stringify(list.data).includes(reader.clientSecret) && !JSON.stringify(list.data).includes("secret"), "secret never listed");
  const stored = sql(`SELECT secret_sha256 FROM service_client WHERE id='${reader.clientId}'`);
  assert.match(stored, /^[0-9a-f]{64}$/);
  assert(!sql(`SELECT count(*) FROM service_client WHERE secret_sha256 LIKE 'fts_%'`).startsWith("1"));
  const audit = (await ana.get(`/spaces/${NORTE}/audit`)).data.filter((e) => e.action === "service_client.created");
  assert.equal(audit.length, 2);
  // The other space cannot see or touch these clients.
  assert.equal((await carla.get(`/spaces/${NORTE}/service-clients`)).status, 404);
  assert.equal((await carla.get(`/spaces/${SUR}/service-clients`)).data.length, 0);
});

let readerToken;
await check("client credentials: secreto, tipo de concesión, alcance y audiencia validados; tokens cortos y con hash", async () => {
  assert.equal((await token({ grant_type: "client_credentials", client_id: reader.clientId, client_secret: "fts_otro" })).status, 401);
  assert.equal((await token({ grant_type: "client_credentials", client_id: randomUUID(), client_secret: reader.clientSecret })).status, 401);
  assert.equal((await token({ grant_type: "password", client_id: reader.clientId, client_secret: reader.clientSecret })).data.error, "unsupported_grant_type");
  const scope = await token({ grant_type: "client_credentials", client_id: reader.clientId, client_secret: reader.clientSecret, scope: "search.query" });
  assert.deepEqual([scope.status, scope.data.error], [400, "invalid_scope"]);
  const audience = await token({ grant_type: "client_credentials", client_id: reader.clientId, client_secret: reader.clientSecret, audience: "otra-api" });
  assert.deepEqual([audience.status, audience.data.error], [400, "invalid_target"]);
  const basic = Buffer.from(`${reader.clientId}:${reader.clientSecret}`).toString("base64");
  const ok = await token({ grant_type: "client_credentials", audience: "foliotrace-api-v1" }, { authorization: `Basic ${basic}` });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.equal(ok.data.token_type, "Bearer");
  assert.equal(ok.data.scope, "documents.read");
  assert(ok.data.expires_in > 0 && ok.data.expires_in <= 3600, "short-lived");
  assert.equal(ok.headers.get("cache-control"), "no-store");
  readerToken = ok.data.access_token;
  assert.equal(sql(`SELECT count(*) FROM service_token WHERE token_sha256 = encode(sha256(convert_to('${readerToken}','UTF8')),'hex')`), "1");
  assert.equal(sql(`SELECT count(*) FROM service_token WHERE token_sha256 = '${readerToken}'`), "0");
});

await check("API externa: documentos del propio espacio con cursor, 404 fuera de él, alcance exigido y sin cookies", async () => {
  const all = [];
  let cursor = null, pages = 0;
  do {
    const r = await v1("GET", `/documents?limit=1${cursor ? `&cursor=${cursor}` : ""}`, readerToken);
    assert.equal(r.status, 200, JSON.stringify(r.data));
    all.push(...r.data.items);
    cursor = r.data.nextCursor;
    pages++;
  } while (cursor);
  const expected = sql(`SELECT count(*) FROM document WHERE space='${NORTE}' AND active_version IS NOT NULL`);
  assert.equal(all.length, Number(expected));
  assert.equal(pages, all.length, "one per page");
  assert.equal(new Set(all.map((d) => d.id)).size, all.length, "no repeats");
  const detail = await v1("GET", `/documents/${all[0].id}`, readerToken);
  assert.equal(detail.status, 200);
  assert(detail.data.versions.length >= 1 && detail.data.versions.every((v) => /^[0-9a-f]{64}$/.test(v.sha256)));
  // The document that only exists in Sur is invisible to a Norte client.
  assert.equal((await v1("GET", `/documents/${surOnly}`, readerToken)).status, 404);
  assert.equal((await v1("GET", "/documents?cursor=basura", readerToken)).data.error, "invalid_cursor");
  const search = await v1("POST", "/search", readerToken, { query: "plazo gastos" });
  assert.deepEqual([search.status, search.data.error], [403, "insufficient_scope"]);
  assert.match(search.headers.get("www-authenticate"), /insufficient_scope/);
  assert.equal((await v1("GET", "/documents", null)).status, 401);
  assert.equal((await v1("GET", "/documents", "inventado")).data.error, "invalid_token");
  // A browser session is not a credential for the external API.
  const cookie = await ana.raw(API + "/api/v1/documents");
  assert.equal(cookie.status, 401);
  assert.equal((await v1("GET", "/no-existe", readerToken)).data.error, "not_found");
});

await check("consumidor de ejemplo (examples/consumer): lista, detalle y búsqueda con citas del propio espacio", async () => {
  const consumer = new FolioClient({ url: API, clientId: searcher.clientId, clientSecret: searcher.clientSecret });
  const docs = [];
  for await (const d of consumer.documents({ pageSize: 1 })) docs.push(d);
  assert(docs.length >= 1 && docs.every((d) => d.activeVersion.id));
  const r = await consumer.search("¿Qué plazo tengo para registrar gastos?");
  assert.equal(r.insufficient, false);
  assert(r.results.length > 0 && r.results.every((h) => h.citation.workspace === NORTE), "only Norte");
  assert(r.results[0].text.includes("15"), "active v2 answers");
  const none = await consumer.search("receta de cocina con chocolate y almendras");
  assert.equal(none.insufficient, true);
  assert.equal(none.results.length, 0);
  // A Sur client with the same document ids only ever sees Sur.
  const sur = await newClient(carla, SUR, "Bot Sur", ["search.query"]);
  const surConsumer = new FolioClient({ url: API, clientId: sur.clientId, clientSecret: sur.clientSecret });
  const s = await surConsumer.search("¿Qué plazo tengo para registrar gastos?");
  assert(s.results.length > 0 && s.results.every((h) => h.citation.workspace === SUR));
  report.consumer = { documents: docs.length, top: r.results[0].citation };
});

await check("rotación con periodo de gracia y revocación inmediata de tokens", async () => {
  const c = await newClient(ana, NORTE, "Rotación", ["documents.read"]);
  const get = async (secret) => (await token({ grant_type: "client_credentials", client_id: c.clientId, client_secret: secret })).status;
  const live = (await token({ grant_type: "client_credentials", client_id: c.clientId, client_secret: c.clientSecret })).data.access_token;
  const rotated = await ana.call("POST", `/spaces/${NORTE}/service-clients/${c.clientId}/rotate`, { graceHours: 1 });
  assert.equal(rotated.status, 200);
  assert.notEqual(rotated.data.clientSecret, c.clientSecret);
  assert.deepEqual([await get(c.clientSecret), await get(rotated.data.clientSecret)], [200, 200], "old secret during grace");
  const again = await ana.call("POST", `/spaces/${NORTE}/service-clients/${c.clientId}/rotate`, { graceHours: 0 });
  assert.deepEqual([await get(rotated.data.clientSecret), await get(again.data.clientSecret)], [401, 200], "no grace");
  assert.equal((await ana.call("POST", `/spaces/${NORTE}/service-clients/${c.clientId}/rotate`, { graceHours: 500 })).status, 422);
  assert.equal((await v1("GET", "/documents", live)).status, 200, "tokens survive a rotation");
  assert.equal((await ana.call("POST", `/spaces/${NORTE}/service-clients/${c.clientId}/revoke`)).status, 204);
  assert.equal((await v1("GET", "/documents", live)).status, 401, "revocation is immediate");
  assert.equal(await get(again.data.clientSecret), 401);
  assert.equal((await ana.call("POST", `/spaces/${NORTE}/service-clients/${c.clientId}/revoke`)).status, 404);
  assert.equal((await carla.call("POST", `/spaces/${SUR}/service-clients/${c.clientId}/revoke`)).status, 404, "not in Sur");
  const actions = (await ana.get(`/spaces/${NORTE}/audit`)).data.map((e) => e.action);
  for (const a of ["service_client.rotated", "service_client.revoked"]) assert(actions.includes(a), a);
});

await check("cuota por cliente: 429 con Retry-After y código estable", async () => {
  let limited;
  for (let i = 0; i < 400 && !limited; i++) {
    const r = await v1("GET", "/documents?limit=1", readerToken);
    if (r.status === 429) limited = r;
    else assert.equal(r.status, 200);
  }
  assert(limited, "quota reached");
  assert.equal(limited.data.error, "rate_limited");
  assert(Number(limited.headers.get("retry-after")) > 0);
  report.quotaReachedAfter = "documented in Folio:Api:RequestsPerMinute";
});

await check("telemetría: /metrics exige token y no expone identificadores, consultas ni correos", async () => {
  const secret = process.env.FOLIO_METRICS_TOKEN ?? "metrics-dev-token";
  assert.equal((await fetch(API + "/metrics")).status, 401);
  const res = await fetch(API + "/metrics", { headers: { authorization: `Bearer ${secret}` } });
  assert.equal(res.status, 200);
  const text = await res.text();
  for (const series of ["http_server_request_duration", "folio_api_v1_tokens_total", "folio_api_v1_requests_total"])
    assert(text.includes(series), series);
  assert.match(text, /http_route="\/api\/v1\/documents"/);
  for (const leak of [NORTE, SUR, ana.email, "plazo", "gastos", reader.clientId, readerToken])
    assert(!text.includes(leak), `metrics leak ${leak}`);
});

await check("retención de chats configurable: se borran conversaciones inactivas según el parámetro publicado", async () => {
  const make = async (owner, space, title, days) => {
    const c = await owner.call("POST", `/spaces/${space}/conversations`, { title });
    assert.equal(c.status, 201);
    sql(`UPDATE conversation SET updated_at = now() - interval '${days} days' WHERE id='${c.data.id}'`);
    return c.data.id;
  };
  const old = await make(ana, NORTE, "Vieja", 200), recent = await make(ana, NORTE, "Reciente", 100);
  // Sur keeps every chat (retention.chatDays = 0).
  const params = await carla.get(`/spaces/${SUR}/parameters`);
  const draft = await carla.call("PUT", `/spaces/${SUR}/parameters/draft`, { basedOn: params.data.active.number, settings: { "retention.chatDays": 0 } });
  assert.equal(draft.status, 200, JSON.stringify(draft.data));
  assert.equal((await carla.call("POST", `/spaces/${SUR}/parameters/publish`, { draft: draft.data.number })).status, 200);
  const kept = await make(carla, SUR, "Vieja en Sur", 400);
  const out = JSON.parse(run(`${CLI} retention`).trim().split("\n").at(-1));
  const norte = out.find((s) => s.space === NORTE), sur = out.find((s) => s.space === SUR);
  assert.deepEqual([norte.chatDays, norte.conversationsPurged], [180, 1]);
  assert.deepEqual([sur.chatDays, sur.conversationsPurged], [0, 0]);
  assert.equal(sql(`SELECT count(*) FROM conversation WHERE id IN ('${old}')`), "0");
  assert.equal(sql(`SELECT count(*) FROM conversation WHERE id IN ('${recent}','${kept}')`), "2");
  const audit = (await ana.get(`/spaces/${NORTE}/audit`)).data.find((e) => e.action === "retention.conversations_purged");
  assert.equal(audit.detail.count, 1);
  assert(!JSON.stringify(audit).includes("Vieja"), "audit keeps counts, not content");
});

mkdirSync("out", { recursive: true });
writeFileSync("out/h5.json", JSON.stringify(report, null, 2));
console.log(`H5: ${report.checks.length} comprobaciones correctas`);
