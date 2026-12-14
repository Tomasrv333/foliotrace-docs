"""Reindexing without re-importing (R1).

Changing the embedding model of a space must not require the originals again. Each fragment
keeps its text (fragment.body, the exact text that was embedded at import), so a run embeds
those texts with the target model into fragment_vector, in batches, while the space keeps
answering with its active index. Progress is the share of the space's fragments that already
have a vector of the target model.

Activation is one transaction per space, under an exclusive lock on its index_state row:
it checks that every fragment is covered, keeps the current vectors in fragment_vector (for a
rollback), moves the target vectors into fragment.embedding and records the new active model.
Every publication of an import takes the same row in share mode and checks the model it
embedded with (`lock_model`), so no fragment of the old model can enter a switched space.
A rollback is a run towards the previous model: its vectors were kept, so only fragments
imported since the switch are embedded again.

Only error codes are stored, never fragment text.

    python -m folio.reindex --model M (--space S | --all) [--activate]
"""
import argparse
import json
import logging
import os
import uuid

import psycopg

from .embed import Embedders, embed_many, embedders_from_env
from .store import vector_literal

EMBEDDER_MISSING = "embedder_missing"
INDEX_SWITCHED = "index_switched"
BATCH = int(os.environ.get("FOLIO_REINDEX_BATCH", "64"))
LEASE_SECONDS = int(os.environ.get("FOLIO_REINDEX_LEASE_SECONDS", "120"))
BACKOFF_SECONDS = int(os.environ.get("FOLIO_REINDEX_BACKOFF_SECONDS", "30"))
log = logging.getLogger("folio.reindex")

# Fragments of a space without a vector of the target model (neither active nor prepared).
MISSING = ("FROM fragment f WHERE f.space=%(s)s AND f.model IS DISTINCT FROM %(m)s AND NOT EXISTS ("
           "SELECT 1 FROM fragment_vector v WHERE v.space=f.space AND v.model=%(m)s AND v.doc=f.doc "
           "AND v.version=f.version AND v.fragment=f.id)")


def active_model(conn, space: str) -> str | None:
    row = conn.execute("SELECT model FROM index_state WHERE space=%s", (space,)).fetchone()
    return row[0] if row else None


def embedder_for(conn, embedders: Embedders, space: str):
    """The embedder of the space's active model (the instance default for a new space)."""
    model = active_model(conn, space) or embedders.default.name
    embedder = embedders.get(model)
    if embedder is None:
        raise RuntimeError(EMBEDDER_MISSING)
    return embedder


def lock_model(conn, space: str, model: str):
    """Inside the publishing transaction: the space's active model, locked in share mode."""
    conn.execute("INSERT INTO index_state(space, model) VALUES (%s,%s) ON CONFLICT DO NOTHING", (space, model))
    active = conn.execute("SELECT model FROM index_state WHERE space=%s FOR SHARE", (space,)).fetchone()[0]
    if active != model:
        raise RuntimeError(INDEX_SWITCHED)


def ensure_index(conn, model: str, dims: int) -> str | None:
    """R3: the model's HNSW index (infra/018.sql), built if it is missing (a cheap lookup otherwise). Returns its name,
    or None when the model cannot have one (over 2 000 dimensions) or the database is older.
    A failure only costs speed (searches fall back to the exact scan), so it is logged, not raised.
    Run it outside other transactions: the build blocks writes to fragment while it lasts."""
    try:
        with conn.transaction():
            return conn.execute("SELECT folio_vector_index(%s, %s)", (model, int(dims))).fetchone()[0]
    except psycopg.errors.UndefinedFunction:
        return None
    except Exception as e:
        log.warning("vector index for %s/%s: %s", model, dims, type(e).__name__)
        return None


def coverage(conn, space: str, model: str) -> tuple[int, int]:
    """(fragments of the space, fragments without a vector of `model`)."""
    total = conn.execute("SELECT count(*) FROM fragment WHERE space=%s", (space,)).fetchone()[0]
    missing = conn.execute("SELECT count(*) " + MISSING, {"s": space, "m": model}).fetchone()[0]
    return total, missing


def _audit(conn, space, action, actor, detail):
    conn.execute("INSERT INTO audit_event(space,actor,action,target,detail) VALUES (%s,%s,%s,%s,%s)",
                 (space, actor, action, f"index:{detail['model']}", json.dumps(detail)))


