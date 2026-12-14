"""R3 follow-up: does retrieval use the per-model HNSW index, and what does it buy?

Seeds a scratch space with synthetic fragments (clustered random vectors, 195 per document, a
tenth of the documents in the trash and a fifth with an older inactive version, like
evals/scale/corpus.py does in volume), then compares, as folio_app with row level security:

- the retrieval query before this change (join first, ORDER BY distance, id),
- the query of apps/api/Core/VectorQuery.cs (served by the model's partial HNSW index),
- the same query with the exact distance (what the index approximates).

It records the plans, p50/p95 latency, how much of the exact top 10 the index returns, and how
long folio_vector_index (infra/018.sql) takes to build the index. The SQL mirrors VectorQuery.cs;
apps/api/Tests/VectorQueryTests.cs checks the real one. Vectors are synthetic, so the overlap is
not a quality measure (evals/runs/scale-500.json has it with EmbeddingGemma: 91-93 %).

    docker compose run --rm -e DATABASE_URL=$ADMIN_DSN -v ./evals:/evals worker \
        python /evals/scale/hnsw.py --fragments 97500 --out /evals/runs/scale-hnsw.json
"""
import argparse
import json
import random
import statistics
import time

import psycopg

SPACE = "00000000-0000-0000-0000-00000000a5c1"
PER_DOC = 195


def old_query(model):
    return ("SELECT f.id, 1 - (f.embedding <=> %(q)s::vector) FROM fragment f "
            "JOIN document d ON d.space=f.space AND d.id=f.doc AND d.active_version=f.version "
            "JOIN document_version v ON v.space=f.space AND v.doc=f.doc AND v.id=f.version "
            "WHERE f.space=%(s)s AND f.model=%(m)s AND v.state='ready' AND d.deleted_at IS NULL "
            "ORDER BY f.embedding <=> %(q)s::vector, f.id LIMIT %(k)s")


def new_query(model, dims, exact=False):
    distance = "f.embedding <=> %(q)s::vector" if exact else f"f.embedding::vector({dims}) <=> %(q)s::vector({dims})"
    nearest = (f"SELECT f.space, f.doc, f.version, f.id, {distance} AS distance FROM fragment f "
               f"WHERE f.space=%(s)s AND f.model='{model}' AND (SELECT true FROM document d "
               "JOIN document_version v ON v.space=d.space AND v.doc=d.id AND v.id=d.active_version "
               "LEFT JOIN source_item si ON si.space=d.space AND si.doc=d.id "
               "WHERE d.space=f.space AND d.id=f.doc AND d.active_version=f.version AND v.state='ready' "
               f"AND d.deleted_at IS NULL LIMIT 1) ORDER BY {distance} LIMIT %(k)s")
    return f"SELECT c.id, 1 - c.distance FROM ({nearest}) c ORDER BY c.distance, c.id"


