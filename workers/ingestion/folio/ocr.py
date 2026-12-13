"""OCR with Tesseract (H2.2). Words come back with pixel boxes; callers scale them to their unit.

Tesseract runs as a separate program on an image file the sandbox wrote. Its paragraph
grouping (block, paragraph) is the starting point, but a line is cut where the gap between two
words exceeds `column_gap` line heights: labels of a diagram or cells of a scanned table that
sit on one baseline stay separate blocks with their own region. Segments of consecutive lines
that overlap horizontally form one block; its region is the union of the word boxes plus
padding. Words under `min_confidence` and words without any letter or digit (arrows, rules,
stray marks) are dropped.
"""
import csv
import io
import os
import subprocess
import tempfile
from functools import lru_cache

PARAMS = {
    "engine": "tesseract",
    "languages": os.environ.get("FOLIO_OCR_LANGS", "spa+eng"),
    "psm": 3,
    "dpi": 300,
    "min_confidence": 30,
    "padding_px": 6,
    "column_gap": 1.5,
}


@lru_cache(maxsize=1)
def version() -> str:
    try:
        out = subprocess.run(["tesseract", "--version"], capture_output=True, text=True, timeout=30, check=True)
    except (OSError, subprocess.SubprocessError):
        return "unavailable"
    return (out.stdout or out.stderr).splitlines()[0].strip()


class OcrUnavailable(Exception):
    pass


def words(image) -> list[dict]:
    """Recognized words of a PIL image: text, confidence and pixel box (x0, y0, x1, y1)."""
    with tempfile.TemporaryDirectory() as tmp:
        path = os.path.join(tmp, "page.png")
        image.save(path)
        try:
            done = subprocess.run(
                ["tesseract", path, "-", "-l", PARAMS["languages"], "--psm", str(PARAMS["psm"]),
                 "--dpi", str(PARAMS["dpi"]), "tsv"],
                capture_output=True, text=True, timeout=300, check=False)
        except OSError as e:
            raise OcrUnavailable(str(e)) from e
    if done.returncode != 0:
        raise OcrUnavailable("tesseract_failed")
    found = []
    for row in csv.DictReader(io.StringIO(done.stdout), delimiter="\t", quoting=csv.QUOTE_NONE):
        text = (row.get("text") or "").strip()
        if row.get("level") != "5" or not any(ch.isalnum() for ch in text):
            continue
        confidence = float(row["conf"])
        if confidence < PARAMS["min_confidence"]:
            continue
        x, y, w, h = (int(row[k]) for k in ("left", "top", "width", "height"))
        found.append({"text": text, "confidence": confidence, "box": (x, y, x + w, y + h),
                      "group": (int(row["block_num"]), int(row["par_num"])),
                      "line": (int(row["block_num"]), int(row["par_num"]), int(row["line_num"]))})
    return found


def _segments(found: list[dict]) -> list[list[dict]]:
    lines: dict[tuple, list[dict]] = {}
    for word in found:
        lines.setdefault(word["line"], []).append(word)
    segments = []
    for key, ws in lines.items():
        ws.sort(key=lambda w: w["box"][0])
        height = sorted(w["box"][3] - w["box"][1] for w in ws)[len(ws) // 2]
        current = [ws[0]]
        for word in ws[1:]:
            if word["box"][0] - current[-1]["box"][2] > PARAMS["column_gap"] * height:
                segments.append(current)
                current = []
            current.append(word)
        segments.append(current)
    return segments


def _box(ws):
    return (min(w["box"][0] for w in ws), min(w["box"][1] for w in ws),
            max(w["box"][2] for w in ws), max(w["box"][3] for w in ws))


def blocks(image, scale: float = 1.0, limit=None) -> list[dict]:
    """Blocks of an image. `scale` converts pixels to the caller's unit (72/dpi for PDF points).

    `limit` is the (width, height) of the page in that unit, to clip the padded region.
    """
    clusters: list[list[list[dict]]] = []
    for segment in sorted(_segments(words(image)), key=lambda s: (_box(s)[1], _box(s)[0])):
        x0, y0, x1, y1 = _box(segment)
        for cluster in clusters:
            last = cluster[-1]
            lx0, ly0, lx1, ly1 = _box(last)
            if (last[0]["group"] == segment[0]["group"] and min(x1, lx1) > max(x0, lx0)
                    and 0 <= y0 - ly1 < (y1 - y0) and last[0]["line"] != segment[0]["line"]):
                cluster.append(segment)
                break
        else:
            clusters.append([segment])
    out = []
    pad = PARAMS["padding_px"]
    width, height = limit or (image.width * scale, image.height * scale)
    for cluster in sorted(clusters, key=lambda c: (_box(c[0])[1], _box(c[0])[0])):
        flat = [w for segment in cluster for w in segment]
        text = "\n".join(" ".join(w["text"] for w in segment) for segment in cluster)
        x0, y0, x1, y1 = _box(flat)
        region = (max(0.0, (x0 - pad) * scale), max(0.0, (y0 - pad) * scale),
                  min(width, (x1 + pad) * scale), min(height, (y1 + pad) * scale))
        out.append({"text": text, "region": [round(v, 1) for v in region],
                    "confidence": round(sum(w["confidence"] for w in flat) / len(flat), 1)})
    return out
