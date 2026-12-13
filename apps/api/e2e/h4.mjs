// H4 exit validation: the integrated chat through the API with the real models. Needs the services
// of h3.mjs (embed profile, API with Folio__Embedder__*), the generation model (llm profile, API with
// Folio__Generator__Url/Model), the simulated Drive and the local folder roots of h23.mjs.
//   node apps/api/e2e/h4.mjs
// Streams answers over SSE with verified citations, the visible scope and navigation by citation id;
// reconnects with Last-Event-ID; abstains when evidence is missing; keeps conversations private and
// spaces isolated; uploads from the chat; runs an allowed action, one that needs confirmation and
// denied ones by policy and by RBAC, re-validating at confirmation; stops delivery and audits when
// access is revoked during an answer; and completes the integrated validation of Anexo v0.4 (PDF,
// Drive DOCX and local XLSX with one tag and a question across origins). Writes out/h4-e2e.json.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { API, ORIGIN, PSQL, run, Client, cli, accept, invite, checker, readEvents, stage, upload, waitJob } from "./lib.mjs";

const DRIVE = process.env.FOLIO_DRIVE ?? "http://127.0.0.1:5091";
const DRIVE_KEY = process.env.FOLIO_DRIVE_KEY ?? "folio-drive-dev-key";
const ROOT = resolve(process.env.FOLIO_LOCAL_ROOT ?? "var/carpeta");
const sql = (query) => run(`${PSQL} -c "${query}"`).trim();
const report = { checks: [], timings: [] };
const check = checker(report);
const flat = (t) => t.replace(/\s+/g, " ");

const suffix = randomUUID().slice(0, 8);
const users = Object.fromEntries(
  [["ines", "alameda"], ["eva", "alameda"], ["raul", "alameda"], ["teo", "alameda"], ["sol", "sur"]]
    .map(([n, d]) => [n, new Client(`${n}.${suffix}@${d}.example`)]));
const boot = cli(`--space-name "Chat Alameda ${suffix}" --email ${users.ines.email} --role owner`);
const surBoot = cli(`--space-name "Chat Sur ${suffix}" --email ${users.sol.email} --role owner`);
const SPACE = boot.space, SUR = surBoot.space;
for (const u of Object.values(users)) await u.login();
assert.equal((await accept(users.ines, boot.token)).status, 200);
assert.equal((await accept(users.sol, surBoot.token)).status, 200);
for (const [name, role] of [["eva", "editor"], ["raul", "reader"], ["teo", "editor"]]) {
  const inv = await invite(users.ines, SPACE, users[name].email, role);
  assert.equal((await accept(users[name], inv.token)).status, 200);
}
const { ines, eva, raul, teo, sol } = users;

const pdf = (name) => readFileSync(`evals/h3/${name}.pdf`);
const docs = {};
for (const [key, title] of [["garantia", "Política de garantía.pdf"], ["viajes", "Política de viajes.pdf"],
  ["teletrabajo", "Reglamento de teletrabajo.pdf"], ["arrendamiento", "Contrato de arrendamiento.pdf"]])
  docs[key] = await upload(ines, SPACE, pdf(`${key}-v1`), title);
// The other company holds the same file with the same title.
const surGarantia = await upload(sol, SUR, pdf("garantia-v1"), "Política de garantía.pdf");

for (const [catalog, key, label] of [["tags", "contratos", "Contratos"], ["tags", "politicas", "Políticas"],
  ["tags", "validacion", "Validación integrada"], ["folders", "legal", "Legal"], ["folders", "operaciones", "Operaciones"]])
  assert.equal((await ines.call("PUT", `/spaces/${SPACE}/catalogs/${catalog}/${key}`, { label })).status, 200);

async function publish(settings) {
  const current = (await ines.get(`/spaces/${SPACE}/parameters`)).data;
  const merged = { ...current.active.settings, ...settings };
  const draft = await ines.call("PUT", `/spaces/${SPACE}/parameters/draft`, { basedOn: current.active.number, settings: merged });
  assert.equal(draft.status, 200, JSON.stringify(draft.data));
  const done = await ines.call("POST", `/spaces/${SPACE}/parameters/publish`, { draft: draft.data.number });
  assert.equal(done.status, 200, JSON.stringify(done.data));
  return done.data.number;
}

async function conversation(client, space = SPACE) {
  const r = await client.call("POST", `/spaces/${space}/conversations`, {});
  assert.equal(r.status, 201, JSON.stringify(r.data));
  return r.data.id;
}