def seed(conn, model, dims, fragments, clusters=300):
    docs = max(1, fragments // PER_DOC)
    conn.execute("SELECT setseed(0.7)")
    with conn.transaction():
        clear(conn)
        conn.execute("INSERT INTO workspace(id,name) VALUES (%s,'Banco HNSW')", (SPACE,))
        conn.execute(f"CREATE TEMP TABLE centers ON COMMIT DROP AS SELECT c, (SELECT array_agg(random()-0.5) "
                     f"FROM generate_series(1,{dims}) g WHERE g > c*0)::vector({dims}) v FROM generate_series(0,{clusters - 1}) c")
        conn.execute("CREATE TEMP TABLE docs ON COMMIT DROP AS SELECT n, md5(%(s)s||'d'||n)::uuid id, "
                     "md5(%(s)s||'v'||n)::uuid ver, md5(%(s)s||'o'||n)::uuid old FROM generate_series(0,%(n)s-1) n",
                     dict(s=SPACE, n=docs))
        conn.execute("INSERT INTO document(space,id,title) SELECT %s::uuid,id,'Doc '||n FROM docs", (SPACE,))
        conn.execute("INSERT INTO document_version(space,doc,id,sha256,object_key,provider,created_at) "
                     "SELECT %(s)s::uuid,id,ver,repeat('a',64),'k','upload',now() FROM docs UNION ALL "
                     "SELECT %(s)s::uuid,id,old,repeat('b',64),'k','upload',now()-interval '1 day' FROM docs WHERE n %% 5 = 1",
                     dict(s=SPACE))
        conn.execute("UPDATE document x SET active_version=d.ver, deleted_at=CASE WHEN d.n %% 10 = 3 THEN now() END "
                     "FROM docs d WHERE x.space=%s AND x.id=d.id", (SPACE,))
        conn.execute(
            "INSERT INTO fragment(space,doc,version,id,body,location,embedding,page,model,dims) "
            f"SELECT %(s)s::uuid, d.id, v.ver, md5(v.ver::text||'-'||i)::uuid, 'texto', '{{}}', (c.v + (SELECT array_agg((random()-0.5)*0.8) "
            f"FROM generate_series(1,{dims}) g WHERE g > i*0 + d.n*0)::vector({dims}))::vector, 1 + i/10, %(m)s, {dims} "
            "FROM docs d CROSS JOIN LATERAL (SELECT d.ver UNION ALL SELECT d.old WHERE d.n %% 5 = 1) v(ver), "
            f"generate_series(0,{PER_DOC - 1}) i, centers c WHERE c.c = (d.n * 7 + i) %% {clusters}",
            dict(s=SPACE, m=model))
    conn.execute("ANALYZE")
    return conn.execute("SELECT count(*) FROM fragment WHERE space=%s", (SPACE,)).fetchone()[0]


def clear(conn):
    for sql in ("DELETE FROM fragment WHERE space=%s", "UPDATE document SET active_version=NULL WHERE space=%s",
                "DELETE FROM document_version WHERE space=%s", "DELETE FROM document WHERE space=%s",
                "DELETE FROM workspace WHERE id=%s"):
        conn.execute(sql, (SPACE,))


def drop_index(conn, model, dims):
    row = conn.execute("SELECT name FROM vector_index WHERE model=%s AND dims=%s", (model, dims)).fetchone()
    if row:
        conn.execute(f'DROP INDEX IF EXISTS "{row[0]}"')
        conn.execute("DELETE FROM vector_index WHERE model=%s AND dims=%s", (model, dims))


def run(conn, sql, vectors, model, k, explain=False):
    times, results, plan = [], [], None
    for q in vectors:
        with conn.transaction():
            conn.execute("SET LOCAL ROLE folio_app")
            conn.execute("SELECT set_config('folio.space', %s, true)", (SPACE,))
            conn.execute("SET LOCAL hnsw.ef_search = 100")
            conn.execute("SET LOCAL hnsw.iterative_scan = relaxed_order")
            args = dict(q=q, s=SPACE, m=model, k=k)
            if explain and plan is None:
                plan = [r[0] for r in conn.execute("EXPLAIN " + sql, args)]
            t = time.perf_counter()
            rows = conn.execute(sql, args, prepare=False).fetchall()
            times.append((time.perf_counter() - t) * 1000)
            results.append([str(r[0]) for r in rows])
    times.sort()
    return dict(p50_ms=round(statistics.median(times), 1), p95_ms=round(times[int(len(times) * 0.95) - 1], 1),
                plan_uses_index=any("fragment_hnsw_" in line for line in plan or []),
                plan_head=[line.strip() for line in (plan or [])[:12] if "Order By" not in line]), results


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--dsn", default=__import__("os").environ.get("DATABASE_URL"))
    ap.add_argument("--fragments", type=int, default=97500)
    ap.add_argument("--dims", type=int, default=768)
    ap.add_argument("--queries", type=int, default=200)
    ap.add_argument("--keep", action="store_true", help="keep the scratch space and its index")
    ap.add_argument("--out")
    a = ap.parse_args(argv)
    model = f"folio-bench-hnsw-{a.dims}"
    conn = psycopg.connect(a.dsn, autocommit=True)
    drop_index(conn, model, a.dims)
    t = time.perf_counter()
    rows = seed(conn, model, a.dims, a.fragments)
    report = dict(fragments_in_space=rows, dims=a.dims, queries=a.queries, seed_s=round(time.perf_counter() - t, 1),
                  pgvector=conn.execute("SELECT extversion FROM pg_extension WHERE extname='vector'").fetchone()[0])
    rnd = random.Random(7)
    sample = [r[0] for r in conn.execute("SELECT embedding::text FROM fragment WHERE space=%s ORDER BY id", (SPACE,))]
    vectors = []
    for v in rnd.sample(sample, a.queries):  # a fragment plus noise: a question near, not equal to, a passage
        values = [float(x) + rnd.uniform(-0.3, 0.3) for x in v.strip("[]").split(",")]
        vectors.append("[" + ",".join(f"{x:.5f}" for x in values) + "]")
    k = 9  # topK 3 x 3, as the chat and /search ask
    report["before_without_index"], exact = run(conn, old_query(model), vectors, model, k, explain=True)
    t = time.perf_counter()
    report["index"] = dict(name=conn.execute("SELECT folio_vector_index(%s, %s)", (model, a.dims)).fetchone()[0],
                           build_s=round(time.perf_counter() - t, 1))
    conn.execute("ANALYZE fragment")
    report["before_with_index"], _ = run(conn, old_query(model), vectors, model, k, explain=True)
    report["after"], approx = run(conn, new_query(model, a.dims), vectors, model, k, explain=True)
    report["after_exact"], exact2 = run(conn, new_query(model, a.dims, exact=True), vectors, model, k)
    report["exact_agrees_with_before"] = sum(e == f for e, f in zip(exact, exact2)) / len(exact)
    report["overlap_at_9"] = round(statistics.fmean(len(set(e) & set(x)) / len(e) for e, x in zip(exact, approx) if e), 4)
    hidden = conn.execute(
        "SELECT count(*) FROM fragment f JOIN document d ON d.space=f.space AND d.id=f.doc "
        "WHERE f.space=%s AND f.id = ANY(%s::uuid[]) AND (d.deleted_at IS NOT NULL OR d.active_version <> f.version)",
        (SPACE, [i for r in approx for i in r])).fetchone()[0]
    report["trashed_or_inactive_returned"] = hidden
    if not a.keep:
        drop_index(conn, model, a.dims)
        with conn.transaction():
            clear(conn)
    print(json.dumps(report, indent=2, ensure_ascii=False))
    if a.out:
        with open(a.out, "w") as f:
            json.dump(report, f, indent=2, ensure_ascii=False)
            f.write("\n")
    ok = report["after"]["plan_uses_index"] and hidden == 0 and report["exact_agrees_with_before"] == 1
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
