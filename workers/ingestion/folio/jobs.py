"""Ingestion jobs for the own library (H2.1, formats since H2.2).

The API commits the pending version and its job in one transaction (the job table is the
outbox). This worker claims a job with a lease, parses the file (PDF with selective OCR, DOCX with
a fixed rendition, XLSX, images with OCR) in a limited child process, embeds the blocks and
publishes the version atomically, with its derived view when the format needs one. Before publishing it re-checks, with a
share lock on the membership row, that the person who requested the import still holds
every permission the job lists (documents.write; also sources.import for an import from a source,
since H2.3). If not, the import is revoked: no fragment is published, the
version is rejected, its object is deleted and the event is audited.

Failures are retried with exponential backoff up to max_attempts. Errors that the same bytes
would repeat (unreadable file, limits, macros, no text) fail at once. Only error codes are stored or logged,
never document content.

    python -m folio.jobs [--once]
"""
import argparse
import hashlib
import json
import logging
import os
import resource
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
from dataclasses import dataclass
from pathlib import Path

import psycopg

from . import formats, reindex, sandbox
from .embed import Embedder, embed_many, as_embedders, embedders_from_env
from .store import Objects, fragment_id, vector_literal

PIPELINE = "h2.2"
REQUIRED = "documents.write"
LIMITS = {
    "pages": int(os.environ.get("FOLIO_MAX_PAGES", "500")),
    "seconds": int(os.environ.get("FOLIO_PARSE_SECONDS", "120")),
    # R3: OCR takes ~2.2 s per scanned page on 4 vCPU, so a fixed budget rejected scans over ~100
    # pages. Each page (PDF page or image frame) adds this much CPU time to the budget.
    "seconds_per_page": float(os.environ.get("FOLIO_PARSE_SECONDS_PER_PAGE", "3")),
    # LibreOffice maps far more address space than it uses; RLIMIT_AS counts the mappings.
    "memory_mb": int(os.environ.get("FOLIO_PARSE_MEMORY_MB", "4096")),
}
LEASE_SECONDS = int(os.environ.get("FOLIO_LEASE_SECONDS", "300"))
RETRY_SECONDS = float(os.environ.get("FOLIO_RETRY_SECONDS", "5"))
log = logging.getLogger("folio.jobs")
# Transient errors stored by name; any other unexpected error is stored by its type only.
NAMED = {"permissions_unavailable", reindex.EMBEDDER_MISSING, reindex.INDEX_SWITCHED}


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
    permissions: tuple = (REQUIRED,)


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
            "RETURNING j.space, j.id, j.doc, j.version, j.requested_by, j.attempts, j.max_attempts, v.sha256, v.object_key, j.permissions",
            (worker, lease, ahead, ahead, space, space)).fetchone()
    if not row:
        return None
    return Job(*[str(v) if i < 5 else v for i, v in enumerate(row[:9])], permissions=tuple(row[9] or (REQUIRED,)))


def authorized(conn: psycopg.Connection, job: Job, lock: bool = False) -> bool:
    if conn.execute("SELECT count(*) FROM role_permission").fetchone()[0] == 0:
        # The API writes this table at startup. Without it we cannot decide: retry later.
        raise RuntimeError("permissions_unavailable")
    needed = sorted(set(job.permissions) | {REQUIRED})
    row = conn.execute(
        "SELECT m.role FROM membership m WHERE m.space=%s AND m.account=%s" + (" FOR SHARE OF m" if lock else ""),
        (job.space, job.requested_by)).fetchone()
    if row is None:
        return False
    held = conn.execute("SELECT count(*) FROM role_permission WHERE role=%s AND permission = ANY(%s)",
                        (row[0], needed)).fetchone()[0]
    return held == len(needed)


def budget(pages: int) -> int:
    """CPU seconds a parse may use: the base limit plus a share per page, pages capped at the maximum
    (a longer file is refused anyway). The wall-clock limit is twice this."""
    return int(LIMITS["seconds"] + LIMITS["seconds_per_page"] * max(0, min(pages, LIMITS["pages"])))


def _sandbox(args: list[str], seconds: int):
    def limit():
        memory = LIMITS["memory_mb"] * 1024 * 1024
        resource.setrlimit(resource.RLIMIT_AS, (memory, memory))
        resource.setrlimit(resource.RLIMIT_CPU, (seconds, seconds))
    return subprocess.run([sys.executable, "-m", "folio.sandbox", *args],
                          cwd=Path(__file__).resolve().parent.parent, capture_output=True,
                          timeout=seconds * 2, preexec_fn=limit, check=False,
                          env={**os.environ, "FOLIO_PARSE_SECONDS": str(seconds)})


def count_pages(path: Path) -> int:
    """Pages of a PDF or frames of an image, counted inside the sandbox with the base limits."""
    try:
        done = _sandbox(["--pages", str(path)], LIMITS["seconds"])
    except subprocess.TimeoutExpired:
        raise PermanentError("limits_exceeded")
    if done.returncode != 0:
        raise PermanentError("limits_exceeded")
    return int(json.loads(done.stdout)["pages"])


