// R2 exit validation: retrieval traces and feedback on chat answers. Runs with the lexical double
// and the extractive answer (no models), like h2.mjs (API, Compose worker with its job loop).
//   node apps/api/e2e/r2.mjs
// Each answer keeps the candidates the retrieval looked at, with rank, similarity, what the
// generator received and what was cited; only the person who asked reads it. They mark the
// answer correct or incorrect; owner and admin export the marked answers as evaluation cases
// (JSON Lines) and evals/r2/replay.mjs runs them again. Documents in the trash never show in a
// trace or a case. Writes out/r2.json.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { API, PSQL, run, Client, cli, invite, accept, checker, readEvents, upload } from "./lib.mjs";
import { parseCases, replay } from "../../../evals/r2/replay.mjs";

const report = { checks: [] };
const check = checker(report);
const sql = (query) => run(`${PSQL} -c "${query}"`).trim();
const suffix = randomUUID().slice(0, 8);
const users = Object.fromEntries(
  [["ana", "norte"], ["eli", "norte"], ["eva", "norte"], ["rui", "norte"], ["sol", "sur"]].map(([n, d]) => [n, new Client(`${n}.${suffix}@${d}.example`)]),
);
const { ana, eli, eva, rui, sol } = users;
const norte = cli(`--space-name "Trazas Norte ${suffix}" --email ${ana.email} --role owner`);
const sur = cli(`--space-name "Trazas Sur ${suffix}" --email ${sol.email} --role owner`);
const NORTE = norte.space, SUR = sur.space;
for (const u of Object.values(users)) await u.login();
assert.equal((await accept(ana, norte.token)).status, 200);
assert.equal((await accept(sol, sur.token)).status, 200);
for (const [u, role] of [[eli, "admin"], [eva, "editor"], [rui, "reader"]])
  assert.equal((await accept(u, (await invite(ana, NORTE, u.email, role)).token)).status, 200);

// Bytes after %%EOF keep the PDF valid and give each upload its own hash.
const pdf = (name) => Buffer.concat([readFileSync(`evals/h3/${name}.pdf`), Buffer.from(`\n% ${randomUUID()}\n`)]);
const docs = {};
for (const [key, title] of [["garantia", "Política de garantía.pdf"], ["viajes", "Política de viajes.pdf"], ["vacaciones", "Reglamento de vacaciones.pdf"]])
  docs[key] = (await upload(ana, NORTE, pdf(`${key}-v1`), title)).document;
await upload(sol, SUR, pdf("garantia-v1"), "Política de garantía.pdf");
assert.equal((await ana.call("PUT", `/spaces/${NORTE}/catalogs/tags/politicas`, { label: "Políticas" })).status, 200);

async function conversation(client, space = NORTE) {
  const r = await client.call("POST", `/spaces/${space}/conversations`, {});
  assert.equal(r.status, 201, JSON.stringify(r.data));
  return r.data.id;
}
async function ask(client, conv, text, space = NORTE) {
  const sent = await client.call("POST", `/spaces/${space}/conversations/${conv}/messages`, { text });
  assert.equal(sent.status, 202, JSON.stringify(sent.data));
  const s = await readEvents(client, new URL(sent.data.events, API).pathname);
  const completed = s.events.find((e) => e.type === "message.completed")?.data;
  assert(completed, JSON.stringify(s.events.at(-1)));
  return { reply: sent.data.reply, conv, completed, citations: s.events.filter((e) => e.type === "citation.added").map((e) => e.data) };
}
const path = (a, suffix = "trace") => `/spaces/${NORTE}/conversations/${a.conv}/messages/${a.reply}/${suffix}`;
const audit = async () => (await ana.get(`/spaces/${NORTE}/audit?limit=500`)).data;
const state = {};

