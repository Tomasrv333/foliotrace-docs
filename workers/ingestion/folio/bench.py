"""H3 benchmark: lexical, vector and hybrid retrieval on the same labeled questions.

    python -m folio.bench --evals /evals --out /out --split ajuste --tune \\
        --embedder qwen3-embedding-0.6b-f16=http://embed:8080 [--embedder ...] [--lexical-double]
    python -m folio.bench --evals /evals --out /out --split reserva \\
        --thresholds /evals/h3/umbrales.json --embedder ...

Each embedder gets its own workspace (only that workspace is reset). The corpus of evals/h3 is
ingested revision by revision; after the first revisions the version check emits citations
that must still resolve once the second revision is active.

`--tune` (only on ajuste) chooses the thresholds that maximize the share of correct outcomes
(answer with the labeled paragraph, or abstain when there is no evidence) and writes them to
<out>/h3-umbrales.json. They are committed as evals/h3/umbrales.json before reserva runs;
reserva only reads them and records their hash.

Metrics per embedder and method: Recall@1/3/5/10 and MRR on answerable questions, citation
precision (answered questions whose first citation is the labeled paragraph), abstention
recall (questions without evidence that abstain), false abstentions, accuracy, latency p50/p95
(question embedding + SQL) and ingestion time per page and per fragment.
"""
import argparse
import hashlib
import importlib.util
import json
import os
import platform
import statistics
import sys
import time
from pathlib import Path
from uuid import NAMESPACE_URL, uuid5

import psycopg

from . import retrieval
from .answer import resolve
from .embed import MODELS, HttpEmbedder, LexicalHashEmbedder, embed_many, embed_query
from .extract import crop_text, extract
from .store import Objects, ingest

METHODS = ("lexical", "vector", "hybrid")
KS = (1, 3, 5, 10)