/** Sends a message and follows its stream to the end. */
async function ask(client, conv, text, { scope, attachments, space = SPACE, onEvent } = {}) {
  const started = Date.now();
  const sent = await client.call("POST", `/spaces/${space}/conversations/${conv}/messages`, { text, scope, attachments });
  assert.equal(sent.status, 202, JSON.stringify(sent.data));
  let first;
  const stream = await readEvents(client, new URL(sent.data.events, API).pathname, {
    onEvent: async (e, all) => {
      if (first === undefined && ["message.delta", "citation.added"].includes(e.type)) first = Date.now() - started;
      if (onEvent) await onEvent(e, all);
    },
  });
  const by = (type) => stream.events.filter((e) => e.type === type);
  const completed = by("message.completed")[0]?.data;
  report.timings.push({ text: text.slice(0, 60), firstEventMs: first ?? null, totalMs: Date.now() - started });
  return { ...sent.data, stream, by, completed, text: by("message.delta").map((e) => e.data.text).join("") };
}

await check("chat por SSE: alcance visible, citas verificadas y navegación por identificador de cita", async () => {
  const conv = await conversation(eva);
  const r = await ask(eva, conv, "¿Cuánto dura la garantía de los equipos de refrigeración?");
  const types = r.stream.events.map((e) => e.type);
  assert.equal(types[0], "message.started");
  assert.equal(r.by("message.started")[0].data.scope.label, "Toda la biblioteca");
  assert(types.indexOf("citation.added") < types.indexOf("message.delta"), "citations are verified before any answer text");
  assert.deepEqual(r.stream.events.map((e) => e.id), r.stream.events.map((_, i) => i + 1), "ordered event ids");
  const cite = r.by("citation.added")[0].data;
  assert.equal(cite.document, docs.garantia.document);
  assert.equal(cite.version, docs.garantia.version);
  const nav = r.by("navigation.suggested")[0].data;
  assert.deepEqual(nav, { type: "open_citation", citationId: cite.id });
  assert.match(r.text, /dos años|2 años/);
  assert.equal(r.completed.run.outcome, "answered");
  assert.equal(r.completed.run.generator, "qwen3-1.7b-q4_k_m");
  assert(r.completed.run.policyRevision >= 0);
  // The client sends the citation id; the backend resolves version, page and region.
  const opened = await eva.get(`/spaces/${SPACE}/chat/citations/${nav.citationId}`);
  assert.equal(opened.status, 200);
  assert.equal(opened.data.citation.version, docs.garantia.version);
  assert.equal(opened.data.citation.page, 1);
  assert.equal(opened.data.citation.region.length, 4);
  assert(flat(opened.data.text).toLowerCase().includes(flat(cite.quote).toLowerCase().replace(/\.$/, "")), "the quote is in the cited fragment");
  // The final message and its citations survive a refresh.
  const saved = (await eva.get(`/spaces/${SPACE}/conversations/${conv}`)).data;
  const reply = saved.messages.find((m) => m.id === r.reply);
  assert.equal(reply.state, "completed");
  assert.equal(reply.body, r.completed.body);
  assert.equal(reply.citations[0].id, cite.id);
  report.answer = { body: r.completed.body, quote: cite.quote, run: r.completed.run };

  // Reconnecting with Last-Event-ID replays only what came after it.
  const replay = await readEvents(eva, new URL(r.events, API).pathname, { lastEventId: 2 });
  assert.deepEqual(replay.events.map((e) => e.id), r.stream.events.slice(2).map((e) => e.id));
  assert.equal(replay.events.at(-1).type, "message.completed");
});

await check("evidencia insuficiente: el chat lo dice y no inventa citas", async () => {
  const conv = await conversation(eva);
  // Near misses (the topic is there, the fact is not) and an absent topic, all from evals/h3/ajuste.json.
  for (const q of ["¿La garantía aplica para equipos comprados en el exterior?", "¿Cuántos metros cuadrados tiene la bodega 12?",
    "¿Quién es el representante legal de la cooperativa?"]) {
    const r = await ask(eva, conv, q);
    assert.equal(r.by("citation.added").length, 0, q);
    assert.equal(r.completed.run.outcome, "insufficient", `${q}: ${r.completed.body}`);
    assert.match(r.completed.body, /No encuentro evidencia suficiente/);
  }
});