await check("cada respuesta guarda su recuperación: rango, similitud, qué recibió el modelo y qué se citó", async () => {
  state.conv = await conversation(eva);
  const a = (state.answered = await ask(eva, state.conv, "¿Cuánto dura la garantía de los equipos de refrigeración?"));
  assert.equal(a.completed.run.outcome, "answered");
  const t = await eva.get(path(a));
  assert.equal(t.status, 200, JSON.stringify(t.data));
  const trace = t.data;
  assert.equal(trace.format, "foliotrace-eval-case-v1");
  assert.equal(trace.question, "¿Cuánto dura la garantía de los equipos de refrigeración?");
  assert.equal(trace.outcome, "answered");
  assert(trace.retrieved.length > 0);
  assert.equal(trace.retrieved.length, a.completed.run.candidates, "every candidate is recorded");
  assert.equal(Number(sql(`SELECT count(*) FROM chat_retrieval WHERE message='${a.reply}'`)), trace.retrieved.length);
  assert.deepEqual(trace.retrieved.map((r) => r.rank), trace.retrieved.map((_, i) => i + 1), "ranks in order");
  for (let i = 1; i < trace.retrieved.length; i++)
    assert(trace.retrieved[i - 1].similarity >= trace.retrieved[i].similarity, "ranked by similarity");
  const offered = trace.retrieved.filter((r) => r.reason === "offered");
  assert.equal(offered.length, a.completed.run.retrieved, "offered = what the generator received");
  assert.deepEqual(offered.map((r) => r.n).sort((x, y) => x - y), offered.map((_, i) => i + 1));
  const floor = trace.settings.retrieval.minSimilarity;
  for (const r of trace.retrieved) {
    assert.equal(r.n === null, r.reason !== "offered");
    if (r.reason === "below_floor") assert(r.similarity < floor);
    else assert(r.similarity >= floor);
    assert(r.text.length > 0 && r.title);
  }
  // Cited candidates are exactly the citations of the stream, and only among the offered ones.
  const cited = trace.retrieved.filter((r) => r.cited);
  assert.deepEqual(cited.map((r) => r.fragment).sort(), a.citations.map((c) => c.fragment).sort());
  assert(cited.every((r) => r.reason === "offered" && a.citations.some((c) => c.id === r.citation && c.n === r.n)));
  assert(cited.every((r) => r.document === docs.garantia));
  assert.deepEqual(trace.citations.map((c) => c.id), a.citations.map((c) => c.id));
  assert.equal(trace.settings.embedder, "folio-lexical-hash-v1");
  assert.equal(trace.settings.generator, null, "extractive answer");
  assert.equal(trace.hidden, 0);
  assert.equal(trace.feedback, null);
  assert.equal(trace.kind, null);
  report.trace = { candidates: trace.retrieved.length, offered: offered.length, cited: cited.length, reasons: trace.retrieved.map((r) => r.reason) };
});

await check("la traza es privada de quien preguntó: ni administración ni otro espacio la leen", async () => {
  const a = state.answered;
  assert.equal((await eli.get(path(a))).status, 404, "admin of the space");
  assert.equal((await ana.get(path(a))).status, 404, "owner of the space");
  assert.equal((await eli.call("PUT", path(a, "feedback"), { verdict: "incorrect" })).status, 404);
  assert.equal((await sol.get(path(a))).status, 404, "not a member");
  assert.equal((await sol.get(`/spaces/${SUR}/conversations/${a.conv}/messages/${a.reply}/trace`)).status, 404, "unknown in Sur");
  assert.equal((await eva.get(`/spaces/${NORTE}/conversations/${randomUUID()}/messages/${a.reply}/trace`)).status, 404, "wrong conversation");
});

