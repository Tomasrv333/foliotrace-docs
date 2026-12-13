"""H2.1 ingestion jobs for the own library.

The API commits the pending version and its job in one transaction (the job table is the
outbox). This worker claims a job with a lease, parses the PDF in a limited child process,
embeds the blocks and publishes the version atomically. Before publishing it re-checks, with a
share lock on the membership row, that the person who requested the import still holds
documents.write in the space. If not, the import is revoked: no fragment is published, the
version is rejected, its object is deleted and the event is audited.

Failures are retried with exponential backoff up to max_attempts. Errors that the same bytes
would repeat (unreadable PDF, limits) fail at once. Only error codes are stored or logged,
never document content.

    python -m folio.jobs [--once]
"""
import argparse
import hashlib
import json
import logging
import os
import resource
import socket
import subprocess
import sys
import time
from dataclasses import dataclass
from pathlib import Path

import psycopg

from . import sandbox
from .embed import Embedder, LexicalHashEmbedder
from .store import Objects, fragment_id, vector_literal

PIPELINE = "h2.1-native-pdf"
REQUIRED = "documents.write"
LIMITS = {
    "pages": int(os.environ.get("FOLIO_MAX_PAGES", "500")),
    "seconds": int(os.environ.get("FOLIO_PARSE_SECONDS", "120")),
    "memory_mb": int(os.environ.get("FOLIO_PARSE_MEMORY_MB", "1024")),
}
LEASE_SECONDS = int(os.environ.get("FOLIO_LEASE_SECONDS", "300"))
RETRY_SECONDS = float(os.environ.get("FOLIO_RETRY_SECONDS", "5"))
log = logging.getLogger("folio.jobs")


class PermanentError(Exception):
    """The same bytes would fail again: no retry."""


class LostLease(Exception):
    """Another worker owns the job now (our lease expired)."""


@dataclass(frozen=True)
class Job:
    space: str
    id: str
    doc: str
    version: str
    requested_by: str
    attempts: int
    max_attempts: int
    sha256: str
    object_key: str


def worker_name() -> str:
    return f"{socket.gethostname()}:{os.getpid()}"


def claim(conn: psycopg.Connection, worker: str, lease: int = LEASE_SECONDS, space: str | None = None,
          ahead: float = 0) -> Job | None:
    """Takes the next runnable job, or one whose lease expired (its worker died).

    `space` and `ahead` (seconds into the future) exist for tests, so a test sees its own jobs
    and a running worker service does not take them first.
    """
    with conn.transaction():
        row = conn.execute(
            "UPDATE ingestion_job j SET state='processing', attempts=j.attempts+1, leased_by=%s, "
            "lease_until=now()+make_interval(secs=>%s), updated_at=now() "
            "FROM (SELECT space, id FROM ingestion_job WHERE ((state='pending' AND run_after<=now()+make_interval(secs=>%s)) "
            "      OR (state='processing' AND lease_until<now()+make_interval(secs=>%s))) AND (%s::uuid IS NULL OR space=%s::uuid) ORDER BY run_after, created_at "
            "      LIMIT 1 FOR UPDATE SKIP LOCKED) c, document_version v "
            "WHERE j.space=c.space AND j.id=c.id AND v.space=j.space AND v.doc=j.doc AND v.id=j.version "
            "RETURNING j.space, j.id, j.doc, j.version, j.requested_by, j.attempts, j.max_attempts, v.sha256, v.object_key",
            (worker, lease, ahead, ahead, space, space)).fetchone()
    return Job(*[str(v) if i < 5 else v for i, v in enumerate(row)]) if row else None


def authorized(conn: psycopg.Connection, job: Job, lock: bool = False) -> bool:
    if conn.execute("SELECT count(*) FROM role_permission").fetchone()[0] == 0:
        # The API writes this table at startup. Without it we cannot decide: retry later.
        raise RuntimeError("permissions_unavailable")
    row = conn.execute(
        "SELECT 1 FROM membership m JOIN role_permission p ON p.role=m.role AND p.permission=%s "
        "WHERE m.space=%s AND m.account=%s" + (" FOR SHARE OF m" if lock else ""),
        (REQUIRED, job.space, job.requested_by)).fetchone()
    return row is not None