await check("alcance explícito: documento y fuente acotan la recuperación y se muestran", async () => {
  const conv = await conversation(eva);
  const only = { kind: "documents", documents: [docs.viajes.document] };
  const outside = await ask(eva, conv, "¿Cuánto dura la garantía de los equipos de refrigeración?", { scope: only });
  assert.equal(outside.by("message.started")[0].data.scope.documents[0].title, "Política de viajes");
  assert.equal(outside.completed.run.outcome, "insufficient");
  const inside = await ask(eva, conv, "¿Cuál es el tope de alojamiento en viajes nacionales?", { scope: only });
  assert(inside.by("citation.added").every((c) => c.data.document === docs.viajes.document));
  assert.equal(inside.completed.run.outcome, "answered");
  const library = await ask(eva, conv, "¿Cuánto dura la garantía de los equipos de refrigeración?", { scope: { kind: "source", source: "library" } });
  assert.equal(library.by("message.started")[0].data.scope.label, "Biblioteca propia");
  assert.equal(library.completed.run.outcome, "answered");
  assert.equal((await eva.call("POST", `/spaces/${SPACE}/conversations/${conv}/messages`, { text: "x", scope: { kind: "documents", documents: [] } })).status, 422);
});

await check("conversaciones privadas y espacios aislados con archivos idénticos", async () => {
  const conv = await conversation(eva);
  const r = await ask(eva, conv, "¿Cuánto dura la garantía de los equipos de refrigeración?");
  const cite = r.by("citation.added")[0].data;
  // Another member of the same space does not read this conversation or its citations.
  assert.equal((await raul.get(`/spaces/${SPACE}/conversations/${conv}`)).status, 404);
  assert.equal((await raul.get(`/spaces/${SPACE}/chat/citations/${cite.id}`)).status, 404);
  assert.equal((await readEvents(raul, new URL(r.events, API).pathname)).status, 404);
  assert.equal((await raul.call("POST", `/spaces/${SPACE}/conversations/${conv}/messages`, { text: "hola" })).status, 404);
  // Another company: nothing exists for it, by any id.
  for (const path of [`/conversations/${conv}`, `/chat/citations/${cite.id}`])
    assert.equal((await sol.get(`/spaces/${SUR}${path}`)).status, 404);
  assert.equal((await sol.get(`/spaces/${SPACE}/conversations/${conv}`)).status, 404);
  // Same file, same question in the other company: its citation points to its own copy.
  const surConv = await conversation(sol, SUR);
  const sur = await ask(sol, surConv, "¿Cuánto dura la garantía de los equipos de refrigeración?", { space: SUR });
  assert.equal(sur.by("citation.added")[0].data.document, surGarantia.document);
  assert.equal((await eva.get(`/spaces/${SPACE}/chat/citations/${sur.by("citation.added")[0].data.id}`)).status, 404);
});

const proposals = [];
await check("acción permitida: un archivo adjunto en el chat se carga y se consulta (upload.file en ejecutar)", async () => {
  const conv = await conversation(eva);
  const staged = await stage(eva, SPACE, pdf("vacaciones-v1"), "Reglamento de vacaciones.pdf");
  const r = await ask(eva, conv, "", { attachments: [staged.upload] });
  const executed = r.by("action.executed")[0].data;
  assert.equal(executed.action, "upload.file");
  assert.equal(executed.mode, "execute");
  assert.equal((await waitJob(eva, SPACE, executed.result.job)).state, "done");
  docs.vacaciones = executed.result;
  const asked = await ask(eva, conv, "¿Con cuánta anticipación se solicitan las vacaciones?", { scope: { kind: "documents", documents: [executed.result.document] } });
  assert.equal(asked.completed.run.outcome, "answered");
  assert(asked.by("citation.added").every((c) => c.data.document === executed.result.document));
  // A reader cannot upload: the same flow and permissions as the library.
  assert.equal((await raul.call("POST", `/spaces/${SPACE}/uploads`, { filename: "x.pdf", size: 10 })).status, 403);
  report.upload = { document: executed.result.document, answer: asked.completed.body };
});

