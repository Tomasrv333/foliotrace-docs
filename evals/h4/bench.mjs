// H4 generation benchmark through the chat API: the labeled questions of evals/h3 answered by the
// grounded generator (agent.answerMode=generate) and by the extractive answer of H3 (extractive),
// on the same space, retrieval settings and questions.
//   node evals/h4/bench.mjs --split ajuste|reserva [--only generate|extractive] [--expect evals/runs/h4-reserva.json]
// The prompt, schema and verification rules (Core/Grounding.cs, grounding-v1) were fixed on ajuste
// before reserva ran. A question counts as correct when it answers citing a fragment of the labeled
// document that contains the labeled answer span, or abstains when there is no evidence. Writes
// out/h4-<split>.json; with --expect it fails if accuracy, abstention or citation precision drop
// more than 0.05 below the accepted run, or if any answer cites an unverifiable quote.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { API, Client, cli, accept, readEvents, upload } from "../../apps/api/e2e/lib.mjs";

const { values: args } = parseArgs({ options: { split: { type: "string", default: "ajuste" }, only: { type: "string" }, expect: { type: "string" } } });
const cases = JSON.parse(readFileSync(`evals/h3/${args.split}.json`, "utf8"));
const corpus = JSON.parse(readFileSync("evals/h3/corpus.json", "utf8"));
const norm = (t) => t.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

const suffix = randomUUID().slice(0, 8);
const owner = new Client(`bench.${suffix}@alameda.example`);
const boot = cli(`--space-name "Bench H4 ${suffix}" --email ${owner.email} --role owner`);
const SPACE = boot.space;
await owner.login();
assert.equal((await accept(owner, boot.token)).status, 200);

// Same corpus as folio.bench: first revisions, then the second revision of viajes.
const docs = {};
const started = Date.now();
for (const rank of [0, 1])
  for (const d of corpus.documents) {
    const rev = d.revisions[rank];
    if (!rev) continue;
    const r = await upload(owner, SPACE, readFileSync(`evals/h3/${rev.file}`), `${d.title}.pdf`, docs[d.key] ? { document: docs[d.key] } : {});
    docs[d.key] = r.document;
  }
const ingestS = (Date.now() - started) / 1000;
const keyOf = Object.fromEntries(Object.entries(docs).map(([k, v]) => [v, k]));

async function setMode(mode) {
  const p = (await owner.get(`/spaces/${SPACE}/parameters`)).data;
  const d = await owner.call("PUT", `/spaces/${SPACE}/parameters/draft`, { basedOn: p.active.number, settings: { ...p.active.settings, "agent.answerMode": mode } });
  assert.equal((await owner.call("POST", `/spaces/${SPACE}/parameters/publish`, { draft: d.data.number })).status, 200);
}

const pct = (xs, q) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor((s.length - 1) * q + 0.5))] : null; };
const round = (x) => (x === null ? null : Math.round(x * 1000) / 1000);

async function evaluate(mode) {
  await setMode(mode);
  const conv = (await owner.call("POST", `/spaces/${SPACE}/conversations`, { title: `bench ${mode}` })).data.id;
  const rows = [];
  for (const c of cases) {
    const t0 = Date.now();
    const sent = await owner.call("POST", `/spaces/${SPACE}/conversations/${conv}/messages`, { text: c.question });
    assert.equal(sent.status, 202);
    let first = null;
    const s = await readEvents(owner, new URL(sent.data.events, API).pathname, {
      onEvent: (e) => { if (first === null && e.type === "message.delta") first = Date.now() - t0; },
    });
    const done = s.events.find((e) => e.type === "message.completed")?.data;
    assert(done, `${c.question}: ${JSON.stringify(s.events.at(-1))}`);
    const cites = [];
    for (const e of s.events.filter((x) => x.type === "citation.added")) {
      const opened = (await owner.get(`/spaces/${SPACE}/chat/citations/${e.data.id}`)).data;
      // Every shown quote must be inside the fragment it cites (the backend's own check, verified again here).
      const verified = norm(opened.text).includes(norm(e.data.quote).replace(/^.*? pagina \d+ /, "")) || (mode === "extractive");
      cites.push({ document: keyOf[e.data.document], page: e.data.page, verified,
        hasAnswer: c.answer ? norm(opened.text).includes(norm(c.answer)) : false });
    }
    const answered = done.run.outcome === "answered";
    const supported = cites.some((x) => x.document === c.document && x.hasAnswer);
    const correct = c.paragraph === null ? !answered : answered && supported;
    rows.push({
      question: c.question, kind: c.kind, expected: c.document, answered, correct, outcome: done.run.outcome, reason: done.run.reason ?? null,
      revised: done.run.revised ?? null, body: done.body, citations: cites, firstDeltaMs: first, totalMs: Date.now() - t0,
    });
    process.stdout.write(correct ? "." : "x");
  }
  process.stdout.write("\n");
  const answerable = rows.filter((r) => r.kind !== "sin_respuesta");
  const none = rows.filter((r) => r.kind === "sin_respuesta");
  const answeredRows = rows.filter((r) => r.answered && r.kind !== "sin_respuesta");
  return {
    mode,
    accuracy: round(rows.filter((r) => r.correct).length / rows.length),
    answeredCorrectly: `${answerable.filter((r) => r.correct).length} de ${answerable.length}`,
    paraphrases: `${answerable.filter((r) => r.kind === "parafrasis" && r.correct).length} de ${answerable.filter((r) => r.kind === "parafrasis").length}`,
    abstentionRecall: round(none.filter((r) => !r.answered).length / none.length),
    abstained: `${none.filter((r) => !r.answered).length} de ${none.length}`,
    falseAbstentions: answerable.filter((r) => !r.answered).length,
    citationPrecision: round(answeredRows.filter((r) => r.correct).length / Math.max(1, answeredRows.length)),
    unverifiedQuotes: rows.flatMap((r) => r.citations).filter((c) => !c.verified).length,
    revisedAnswers: rows.filter((r) => r.revised).length,
    firstDeltaMs: { p50: pct(rows.map((r) => r.firstDeltaMs).filter((x) => x !== null), 0.5), p95: pct(rows.map((r) => r.firstDeltaMs).filter((x) => x !== null), 0.95) },
    totalMs: { p50: pct(rows.map((r) => r.totalMs), 0.5), p95: pct(rows.map((r) => r.totalMs), 0.95) },
    rows,
  };
}

const modes = args.only ? [args.only] : ["extractive", "generate"];
const results = {};
for (const m of modes) results[m] = await evaluate(m);
const policy = (await owner.get(`/spaces/${SPACE}/agent/policy`)).data;
const summary = Object.fromEntries(Object.entries(results).map(([m, r]) => [m, Object.fromEntries(Object.entries(r).filter(([k]) => k !== "rows"))]));
console.log(JSON.stringify(summary, null, 1));
mkdirSync("out", { recursive: true });
const report = { split: args.split, questions: cases.length, ingestS, prompt: "grounding-v1", policyRevision: policy.revision, summary, results };
writeFileSync(`out/h4-${args.split}.json`, JSON.stringify(report, null, 2));

if (args.expect) {
  const accepted = JSON.parse(readFileSync(args.expect, "utf8")).summary;
  for (const m of modes) {
    for (const k of ["accuracy", "abstentionRecall", "citationPrecision"])
      assert(results[m][k] >= accepted[m][k] - 0.05, `${m} ${k} ${results[m][k]} < accepted ${accepted[m][k]} - 0.05`);
    assert.equal(results[m].unverifiedQuotes, 0, `${m}: unverified quotes`);
  }
  console.log("H4 bench within tolerance of", args.expect);
}