def load_corpus(evals: Path):
    spec = importlib.util.spec_from_file_location("h3corpus", evals / "h3/corpus.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def ids(name: str, *parts) -> str:
    return str(uuid5(NAMESPACE_URL, "folio.h3/" + "/".join((name,) + parts)))


def norm(text: str) -> str:
    return " ".join(text.split())


def reset(conn, space: str):
    with conn.transaction():
        conn.execute("UPDATE document SET active_version=NULL WHERE space=%s", (space,))
        for table in ("fragment", "document_version"):
            conn.execute(f"DELETE FROM {table} WHERE space=%s", (space,))
        conn.execute("DELETE FROM document WHERE space=%s", (space,))
        conn.execute("DELETE FROM workspace WHERE id=%s", (space,))


def percentile(values, q):
    values = sorted(values)
    if not values:
        return None
    pos = (len(values) - 1) * q
    lo, hi = int(pos), min(int(pos) + 1, len(values) - 1)
    return values[lo] + (values[hi] - values[lo]) * (pos - lo)


class Run:
    def __init__(self, conn, objects, corpus, evals: Path, embedder):
        self.conn, self.objects, self.corpus, self.evals, self.embedder = conn, objects, corpus, evals, embedder
        self.space = ids(embedder.name)
        self.gold = {}  # (doc, paragraph) -> {revision label: fragment id}
        self.ingestion = []

    def ingest_revision(self, rank: int):
        """Ingest the rank-th revision of every document that has one."""
        for key, doc in self.corpus.DOCS.items():
            labels = list(doc["revisions"])
            if rank >= len(labels):
                continue
            label = labels[rank]
            path = self.evals / "h3" / f"{key}-{label}.pdf"
            started = time.perf_counter()
            blocks = extract(path)
            extracted = time.perf_counter()
            embed_many(self.embedder, [b.text for b in blocks])
            embedded = time.perf_counter()
            meta = ingest(self.conn, self.objects, self.embedder, space=self.space, doc=ids(self.embedder.name, key),
                          version=ids(self.embedder.name, key, label), label=label, title=doc["title"], source=path)
            pages = len(doc["revisions"][label])
            self.ingestion.append(dict(document=key, revision=label, pages=pages, fragments=meta["blocks"],
                                       extract_s=extracted - started, embed_s=embedded - extracted,
                                       total_s=time.perf_counter() - started))
            rows = self.conn.execute("SELECT id, body, page FROM fragment WHERE space=%s AND doc=%s AND version=%s",
                                     (self.space, ids(self.embedder.name, key), ids(self.embedder.name, key, label))).fetchall()
            for page, pid, text in self.corpus.paragraphs(doc, label):
                match = [str(r[0]) for r in rows if r[2] == page and norm(r[1]) == norm(text)]
                assert len(match) == 1, (key, label, pid)
                self.gold.setdefault((key, pid), {})[label] = match[0]

    def expected(self, case) -> str | None:
        if case["paragraph"] is None:
            return None
        return self.gold[(case["document"], case["paragraph"])][self.corpus.latest(case["document"])]

    def ask(self, question: str):
        """Rank once per method; time the question embedding and each SQL step."""
        t0 = time.perf_counter()
        qv = embed_query(self.embedder, question)
        t1 = time.perf_counter()
        n = retrieval.PARAMS["candidates"]
        lex = retrieval.lexical(self.conn, space=self.space, model=self.embedder.name, question=question, limit=n)
        t2 = time.perf_counter()
        vec = retrieval.vector(self.conn, self.embedder, space=self.space, question=question, limit=n, query_vector=qv)
        t3 = time.perf_counter()
        fused = retrieval.fuse(lex, vec)
        t4 = time.perf_counter()
        ranked = {m: retrieval.diversify(h, 10) for m, h in (("lexical", lex), ("vector", vec), ("hybrid", fused))}
        ranked["_raw"] = (lex, vec)
        ms = 1000.0
        latency = {"lexical": (t2 - t1) * ms, "vector": ((t1 - t0) + (t3 - t2)) * ms,
                   "hybrid": ((t1 - t0) + (t2 - t1) + (t3 - t2) + (t4 - t3)) * ms}
        return ranked, latency


def evaluate(run: Run, cases, thresholds_for) -> dict:
    """thresholds_for(method) -> thresholds dict or None (rank metrics only)."""
    rows = []
    for case in cases:
        ranked, latency = run.ask(case["question"])
        rows.append(dict(case=case, expected=run.expected(case), ranked=ranked, latency=latency))
    return {m: summarize(rows, m, thresholds_for(m)) for m in METHODS}, rows


def ranking(row, method, thresholds) -> list[dict]:
    w = (thresholds or {}).get("vector_weight", 1.0)
    if method != "hybrid" or w == 1.0:
        return row["ranked"][method]
    key = f"hybrid@{w}"
    if key not in row["ranked"]:
        lex, vec = row["ranked"]["_raw"]
        row["ranked"][key] = retrieval.diversify(retrieval.fuse(lex, vec, vector_weight=w), 10)
    return row["ranked"][key]


def outcome(row, method, thresholds):
    hits = ranking(row, method, thresholds)
    top = hits[0] if hits else None
    answered = retrieval.decide(method, top, thresholds)
    if row["expected"] is None:
        return answered, (not answered)
    return answered, answered and top["fragment"] == row["expected"]


def summarize(rows, method, thresholds) -> dict:
    rows = [dict(r, ranked=dict(r["ranked"], **{method: ranking(r, method, thresholds)})) for r in rows]
    answerable = [r for r in rows if r["expected"] is not None]
    missing = [r for r in rows if r["expected"] is None]
    out = {}
    for k in KS:
        out[f"recall@{k}"] = round(sum(r["expected"] in [h["fragment"] for h in r["ranked"][method][:k]]
                                       for r in answerable) / len(answerable), 4)
    rr = []
    for r in answerable:
        frags = [h["fragment"] for h in r["ranked"][method][:10]]
        rr.append(1 / (frags.index(r["expected"]) + 1) if r["expected"] in frags else 0)
    out["mrr@10"] = round(sum(rr) / len(rr), 4)
    for kind in ("literal", "parafrasis"):
        sub = [r for r in answerable if r["case"]["kind"] == kind]
        out[f"recall@1_{kind}"] = round(sum(r["ranked"][method][:1] != [] and r["ranked"][method][0]["fragment"] == r["expected"]
                                            for r in sub) / len(sub), 4) if sub else None
    lat = [r["latency"][method] for r in rows]
    out["latency_ms_p50"], out["latency_ms_p95"] = round(percentile(lat, .5), 2), round(percentile(lat, .95), 2)
    if thresholds is not None:
        results = [(r, *outcome(r, method, thresholds)) for r in rows]
        answered = [(r, ok) for r, a, ok in results if a]
        out["thresholds"] = thresholds
        out["accuracy"] = round(sum(ok for _, _, ok in results) / len(rows), 4)
        out["citation_precision"] = round(sum(ok for _, ok in answered) / len(answered), 4) if answered else None
        out["answered"] = len(answered)
        out["abstention_recall"] = round(sum(not a for r, a, _ in results if r["expected"] is None) / len(missing), 4)
        out["false_abstentions"] = sum(not a for r, a, _ in results if r["expected"] is not None)
        out["questions"] = len(rows)
    return out


def grid(rows, method):
    """Thresholds that maximize accuracy on these rows. Ties: higher citation precision, then
    the strictest thresholds (fewer unsupported answers on new data)."""
    rules = {"lexical": [None], "vector": [None], "hybrid": ["or", "and", "vector"]}[method]
    weights = [1.0, 2.0, 3.0, 5.0] if method == "hybrid" else [None]
    best = None
    for w in weights:
        tops = [h for r in rows for h in ranking(r, method, {"vector_weight": w or 1.0})[:1]]
        sims = sorted({h["similarity"] for h in tops if h.get("similarity") is not None} | {0.0, 1.01})
        lexs = sorted({h["lexical"] for h in tops} | {0.0, 1.01})
        for rule in rules:
            for s in (sims if method != "lexical" else [0.0]):
                for lx in (lexs if method != "vector" and rule != "vector" else [0.0]):
                    th = {"min_similarity": s, "min_lexical": lx}
                    if rule:
                        th["rule"] = rule
                    if w:
                        th["vector_weight"] = w
                    res = summarize(rows, method, th)
                    key = (res["accuracy"], res["citation_precision"] or 0, res["mrr@10"], s, lx)
                    if best is None or key > best[0]:
                        best = (key, th, sims, lexs)
    th, sims, lexs = dict(best[1]), best[2], best[3]
    # The best floor equals the lowest score it still accepts. Move it halfway down to the next
    # observed score so the same decision on ajuste does not hinge on a rounding of that score.
    for field, values in (("min_similarity", sims), ("min_lexical", lexs)):
        below = [v for v in values if v < th[field]]
        if below and 0 < th[field] <= 1:
            th[field] = round((th[field] + below[-1]) / 2, 4)
        elif field in th and th[field] not in (0.0, 1.01):
            th[field] = round(th[field], 4)
    return th


def version_check(run: Run, method: str, thresholds) -> dict:
    """Before the second revision: answer the questions of documents that will change and keep
    the citations. After it: each kept citation resolves to its own revision and text, and the
    same question now cites the new revision."""
    checks = []
    for doc, pid, answer, literal, _ in run.corpus.FACTS:
        labels = list(run.corpus.DOCS[doc]["revisions"])
        if len(labels) < 2:
            continue
        old_text = dict((p, t) for _, p, t in run.corpus.paragraphs(run.corpus.DOCS[doc], labels[0]))[pid]
        checks.append(dict(document=doc, paragraph=pid, question=literal, old_text=old_text,
                           new_answer=answer, changed=old_text != dict(
                               (p, t) for _, p, t in run.corpus.paragraphs(run.corpus.DOCS[doc], labels[-1]))[pid]))
    for c in checks:
        ranked, _ = run.ask(c["question"])
        hits = ranking({"ranked": ranked}, method, thresholds)
        top = hits[0] if hits else None
        c["before"] = dict(fragment=top and top["fragment"], version=top and top["version"],
                           answered=retrieval.decide(method, top, thresholds),
                           correct=top is not None and top["fragment"] == run.gold[(c["document"], c["paragraph"])][list(run.corpus.DOCS[c["document"]]["revisions"])[0]])
        c["citation"] = top and dict(workspace=run.space, document=ids(run.embedder.name, c["document"]),
                                     version=top["version"], fragment=top["fragment"], page=top["page"],
                                     region=top["location"]["region"])
    return checks


def version_recheck(run: Run, method: str, thresholds, checks) -> dict:
    passed = True
    for c in checks:
        resolved = resolve(run.conn, run.objects, c["citation"]) if c["citation"] else None
        c["old_citation_resolves"] = bool(resolved) and norm(resolved["text"]) == norm(c["old_text"])
        ranked, _ = run.ask(c["question"])
        hits = ranking({"ranked": ranked}, method, thresholds)
        top = hits[0] if hits else None
        latest = list(run.corpus.DOCS[c["document"]]["revisions"])[-1]
        c["after"] = dict(fragment=top and top["fragment"], version=top and top["version"],
                          correct=top is not None and top["fragment"] == run.gold[(c["document"], c["paragraph"])][latest],
                          text_has_new_value=top is not None and c["new_answer"] in norm(top["body"]))
        c["ok"] = c["before"]["correct"] and c["old_citation_resolves"] and c["after"]["correct"] and c["after"]["text_has_new_value"]
        passed &= c["ok"]
    return {"passed": passed, "cases": checks}


def rotated_check(run: Run, rows, method, thresholds) -> dict:
    """Questions whose evidence is on a page stored with /Rotate 90: the first candidate is
    that paragraph and its region, cropped from the stored PDF, contains the answer."""
    cases = []
    for r in rows:
        case = r["case"]
        if case["document"] is None or case["page"] not in run.corpus.DOCS[case["document"]]["rotated"]:
            continue
        hits = ranking(r, method, thresholds)
        top = hits[0] if hits else None
        answered = retrieval.decide(method, top, thresholds)
        text = ""
        if top:
            key = run.conn.execute("SELECT object_key FROM document_version WHERE space=%s AND doc=%s AND id=%s",
                                   (run.space, top["document"], top["version"])).fetchone()[0]
            text = crop_text(run.objects.path(key), top["page"], top["location"]["region"]) or ""
        # Geometry test: the first candidate is the labeled paragraph and its region, read back
        # from the stored PDF, holds the answer. Whether the answer step abstains is measured
        # by the abstention metrics, not here.
        ok = top is not None and top["fragment"] == r["expected"] and case["answer"] in norm(text)
        cases.append(dict(question=case["question"], kind=case["kind"], answered=answered,
                          page=top and top["page"], region=top and top["location"]["region"], crop=norm(text), ok=ok))
    return {"passed": bool(cases) and all(c["ok"] for c in cases), "cases": cases}


def missing_check(rows, method, thresholds) -> dict:
    cases = []
    for r in rows:
        if r["expected"] is not None:
            continue
        hits = ranking(r, method, thresholds)
        top = hits[0] if hits else None
        answered = retrieval.decide(method, top, thresholds)
        cases.append(dict(question=r["case"]["question"], abstained=not answered,
                          top_similarity=top and top.get("similarity"), top_lexical=top and top.get("lexical")))
    return {"abstained": sum(c["abstained"] for c in cases), "total": len(cases), "cases": cases}


def main(argv=None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--evals", type=Path, default=Path(os.environ.get("FOLIO_EVALS", "/evals")))
    ap.add_argument("--out", type=Path, default=Path("/out"))
    ap.add_argument("--objects", default=os.environ.get("FOLIO_OBJECTS", "/objects"))
    ap.add_argument("--split", choices=("ajuste", "reserva"), required=True)
    ap.add_argument("--embedder", action="append", default=[], help="model=url")
    ap.add_argument("--lexical-double", action="store_true", help="also run folio-lexical-hash-v1")
    ap.add_argument("--tune", action="store_true")
    ap.add_argument("--thresholds", type=Path)
    ap.add_argument("--memory", type=Path, help="JSON {model: MiB} measured outside the worker")
    ap.add_argument("--expect", type=Path, help="accepted report (evals/runs/h3-<split>.json): fail if the "
                    "selected option falls more than --tolerance below it or an exit check fails")
    ap.add_argument("--tolerance", type=float, default=0.03)
    args = ap.parse_args(argv)
    if args.tune and args.split != "ajuste":
        ap.error("thresholds are tuned only on ajuste")
    if args.split == "reserva" and not args.thresholds:
        ap.error("reserva needs the frozen thresholds (--thresholds)")
    frozen = json.loads(args.thresholds.read_text()) if args.thresholds else None

    corpus = load_corpus(args.evals)
    cases = json.loads((args.evals / "h3" / f"{args.split}.json").read_text())
    embedders = [LexicalHashEmbedder()] if args.lexical_double else []
    embedders += [HttpEmbedder(url, name) for name, url in (e.split("=", 1) for e in args.embedder)]
    objects = Objects(args.objects)
    report = {"split": args.split, "questions": len(cases),
              "kinds": {k: sum(c["kind"] == k for c in cases) for k in ("literal", "parafrasis", "sin_respuesta")},
              "retrieval": retrieval.PARAMS, "machine": {"cpus": os.cpu_count(), "platform": platform.platform()},
              "embedders": {}}
    if frozen:
        report["thresholds_file"] = {"sha256": hashlib.sha256(args.thresholds.read_bytes()).hexdigest(),
                                     "tuned_on": frozen.get("tuned_on")}
    memory = json.loads(args.memory.read_text()) if args.memory else {}
    tuned = {"tuned_on": {"split": "ajuste", "sha256": hashlib.sha256(
        (args.evals / "h3/ajuste.json").read_bytes()).hexdigest()}, "embedders": {}}
    with psycopg.connect(os.environ["DATABASE_URL"], autocommit=True) as conn:
        for embedder in embedders:
            run = Run(conn, objects, corpus, args.evals, embedder)
            reset(conn, run.space)
            run.ingest_revision(0)
            chosen = (frozen or {}).get("selected", {})
            check_method = chosen.get("method", "vector") if chosen.get("embedder") == embedder.name else "vector"
            check_th = (frozen or {}).get("embedders", {}).get(embedder.name, {}).get(check_method)
            pending = version_check(run, check_method, check_th or {"min_similarity": 0, "min_lexical": 0})
            run.ingest_revision(1)
            versions = version_recheck(run, check_method, check_th or {"min_similarity": 0, "min_lexical": 0}, pending)
            if frozen:
                th_for = lambda m: frozen["embedders"][embedder.name][m]  # noqa: E731
            else:
                th_for = lambda m: None  # noqa: E731
            metrics, rows = evaluate(run, cases, th_for)
            if args.tune:
                tuned["embedders"][embedder.name] = {m: grid(rows, m) for m in METHODS}
                for m in METHODS:
                    metrics[m] = summarize(rows, m, tuned["embedders"][embedder.name][m])
                # Operating points of the vector method: what each cosine floor trades.
                metrics["vector"]["operating_points"] = [
                    {k: summarize(rows, "vector", {"min_similarity": t, "min_lexical": 0})[k]
                     for k in ("thresholds", "accuracy", "citation_precision", "abstention_recall", "false_abstentions")}
                    for t in [round(0.40 + 0.05 * i, 2) for i in range(10)]]
            pages = sum(i["pages"] for i in run.ingestion)
            frags = sum(i["fragments"] for i in run.ingestion)
            embed_s = sum(i["embed_s"] for i in run.ingestion)
            entry = {
                "model": embedder.name, "dims": embedder.dims,
                "source": MODELS.get(embedder.name, {}).get("source", "deterministic test double"),
                "license": MODELS.get(embedder.name, {}).get("license"),
                "memory_mib": memory.get(embedder.name),
                "ingestion": {"pages": pages, "fragments": frags, "fragments_per_page": round(frags / pages, 2),
                              "extract_s_per_page": round(sum(i["extract_s"] for i in run.ingestion) / pages, 4),
                              "embed_s_per_page": round(embed_s / pages, 4),
                              "embed_ms_per_fragment": round(embed_s * 1000 / frags, 2)},
                "methods": metrics,
                "checks": {"versions": versions},
            }
            if frozen or args.tune:
                ths = (frozen or tuned)["embedders"][embedder.name]
                entry["checks"]["rotated"] = {m: rotated_check(run, rows, m, ths[m]) for m in METHODS}
                entry["checks"]["missing"] = {m: missing_check(rows, m, ths[m]) for m in METHODS}
            entry["answers"] = [
                dict(question=r["case"]["question"], kind=r["case"]["kind"], expected=r["expected"],
                     top={m: [dict(fragment=h["fragment"], page=h["page"], similarity=h["similarity"] and round(h["similarity"], 4),
                                   lexical=round(h["lexical"], 4), text=norm(h["body"])[:90]) for h in r["ranked"][m][:3]]
                          for m in METHODS}) for r in rows]
            if frozen or args.tune:
                ths = (frozen or tuned)["embedders"][embedder.name]
                for a, r in zip(entry["answers"], rows):
                    a["top"]["hybrid"] = [dict(fragment=h["fragment"], page=h["page"],
                                               similarity=h["similarity"] and round(h["similarity"], 4),
                                               lexical=round(h["lexical"], 4), text=norm(h["body"])[:90])
                                          for h in ranking(r, "hybrid", ths["hybrid"])[:3]]
            report["embedders"][embedder.name] = entry
            print(embedder.name, json.dumps({m: {k: v for k, v in metrics[m].items() if k != "thresholds"} for m in METHODS}),
                  file=sys.stderr)
    args.out.mkdir(parents=True, exist_ok=True)
    (args.out / f"h3-{args.split}.json").write_text(json.dumps(report, ensure_ascii=False, indent=1) + "\n")
    if args.tune:
        (args.out / "h3-umbrales.json").write_text(json.dumps(tuned, ensure_ascii=False, indent=1) + "\n")
    if args.expect:
        return gate(report, json.loads(args.expect.read_text()), frozen or {}, args.tolerance)
    return 0


def gate(report, accepted, frozen, tolerance) -> int:
    """Regression gate for CI: the selected embedder and method keep their accepted quality
    (CPU float differences move scores slightly, hence the tolerance) and the exit checks pass."""
    sel = frozen.get("selected") or {}
    name, method = sel.get("embedder"), sel.get("method")
    if name not in report["embedders"]:
        print(f"gate: selected embedder {name} was not run", file=sys.stderr)
        return 1
    now, before = report["embedders"][name], accepted["embedders"][name]
    failures = []
    for metric in ("recall@1", "recall@5", "accuracy", "citation_precision"):
        a, b = now["methods"][method][metric], before["methods"][method][metric]
        if a < b - tolerance:
            failures.append(f"{metric} {a} < accepted {b} - {tolerance}")
    for name_, check in (("versions", now["checks"]["versions"]), ("rotated", now["checks"]["rotated"][method])):
        if not check["passed"]:
            failures.append(f"check {name_} failed")
    result = {"selected": sel, "passed": not failures, "failures": failures,
              "metrics": {k: now["methods"][method][k] for k in ("recall@1", "recall@5", "accuracy", "citation_precision",
                                                                    "abstention_recall", "latency_ms_p50", "latency_ms_p95")}}
    print(json.dumps(result, ensure_ascii=False))
    return 0 if not failures else 1


if __name__ == "__main__":
    sys.exit(main())