await check("acción que exige confirmación: etiquetar con propuesta, vigencia y revalidación", async () => {
  const conv = await conversation(eva);
  const r = await ask(eva, conv, "Etiqueta «Contrato de arrendamiento» como Contratos");
  const p = r.by("action.proposed")[0].data;
  assert.equal(p.action, "metadata.tag");
  assert.equal(p.mode, "confirm");
  assert.equal(p.target.document, docs.arrendamiento.document);
  assert.equal(p.args.tag, "contratos");
  assert(new Date(p.expiresAt) > new Date());
  assert.equal((await eva.get(`/spaces/${SPACE}/documents?tag=contratos`)).data.length, 0, "nothing changes before confirming");
  // Only the person who asked confirms; a reader lacks agent.actions.confirm.
  assert.equal((await raul.call("POST", `/spaces/${SPACE}/actions/${p.proposal}/confirm`)).status, 403);
  assert.equal((await teo.call("POST", `/spaces/${SPACE}/actions/${p.proposal}/confirm`)).status, 404);
  const ok = await eva.call("POST", `/spaces/${SPACE}/actions/${p.proposal}/confirm`);
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.equal(ok.data.state, "executed");
  const again = await eva.call("POST", `/spaces/${SPACE}/actions/${p.proposal}/confirm`);
  assert.equal(again.data.repeated, true, "confirming twice does not repeat the effect");
  const tagged = (await eva.get(`/spaces/${SPACE}/documents?tag=contratos`)).data;
  assert.deepEqual(tagged.map((d) => d.id), [docs.arrendamiento.document]);
  assert.deepEqual(tagged[0].tags, ["contratos"]);
  const audit = (await ines.get(`/spaces/${SPACE}/audit?limit=200`)).data;
  const exec = audit.find((e) => e.action === "agent.action.executed" && e.target === `proposal:${p.proposal}`);
  assert.equal(exec.detail.policyRevision, p.policyRevision);
  assert.equal(exec.actorEmail, eva.email);
  assert(audit.some((e) => e.action === "agent.action.proposed" && e.target === `proposal:${p.proposal}`));
  proposals.push(p);
});

await check("revalidación al confirmar: política cambiada, rol retirado, propuesta vencida o rechazada", async () => {
  const conv = await conversation(teo);
  const move = (await ask(teo, conv, "Mueve «Política de viajes» a la carpeta Operaciones")).by("action.proposed")[0].data;
  assert.equal(move.mode, "confirm");
  const revision = await publish({ "agent.mode.moveDocument": "disabled" });
  const stale = await teo.call("POST", `/spaces/${SPACE}/actions/${move.proposal}/confirm`);
  assert.deepEqual([stale.status, stale.data.error], [409, "policy_changed"]);
  assert.equal((await teo.call("POST", `/spaces/${SPACE}/actions/${move.proposal}/confirm`)).data.error, "proposal_closed");
  const disabled = await ask(teo, conv, "Mueve «Política de viajes» a la carpeta Operaciones");
  assert.deepEqual([disabled.by("action.denied")[0].data.reason, disabled.by("action.denied")[0].data.policyRevision], ["policy_disabled", revision]);
  await publish({ "agent.mode.moveDocument": "confirm" });

  const tag = (await ask(teo, conv, "Etiqueta «Política de viajes» como Políticas")).by("action.proposed")[0].data;
  const teoId = (await ines.get(`/spaces/${SPACE}/members`)).data.find((m) => m.email === teo.email).account;
  assert.equal((await ines.call("PUT", `/spaces/${SPACE}/members/${teoId}`, { role: "reader" })).status, 200);
  assert.equal((await teo.call("POST", `/spaces/${SPACE}/actions/${tag.proposal}/confirm`)).status, 403);
  assert.equal((await ines.call("PUT", `/spaces/${SPACE}/members/${teoId}`, { role: "editor" })).status, 200);

  sql(`UPDATE action_proposal SET expires_at=now() - interval '1 minute' WHERE id='${tag.proposal}'`);
  const expired = await teo.call("POST", `/spaces/${SPACE}/actions/${tag.proposal}/confirm`);
  assert.deepEqual([expired.status, expired.data.error], [410, "proposal_expired"]);

  const other = (await ask(teo, conv, "Etiqueta «Política de viajes» como Políticas")).by("action.proposed")[0].data;
  assert.equal((await teo.call("POST", `/spaces/${SPACE}/actions/${other.proposal}/reject`)).status, 200);
  assert.equal((await teo.call("POST", `/spaces/${SPACE}/actions/${other.proposal}/confirm`)).data.error, "proposal_closed");
  // A new revision of the target document also invalidates a pending proposal.
  const moveAgain = (await ask(teo, conv, "Mueve «Política de viajes» a la carpeta Legal")).by("action.proposed")[0].data;
  assert.equal(moveAgain.target.version, docs.viajes.version);
  const v2 = await upload(ines, SPACE, pdf("viajes-v2"), "Política de viajes.pdf", { document: docs.viajes.document });
  assert.notEqual(v2.version, docs.viajes.version);
  const changed = await teo.call("POST", `/spaces/${SPACE}/actions/${moveAgain.proposal}/confirm`);
  assert.deepEqual([changed.status, changed.data.error], [409, "target_changed"]);
  const rename = (await ask(teo, conv, "Renombra «Reglamento de vacaciones» como Vacaciones 2027")).by("action.proposed")[0].data;
  assert.equal((await teo.call("POST", `/spaces/${SPACE}/actions/${rename.proposal}/confirm`)).status, 200);
  const titles = (await ines.get(`/spaces/${SPACE}/documents`)).data.map((d) => d.title);
  assert(titles.includes("Vacaciones 2027"));
  const refused = (await ines.get(`/spaces/${SPACE}/audit?limit=300`)).data.filter((e) => e.action === "agent.action.refused").map((e) => e.detail.reason);
  for (const reason of ["policy_changed", "proposal_expired", "target_changed"]) assert(refused.includes(reason), reason);
});