def claim(conn, worker: str, space: str | None = None):
    """Next run with work: queued or running (embed a batch), or ready and asked to activate."""
    with conn.transaction():
        return conn.execute(
            "UPDATE reindex_run r SET state=CASE WHEN r.state='queued' THEN 'running' ELSE r.state END, leased_by=%(w)s, "
            "lease_until=now()+make_interval(secs=>%(l)s), updated_at=now() "
            "FROM (SELECT space, id FROM reindex_run WHERE (state IN ('queued','running') OR (state='ready' AND activate)) "
            "      AND (lease_until IS NULL OR lease_until<now() OR leased_by=%(w)s) AND (%(sp)s::uuid IS NULL OR space=%(sp)s::uuid) "
            "      ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED) c "
            "WHERE r.space=c.space AND r.id=c.id RETURNING r.space::text, r.id::text, r.model, r.activate, r.requested_by",
            {"w": worker, "l": LEASE_SECONDS, "sp": space}).fetchone()


def step(conn, embedders: Embedders, worker: str, space: str | None = None, batch: int = BATCH) -> bool:
    """Advances one run by one batch. Returns True if there was work, so the loop continues."""
    run = claim(conn, worker, space)
    if run is None:
        return False
    space, run_id, model, activate, actor = run
    embedder = embedders.get(model)
    if embedder is None:
        with conn.transaction():
            conn.execute("UPDATE reindex_run SET state='failed', last_error=%s, finished_at=now(), lease_until=NULL, "
                         "updated_at=now() WHERE space=%s AND id=%s AND state IN ('queued','running','ready')",
                         (EMBEDDER_MISSING, space, run_id))
            _audit(conn, space, "index.failed", None, {"run": run_id, "model": model, "error": EMBEDDER_MISSING})
        return True
    rows = conn.execute("SELECT f.doc::text, f.version::text, f.id::text, f.body " + MISSING +
                        " ORDER BY f.doc, f.version, f.id LIMIT %(n)s", {"s": space, "m": model, "n": batch}).fetchall()
    if rows:
        try:
            vectors = embed_many(embedder, [r[3] for r in rows])
        except Exception as e:  # model service down: keep the run, try again later
            conn.execute("UPDATE reindex_run SET last_error=%s, lease_until=now()+make_interval(secs=>%s), updated_at=now() "
                         "WHERE space=%s AND id=%s", (type(e).__name__, BACKOFF_SECONDS, space, run_id))
            log.warning("reindex %s: %s", run_id, type(e).__name__)
            return False
        with conn.transaction():
            with conn.cursor() as cur:
                # A fragment deleted meanwhile (version rejected, document purged) is skipped.
                cur.executemany(
                    "INSERT INTO fragment_vector(space,doc,version,fragment,model,dims,embedding) "
                    "SELECT f.space, f.doc, f.version, f.id, %s, %s, %s::vector FROM fragment f "
                    "WHERE f.space=%s AND f.doc=%s AND f.version=%s AND f.id=%s ON CONFLICT DO NOTHING",
                    [(model, len(v), vector_literal(v), space, d, ver, fid) for (d, ver, fid, _), v in zip(rows, vectors)])
    total, missing = coverage(conn, space, model)
    with conn.transaction():
        ready = conn.execute(
            "UPDATE reindex_run SET total=%s, done=%s, last_error=NULL, updated_at=now(), "
            "state=CASE WHEN %s THEN 'ready' ELSE 'running' END, ready_at=CASE WHEN %s THEN coalesce(ready_at, now()) END "
            "WHERE space=%s AND id=%s AND state IN ('running','ready') RETURNING state, (ready_at = updated_at)",
            (total, total - missing, missing == 0, missing == 0, space, run_id)).fetchone()
        if ready and ready[0] == "ready" and ready[1]:
            _audit(conn, space, "index.ready", None, {"run": run_id, "model": model, "fragments": total})
    if ready and ready[0] == "ready" and activate:
        switch(conn, space, run_id)
    return bool(rows) or bool(ready and ready[0] == "ready" and activate)


