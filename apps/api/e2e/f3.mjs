// F3 exit validation: rotation of the key that seals source credentials (Folio__Sources__Key).
// Needs the services of h23.mjs (API with the simulated Drive and Folio__Sources__Key, which this
// script also reads). The operator commands run with their own keys in the environment, so the
// running API keeps the original key throughout:
//   1. a Drive credential is sealed with the API's key (A) and `sources-keys` counts it;
//   2. with B as primary and A as previous, `sources-reseal` moves it to B and audits it;
//      the API, which only has A, no longer opens it (and does not touch it);
//   3. with only an unrelated key C the credential is reported as unreadable and left untouched;
//   4. rotating back (A primary, B previous) restores it: the API opens it again and disconnects.
// With FOLIO_CLI pointing to a container, pass the variables through (docker exec -e Folio__Sources__Key
// -e Folio__Sources__PreviousKeys ...).
//   node apps/api/e2e/f3.mjs
// Writes out/f3.json.
import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { API, ORIGIN, PSQL, CLI, run, Client, cli, accept, checker } from "./lib.mjs";

const A = process.env.Folio__Sources__Key;
assert(A, "Folio__Sources__Key (the API's key) is required");
const B = randomBytes(32).toString("base64"), C = randomBytes(32).toString("base64");
const id = (key) => createHash("sha256").update(Buffer.from(key, "base64")).digest("hex").slice(0, 12);
const operator = (command, key, previous = "") => JSON.parse(execSync(`${CLI} ${command}`, {
  encoding: "utf8", stdio: ["pipe", "pipe", "inherit"],
  env: { ...process.env, Folio__Sources__Key: key, Folio__Sources__PreviousKeys: previous },
}).trim().split("\n").at(-1));
const sql = (query) => run(`${PSQL} -c "${query}"`).trim();

const report = { checks: [] };
const check = checker(report);
const suffix = randomUUID().slice(0, 8);
const ana = new Client(`ana.${suffix}@norte.example`);
const boot = cli(`--space-name "Rotación Norte ${suffix}" --email ${ana.email} --role owner`);
const SPACE = boot.space;
await ana.login();
assert.equal((await accept(ana, boot.token)).status, 200);

let connection;
const keyOf = () => sql(`SELECT key_id FROM source_credential WHERE connection='${connection}'`);
const blob = () => sql(`SELECT encode(sealed,'hex') FROM source_credential WHERE connection='${connection}'`);
const picker = () => ana.call("POST", `/spaces/${SPACE}/sources/${connection}/picker`);
const mine = (sweep) => sweep.spaces.find((s) => s.space === SPACE);

await check("la credencial se sella con la clave primaria de la API y sources-keys la cuenta", async () => {
  const created = await ana.call("POST", `/spaces/${SPACE}/sources`, { provider: "google-drive", alias: "Drive rotación" });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  connection = created.data.id;
  const start = await ana.call("POST", `/spaces/${SPACE}/sources/${connection}/authorize`, { account: `drive.${suffix}@norte.example` });
  assert.equal(start.status, 200, JSON.stringify(start.data));
  const google = await fetch(new URL(start.data.url), { redirect: "manual" });
  const callback = new URL(google.headers.get("location"));
  assert.equal(callback.origin + callback.pathname, `${ORIGIN}/api/app/sources/drive/callback`);
  const done = await ana.raw(API + callback.pathname + callback.search);
  assert.equal(done.headers.get("location"), `/fuentes?autorizada=${connection}`);
  assert.equal(keyOf(), id(A));
  assert.equal((await picker()).status, 200);
  const status = operator("sources-keys", A);
  assert.equal(status.primary, id(A));
  assert(status.keys.find((k) => k.keyId === id(A) && k.role === "primary").credentials >= 1);
  assert.equal(status.previousRemovable, true);
  assert(!JSON.stringify(status).includes(A), "the key itself is never printed");
});

await check("con B primaria y A anterior, el resellado mueve la credencial a B y queda auditado", async () => {
  const before = blob();
  const status = operator("sources-keys", B, A);
  assert.deepEqual([status.primary, status.previous], [id(B), [id(A)]]);
  assert.equal(status.previousRemovable, false, "A still seals credentials");
  const sweep = operator("sources-reseal", B, A);
  assert(mine(sweep)?.resealed >= 1, JSON.stringify(sweep));
  assert.equal(mine(sweep).remaining, 0);
  assert.equal(keyOf(), id(B));
  assert.notEqual(blob(), before);
  assert.equal(operator("sources-keys", B, A).previousRemovable, true);
  // A second sweep has nothing left to do.
  assert.equal(mine(operator("sources-reseal", B, A)), undefined);
  const activity = await ana.get(`/spaces/${SPACE}/sources/${connection}/activity`);
  const event = activity.data.find((e) => e.action === "source.credential_resealed");
  assert.deepEqual(event.detail, { fromKey: id(A), toKey: id(B) });
  // The running API only has A: it cannot open the credential and leaves it as it is.
  const refused = await picker();
  assert.equal(refused.status, 409, JSON.stringify(refused.data));
  assert.equal(refused.data.error, "source_not_authorized");
  assert.equal(keyOf(), id(B));
});

await check("una credencial sellada con una clave que falta se informa como ilegible y no se toca", async () => {
  const before = blob();
  const status = operator("sources-keys", C);
  assert(status.unreadable >= 1);
  assert.equal(status.keys.find((k) => k.keyId === id(B)).role, "missing");
  const sweep = operator("sources-reseal", C);
  assert(mine(sweep).unreadable >= 1 && mine(sweep).resealed === 0, JSON.stringify(sweep));
  assert.equal(blob(), before);
  assert.equal(keyOf(), id(B));
});

await check("volver a rotar (A primaria, B anterior) devuelve la credencial a la API sin reautorizar", async () => {
  const sweep = operator("sources-reseal", A, B);
  assert(mine(sweep).resealed >= 1);
  assert.equal(keyOf(), id(A));
  const ok = await picker();
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert(ok.data.accessToken);
  assert.equal(operator("sources-keys", A, B).previousRemovable, true);
  const gone = await ana.call("POST", `/spaces/${SPACE}/sources/${connection}/disconnect`);
  assert.equal(gone.status, 200);
  const disconnected = (await ana.get(`/spaces/${SPACE}/sources/${connection}/activity`)).data.find((e) => e.action === "source.disconnected");
  assert.equal(disconnected.detail.revokedAtProvider, true);
  assert.equal(sql(`SELECT count(*) FROM source_credential WHERE connection='${connection}'`), "0");
});

await check("la configuración de claves inválida se rechaza", async () => {
  assert.throws(() => execSync(`${CLI} sources-keys`, {
    stdio: "pipe", env: { ...process.env, Folio__Sources__Key: A, Folio__Sources__PreviousKeys: "bm8=" },
  }));
});

mkdirSync("out", { recursive: true });
writeFileSync("out/f3.json", JSON.stringify({ ...report, space: SPACE, keys: { a: id(A), b: id(B), c: id(C) }, passed: true }, null, 2));
console.log(`F3: ${report.checks.length} comprobaciones correctas`);
