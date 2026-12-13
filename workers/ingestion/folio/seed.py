"""H1 fixture: identical fictional files in several spaces.

Usage inside Compose (see README):
    python -m folio.seed --evals /evals --space <id> --space <id> [--extra <id>]
Every --space receives both revisions of "Política de gastos" with the same document,
version and fragment ids, so isolation cannot rely on ids being different. --extra adds
one document that only exists in that space. Spaces must already exist (created by the API).
"""
import argparse
import json
import os
from pathlib import Path
from uuid import NAMESPACE_URL, uuid5

import psycopg

from .embed import LexicalHashEmbedder
from .store import Objects, ingest


def main(argv=None) -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--evals", default="evals", type=Path)
    parser.add_argument("--objects", default=os.environ.get("FOLIO_OBJECTS", "/objects"), type=Path)
    parser.add_argument("--space", action="append", default=[])
    parser.add_argument("--extra")
    args = parser.parse_args(argv)
    embedder, objects, report = LexicalHashEmbedder(), Objects(args.objects), {}
    with psycopg.connect(os.environ["DATABASE_URL"], autocommit=True) as conn:
        for space in args.space:
            for label, split in [("v1", "ajuste"), ("v2", "reserva")]:
                ids = next(c["citation"] for c in json.loads((args.evals / f"{split}.json").read_text()) if c["citation"])
                report.setdefault(space, []).append(ingest(
                    conn, objects, embedder, space=space, doc=ids["document"], version=ids["version"],
                    label=label, title="Política de gastos", source=args.evals / f"{label}.pdf"))
        if args.extra:
            doc = str(uuid5(NAMESPACE_URL, f"folio.seed/{args.extra}/extra"))
            report.setdefault(args.extra, []).append(ingest(
                conn, objects, embedder, space=args.extra, doc=doc, version=str(uuid5(NAMESPACE_URL, doc + "/v1")),
                label="v1", title="Manual de viáticos", source=args.evals / "v1.pdf"))
    print(json.dumps(report))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
