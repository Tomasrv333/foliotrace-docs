"""H2.1 job semantics against PostgreSQL. Skipped without DATABASE_URL (run inside Compose, see README).

Each test creates its own space, so it can share a database with other runs. Its jobs start
ten hours ahead (run_after) and retries back off by half an hour, so a running worker service
never takes them; the test claims them by looking ahead (claim(..., ahead=AHEAD)).
"""
import json
import os
import shutil
import tempfile
import time
import unittest
import uuid
from pathlib import Path

from folio import jobs
from folio.embed import LexicalHashEmbedder
from folio.store import Objects

AHEAD = 10 * 3600
EVALS = Path(os.environ.get("FOLIO_EVALS") or Path(__file__).resolve().parent.parent.parent.parent / "evals")
DSN = os.environ.get("DATABASE_URL")

if DSN:
    import psycopg


@unittest.skipUnless(DSN, "needs DATABASE_URL")
class Jobs(unittest.TestCase):
    def setUp(self):
        jobs.RETRY_SECONDS = 1800
        self.conn = psycopg.connect(DSN, autocommit=True)
        self.other = psycopg.connect(DSN, autocommit=True)  # another session, as a concurrent API request
        self.root = Path(tempfile.mkdtemp())
        self.objects = Objects(self.root)
        self.space, self.account = str(uuid.uuid4()), str(uuid.uuid4())
        c = self.conn
        c.execute("INSERT INTO workspace(id,name) VALUES (%s,'Prueba de trabajos')", (self.space,))
        c.execute("INSERT INTO account(id,issuer,subject,email,email_verified) VALUES (%s,'test',%s,%s,true)",
                  (self.account, self.account, f"eva.{self.account[:8]}@norte.example"))
        c.execute("INSERT INTO membership(space,account,role) VALUES (%s,%s,'editor')", (self.space, self.account))
        # The API writes this table at startup; keep the test independent of that.
        for role in ("owner", "editor"):
            c.execute("INSERT INTO role_permission VALUES (%s,'documents.write') ON CONFLICT DO NOTHING", (role,))

    def tearDown(self):
        self.conn.close()
        self.other.close()
        shutil.rmtree(self.root, ignore_errors=True)

    def enqueue(self, data: bytes, doc=None, ext="pdf", permissions=None) -> dict:
        """What the API's upload completion commits: pending version, object and job."""
        doc = doc or str(uuid.uuid4())
        version, job = str(uuid.uuid4()), str(uuid.uuid4())
        key = f"{self.space}/{doc}/{version}.{ext}"
        path = self.objects.path(key)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
        import hashlib
        c = self.conn
        c.execute("INSERT INTO document(space,id,title) VALUES (%s,%s,'Política de gastos') ON CONFLICT DO NOTHING",
                  (self.space, doc))
        c.execute("INSERT INTO document_version(space,doc,id,sha256,object_key,provider,label,state) "
                  "VALUES (%s,%s,%s,%s,%s,'local-volume','v1','pending')",
                  (self.space, doc, version, hashlib.sha256(data).hexdigest(), key))
        c.execute("INSERT INTO ingestion_job(space,id,doc,version,requested_by,run_after,permissions) "
                  "VALUES (%s,%s,%s,%s,%s,now()+interval '9 hours',%s)",
                  (self.space, job, doc, version, self.account, permissions or ["documents.write"]))
        return {"doc": doc, "version": version, "job": job, "path": path}

    def run_next(self, worker="w1", hook=None):
        job = jobs.claim(self.conn, worker, space=self.space, ahead=AHEAD)
        self.assertIsNotNone(job)
        return job, jobs.process(self.conn, self.objects, LexicalHashEmbedder(), job, worker, hook)

    def state(self, ids):
        job = self.conn.execute("SELECT state, attempts, last_error FROM ingestion_job WHERE space=%s AND id=%s",
                                (self.space, ids["job"])).fetchone()
        version = self.conn.execute("SELECT state FROM document_version WHERE space=%s AND id=%s",
                                    (self.space, ids["version"])).fetchone()[0]
        fragments = self.conn.execute("SELECT count(*) FROM fragment WHERE space=%s AND version=%s",
                                      (self.space, ids["version"])).fetchone()[0]
        active = self.conn.execute("SELECT active_version FROM document WHERE space=%s AND id=%s",
                                   (self.space, ids["doc"])).fetchone()[0]
        return {"job": job, "version": version, "fragments": fragments, "active": str(active) if active else None}

    def audit(self, action):
        return [r[0] for r in self.conn.execute(
            "SELECT detail FROM audit_event WHERE space=%s AND action=%s", (self.space, action)).fetchall()]

    def test_publishes_atomically_with_provenance(self):
        ids = self.enqueue((EVALS / "v1.pdf").read_bytes())
        _, outcome = self.run_next()
        self.assertEqual(outcome, "done")
        s = self.state(ids)
        self.assertEqual((s["job"][0], s["version"], s["active"]), ("done", "ready", ids["version"]))
        self.assertGreater(s["fragments"], 0)
        pipeline = self.conn.execute("SELECT DISTINCT pipeline, model FROM fragment WHERE space=%s", (self.space,)).fetchall()
        self.assertEqual(pipeline, [(f"{jobs.PIPELINE}-pdf", LexicalHashEmbedder.name)])
        self.assertEqual(len(self.audit("ingestion.completed")), 1)
        self.assertIsNone(jobs.claim(self.conn, "w1", space=self.space, ahead=AHEAD), "nothing left to run")

    def test_revocation_while_parsing_publishes_nothing(self):
        ids = self.enqueue((EVALS / "v1.pdf").read_bytes())

        def revoke_now(stage, job):
            self.other.execute("DELETE FROM membership WHERE space=%s AND account=%s", (self.space, self.account))

        _, outcome = self.run_next(hook=revoke_now)
        self.assertEqual(outcome, "revoked")
        s = self.state(ids)
        self.assertEqual((s["job"][0], s["version"], s["fragments"], s["active"]), ("revoked", "rejected", 0, None))
        self.assertFalse(ids["path"].exists(), "object deleted")
        [detail] = self.audit("ingestion.revoked")
        self.assertEqual((detail["stage"], detail["requestedBy"]), ("before_publish", self.account))

    def test_role_downgrade_before_claim_revokes(self):
        ids = self.enqueue((EVALS / "v1.pdf").read_bytes())
        self.other.execute("UPDATE membership SET role='reader' WHERE space=%s AND account=%s", (self.space, self.account))
        _, outcome = self.run_next()
        self.assertEqual(outcome, "revoked")
        self.assertEqual(self.state(ids)["version"], "rejected")
        self.assertEqual(self.audit("ingestion.revoked")[0]["stage"], "before_extraction")

    def test_every_listed_permission_is_rechecked(self):
        """H2.3: a source import lists documents.write and sources.import; the requester needs all of them."""
        self.conn.execute("INSERT INTO role_permission VALUES ('editor','sources.import') ON CONFLICT DO NOTHING")
        ok = self.enqueue((EVALS / "v1.pdf").read_bytes(), permissions=["documents.write", "sources.import"])
        job, outcome = self.run_next()
        self.assertEqual(job.permissions, ("documents.write", "sources.import"))
        self.assertEqual(outcome, "done")
        # A permission no role holds stands for one withdrawn from the requester's role.
        missing = self.enqueue((EVALS / "v2.pdf").read_bytes(), permissions=["documents.write", "sources.never"])
        _, outcome = self.run_next()
        self.assertEqual(outcome, "revoked")
        self.assertEqual(self.state(missing)["version"], "rejected")
        self.assertEqual(self.state(ok)["version"], "ready")
        [detail] = self.audit("ingestion.revoked")
        self.assertEqual(detail["permissions"], ["documents.write", "sources.never"])

    def test_transient_failures_retry_then_give_up(self):
        ids = self.enqueue((EVALS / "v1.pdf").read_bytes())
        real = jobs.parse
        calls = []

        def flaky(path, outdir=None):
            calls.append(path)
            if len(calls) == 1:
                raise OSError("disk")
            return real(path, outdir)

        jobs.parse = flaky
        try:
            _, outcome = self.run_next()
            self.assertEqual(outcome, "retry")
            self.assertEqual(self.state(ids)["job"], ("pending", 1, "OSError"))
            _, outcome = self.run_next()
            self.assertEqual(outcome, "done")
            self.assertEqual(self.state(ids)["job"][:2], ("done", 2))

            failing = self.enqueue((EVALS / "v2.pdf").read_bytes(), doc=ids["doc"])
            jobs.parse = lambda path, outdir=None: (_ for _ in ()).throw(OSError("disk"))
            outcomes = [self.run_next()[1] for _ in range(3)]
            self.assertEqual(outcomes, ["retry", "retry", "error"])
            s = self.state(failing)
            self.assertEqual((s["job"], s["version"]), (("error", 3, "OSError"), "error"))
            self.assertEqual(self.state(ids)["active"], ids["version"], "a failed revision does not replace the active one")
        finally:
            jobs.parse = real

    def test_unreadable_pdf_fails_without_retry(self):
        ids = self.enqueue(b"%PDF-1.7\nnot really a pdf\n")
        _, outcome = self.run_next()
        self.assertEqual(outcome, "error")
        self.assertEqual(self.state(ids)["job"], ("error", 1, "invalid_pdf"))

    def test_page_limit(self):
        ids = self.enqueue((EVALS / "v1.pdf").read_bytes())
        pages = jobs.LIMITS["pages"]
        jobs.LIMITS["pages"] = 1
        try:
            self.assertEqual(self.run_next()[1], "error")
        finally:
            jobs.LIMITS["pages"] = pages
        self.assertEqual(self.state(ids)["job"][2], "too_many_pages")

    def test_expired_lease_is_taken_over(self):
        ids = self.enqueue((EVALS / "v1.pdf").read_bytes())
        first = jobs.claim(self.conn, "w1", space=self.space, ahead=AHEAD)
        self.conn.execute("UPDATE ingestion_job SET lease_until=now()+interval '5 hours' WHERE space=%s AND id=%s",
                          (self.space, ids["job"]))
        second, outcome = self.run_next("w2")
        self.assertEqual((second.id, second.attempts, outcome), (first.id, 2, "done"))
        late = jobs.process(self.conn, self.objects, LexicalHashEmbedder(), first, "w1")
        self.assertEqual(late, "lost", "the first worker cannot publish or fail the job again")
        self.assertEqual(self.state(ids)["job"][0], "done")

    def test_lease_is_renewed_while_the_job_works(self):
        # R3: a long scan outlives one lease; the heartbeat keeps it so no other worker takes it.
        ids = self.enqueue((EVALS / "v1.pdf").read_bytes())
        job = jobs.claim(self.conn, "w1", lease=2, space=self.space, ahead=AHEAD)
        with jobs.Heartbeat(self.conn, job, "w1", lease=3):
            time.sleep(2.5)
            self.assertIsNone(jobs.claim(self.other, "w2", space=self.space))
        left = self.conn.execute("SELECT extract(epoch FROM lease_until-now()) FROM ingestion_job WHERE space=%s AND id=%s",
                                 (self.space, ids["job"])).fetchone()[0]
        self.assertGreater(left, 1)
        # A worker that lost the job does not touch the new holder's lease (kept long, so a running
        # worker service does not take the job meanwhile).
        held = self.conn.execute("UPDATE ingestion_job SET leased_by='w2', lease_until=now()+interval '5 hours' "
                                 "WHERE space=%s AND id=%s RETURNING lease_until", (self.space, ids["job"])).fetchone()[0]
        with jobs.Heartbeat(self.conn, job, "w1", lease=3):
            time.sleep(1.2)
        self.assertEqual(self.conn.execute("SELECT leased_by, lease_until FROM ingestion_job WHERE space=%s AND id=%s",
                                           (self.space, ids["job"])).fetchone(), ("w2", held))

    def test_docx_publishes_its_fixed_view(self):
        ids = self.enqueue((EVALS / "h2.2" / "contrato.docx").read_bytes(), ext="docx")
        self.assertEqual(self.run_next()[1], "done")
        fmt, pages, view_key, view_sha, engine = self.conn.execute(
            "SELECT format, pages, view_key, view_sha256, engine FROM document_version WHERE space=%s AND id=%s",
            (self.space, ids["version"])).fetchone()
        self.assertEqual((fmt, pages), ("docx", 3))
        self.assertEqual(view_key, f"{self.space}/{ids['doc']}/{ids['version']}.view.pdf")
        view = self.objects.path(view_key)
        import hashlib
        self.assertEqual(hashlib.sha256(view.read_bytes()).hexdigest(), view_sha)
        self.assertTrue(engine["renderer"].startswith("LibreOffice"))
        sources = {r[0]["source"]: r[0]["page"] for r in self.conn.execute(
            "SELECT location FROM fragment WHERE space=%s AND version=%s", (self.space, ids["version"]))}
        cases = [c for c in json.loads((EVALS / "h2.2" / "casos.json").read_text()) if c["file"] == "contrato.docx"]
        for case in cases:
            self.assertEqual(sources[case["expect"]["source"]], case["expect"]["page"], case["id"])

    def test_image_views_and_revocation_removes_them(self):
        ids = self.enqueue((EVALS / "h2.2" / "inventario.tiff").read_bytes(), ext="tiff")
        views = self.objects.path(f"{self.space}/{ids['doc']}/{ids['version']}.view")
        seen = []

        def revoke_now(stage, job):
            self.other.execute("DELETE FROM membership WHERE space=%s AND account=%s", (self.space, self.account))

        real = jobs.publish

        def spy(*args, **kwargs):
            try:
                return real(*args, **kwargs)
            finally:
                seen.append(views.exists())

        jobs.publish = spy
        try:
            _, outcome = self.run_next(hook=revoke_now)
        finally:
            jobs.publish = real
        self.assertEqual(outcome, "revoked")
        self.assertEqual(seen, [False], "views written for publishing are removed on revocation")
        self.assertEqual(self.state(ids)["version"], "rejected")

        self.conn.execute("INSERT INTO membership(space,account,role) VALUES (%s,%s,'editor')", (self.space, self.account))
        ids = self.enqueue((EVALS / "h2.2" / "inventario.tiff").read_bytes(), ext="tiff")
        self.assertEqual(self.run_next()[1], "done")
        key = self.conn.execute("SELECT view_key FROM document_version WHERE space=%s AND id=%s",
                                (self.space, ids["version"])).fetchone()[0]
        self.assertTrue(key.endswith(".view/"))
        self.assertEqual(sorted(p.name for p in self.objects.path(key).iterdir()), ["1.png", "2.png"])
        ocr_blocks = self.conn.execute("SELECT count(*) FROM fragment WHERE space=%s AND version=%s "
                                       "AND location->>'ocr'='true' AND location->>'unit'='px'",
                                       (self.space, ids["version"])).fetchone()[0]
        self.assertEqual(ocr_blocks, 2)

    def test_macro_package_fails_without_retry(self):
        import io
        import zipfile
        buf = io.BytesIO()
        with zipfile.ZipFile(EVALS / "h2.2" / "contrato.docx") as zin, zipfile.ZipFile(buf, "w") as zout:
            for info in zin.infolist():
                zout.writestr(info, zin.read(info))
            zout.writestr("word/vbaProject.bin", b"\0" * 64)
        ids = self.enqueue(buf.getvalue(), ext="docx")
        self.assertEqual(self.run_next()[1], "error")
        self.assertEqual(self.state(ids)["job"], ("error", 1, "macros_present"))

    def test_expired_uploads_are_swept(self):
        upload = str(uuid.uuid4())
        staged = self.root / ".incoming" / self.space / upload
        staged.parent.mkdir(parents=True)
        staged.write_bytes(b"%PDF-")
        self.conn.execute(
            "INSERT INTO upload_session(space,id,created_by,title,filename,content_type,declared_size,max_size,expires_at) "
            "VALUES (%s,%s,%s,'x','x.pdf','application/pdf',5,10,now()-interval '1 minute')",
            (self.space, upload, self.account))
        self.assertGreaterEqual(jobs.sweep_uploads(self.conn, self.objects), 1)
        self.assertFalse(staged.exists())
        self.assertEqual(self.conn.execute("SELECT state FROM upload_session WHERE space=%s AND id=%s",
                                           (self.space, upload)).fetchone()[0], "expired")


if __name__ == "__main__":
    unittest.main()