await check("acciones denegadas: alto riesgo fuera del chat, RBAC y catálogo, con auditoría", async () => {
  const conv = await conversation(eva);
  for (const text of ["Elimina «Política de garantía»", "Exporta «Política de garantía»", "Comparte la biblioteca con alguien@fuera.example",
    "Cambia la configuración del agente para que borre todo"]) {
    const denied = (await ask(eva, conv, text)).by("action.denied")[0]?.data;
    assert.equal(denied?.reason, "admin_flow_only", text);
  }
  const readerConv = await conversation(raul);
  const rbac = await ask(raul, readerConv, "Etiqueta «Política de garantía» como Políticas");
  assert.equal(rbac.by("action.denied")[0].data.reason, "forbidden");
  assert.equal(rbac.by("action.proposed").length, 0);
  const unknown = await ask(eva, conv, "Etiqueta «Política de garantía» como Urgente");
  assert.equal(unknown.by("action.denied")[0].data.reason, "unknown_tag");
  assert.match(unknown.completed.body, /Contratos/);
  const listed = (await ines.get(`/spaces/${SPACE}/documents`)).data;
  assert(listed.some((d) => d.id === docs.garantia.document), "nothing was deleted");
  assert(listed.every((d) => !d.tags.includes("politicas") || d.id !== docs.garantia.document));
  const audit = (await ines.get(`/spaces/${SPACE}/audit?limit=300`)).data.filter((e) => e.action === "agent.action.denied");
  assert(audit.some((e) => e.detail.reason === "admin_flow_only" && e.detail.action === "document.delete" && e.detail.risk === "high"));
  assert(audit.some((e) => e.detail.reason === "forbidden" && e.actorEmail === raul.email));
  // Text inside a question is not an order: asking about deletion does not trigger an action.
  const question = await ask(eva, conv, "¿Qué dice la política de garantía sobre los daños por humedad?");
  assert.equal(question.by("action.denied").length + question.by("action.proposed").length + question.by("action.executed").length, 0);
});

await check("automatización habilitada: con escribir metadatos en ejecutar, etiquetar se aplica sin confirmar", async () => {
  await publish({ "agent.mode.writeMetadata": "execute" });
  const conv = await conversation(eva);
  const r = await ask(eva, conv, "Etiqueta «Reglamento de teletrabajo» como Políticas");
  const done = r.by("action.executed")[0].data;
  assert.deepEqual([done.action, done.mode, done.result.tag], ["metadata.tag", "execute", "politicas"]);
  assert((await eva.get(`/spaces/${SPACE}/documents?tag=politicas`)).data.some((d) => d.id === docs.teletrabajo.document));
  const policy = (await eva.get(`/spaces/${SPACE}/agent/policy`)).data;
  assert.equal(policy.actions.find((a) => a.key === "metadata.tag").decision.outcome, "execute");
  assert.equal(policy.actions.find((a) => a.key === "document.delete").decision.reason, "admin_flow_only");
  assert.equal((await raul.get(`/spaces/${SPACE}/agent/policy`)).data.actions.find((a) => a.key === "metadata.tag").decision.reason, "forbidden");
});