def parse(path: Path, outdir: Path | None = None) -> dict:
    """Runs folio.sandbox in a child process with resource limits and a timeout that grows with
    the pages of the file (budget).

    Returns {"blocks", "pages", "view", "engine"}; derived views are written under outdir.
    """
    seconds = budget(count_pages(path))
    own = outdir is None
    outdir = Path(tempfile.mkdtemp(prefix="folio-parse-")) if own else outdir
    try:
        done = _sandbox([str(path), str(LIMITS["pages"]), str(outdir)], seconds)
    except subprocess.TimeoutExpired:
        raise PermanentError("limits_exceeded")
    finally:
        if own:
            shutil.rmtree(outdir, ignore_errors=True)
    if done.returncode == sandbox.REFUSED:
        raise PermanentError(json.loads(done.stdout)["error"])
    if done.returncode != 0:
        # Killed by a signal (CPU) or out of memory inside the parser.
        raise PermanentError("limits_exceeded")
    return json.loads(done.stdout)


def view_keys(job: "Job", result: dict) -> list[tuple[str, str]]:
    """(relative file in the parse folder, object key) of the derived view, if the format has one."""
    view = result.get("view")
    base = job.object_key.rsplit(".", 1)[0]
    if not view:
        return []
    if view["kind"] == "pdf":
        return [("view.pdf", f"{base}.view.pdf")]
    return [(f"view/{n}.png", f"{base}.view/{n}.png") for n in range(1, view["pages"] + 1)]


def drop_views(objects: Objects, job: "Job"):
    base = job.object_key.rsplit(".", 1)[0]
    objects.path(f"{base}.view.pdf").unlink(missing_ok=True)
    shutil.rmtree(objects.path(f"{base}.view"), ignore_errors=True)


def location(b: dict) -> dict:
    """What a fragment stores besides its text: page, region and the format's anchors."""
    loc = {k: v for k, v in b.items() if k not in ("text", "index")}
    loc["block"] = b["index"]
    return loc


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
                                                  "permission": REQUIRED, "permissions": sorted(set(job.permissions) | {REQUIRED}),
                                                  "stage": stage})


def revoke(conn, objects: Objects, job: Job, worker: str, stage: str) -> str:
    with conn.transaction():
        _owned(conn, job, worker)
        _revoke(conn, job, stage)
    objects.path(job.object_key).unlink(missing_ok=True)
    drop_views(objects, job)
    return "revoked"


def publish(conn, objects: Objects, embedder: Embedder, job: Job, worker: str, result: dict, vectors,
            workdir: Path | None = None) -> str:
    """One transaction: permission re-check, fragments, view, ready version, active version, job done.

    The derived view is copied into the private objects first (keys from ids only) and removed
    again if the import is revoked or the transaction fails.
    """
    blocks, fmt = result["blocks"], formats.of_key(job.object_key)
    pipeline = f"{PIPELINE}-{fmt}"
    copied, view_key, view_sha = [], None, None
    for rel, key in view_keys(job, result):
        target = objects.path(key)
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(Path(workdir) / rel, target)
        copied.append(key)
    if copied:
        view_key = copied[0] if len(copied) == 1 and copied[0].endswith(".pdf") else copied[0].rsplit("/", 1)[0] + "/"
        digest = hashlib.sha256()
        for key in copied:
            digest.update(objects.path(key).read_bytes())
        view_sha = digest.hexdigest()
    try:
        return _publish(conn, objects, embedder, job, worker, result, vectors, fmt, pipeline, view_key, view_sha)
    except BaseException:
        drop_views(objects, job)
        raise


