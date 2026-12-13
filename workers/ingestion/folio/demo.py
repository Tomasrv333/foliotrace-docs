"""H0.1 acceptance run: ingest two fictional revisions, answer, cite and render.

Usage inside Compose (see README):
    python -m folio.demo --evals /evals --out /out
Exits non-zero when any acceptance check fails.
"""
import argparse
import json
import os
import shutil
import sys
from importlib.metadata import version as pkg_version
from pathlib import Path

import pdfplumber
import psycopg

from . import answer as answering
from .embed import LexicalHashEmbedder
from .extract import PARAMS as EXTRACT_PARAMS
from .store import PIPELINE, Objects, ingest

RENDER_RESOLUTION = 144


def inside(inner, outer, tolerance=1.0) -> bool:
    return (inner[0] >= outer[0] - tolerance and inner[1] >= outer[1] - tolerance
            and inner[2] <= outer[2] + tolerance and inner[3] <= outer[3] + tolerance)


def check(conn, objects, result, expected):
    """Compare one answer with its label and say which stage failed, if any."""
    if expected["citation"] is None:
        ok = result["citation"] is None
        return {"ok": ok, "stage": None if ok else "respuesta: citó sin evidencia"}
    cite, want = result["citation"], expected["citation"]
    if cite is None:
        return {"ok": False, "stage": "recuperación: abstención indebida"}
    if (cite["version"], cite["page"]) != (want["version"], want["page"]):
        return {"ok": False, "stage": "recuperación: versión o página incorrecta"}
    if not inside(cite["region"], want["region"]):
        return {"ok": False, "stage": "extracción: región fuera de la etiqueta"}
    if expected["answer"] not in result["answer"]:
        return {"ok": False, "stage": "respuesta: texto sin el dato esperado"}
    resolved = answering.resolve(conn, objects, cite)
    if resolved is None or expected["answer"] not in resolved["text"]:
        return {"ok": False, "stage": "visor: la cita no resuelve su evidencia"}
    return {"ok": True, "stage": None}


def render(objects, conn, out: Path):
    pages = {}
    (out / "pages").mkdir(parents=True, exist_ok=True)
    for key, label in conn.execute("SELECT object_key, label FROM document_version ORDER BY label"):
        with pdfplumber.open(objects.path(key)) as pdf:
            for page in pdf.pages:
                name = f"pages/{label}-{page.page_number}.png"
                page.to_image(resolution=RENDER_RESOLUTION).original.save(out / name)
                pages[f"{label}/{page.page_number}"] = {"src": name, "size": [float(page.width), float(page.height)]}
    return pages


def main(argv=None) -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--evals", default="evals", type=Path)
    parser.add_argument("--out", default="out", type=Path)
    parser.add_argument("--objects", default=os.environ.get("FOLIO_OBJECTS", "/objects"), type=Path)
    args = parser.parse_args(argv)

    embedder = LexicalHashEmbedder()
    objects = Objects(args.objects)
    shutil.rmtree(args.out / "pages", ignore_errors=True)
    args.out.mkdir(parents=True, exist_ok=True)
    report = {"pipeline": PIPELINE,
              "embedding": {"model": embedder.name, "dims": embedder.dims},
              "extraction": EXTRACT_PARAMS, "search": answering.PARAMS,
              "render_resolution": RENDER_RESOLUTION,
              "packages": {p: pkg_version(p) for p in ("pdfplumber", "pdfminer.six", "pypdfium2", "psycopg")},
              "steps": []}
    failures = 0
    with psycopg.connect(os.environ["DATABASE_URL"], autocommit=True) as conn:
        conn.execute("TRUNCATE fragment, document_version, source_item, document, source_connection, workspace CASCADE")
        first_citations = []
        for label, split in [("v1", "ajuste"), ("v2", "reserva")]:
            cases = json.loads((args.evals / f"{split}.json").read_text())
            ids = next(c["citation"] for c in cases if c["citation"])
            meta = ingest(conn, objects, embedder, space=ids["workspace"], doc=ids["document"],
                          version=ids["version"], label=label, title="Política de gastos",
                          source=args.evals / f"{label}.pdf")
            again = ingest(conn, objects, embedder, space=ids["workspace"], doc=ids["document"],
                           version=ids["version"], label=label, title="Política de gastos",
                           source=args.evals / f"{label}.pdf")
            count = conn.execute("SELECT count(*) FROM document_version WHERE id=%s", (ids["version"],)).fetchone()[0]
            idempotent = again["reused"] and count == 1
            failures += not idempotent
            results = []
            for case in cases:
                result = answering.answer(conn, embedder, space=ids["workspace"], doc=ids["document"],
                                          question=case["question"])
                verdict = check(conn, objects, result, case)
                failures += not verdict["ok"]
                results.append(dict(result, expected=case["answer"], **verdict))
                if label == "v1" and result["citation"]:
                    first_citations.append(result)
            report["steps"].append({"import": label, "split": split, "blocks": meta["blocks"],
                                    "sha256": meta["sha256"], "idempotent_reimport": idempotent,
                                    "results": results})
        # After v2 is active, citations issued on v1 must still open v1 evidence.
        previous = []
        for result in first_citations:
            resolved = answering.resolve(conn, objects, result["citation"])
            ok = resolved is not None and resolved["label"] == "v1" and (
                resolved["text"].replace("\n", " ") in result["answer"] or result["answer"] in resolved["text"].replace("\n", " "))
            failures += not ok
            previous.append({"question": result["question"], "citation": result["citation"],
                             "resolved_label": resolved and resolved["label"],
                             "text": resolved and resolved["text"], "ok": ok})
        report["previous_citations_after_v2"] = previous
        # A citation with a foreign workspace must not resolve.
        if first_citations:
            forged = dict(first_citations[0]["citation"], workspace="00000000-0000-4000-8000-000000000000")
            report["foreign_workspace_citation_resolves"] = answering.resolve(conn, objects, forged) is not None
            failures += report["foreign_workspace_citation_resolves"]
        report["pages"] = render(objects, conn, args.out)
    report["failures"] = failures
    report["passed"] = failures == 0
    (args.out / "run.json").write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
    (args.out / "data.js").write_text("window.FOLIO = " + json.dumps(report, ensure_ascii=False) + ";\n")
    shutil.copyfile(Path(__file__).with_name("viewer.html"), args.out / "index.html")
    print(json.dumps({"passed": report["passed"], "failures": failures}))
    return 0 if failures == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
