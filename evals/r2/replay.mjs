// R2: replays evaluation cases (answers marked correct or incorrect in the chat, exported from
// Evaluación as JSON Lines) against the chat API of a space, after a change of model, prompt or
// parameters, and reports which ones still behave as expected.
//   node evals/r2/replay.mjs --cases casos.jsonl --space <id> --email <member> [--strict] [--out out/r2-replay.json]
// Login goes through the simulated OIDC issuer (infra/oidc-dev.mjs), so this runs in development
// or on a staging copy of the space, never against production credentials.
// Expectations by kind (Core/Traces.cs, Feedback.Expectation):
//   respondida            -> answers citing at least one of the documents the accepted answer cited
//   sin_evidencia         -> abstains
//   abstencion_indebida   -> answers (the evidence was in the documents)
//   respuesta_incorrecta  -> the answer changed (different text or cited documents); a person reviews it
// With --strict the run fails if a correct case (respondida, sin_evidencia) no longer passes.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { API, Client, readEvents } from "../../apps/api/e2e/lib.mjs";

export const parseCases = (text) => text.split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));

const docsOf = (citations) => new Set(citations.map((c) => c.document));

/** Pure verdict of one replayed answer against its case. */
export function judge(c, outcome, body, cited) {
  const before = docsOf(c.citations ?? []);
  const after = new Set(cited);
  switch (c.expectation) {
    case "answer_citing_same_documents":
      return outcome === "answered" && [...after].some((d) => before.has(d));
    case "abstain":
      return outcome === "insufficient";
    case "answer":
      return outcome === "answered";
    case "different_answer":
      return outcome !== c.outcome || body.trim() !== (c.answer ?? "").trim() || [...after].sort().join() !== [...before].sort().join();
    default:
      return false;
  }
}

/** Asks every case again in a new conversation of `space` and judges the answers. */
export async function replay(client, space, cases) {
  const conv = await client.call("POST", `/spaces/${space}/conversations`, { title: "Repetición de casos" });
  assert.equal(conv.status, 201, JSON.stringify(conv.data));
  const rows = [];
  for (const c of cases) {
    const sent = await client.call("POST", `/spaces/${space}/conversations/${conv.data.id}/messages`, { text: c.question, scope: c.scope ?? undefined });
    assert.equal(sent.status, 202, JSON.stringify(sent.data));
    const s = await readEvents(client, new URL(sent.data.events, API).pathname);
    const done = s.events.find((e) => e.type === "message.completed")?.data;
    const cited = s.events.filter((e) => e.type === "citation.added").map((e) => e.data.document);
    const outcome = done?.run?.outcome ?? "failed";
    rows.push({
      case: c.id, kind: c.kind, expectation: c.expectation, question: c.question,
      before: { outcome: c.outcome, documents: [...docsOf(c.citations ?? [])] },
      after: { outcome, documents: [...new Set(cited)], message: sent.data.reply },
      pass: judge(c, outcome, done?.body ?? "", cited),
    });
  }
  const byKind = {};
  for (const r of rows) {
    byKind[r.kind] ??= { total: 0, pass: 0 };
    byKind[r.kind].total++;
    if (r.pass) byKind[r.kind].pass++;
  }
  return { conversation: conv.data.id, total: rows.length, pass: rows.filter((r) => r.pass).length, byKind, rows };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values: args } = parseArgs({
    options: { cases: { type: "string" }, space: { type: "string" }, email: { type: "string" }, strict: { type: "boolean" }, out: { type: "string", default: "out/r2-replay.json" } },
  });
  assert(args.cases && args.space && args.email, "--cases, --space and --email are required");
  const client = new Client(args.email);
  await client.login();
  const result = await replay(client, args.space, parseCases(readFileSync(args.cases, "utf8")));
  mkdirSync(dirname(args.out), { recursive: true });
  writeFileSync(args.out, JSON.stringify(result, null, 1));
  for (const [kind, k] of Object.entries(result.byKind)) console.log(`${kind}: ${k.pass}/${k.total}`);
  const regressions = result.rows.filter((r) => !r.pass && ["respondida", "sin_evidencia"].includes(r.kind));
  if (args.strict && regressions.length > 0) {
    console.error(`${regressions.length} correct case(s) regressed`);
    process.exit(1);
  }
}