await check("marcar correcta o incorrecta: solo respuestas a preguntas, valores válidos y auditoría sin contenido", async () => {
  const a = state.answered;
  assert.equal((await eva.call("PUT", path(a, "feedback"), { verdict: "quizás" })).data.error, "invalid_verdict");
  assert.equal((await eva.call("PUT", path(a, "feedback"), { verdict: "correct", note: "x".repeat(1001) })).status, 422);
  // An agent action is not an answer to a question.
  const action = await ask(eva, state.conv, "Etiqueta «Política de garantía» como Políticas");
  assert.equal(action.completed.run.intent, "metadata.tag");
  const refused = await eva.call("PUT", path(action, "feedback"), { verdict: "correct" });
  assert.deepEqual([refused.status, refused.data.error], [409, "not_evaluable"]);

  const ok = await eva.call("PUT", path(a, "feedback"), { verdict: "correct" });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.deepEqual([ok.data.kind, ok.data.expectation, ok.data.feedback.verdict], ["respondida", "answer_citing_same_documents", "correct"]);
  // Marking again changes the verdict, it does not add a second one.
  const changed = await eva.call("PUT", path(a, "feedback"), {
    verdict: "incorrect", expected: "Dos años desde la entrega", note: "Prueba de cambio de valoración",
  });
  assert.deepEqual([changed.data.kind, changed.data.feedback.expected], ["respuesta_incorrecta", "Dos años desde la entrega"]);
  assert.equal(Number(sql(`SELECT count(*) FROM chat_feedback WHERE message='${a.reply}'`)), 1);
  assert.equal((await eva.call("PUT", path(a, "feedback"), { verdict: "correct" })).data.kind, "respondida");
  // The conversation shows the verdict again after a reload.
  const conv = (await eva.get(`/spaces/${NORTE}/conversations/${state.conv}`)).data;
  assert.equal(conv.messages.find((m) => m.id === a.reply).feedback, "correct");
  // The audit records the verdict, never the question, note or answer.
  const events = (await audit()).filter((e) => e.action === "chat.feedback" && e.target === `message:${a.reply}`);
  assert.equal(events.length, 3);
  assert(!JSON.stringify(events).includes("refrigeración") && !JSON.stringify(events).includes("Dos años"));
});

await check("una abstención también es un caso: correcta (sin evidencia) o indebida", async () => {
  const q = await ask(eva, state.conv, "¿Cuál es la contraseña del wifi del piso doce?");
  state.abstained = q;
  const trace = (await eva.get(path(q))).data;
  report.abstention = { outcome: q.completed.run.outcome, candidates: trace.retrieved.length, offered: trace.retrieved.filter((r) => r.n).length };
  if (q.completed.run.outcome === "insufficient") {
    assert.equal(trace.citations.length, 0);
    assert(trace.retrieved.every((r) => !r.cited));
    const marked = await eva.call("PUT", path(q, "feedback"), { verdict: "correct" });
    assert.deepEqual([marked.data.kind, marked.data.expectation], ["sin_evidencia", "abstain"]);
  } else {
    // The lexical double found something above its floor: the person says the answer is wrong.
    const marked = await eva.call("PUT", path(q, "feedback"), { verdict: "incorrect", note: "No hay política de wifi" });
    assert.equal(marked.data.kind, "respuesta_incorrecta");
  }
});

await check("propietario y administración exportan los casos del espacio; editor y lector no; Sur no ve los de Norte", async () => {
  for (const client of [ana, eli]) {
    const r = await client.get(`/spaces/${NORTE}/evals/cases`);
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.total, 2);
    assert.equal(r.data.kinds.respondida, 1);
    assert(r.data.cases.every((c) => c.retrieved.every((x) => x.text === undefined)), "list without fragment text");
  }
  assert.equal((await eva.get(`/spaces/${NORTE}/evals/cases`)).status, 403);
  assert.equal((await rui.get(`/spaces/${NORTE}/evals/cases`)).status, 403);
  assert.equal((await sol.get(`/spaces/${NORTE}/evals/cases`)).status, 404);
  assert.equal((await sol.get(`/spaces/${SUR}/evals/cases`)).data.total, 0);
  assert.equal((await ana.get(`/spaces/${NORTE}/evals/cases?verdict=correct`)).data.cases.some((c) => c.id === state.answered.reply), true);
  assert.equal((await ana.get(`/spaces/${NORTE}/evals/cases?verdict=talvez`)).status, 422);

  const file = await eli.raw(`${API}/api/app/spaces/${NORTE}/evals/cases?format=jsonl`);
  assert.equal(file.status, 200);
  assert.match(file.headers.get("content-type"), /application\/x-ndjson/);
  assert.match(file.headers.get("content-disposition"), /attachment; filename="casos-\d{8}\.jsonl"/);
  const text = await file.text();
  assert(text.includes("¿Cuánto dura la garantía"), "accents kept readable");
  const cases = parseCases(text);
  assert.equal(cases.length, 2);
  const answered = cases.find((c) => c.id === state.answered.reply);
  assert(answered.retrieved.every((x) => x.text.length > 0), "export carries the fragment text");
  assert.equal(answered.question, "¿Cuánto dura la garantía de los equipos de refrigeración?");
  state.cases = cases;
  mkdirSync("out", { recursive: true });
  writeFileSync("out/r2-casos.jsonl", text);
  assert((await audit()).some((e) => e.action === "evals.exported" && e.detail?.cases === 2));
});