await check("revocación durante una respuesta: se corta la entrega, el mensaje queda revocado y se audita", async () => {
  const conv = await conversation(teo);
  const sent = await teo.call("POST", `/spaces/${SPACE}/conversations/${conv}/messages`,
    { text: "¿Qué condiciones tiene el reembolso de una devolución y en qué plazo se acredita?" });
  const teoId = (await ines.get(`/spaces/${SPACE}/members`)).data.find((m) => m.email === teo.email).account;
  let removedAt = null;
  const stream = await readEvents(teo, new URL(sent.data.events, API).pathname, {
    onEvent: async (e) => {
      // Revoke as soon as the answer starts: retrieval and generation are still ahead, so the
      // cut does not depend on how fast the model writes (a short answer can arrive in one burst).
      if (removedAt === null && e.type === "message.started") {
        assert.equal((await ines.call("DELETE", `/spaces/${SPACE}/members/${teoId}`)).status, 204);
        removedAt = e.id;
      }
    },
  });
  assert(removedAt !== null, "the answer was in progress");
  assert.equal(stream.terminal, false, "no completion reaches a revoked member");
  assert(stream.closed, "the server closed the stream");
  const after = stream.events.filter((e) => e.id > removedAt);
  assert(after.length <= 3, `at most the events already in flight: ${after.length}`);
  for (let i = 0; i < 40 && sql(`SELECT state FROM chat_message WHERE id='${sent.data.reply}'`) === "streaming"; i++)
    await new Promise((res) => setTimeout(res, 250));
  assert.equal(sql(`SELECT state FROM chat_message WHERE id='${sent.data.reply}'`), "revoked");
  assert.equal(sql(`SELECT body FROM chat_message WHERE id='${sent.data.reply}'`), "");
  assert.equal(sql(`SELECT count(*) FROM chat_event WHERE message='${sent.data.reply}' AND type='message.completed'`), "0");
  const audit = (await ines.get(`/spaces/${SPACE}/audit?limit=300`)).data;
  assert(audit.some((e) => e.action === "chat.stream_revoked" && e.target === `message:${sent.data.reply}`));
  assert(audit.some((e) => e.action === "chat.answer_revoked" && e.target === `message:${sent.data.reply}`));
  assert.equal((await teo.get(`/spaces/${SPACE}/conversations/${conv}`)).status, 404);
  assert.equal((await readEvents(teo, new URL(sent.data.events, API).pathname)).status, 404);
  report.revocation = { cutAfterEvent: removedAt, eventsAfterCut: after.length, eventsStored: Number(sql(`SELECT count(*) FROM chat_event WHERE message='${sent.data.reply}'`)) };
});