def _publish(conn, objects, embedder, job, worker, result, vectors, fmt, pipeline, view_key, view_sha) -> str:
    blocks = result["blocks"]
    with conn.transaction():
        _owned(conn, job, worker)
        if not authorized(conn, job, lock=True):
            _revoke(conn, job, "before_publish")
            revoked = True
        else:
            revoked = False
            # R1: the fragments must use the space's active model. A reindex that switched the
            # space after the vectors were computed sends the job back for a quick retry.
            reindex.lock_model(conn, job.space, embedder.name)
            conn.execute("DELETE FROM fragment WHERE space=%s AND doc=%s AND version=%s", (job.space, job.doc, job.version))
            with conn.cursor() as cur:
                cur.executemany(
                    "INSERT INTO fragment(space,doc,version,id,body,location,embedding,page,model,dims,pipeline,text_sha256) "
                    "VALUES (%s,%s,%s,%s,%s,%s,%s::vector,%s,%s,%s,%s,%s)",
                    [(job.space, job.doc, job.version, fragment_id(job.version, b["page"], b["index"]), b["text"],
                      json.dumps(location(b), ensure_ascii=False),
                      vector_literal(v), b["page"], embedder.name, embedder.dims, pipeline,
                      hashlib.sha256(b["text"].encode()).hexdigest()) for b, v in zip(blocks, vectors)])
            conn.execute("UPDATE document_version SET state='ready', format=%s, pages=%s, view_key=%s, view_sha256=%s, "
                         "engine=%s WHERE space=%s AND doc=%s AND id=%s",
                         (fmt, result.get("pages"), view_key, view_sha, json.dumps(result.get("engine") or {}),
                          job.space, job.doc, job.version))
            # A late retry of an older revision does not replace a newer active one.
            conn.execute(
                "UPDATE document d SET active_version=%s WHERE d.space=%s AND d.id=%s AND (d.active_version IS NULL OR "
                "(SELECT created_at FROM document_version a WHERE a.space=d.space AND a.doc=d.id AND a.id=d.active_version) <= "
                "(SELECT created_at FROM document_version n WHERE n.space=d.space AND n.doc=d.id AND n.id=%s))",
                (job.version, job.space, job.doc, job.version))
            conn.execute("UPDATE ingestion_job SET state='done', finished_at=now(), lease_until=NULL, last_error=NULL, "
                         "updated_at=now() WHERE space=%s AND id=%s", (job.space, job.id))
            _audit(conn, job, "ingestion.completed", job.requested_by,
                   {"job": job.id, "version": job.version, "blocks": len(blocks), "pipeline": pipeline,
                    "model": embedder.name, "attempts": job.attempts, "format": fmt,
                    "ocrBlocks": sum(1 for b in blocks if b.get("ocr"))})
    if revoked:
        objects.path(job.object_key).unlink(missing_ok=True)
        drop_views(objects, job)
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


class Heartbeat:
    """R3: renews the job's lease while it parses and embeds. A 300-page scan takes longer than
    one lease, and without renewal another worker would take the job over and both would work it.
    The lease is renewed every third of its length while the worker still holds it."""

    def __init__(self, conn, job: Job, worker: str, lease: int | None = None):
        self.conn, self.job, self.worker, self.lease = conn, job, worker, lease or LEASE_SECONDS
        self.stopped = threading.Event()
        self.thread = threading.Thread(target=self._run, daemon=True)

    def _run(self):
        while not self.stopped.wait(self.lease / 3):
            try:
                self.conn.execute(
                    "UPDATE ingestion_job SET lease_until=now()+make_interval(secs=>%s), updated_at=now() "
                    "WHERE space=%s AND id=%s AND state='processing' AND leased_by=%s",
                    (self.lease, self.job.space, self.job.id, self.worker))
            except Exception as e:  # the publication re-checks ownership anyway
                log.warning("job %s: lease renewal failed: %s", self.job.id, type(e).__name__)

    def __enter__(self):
        self.thread.start()
        return self

    def __exit__(self, *exc):
        self.stopped.set()
        self.thread.join()


def process(conn, objects: Objects, embedder, job: Job, worker: str, hook=None) -> str:
    """Runs one claimed job to an outcome: done, revoked, retry, error or lost (lease taken over).

    `embedder` is one Embedder or the worker's Embedders; the space's active model picks one.
    """
    try:
        embedder = reindex.embedder_for(conn, as_embedders(embedder), job.space)
        if job.attempts > job.max_attempts:
            raise PermanentError("attempts_exhausted")
        if not authorized(conn, job):
            return revoke(conn, objects, job, worker, "before_extraction")
        path = objects.path(job.object_key)
        if not path.is_file():
            raise PermanentError("object_missing")
        if hashlib.sha256(path.read_bytes()).hexdigest() != job.sha256:
            raise PermanentError("hash_mismatch")
        workdir = Path(tempfile.mkdtemp(prefix="folio-job-"))
        try:
            with Heartbeat(conn, job, worker):
                result = parse(path, workdir)
                vectors = embed_many(embedder, [b["text"] for b in result["blocks"]])
            if hook:
                hook("parsed", job)
            # R3: the first version of a model creates its HNSW index (quick while it has no rows).
            reindex.ensure_index(conn, embedder.name, embedder.dims)
            return publish(conn, objects, embedder, job, worker, result, vectors, workdir)
        finally:
            shutil.rmtree(workdir, ignore_errors=True)
    except LostLease:
        log.warning("job %s: lease lost", job.id)
        return "lost"
    except PermanentError as e:
        code, permanent = str(e), True
    except Exception as e:  # transient: database, file system, permissions table
        code, permanent = (str(e) if str(e) in NAMED else type(e).__name__), False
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


def run(dsn: str, root, *, once: bool = False, poll: float = 1.0, embedder=None) -> dict:
    objects, embedder, worker = Objects(root), as_embedders(embedder or embedders_from_env()), worker_name()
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
                        # Imports first; reindexing (R1) advances one batch when the queue is idle.
                        if reindex.step(conn, embedder, worker):
                            continue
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