def switch(conn, space: str, run_id: str) -> str:
    """Activates a complete run in one transaction. Returns the run's resulting state."""
    with conn.transaction():
        run = conn.execute("SELECT model, state, activate, requested_by FROM reindex_run WHERE space=%s AND id=%s FOR UPDATE",
                           (space, run_id)).fetchone()
        if run is None or run[1] not in ("running", "ready") or not run[2]:
            return run[1] if run else "missing"
        model, actor = run[0], run[3]
        current = conn.execute("SELECT model FROM index_state WHERE space=%s FOR UPDATE", (space,)).fetchone()
        if current is None:
            # A space created before R1 that never published through the worker.
            legacy = conn.execute("SELECT mode() WITHIN GROUP (ORDER BY model) FROM fragment WHERE space=%s",
                                  (space,)).fetchone()[0]
            conn.execute("INSERT INTO index_state(space, model) VALUES (%s,%s)", (space, legacy or model))
            current = conn.execute("SELECT model FROM index_state WHERE space=%s FOR UPDATE", (space,)).fetchone()
        previous = current[0]
        # Under the lock no import can publish, so this count is final.
        total, missing = coverage(conn, space, model)
        if missing:
            conn.execute("UPDATE reindex_run SET state='running', total=%s, done=%s, updated_at=now() WHERE space=%s AND id=%s",
                         (total, total - missing, space, run_id))
            return "running"
        if previous != model:
            # Keep the current vectors for a rollback, then swap the prepared ones in.
            conn.execute(
                "INSERT INTO fragment_vector(space,doc,version,fragment,model,dims,embedding) "
                "SELECT space, doc, version, id, model, coalesce(dims, vector_dims(embedding)), embedding FROM fragment "
                "WHERE space=%s AND model IS NOT NULL AND model<>%s AND embedding IS NOT NULL "
                "ON CONFLICT (space,model,doc,version,fragment) DO UPDATE SET embedding=EXCLUDED.embedding, dims=EXCLUDED.dims",
                (space, model))
            conn.execute(
                "UPDATE fragment f SET embedding=v.embedding, model=v.model, dims=v.dims FROM fragment_vector v "
                "WHERE f.space=%s AND f.model IS DISTINCT FROM %s AND v.space=f.space AND v.model=%s "
                "AND v.doc=f.doc AND v.version=f.version AND v.fragment=f.id", (space, model, model))
            # Only the previous index is kept: the target now lives in fragment, others are dropped.
            conn.execute("DELETE FROM fragment_vector WHERE space=%s AND model<>%s", (space, previous))
        conn.execute("UPDATE index_state SET model=%s, previous_model=CASE WHEN model=%s THEN previous_model ELSE model END, "
                     "activated_at=now(), activated_by=%s WHERE space=%s", (model, model, actor, space))
        conn.execute("UPDATE reindex_run SET state='replaced', updated_at=now() WHERE space=%s AND state='active'", (space,))
        conn.execute("UPDATE reindex_run SET state='active', total=%s, done=%s, ready_at=coalesce(ready_at, now()), "
                     "activated_at=now(), finished_at=now(), lease_until=NULL, updated_at=now() WHERE space=%s AND id=%s",
                     (total, total, space, run_id))
        _audit(conn, space, "index.activated", actor,
               {"run": run_id, "model": model, "previous": previous, "fragments": total})
    log.info("reindex %s: space %s now on %s", run_id, space, model)
    # R3: the new model answers from its own HNSW index; build it now if no space used it yet.
    dims = conn.execute("SELECT dims FROM fragment WHERE space=%s AND model=%s AND dims IS NOT NULL LIMIT 1",
                        (space, model)).fetchone()
    if dims:
        ensure_index(conn, model, dims[0])
    return "active"


def request(conn, space: str, model: str, *, activate: bool = False, actor: str | None = None,
            purpose: str = "reindex") -> str:
    """Queues a run (the same thing the API does). Raises ValueError if the space has one open."""
    run_id = str(uuid.uuid4())
    with conn.transaction():
        current = active_model(conn, space)
        if current == model and purpose == "reindex":
            raise ValueError("already_active")
        try:
            conn.execute("INSERT INTO reindex_run(space,id,model,from_model,purpose,activate,requested_by) "
                         "VALUES (%s,%s,%s,%s,%s,%s,%s)", (space, run_id, model, current, purpose, activate, actor))
        except psycopg.errors.UniqueViolation:
            raise ValueError("run_in_progress")
        _audit(conn, space, "index.requested", actor, {"run": run_id, "model": model, "activate": activate})
    return run_id


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="Queue a reindex run; the worker service performs it.")
    parser.add_argument("--model", required=True)
    target = parser.add_mutually_exclusive_group(required=True)
    target.add_argument("--space")
    target.add_argument("--all", action="store_true", help="every space whose active model differs")
    parser.add_argument("--activate", action="store_true", help="switch each space as soon as its index is complete")
    args = parser.parse_args(argv)
    embedders = embedders_from_env()
    if embedders.get(args.model) is None:
        parser.error(f"this worker cannot embed with {args.model}; known: {', '.join(embedders.names)}")
    report = {}
    with psycopg.connect(os.environ["DATABASE_URL"], autocommit=True) as conn:
        spaces = [args.space] if args.space else [r[0] for r in conn.execute("SELECT id::text FROM workspace ORDER BY id")]
        for space in spaces:
            try:
                report[space] = request(conn, space, args.model, activate=args.activate)
            except ValueError as e:
                report[space] = str(e)
    print(json.dumps(report))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