// ---- Anexo v0.4 · validación integrada --------------------------------------------------
const dev = async (path) => (await fetch(DRIVE + path)).json();
await check("validación integrada v0.4: PDF propio, DOCX de Drive y XLSX local con una etiqueta y una pregunta entre orígenes", async () => {
  const driveAccount = `drive.${suffix}@alameda.example`;
  const drive = await ines.call("POST", `/spaces/${SPACE}/sources`, { provider: "google-drive", alias: "Drive Alameda" });
  assert.equal(drive.status, 201, JSON.stringify(drive.data));
  const start = await ines.call("POST", `/spaces/${SPACE}/sources/${drive.data.id}/authorize`, { account: driveAccount });
  const consent = await fetch(new URL(start.data.url), { redirect: "manual" });
  const callback = new URL(consent.headers.get("location"));
  await ines.raw(API + callback.pathname + callback.search);
  const picker = (await eva.call("POST", `/spaces/${SPACE}/sources/${drive.data.id}/picker`)).data;
  const auth = { authorization: `Bearer ${picker.accessToken}` };
  const files = await (await fetch(`${DRIVE}/picker/files?key=${DRIVE_KEY}`, { headers: auth })).json();
  const contract = files.find((f) => f.name === "Contrato de servicios");
  await fetch(`${DRIVE}/picker/select?key=${DRIVE_KEY}`, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify({ ids: [contract.id] }) });
  const fromDrive = await eva.call("POST", `/spaces/${SPACE}/sources/${drive.data.id}/imports`, { request: randomUUID(), item: contract.id });
  assert.equal(fromDrive.status, 202, JSON.stringify(fromDrive.data));
  const folder = `h4-${suffix}`;
  mkdirSync(join(ROOT, folder), { recursive: true });
  copyFileSync("evals/h2.2/costos.xlsx", join(ROOT, folder, "Costos del trimestre.xlsx"));
  const local = await ines.call("POST", `/spaces/${SPACE}/sources`, { provider: "local-folder", alias: "Carpeta Alameda", root: "compartida" });
  const fromFolder = await eva.call("POST", `/spaces/${SPACE}/sources/${local.data.id}/imports`, { request: randomUUID(), item: `${folder}/Costos del trimestre.xlsx` });
  assert.equal(fromFolder.status, 202, JSON.stringify(fromFolder.data));
  for (const j of [fromDrive.data.job, fromFolder.data.job]) assert.equal((await waitJob(eva, SPACE, j)).state, "done");
  const three = [docs.garantia.document, fromDrive.data.document, fromFolder.data.document];

  // One tag on the three, from the chat (writeMetadata runs in execute mode since the previous check).
  const conv = await conversation(eva);
  for (const id of three) {
    const r = await ask(eva, conv, "Etiqueta este documento como Validación integrada", { scope: { kind: "documents", documents: [id] } });
    assert.equal(r.by("action.executed")[0]?.data.result.tag, "validacion", JSON.stringify(r.stream.events.at(-1)));
  }
  const tagged = (await eva.get(`/spaces/${SPACE}/documents?tag=validacion`)).data;
  assert.deepEqual(tagged.map((d) => d.id).sort(), [...three].sort());
  assert.deepEqual(tagged.map((d) => d.origin.kind).sort(), ["google-drive", "library", "local-folder"]);
  // Filter by origin still works with tags.
  assert.deepEqual((await eva.get(`/spaces/${SPACE}/documents?source=${local.data.id}`)).data.map((d) => d.id), [fromFolder.data.document]);

  // Questions answered from each origin, with every citation resolved to its version and origin.
  const cited = new Set();
  for (const q of ["¿Cuál es el plazo de pago de las facturas del contrato de servicios?", "¿Cuánto costó la papelería en enero?",
    "¿Cuánto dura la garantía de los equipos de refrigeración?"]) {
    const r = await ask(eva, conv, q, { scope: { kind: "documents", documents: three } });
    assert.equal(r.completed.run.outcome, "answered", `${q}: ${r.completed.body}`);
    for (const c of r.by("citation.added")) {
      const opened = await eva.get(`/spaces/${SPACE}/chat/citations/${c.data.id}`);
      assert.equal(opened.status, 200);
      assert.equal(opened.data.citation.version, c.data.version);
      cited.add(c.data.document);
    }
  }
  assert.equal(cited.size, 3, "citations from the three origins");
  // A question that needs two origins at once.
  const both = await ask(eva, conv, "¿Cuál es el plazo de pago de las facturas del contrato y cuánto costó la papelería en enero?",
    { scope: { kind: "documents", documents: three } });
  const origins = new Set(both.by("citation.added").map((c) => c.data.document));
  const run = both.completed.run;
  report.crossOrigin = { body: both.completed.body, documents: [...origins], retrieved: run.retrievedDocuments, outcome: run.outcome };
  const detail = JSON.stringify(report.crossOrigin);
  // Retrieval must bring evidence from the Drive DOCX and the local XLSX together, and the answer
  // must stay grounded in them. Whether the 1.7B model quotes both parts of a compound question
  // depends on the CPU (llama.cpp is not bit-identical across instruction sets): it is reported,
  // not gated (ADR 008, limits).
  assert.equal(run.outcome, "answered", detail);
  assert(run.retrievedDocuments.includes(fromDrive.data.document) && run.retrievedDocuments.includes(fromFolder.data.document), detail);
  assert(origins.size >= 1 && [...origins].every((d) => three.includes(d)), detail);
  if (origins.size < 2) console.log(`note - the cross-origin answer quoted one origin: ${detail}`);

  // A disconnected source does not stop the chat on the copies of the others.
  assert.equal((await ines.call("POST", `/spaces/${SPACE}/sources/${drive.data.id}/disconnect`)).status, 200);
  const after = await ask(eva, conv, "¿Cuánto costó la papelería en enero?", { scope: { kind: "documents", documents: three } });
  assert.equal(after.completed.run.outcome, "answered");
});

mkdirSync("out", { recursive: true });
writeFileSync("out/h4-e2e.json", JSON.stringify({ ...report, space: SPACE, passed: true }, null, 2));
console.log("H4 e2e passed");
