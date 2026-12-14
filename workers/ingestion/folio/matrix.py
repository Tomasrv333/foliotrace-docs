"""H2.2 acceptance run: the v0.2 ingestion matrix over the fixtures in evals/h2.2.

    python -m folio.matrix --evals /evals --out /out

Each file goes through the same limited sandbox as a real import (folio.jobs.parse). For every
labelled case it checks, and names the stage that fails:

1. extraction: a block on the expected page (or sheet) holds the answer;
2. anchor: the block's region lies inside the labelled region (PDF points or image pixels), its
   DOCX source block and rendition page match, or its sheet range and formula flags match;
3. retrieval: within that document the block is among the top 3 and above the threshold;
4. view: the cited region of the view a person opens (scanned page, image page, DOCX rendition)
   shows the answer again. Visual views are rasterized at the region and read with OCR; the DOCX
   rendition is read from its text layer.

The case without evidence must abstain across every document. Writes out/h2.2.json and one
annotated PNG per visual case under out/h2.2/. Exits non-zero when a case fails.
"""
import argparse
import json
import shutil
import sys
import tempfile
from pathlib import Path

from . import jobs, ocr
from .answer import PARAMS as ANSWER
from .embed import LexicalHashEmbedder


def cosine(a, b) -> float:
    return sum(x * y for x, y in zip(a, b))

TOLERANCE = 1.0


def inside(inner, outer, tolerance=TOLERANCE) -> bool:
    return (inner[0] >= outer[0] - tolerance and inner[1] >= outer[1] - tolerance
            and inner[2] <= outer[2] + tolerance and inner[3] <= outer[3] + tolerance)


def flat(text: str) -> str:
    return " ".join(text.split())


def view_image(path: Path, fmt: str, workdir: Path, page: int):
    """The picture a person sees for that page, and the factor from citation unit to its pixels."""
    from PIL import Image
    if fmt == "image":
        return Image.open(workdir / "view" / f"{page}.png").convert("RGB"), 1.0
    import pypdfium2 as pdfium
    source = workdir / "view.pdf" if fmt == "docx" else path
    scale = 200 / 72
    doc = pdfium.PdfDocument(str(source))
    try:
        return doc[page - 1].render(scale=scale).to_pil().convert("RGB"), scale
    finally:
        doc.close()


def read_region(path: Path, fmt: str, workdir: Path, block: dict) -> str:
    if fmt == "docx":
        import pdfplumber
        with pdfplumber.open(workdir / "view.pdf") as pdf:
            page = pdf.pages[block["page"] - 1]
            if block.get("kind") == "image":
                inside_images = [im for im in page.images
                                 if inside((im["x0"], im["top"], im["x1"], im["bottom"]), block["region"], 3)]
                return block["text"] if inside_images else ""
            return page.crop(block["region"]).extract_text() or ""
    image, scale = view_image(path, fmt, workdir, block["page"])
    x0, y0, x1, y1 = (v * scale for v in block["region"])
    return "\n".join(b["text"] for b in ocr.blocks(image.crop((int(x0), int(y0), int(x1) + 1, int(y1) + 1))))


def annotate(path: Path, fmt: str, workdir: Path, block: dict, target: Path):
    from PIL import ImageDraw
    image, scale = view_image(path, fmt, workdir, block["page"])
    draw = ImageDraw.Draw(image)
    draw.rectangle([v * scale for v in block["region"]], outline=(200, 30, 30), width=4)
    image.save(target)


