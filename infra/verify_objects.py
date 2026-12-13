"""Checks that the database and the objects volume agree (H5 backup and restore).

Every version that is ready or pending must have its original object, and its fixed view (DOCX
rendition) when it has one, with the SHA-256 recorded in the database. Prints a JSON manifest
with table counts and the result. With --expect MANIFEST it also compares the counts with a
manifest taken at backup time and fails on any difference.

    python /infra/verify_objects.py --objects /objects [--expect manifest.json]
    (DATABASE_URL of a role that can read document_version, e.g. the owner)
"""
import argparse
import hashlib
import json
import os
import sys
from pathlib import Path

import psycopg

TABLES = ["workspace", "account", "membership", "document", "document_version", "fragment",
          "source_connection", "source_item", "conversation", "chat_message", "service_client",
          "parameter_revision", "audit_event"]


def sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--objects", default=os.environ.get("FOLIO_OBJECTS", "/objects"), type=Path)
    ap.add_argument("--expect", type=Path)
    args = ap.parse_args()
    problems = []
    with psycopg.connect(os.environ["DATABASE_URL"]) as conn:
        counts = {t: conn.execute(f"SELECT count(*) FROM {t}").fetchone()[0] for t in TABLES}
        migration = conn.execute("SELECT max(version) FROM schema_migration").fetchone()[0]
        rows = conn.execute("SELECT space, doc, id, object_key, sha256, view_key, view_sha256 FROM document_version "
                            "WHERE state IN ('ready','pending')").fetchall()
    checked = 0
    for space, doc, version, key, digest, view_key, view_digest in rows:
        for k, d in [(key, digest), (view_key, view_digest)]:
            if not k:
                continue
            path = args.objects / k
            checked += 1
            if not path.is_file():
                problems.append({"version": str(version), "object": k, "problem": "missing"})
            elif d and sha256(path) != d.strip():
                problems.append({"version": str(version), "object": k, "problem": "sha256"})
    manifest = {"migration": migration, "counts": counts, "objects_checked": checked, "problems": problems}
    if args.expect:
        expected = json.loads(args.expect.read_text())
        diff = {t: [expected["counts"].get(t), counts[t]] for t in TABLES if expected["counts"].get(t) != counts[t]}
        manifest["compared_with"] = str(args.expect)
        manifest["count_differences"] = diff
        if diff:
            problems.append({"problem": "counts", "detail": diff})
    manifest["passed"] = not problems
    print(json.dumps(manifest, indent=1, default=str))
    return 0 if not problems else 1


if __name__ == "__main__":
    sys.exit(main())
