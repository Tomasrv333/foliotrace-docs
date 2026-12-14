"""R1 reindexing against PostgreSQL. Skipped without DATABASE_URL (run inside Compose, see README).

The space is imported with the lexical double (256 dimensions) and switched to the second
double (512) and back, so the whole path runs without a model download. Runs are created
already leased by this test, so a worker service sharing the database leaves them alone.
"""
import os
import shutil
import tempfile
import unittest
import uuid
from pathlib import Path

from folio import jobs, reindex
from folio.embed import Embedders, LexicalHashEmbedder
from folio.store import Objects

from test_jobs import AHEAD, DSN, EVALS

if DSN:
    import psycopg

V1, V512 = "folio-lexical-hash-v1", "folio-lexical-hash-v1-512"
W = "w-reindex-test"


@unittest.skipUnless(DSN, "needs DATABASE_URL")
class Reindex(unittest.TestCase):
    def setUp(self):
        jobs.RETRY_SECONDS = 1800
        self.conn = psycopg.connect(DSN, autocommit=True)
        self.root = Path(tempfile.mkdtemp())
        self.objects = Objects(self.root)
        self.embedders = Embedders(LexicalHashEmbedder())
        self.space, self.account = str(uuid.uuid4()), str(uuid.uuid4())
        c = self.conn
        c.execute("INSERT INTO workspace(id,name) VALUES (%s,'Prueba de reindexación')", (self.space,))
        c.execute("INSERT INTO account(id,issuer,subject,email,email_verified) VALUES (%s,'test',%s,%s,true)",
                  (self.account, self.account, f"ana.{self.account[:8]}@norte.example"))
        c.execute("INSERT INTO membership(space,account,role) VALUES (%s,%s,'editor')", (self.space, self.account))
        for role in ("owner", "editor"):
            c.execute("INSERT INTO role_permission VALUES (%s,'documents.write') ON CONFLICT DO NOTHING", (role,))

    def tearDown(self):
        self.conn.close()
        shutil.rmtree(self.root, ignore_errors=True)

    def imported(self, name="v1.pdf", hook=None) -> tuple[str, str]:
        """One PDF through the job path (what the API's upload completion commits)."""
        import hashlib
        data = (EVALS / name).read_bytes() + f"\n% {uuid.uuid4()}\n".encode()
        doc, version, job = str(uuid.uuid4()), str(uuid.uuid4()), str(uuid.uuid4())
        key = f"{self.space}/{doc}/{version}.pdf"
        self.objects.path(key).parent.mkdir(parents=True, exist_ok=True)
        self.objects.path(key).write_bytes(data)
        c = self.conn
        c.execute("INSERT INTO document(space,id,title) VALUES (%s,%s,'Política de gastos')", (self.space, doc))
        c.execute("INSERT INTO document_version(space,doc,id,sha256,object_key,provider,label,state) "
                  "VALUES (%s,%s,%s,%s,%s,'local-volume','v1','pending')",
                  (self.space, doc, version, hashlib.sha256(data).hexdigest(), key))
        c.execute("INSERT INTO ingestion_job(space,id,doc,version,requested_by,run_after) VALUES (%s,%s,%s,%s,%s,now()+interval '9 hours')",
                  (self.space, job, doc, version, self.account))
        claimed = jobs.claim(c, W, space=self.space, ahead=AHEAD)
        return job, jobs.process(c, self.objects, self.embedders, claimed, W, hook)

    def queue(self, model, activate=False, purpose="reindex") -> str:
        run = reindex.request(self.conn, self.space, model, activate=activate, actor=self.account, purpose=purpose)
        self.conn.execute("UPDATE reindex_run SET leased_by=%s, lease_until=now()+interval '1 hour' WHERE id=%s", (W, run))
        return run

    def drain(self, limit=50):
        for _ in range(limit):
            if not reindex.step(self.conn, self.embedders, W, space=self.space, batch=4):
                return
        self.fail("reindex did not settle")

    def models(self):
        return dict(self.conn.execute("SELECT model, count(*) FROM fragment WHERE space=%s GROUP BY model", (self.space,)).fetchall())

    def run_state(self, run):
        return self.conn.execute("SELECT state, total, done, activate FROM reindex_run WHERE id=%s", (run,)).fetchone()

    def index_state(self):
        return self.conn.execute("SELECT model, previous_model FROM index_state WHERE space=%s", (self.space,)).fetchone()

    def test_prepare_in_background_then_switch_atomically_and_roll_back(self):
        _, outcome = self.imported()
        self.assertEqual(outcome, "done")
        fragments = sum(self.models().values())
        self.assertEqual(self.models(), {V1: fragments})
        self.assertEqual(self.index_state(), (V1, None))

        run = self.queue(V512)
        self.drain()
        self.assertEqual(self.run_state(run), ("ready", fragments, fragments, False))
        # Prepared, not active: the space still answers with the old vectors.
        self.assertEqual(self.models(), {V1: fragments})
        self.assertEqual(self.index_state(), (V1, None))

        # A document imported while the run waits is embedded with the active model; asking to
        # activate makes the worker cover it before switching.
        _, outcome = self.imported("v2.pdf")
        self.assertEqual(outcome, "done")
        total = sum(self.models().values())
        self.assertGreater(total, fragments)
        self.conn.execute("UPDATE reindex_run SET activate=true WHERE id=%s", (run,))
        self.drain()
        self.assertEqual(self.run_state(run), ("active", total, total, True))
        self.assertEqual(self.models(), {V512: total})
        self.assertEqual(self.index_state(), (V512, V1))
        dims = self.conn.execute("SELECT DISTINCT dims, vector_dims(embedding) FROM fragment WHERE space=%s", (self.space,)).fetchall()
        self.assertEqual(dims, [(512, 512)])
        # R3: both models answer from their own partial HNSW index (infra/018.sql).
        self.assertEqual(self.indexed(V1), 256)
        self.assertEqual(self.indexed(V512), 512)
        # The previous index is kept, whole, for a rollback; nothing else remains prepared.
        kept = dict(self.conn.execute("SELECT model, count(*) FROM fragment_vector WHERE space=%s GROUP BY model", (self.space,)).fetchall())
        self.assertEqual(kept, {V1: total})
        audit = [r[0] for r in self.conn.execute("SELECT action FROM audit_event WHERE space=%s AND action LIKE 'index.%%' ORDER BY id",
                                                 (self.space,))]
        self.assertEqual((audit[0], audit[-1]), ("index.requested", "index.activated"))
        self.assertIn("index.ready", audit)

        # New imports now use the new model.
        _, outcome = self.imported()
        self.assertEqual(set(self.models()), {V512})
        after = sum(self.models().values())

        # Rollback: only the fragments imported since the switch need the old model again.
        back = self.queue(V1, activate=True, purpose="rollback")
        self.assertEqual(reindex.coverage(self.conn, self.space, V1), (after, after - total))
        self.drain()
        self.assertEqual(self.run_state(back)[0], "active")
        self.assertEqual(self.run_state(run)[0], "replaced")
        self.assertEqual(self.models(), {V1: after})
        self.assertEqual(self.index_state(), (V1, V512))

    def indexed(self, model):
        """Dimensions of the model's HNSW index, checked in the catalog (expression and predicate)."""
        row = self.conn.execute(
            "SELECT i.dims, pg_get_indexdef(to_regclass(i.name)) FROM vector_index i WHERE i.model=%s", (model,)).fetchone()
        self.assertIsNotNone(row, f"no index for {model}")
        self.assertIn(f"USING hnsw (((embedding)::vector({row[0]})) vector_cosine_ops)", row[1])
        self.assertIn(f"WHERE (model = '{model}'::text)", row[1])
        return row[0]

    def test_vector_index_is_per_model_and_idempotent(self):
        model = f"folio-test-{uuid.uuid4().hex[:8]}"
        try:
            name = reindex.ensure_index(self.conn, model, 8)
            self.assertTrue(name.startswith("fragment_hnsw_"))
            self.assertEqual(reindex.ensure_index(self.conn, model, 8), name)
            self.assertEqual(self.indexed(model), 8)
            # Over the HNSW limit there is no index (exact search); a hostile name is refused.
            self.assertIsNone(reindex.ensure_index(self.conn, model, 3072))
            self.assertIsNone(reindex.ensure_index(self.conn, "x'; DROP TABLE fragment; --", 8))
            self.assertEqual(self.conn.execute("SELECT count(*) FROM pg_class WHERE relname='fragment'").fetchone()[0], 1)
        finally:
            row = self.conn.execute("SELECT name FROM vector_index WHERE model=%s", (model,)).fetchone()
            if row:
                self.conn.execute(f'DROP INDEX IF EXISTS "{row[0]}"')
                self.conn.execute("DELETE FROM vector_index WHERE model=%s", (model,))

    def test_a_switch_during_an_import_sends_it_back_to_retry(self):
        self.imported()
        self.queue(V512, activate=True)
        self.drain()
        self.assertEqual(self.index_state()[0], V512)
        back = self.queue(V1, activate=True, purpose="rollback")

        def switch_now(event, job):
            # Vectors are computed with 512; the space switches back to v1 before publishing.
            self.drain()
            self.assertEqual(self.run_state(back)[0], "active")
        job, outcome = self.imported(hook=switch_now)
        self.assertEqual(outcome, "retry")
        state = self.conn.execute("SELECT state, last_error FROM ingestion_job WHERE id=%s", (job,)).fetchone()
        self.assertEqual(state, ("pending", reindex.INDEX_SWITCHED))
        self.assertEqual(set(self.models()), {V1})

    def test_cancel_keeps_the_active_index_and_a_missing_model_fails_the_run(self):
        self.imported()
        run = self.queue(V512)
        reindex.step(self.conn, self.embedders, W, space=self.space, batch=2)
        self.conn.execute("UPDATE reindex_run SET state='cancelled' WHERE id=%s", (run,))
        self.assertFalse(reindex.step(self.conn, self.embedders, W, space=self.space))
        self.assertEqual(set(self.models()), {V1})
        with self.assertRaises(ValueError):
            reindex.request(self.conn, self.space, V1)  # already active
        # A model the worker cannot reach: the run fails with a code, the index is untouched.
        run = self.queue("granite-embedding-multilingual-278m-f16", activate=True)
        with self.assertRaises(ValueError):
            reindex.request(self.conn, self.space, V512)  # one open run per space
        self.assertTrue(reindex.step(self.conn, self.embedders, W, space=self.space))
        row = self.conn.execute("SELECT state, last_error FROM reindex_run WHERE id=%s", (run,)).fetchone()
        self.assertEqual(row, ("failed", reindex.EMBEDDER_MISSING))
        self.assertEqual(set(self.models()), {V1})
        # A later run towards the cancelled model resumes from the vectors already prepared.
        self.assertLess(reindex.coverage(self.conn, self.space, V512)[1], sum(self.models().values()))


if __name__ == "__main__":
    unittest.main()