def check(case, fmt, blocks, vectors, embedder, path, workdir, out):
    e, answer = case["expect"], flat(case["answer"])
    holders = [i for i, b in enumerate(blocks) if b["page"] == e["page"] and answer in flat(b["text"])]
    if not holders:
        return {"ok": False, "stage": "extracción: ningún bloque de la página contiene el dato"}
    candidates = holders
    if e["unit"] in ("pt", "px") and "region" in e:
        candidates = [i for i in holders if inside(blocks[i]["region"], e["region"])]
        if not candidates:
            return {"ok": False, "stage": "anclaje: región fuera de la etiqueta", "region": blocks[holders[0]]["region"]}
    if "source" in e:
        candidates = [i for i in holders if blocks[i].get("source") == e["source"] and not blocks[i].get("approximate")]
        if not candidates:
            return {"ok": False, "stage": "anclaje: bloque de origen o página de la vista fija distinto",
                    "got": [(blocks[i].get("source"), blocks[i]["page"]) for i in holders]}
    if "repeats" in e:
        candidates = [i for i in candidates if len(blocks[i].get("repeats") or []) == e["repeats"]]
        if not candidates:
            return {"ok": False, "stage": "anclaje: el encabezado o pie no se repite en las páginas esperadas"}
    if "range" in e:
        candidates = [i for i in holders if blocks[i].get("range") == e["range"]]
        if not candidates:
            return {"ok": False, "stage": "anclaje: hoja o rango distinto", "got": [blocks[i].get("range") for i in holders]}
        if "formula" in e:
            note = (blocks[candidates[0]].get("formulas") or {}).get(e["formula"])
            if not note or note["cached"] != e["cached"] or note.get("computed") != e.get("computed"):
                return {"ok": False, "stage": "anclaje: fórmula mal marcada", "got": note}
    if e.get("ocr") and not all(blocks[i].get("ocr") for i in candidates):
        return {"ok": False, "stage": "extracción: se esperaba texto por OCR"}
    chosen = candidates[0]
    q = embedder.embed(case["question"])
    ranked = sorted(range(len(blocks)), key=lambda i: -cosine(q, vectors[i]))[:ANSWER["top_k"]]
    similarity = cosine(q, vectors[chosen])
    if chosen not in ranked or similarity < ANSWER["min_similarity"]:
        return {"ok": False, "stage": "recuperación: el bloque citado no está entre los 3 primeros",
                "similarity": round(similarity, 4)}
    block = blocks[chosen]
    result = {"ok": True, "stage": None, "page": block["page"], "region": block["region"], "unit": block["unit"],
              "similarity": round(similarity, 4)}
    for key in ("source", "range", "confidence", "formulas", "repeats", "image"):
        if key in block:
            result[key] = block[key]
    if fmt != "xlsx":
        seen = flat(read_region(path, fmt, workdir, block))
        if answer.replace(" ", "") not in seen.replace(" ", ""):
            return {**result, "ok": False, "stage": "visor: la región citada no muestra el dato", "seen": seen}
        target = out / "h2.2" / f"{case['id']}.png"
        annotate(path, fmt, workdir, block, target)
        result["evidence"] = str(target.relative_to(out))
    return result


def main(argv=None) -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--evals", default="evals")
    parser.add_argument("--out", default="out")
    args = parser.parse_args(argv)
    evals, out = Path(args.evals) / "h2.2", Path(args.out)
    (out / "h2.2").mkdir(parents=True, exist_ok=True)
    cases = json.loads((evals / "casos.json").read_text())
    embedder = LexicalHashEmbedder()
    parsed, report = {}, {"cases": [], "files": {}}
    scratch = Path(tempfile.mkdtemp(prefix="folio-matrix-"))
    try:
        for name in sorted({c["file"] for c in cases if c["file"]}):
            workdir = scratch / name
            workdir.mkdir()
            result = jobs.parse(evals / name, workdir)
            vectors = [embedder.embed(b["text"]) for b in result["blocks"]]
            parsed[name] = (result, vectors, workdir)
            report["files"][name] = {"pages": result["pages"], "blocks": len(result["blocks"]), "view": result["view"],
                                     "engine": {k: v for k, v in result["engine"].items() if not k.endswith("Params")}}
        for case in cases:
            if case["file"] is None:
                q = embedder.embed(case["question"])
                best = max(cosine(q, v) for _, vectors, _ in parsed.values() for v in vectors)
                outcome = {"ok": best < ANSWER["min_similarity"], "best": round(best, 4),
                           "stage": None if best < ANSWER["min_similarity"] else "respuesta: citaría sin evidencia"}
            else:
                result, vectors, workdir = parsed[case["file"]]
                from .formats import of_key
                outcome = check(case, of_key(case["file"]), result["blocks"], vectors, embedder,
                                evals / case["file"], workdir, out)
            report["cases"].append({"id": case["id"], "format": case["format"], **outcome})
            print(("ok  " if outcome["ok"] else "FAIL"), case["id"], outcome.get("stage") or "")
    finally:
        shutil.rmtree(scratch, ignore_errors=True)
    report["passed"] = all(c["ok"] for c in report["cases"])
    report["parameters"] = {"ocr": ocr.PARAMS, "retrieval": ANSWER, "embedder": embedder.name}
    (out / "h2.2.json").write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps({"passed": report["passed"], "cases": len(report["cases"])}))
    return 0 if report["passed"] else 1


if __name__ == "__main__":
    sys.exit(main())