def parse(path: Path) -> list[dict]:
    """Runs folio.sandbox in a child process with resource limits and a timeout."""
    def limit():
        memory = LIMITS["memory_mb"] * 1024 * 1024
        resource.setrlimit(resource.RLIMIT_AS, (memory, memory))
        resource.setrlimit(resource.RLIMIT_CPU, (LIMITS["seconds"], LIMITS["seconds"]))
    try:
        done = subprocess.run([sys.executable, "-m", "folio.sandbox", str(path), str(LIMITS["pages"])],
                              cwd=Path(__file__).resolve().parent.parent, capture_output=True,
                              timeout=LIMITS["seconds"] * 2, preexec_fn=limit, check=False)
    except subprocess.TimeoutExpired:
        raise PermanentError("limits_exceeded")
    if done.returncode == sandbox.TOO_MANY_PAGES:
        raise PermanentError("too_many_pages")
    if done.returncode == sandbox.INVALID_PDF:
        raise PermanentError("invalid_pdf")
    if done.returncode != 0:
        # Killed by a signal (CPU) or out of memory inside the parser.
        raise PermanentError("limits_exceeded")
    blocks = json.loads(done.stdout)
    if not blocks:
        raise PermanentError("no_text_layer")  # scanned pages need OCR (H2.2)
    return blocks


def _audit(conn, job: Job, action: str, actor, detail: dict):
    conn.execute("INSERT INTO audit_event(space,actor,action,target,detail) VALUES (%s,%s,%s,%s,%s)",
                 (job.space, actor, action, f"document:{job.doc}", json.dumps(detail)))


def _owned(conn, job: Job, worker: str):
    row = conn.execute("SELECT state, leased_by FROM ingestion_job WHERE space=%s AND id=%s FOR UPDATE",
                       (job.space, job.id)).fetchone()
    if row != ("processing", worker):
        raise LostLease(job.id)


def _revoke(conn, job: Job, stage: str):
    conn.execute("UPDATE ingestion_job SET state='revoked', finished_at=now(), lease_until=NULL, updated_at=now(), "
                 "last_error='permission_revoked' WHERE space=%s AND id=%s", (job.space, job.id))
    conn.execute("DELETE FROM fragment WHERE space=%s AND doc=%s AND version=%s", (job.space, job.doc, job.version))
    conn.execute("UPDATE document_version SET state='rejected' WHERE space=%s AND doc=%s AND id=%s",
                 (job.space, job.doc, job.version))
    _audit(conn, job, "ingestion.revoked", None, {"job": job.id, "version": job.version, "requestedBy": job.requested_by,
                                                  "permission": REQUIRED, "stage": stage})


def revoke(conn, objects: Objects, job: Job, worker: str, stage: str) -> str:
    with conn.transaction():
        _owned(conn, job, worker)
        _revoke(conn, job, stage)
    objects.path(job.object_key).unlink(missing_ok=True)
    return "revoked"


def publish(conn, objects: Objects, embedder: Embedder, job: Job, worker: str, blocks: list[dict], vectors) -> str:
    """One transaction: permission re-check, fragments, ready version, active version, job done."""
    with conn.transaction():
        _owned(conn, job, worker)
        if not authorized(conn, job, lock=True):
            _revoke(conn, job, "before_publish")
            revoked = True
        else:
            revoked = False
            conn.execute("DELETE FROM fragment WHERE space=%s AND doc=%s AND version=%s", (job.space, job.doc, job.version))
            with conn.cursor() as cur:
                cur.executemany(
                    "INSERT INTO fragment(space,doc,version,id,body,location,embedding,page,model,dims,pipeline,text_sha256) "
                    "VALUES (%s,%s,%s,%s,%s,%s,%s::vector,%s,%s,%s,%s,%s)",
                    [(job.space, job.doc, job.version, fragment_id(job.version, b["page"], b["index"]), b["text"],
                      json.dumps({"page": b["page"], "region": b["region"], "pageSize": b["pageSize"], "block": b["index"]}),
                      vector_literal(v), b["page"], embedder.name, embedder.dims, PIPELINE,
                      hashlib.sha256(b["text"].encode()).hexdigest()) for b, v in zip(blocks, vectors)])
            conn.execute("UPDATE document_version SET state='ready' WHERE space=%s AND doc=%s AND id=%s",
                         (job.space, job.doc, job.version))
            # A late retry of an older revision does not replace a newer active one.
            conn.execute(
                "UPDATE document d SET active_version=%s WHERE d.space=%s AND d.id=%s AND (d.active_version IS NULL OR "
                "(SELECT created_at FROM document_version a WHERE a.space=d.space AND a.doc=d.id AND a.id=d.active_version) <= "
                "(SELECT created_at FROM document_version n WHERE n.space=d.space AND n.doc=d.id AND n.id=%s))",
                (job.version, job.space, job.doc, job.version))
            conn.execute("UPDATE ingestion_job SET state='done', finished_at=now(), lease_until=NULL, last_error=NULL, "
                         "updated_at=now() WHERE space=%s AND id=%s", (job.space, job.id))
            _audit(conn, job, "ingestion.completed", job.requested_by,
                   {"job": job.id, "version": job.version, "blocks": len(blocks), "pipeline": PIPELINE,
                    "model": embedder.name, "attempts": job.attempts})
    if revoked:
        objects.path(job.object_key).unlink(missing_ok=True)
        return "revoked"
    return "done"