await check("la repetición de casos (evals/r2/replay.mjs) vuelve a responder igual con el mismo índice", async () => {
  const result = await replay(eva, NORTE, state.cases);
  report.replay = { total: result.total, pass: result.pass, byKind: result.byKind };
  const correct = result.rows.find((r) => r.case === state.answered.reply);
  assert.equal(correct.pass, true, JSON.stringify(correct));
  assert.deepEqual(correct.after.documents, [docs.garantia]);
  // The replay itself left new traces, without feedback (it is not a case until someone marks it).
  const t = await eva.get(`/spaces/${NORTE}/conversations/${result.conversation}/messages/${correct.after.message}/trace`);
  assert.equal(t.status, 200);
  assert(t.data.retrieved.length > 0 && t.data.feedback === null);
});

await check("los documentos en la papelera no aparecen en trazas ni casos, y vuelven al restaurar", async () => {
  const a = state.answered;
  const before = (await eva.get(path(a))).data;
  const fromGarantia = before.retrieved.filter((r) => r.document === docs.garantia).length;
  assert(fromGarantia > 0);
  assert.equal((await ana.call("DELETE", `/spaces/${NORTE}/documents/${docs.garantia}`)).status, 200);
  const hidden = (await eva.get(path(a))).data;
  assert(hidden.retrieved.every((r) => r.document !== docs.garantia));
  assert.equal(hidden.hidden, fromGarantia);
  assert.equal(hidden.citations.length, 0);
  assert(!JSON.stringify(hidden.retrieved).includes("Política de garantía"));
  const exported = (await ana.get(`/spaces/${NORTE}/evals/cases`)).data.cases.find((c) => c.id === a.reply);
  assert.equal(exported.hidden, fromGarantia);
  assert(!JSON.stringify(exported.retrieved).includes(docs.garantia));
  assert.equal((await ana.call("POST", `/spaces/${NORTE}/trash/${docs.garantia}/restore`)).status, 200);
  const back = (await eva.get(path(a))).data;
  assert.equal(back.hidden, 0);
  assert.deepEqual(back.retrieved.map((r) => r.fragment), before.retrieved.map((r) => r.fragment));
});

await check("quitar la valoración saca la respuesta de los casos; perder el acceso cierra la traza", async () => {
  const q = state.abstained;
  assert.equal((await eva.call("DELETE", path(q, "feedback"))).status, 204);
  assert.equal((await eva.call("DELETE", path(q, "feedback"))).status, 404);
  assert.equal((await ana.get(`/spaces/${NORTE}/evals/cases`)).data.total, 1);
  assert((await audit()).some((e) => e.action === "chat.feedback_removed" && e.target === `message:${q.reply}`));
  // Removing the member: their trace and their verdicts are no longer reachable by them.
  const members = (await ana.get(`/spaces/${NORTE}/members`)).data;
  const evaId = members.find((m) => m.email === eva.email).account;
  assert.equal((await ana.call("DELETE", `/spaces/${NORTE}/members/${evaId}`)).status, 204);
  assert.equal((await eva.get(path(state.answered))).status, 404);
  assert.equal((await eva.call("PUT", path(state.answered, "feedback"), { verdict: "incorrect" })).status, 404);
  // The case already shared with the administration stays (marked before the removal).
  assert.equal((await ana.get(`/spaces/${NORTE}/evals/cases`)).data.total, 1);
});

mkdirSync("out", { recursive: true });
writeFileSync("out/r2.json", JSON.stringify(report, null, 1));
console.log(`r2: ${report.checks.length} checks passed`);
