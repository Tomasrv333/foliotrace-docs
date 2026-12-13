"""Separate evaluation of diagram interpretation (H2.2). Not part of the import pipeline.

    python -m folio.diagrams --evals /evals --out /out

A diagram has two kinds of evidence: the labels of its elements, with their region, and the
relations between them (arrows, containment, order). The import pipeline only indexes what OCR
reads, region by region, so a citation always points at the original pixels. This script
measures how much of a labelled diagram (evals/h2.2/diagrama.json) an interpreter recovers:

- node recall: labelled elements whose text is found inside their labelled region;
- region preservation: every element an interpreter reports keeps a region inside the original
  image, and that region contains the labelled one or lies inside it;
- edge recall: labelled relations the interpreter reports.

The baseline interpreter is the OCR of the pipeline: it recovers labels and regions and, by
construction, no relations. A visual model is a separate interpreter with the same output shape
({"nodes": [{"label", "region"}], "edges": [[from, to]]}) and must be compared here, with the
original region kept, before its descriptions are indexed. Writes out/h2.2-diagramas.json.
"""
import argparse
import json
import sys
from pathlib import Path

from . import ocr
from .matrix import inside


def ocr_interpreter(image) -> dict:
    return {"name": f"ocr-baseline ({ocr.version()})",
            "nodes": [{"label": " ".join(b["text"].split()), "region": b["region"]} for b in ocr.blocks(image)],
            "edges": []}


def evaluate(labels: dict, result: dict, size) -> dict:
    width, height = size
    found = []
    for node in labels["nodes"]:
        match = next((n for n in result["nodes"] if node["label"].lower() in n["label"].lower()
                      and (inside(n["region"], node["region"], 2) or inside(node["region"], n["region"], 2))), None)
        found.append({"label": node["label"], "found": match is not None, "region": match and match["region"]})
    within = all(0 <= n["region"][0] <= n["region"][2] <= width and 0 <= n["region"][1] <= n["region"][3] <= height
                 for n in result["nodes"])
    edges = {tuple(e) for e in result["edges"]}
    hit_edges = [e for e in labels["edges"] if tuple(e) in edges]
    return {
        "interpreter": result["name"],
        "nodeRecall": round(sum(f["found"] for f in found) / len(found), 3),
        "edgeRecall": round(len(hit_edges) / len(labels["edges"]), 3),
        "regionsPreserved": within and all(f["region"] for f in found if f["found"]),
        "nodes": found,
        "edgesExpected": labels["edges"],
        "edgesFound": hit_edges,
    }


def main(argv=None) -> int:
    from PIL import Image

    parser = argparse.ArgumentParser()
    parser.add_argument("--evals", default="evals")
    parser.add_argument("--out", default="out")
    args = parser.parse_args(argv)
    folder = Path(args.evals) / "h2.2"
    labels = json.loads((folder / "diagrama.json").read_text())
    with Image.open(folder / labels["file"]) as img:
        image = img.convert("RGB")
    report = evaluate(labels, ocr_interpreter(image), image.size)
    report["decision"] = ("Los diagramas se indexan como etiquetas con su región original. Las relaciones no se "
                          "indexan hasta evaluar aquí un intérprete visual con la misma salida.")
    # Gate for the baseline: labels and regions are kept. Relations are measured, not required.
    report["passed"] = report["nodeRecall"] >= 0.75 and report["regionsPreserved"]
    Path(args.out).mkdir(parents=True, exist_ok=True)
    (Path(args.out) / "h2.2-diagramas.json").write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps({k: report[k] for k in ("interpreter", "nodeRecall", "edgeRecall", "regionsPreserved", "passed")},
                     ensure_ascii=False))
    return 0 if report["passed"] else 1


if __name__ == "__main__":
    sys.exit(main())