def fail(conn, job: Job, worker: str, code: str, permanent: bool) -> str:
    final = permanent or job.attempts >= job.max_attempts
    with conn.transaction():
        _owned(conn, job, worker)
        if final:
            conn.execute("UPDATE ingestion_job SET state='error', last_error=%s, finished_at=now(), lease_until=NULL, "
                         "updated_at=now() WHERE space=%s AND id=%s", (code, job.space, job.id))
            conn.execute("UPDATE document_version SET state='error' WHERE space=%s AND doc=%s AND id=%s",
                         (job.space, job.doc, job.version))
            _audit(conn, job, "ingestion.failed", None, {"job": job.id, "version": job.version, "error": code,
                                                         "attempts": job.attempts})
        else:
            delay = RETRY_SECONDS * 2 ** (job.attempts - 1)
            conn.execute("UPDATE ingestion_job SET state='pending', last_error=%s, lease_until=NULL, leased_by=NULL, "
                         "run_after=now()+make_interval(secs=>%s), updated_at=now() WHERE space=%s AND id=%s",
                         (code, delay, job.space, job.id))
    return "error" if final else "retry"


def process(conn, objects: Objects, embedder: Embedder, job: Job, worker: str, hook=None) -> str:
    """Runs one claimed job to an outcome: done, revoked, retry, error or lost (lease taken over)."""
    try:
        if job.attempts > job.max_attempts:
            raise PermanentError("attempts_exhausted")
        if not authorized(conn, job):
            return revoke(conn, objects, job, worker, "before_extraction")
        path = objects.path(job.object_key)
        if not path.is_file():
            raise PermanentError("object_missing")
        if hashlib.sha256(path.read_bytes()).hexdigest() != job.sha256:
            raise PermanentError("hash_mismatch")
        blocks = parse(path)
        vectors = [embedder.embed(b["text"]) for b in blocks]
        if hook:
            hook("parsed", job)
        return publish(conn, objects, embedder, job, worker, blocks, vectors)
    except LostLease:
        log.warning("job %s: lease lost", job.id)
        return "lost"
    except PermanentError as e:
        code, permanent = str(e), True
    except Exception as e:  # transient: database, file system, permissions table
        code, permanent = (str(e) if str(e) == "permissions_unavailable" else type(e).__name__), False
    try:
        return fail(conn, job, worker, code, permanent)
    except LostLease:
        return "lost"


def sweep_uploads(conn, objects: Objects) -> int:
    """Expired, never completed uploads: mark them and delete their quarantined bytes."""
    rows = conn.execute("UPDATE upload_session SET state='expired' WHERE state='open' AND expires_at < now() "
                        "RETURNING space, id").fetchall()
    for space, upload in rows:
        (objects.root / ".incoming" / str(space) / str(upload)).unlink(missing_ok=True)
    return len(rows)


def run(dsn: str, root, *, once: bool = False, poll: float = 1.0, embedder: Embedder | None = None) -> dict:
    objects, embedder, worker = Objects(root), embedder or LexicalHashEmbedder(), worker_name()
    outcomes: dict[str, int] = {}
    last_sweep = 0.0
    while True:
        try:
            with psycopg.connect(dsn, autocommit=True) as conn:
                while True:
                    if time.monotonic() - last_sweep > 60:
                        sweep_uploads(conn, objects)
                        last_sweep = time.monotonic()
                    job = claim(conn, worker)
                    if job is None:
                        if once:
                            return outcomes
                        time.sleep(poll)
                        continue
                    outcome = process(conn, objects, embedder, job, worker)
                    outcomes[outcome] = outcomes.get(outcome, 0) + 1
                    log.info("job %s attempt %s: %s", job.id, job.attempts, outcome)
        except Exception as e:  # keep the loop alive; jobs in flight are reclaimed when their lease expires
            if once:
                raise
            log.warning("job loop: %s, retrying", type(e).__name__)
            time.sleep(poll * 5)


def main(argv=None) -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--once", action="store_true", help="process runnable jobs and exit")
    parser.add_argument("--objects", default=os.environ.get("FOLIO_OBJECTS", "/objects"))
    args = parser.parse_args(argv)
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(name)s %(message)s")
    print(json.dumps(run(os.environ["DATABASE_URL"], args.objects, once=args.once)))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
