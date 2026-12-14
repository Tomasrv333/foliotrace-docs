"""PostgreSQL + pgvector and private object volume adapters for H0.1."""
import hashlib
import json
import shutil
from pathlib import Path
from uuid import NAMESPACE_URL, uuid5

import psycopg

from .embed import Embedder, embed_many
from .extract import PARAMS as EXTRACT_PARAMS, extract

PIPELINE = "h0.1-native-pdf"


def vector_literal(values) -> str:
    return "[" + ",".join(f"{v:.6f}" for v in values) + "]"


def fragment_id(version: str, page: int, index: int) -> str:
    return str(uuid5(NAMESPACE_URL, f"folio.fragment/{version}/{page}/{index}"))


class Objects:
    """Private volume. Keys are derived from ids, never from user file names."""

    def __init__(self, root):
        self.root = Path(root)

    def key(self, space, doc, version) -> str:
        return f"{space}/{doc}/{version}.pdf"

    def put(self, key: str, source: Path) -> str:
        target = self.root / key
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source, target)
        return hashlib.sha256(target.read_bytes()).hexdigest()

    def path(self, key: str) -> Path:
        return self.root / key


def ingest(conn: psycopg.Connection, objects: Objects, embedder: Embedder, *,
           space: str, doc: str, version: str, label: str, title: str, source: Path) -> dict:
    """Store one immutable version and switch the active version atomically.

    Re-running with the same version id and bytes keeps a single version.
    """
    sha = hashlib.sha256(Path(source).read_bytes()).hexdigest()
    with conn.transaction():
        conn.execute("INSERT INTO workspace(id,name) VALUES (%s,'Ejemplo') ON CONFLICT DO NOTHING", (space,))
        conn.execute("INSERT INTO document(space,id,title) VALUES (%s,%s,%s) ON CONFLICT DO NOTHING",
                     (space, doc, title))
        row = conn.execute("SELECT sha256 FROM document_version WHERE space=%s AND doc=%s AND id=%s",
                           (space, doc, version)).fetchone()
        if row:
            if row[0] != sha:
                raise ValueError("version id reused with different bytes")
            return {"version": version, "reused": True}
        key = objects.key(space, doc, version)
        assert objects.put(key, source) == sha
        conn.execute("INSERT INTO document_version(space,doc,id,sha256,object_key,provider,label) "
                     "VALUES (%s,%s,%s,%s,%s,'local-volume',%s)", (space, doc, version, sha, key, label))
        blocks = extract(objects.path(key))
        vectors = embed_many(embedder, [block.text for block in blocks])
        for block, vector in zip(blocks, vectors):
            location = {"page": block.page, "region": list(block.region), "pageSize": list(block.page_size),
                        "block": block.index}
            conn.execute(
                "INSERT INTO fragment(space,doc,version,id,body,location,embedding,page,model,dims,pipeline,text_sha256) "
                "VALUES (%s,%s,%s,%s,%s,%s,%s::vector,%s,%s,%s,%s,%s)",
                (space, doc, version, fragment_id(version, block.page, block.index), block.text,
                 json.dumps(location), vector_literal(vector), block.page,
                 embedder.name, embedder.dims, PIPELINE, hashlib.sha256(block.text.encode()).hexdigest()))
        conn.execute("UPDATE document SET active_version=%s WHERE space=%s AND id=%s", (version, space, doc))
        # R1: a seeded space starts on the model it was seeded with (development fixtures only;
        # the worker's publication checks and locks the active model instead).
        conn.execute("INSERT INTO index_state(space, model) VALUES (%s,%s) ON CONFLICT DO NOTHING", (space, embedder.name))
    return {"version": version, "reused": False, "blocks": len(blocks), "sha256": sha,
            "extraction": EXTRACT_PARAMS}
