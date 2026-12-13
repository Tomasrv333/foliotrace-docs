"""DOCX with a fixed, versioned view (H2.2).

A DOCX has no pages of its own: each engine paginates it differently. So each version is
rendered once to PDF (view.pdf) with a pinned LibreOffice and pinned fonts, and that rendition is
stored next to the original. Citations point at the rendition (page and region in PDF points)
and also carry the source block in the DOCX (`source`, e.g. body/12 or body/7/tr[3]). If the
engine changes later, a new rendition never replaces the one that existing citations open.

Source blocks come from the DOCX itself (python-docx, body order): paragraphs and headings, one
block per table row (with the header row as context) and one per inline image (alt text plus
OCR of the image). Each block is then located in the rendition by matching its words in reading
order from a moving cursor; the region is the box of the matched words. A block that crosses a
page break keeps its first page and lists the rest in `continues`.

Nothing in the document is executed: macro-enabled packages are refused, and relationships to
external targets (linked images, templates, OLE) are neutralized before rendering so LibreOffice
fetches nothing. Hyperlinks are kept as text. Headers, footers, text boxes and footnotes are not
indexed yet.
"""
import io
import os
import re
import shutil
import subprocess
import tempfile
import zipfile
from functools import lru_cache
from pathlib import Path

from . import ocr
from .formats import Refused, block, check_package

PARAMS = {"renderer": "libreoffice", "filter": "writer_pdf_Export", "min_match": 0.8, "window": 4}
TOKEN = re.compile(r"\w+", re.UNICODE)


def tokens(text: str) -> list[str]:
    return TOKEN.findall(text.lower())


@lru_cache(maxsize=1)
def renderer_version() -> str:
    try:
        out = subprocess.run(["soffice", "--version"], capture_output=True, text=True, timeout=60, check=True)
    except (OSError, subprocess.SubprocessError):
        return "unavailable"
    return out.stdout.strip().splitlines()[0]


def sanitize(source: Path, target: Path) -> int:
    """Copy of the package where external non-hyperlink relationships point nowhere. Returns how many."""
    changed = 0
    pattern = re.compile(r"<Relationship\b[^>]*>", re.S)

    def fix(match):
        nonlocal changed
        tag = match.group(0)
        if 'TargetMode="External"' not in tag or "/hyperlink" in tag:
            return tag
        changed += 1
        return re.sub(r'Target="[^"]*"', 'Target="#"', tag)

    with zipfile.ZipFile(source) as zin, zipfile.ZipFile(target, "w", zipfile.ZIP_DEFLATED) as zout:
        for info in zin.infolist():
            data = zin.read(info)
            if info.filename.endswith(".rels"):
                data = pattern.sub(fix, data.decode("utf-8")).encode("utf-8")
            zout.writestr(info, data)
    return changed


def render(docx: Path, outdir: Path, seconds: int) -> Path:
    """DOCX to PDF with LibreOffice in its own throwaway profile. No macros, no network targets."""
    work = Path(tempfile.mkdtemp(prefix="folio-lo-"))
    try:
        source = work / "documento.docx"
        shutil.copyfile(docx, source)
        env = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "HOME": str(work), "LANG": "C.UTF-8",
               "SAL_USE_VCLPLUGIN": "svp"}
        try:
            done = subprocess.run(
                ["soffice", "--headless", "--norestore", "--nolockcheck", "--nodefault", "--nologo",
                 f"-env:UserInstallation=file://{work}/profile", "--convert-to", "pdf:" + PARAMS["filter"],
                 "--outdir", str(work / "out"), str(source)],
                capture_output=True, timeout=seconds, env=env, check=False)
        except subprocess.TimeoutExpired:
            raise Refused("limits_exceeded")
        except OSError:
            raise Refused("render_failed")
        pdf = work / "out" / "documento.pdf"
        if done.returncode != 0 or not pdf.is_file() or pdf.stat().st_size == 0:
            raise Refused("render_failed")
        target = outdir / "view.pdf"
        shutil.move(pdf, target)
        return target
    finally:
        shutil.rmtree(work, ignore_errors=True)


def _cells(row):
    seen, cells = set(), []
    for cell in row.cells:
        if id(cell._tc) in seen:
            continue  # merged cells repeat in python-docx
        seen.add(id(cell._tc))
        cells.append(" ".join(cell.text.split()))
    return cells


def source_blocks(path: Path) -> list[dict]:
    """Blocks of the DOCX in body order, with their source anchor. No layout yet."""
    import docx
    from docx.table import Table
    from docx.text.paragraph import Paragraph
    from PIL import Image

    try:
        document = docx.Document(str(path))
    except Exception:
        raise Refused("invalid_file")
    out, section = [], None
    for i, element in enumerate(document.element.body.iterchildren()):
        tag = element.tag.rsplit("}", 1)[-1]
        if tag == "p":
            paragraph = Paragraph(element, document)
            text = " ".join(paragraph.text.split())
            style = (paragraph.style.name if paragraph.style is not None else "") or ""
            heading = style.startswith(("Heading", "Title", "Título"))
            if text:
                if heading:
                    section = text
                out.append({"kind": "heading" if heading else "paragraph", "text": text,
                            "source": f"body/{i}", "section": section})
            for k, rel in enumerate(element.xpath(".//a:blip/@r:embed")):
                alt = " ".join(element.xpath(".//wp:docPr/@descr")).strip()
                recognized = ""
                part = document.part.related_parts.get(rel)
                if part is not None:
                    try:
                        with Image.open(io.BytesIO(part.blob)) as picture:
                            picture.load()
                            recognized = "\n".join(b["text"] for b in ocr.blocks(picture.convert("RGB")))
                    except Exception:
                        recognized = ""
                text = "\n".join(t for t in [f"Imagen: {alt}" if alt else "", recognized] if t)
                out.append({"kind": "image", "text": text or "Imagen", "source": f"body/{i}/img[{k + 1}]",
                            "section": section, "ocr": bool(recognized)})
        elif tag == "tbl":
            table = Table(element, document)
            rows = [_cells(r) for r in table.rows]
            header = rows[0] if len(rows) > 1 and all(rows[0]) else None
            for r, cells in enumerate(rows, start=1):
                if not any(cells):
                    continue
                if header and r > 1:
                    text = "; ".join(f"{h}: {v}" for h, v in zip(header, cells) if v)
                else:
                    text = " | ".join(c for c in cells if c)
                out.append({"kind": "table-row", "text": text, "source": f"body/{i}/tr[{r}]",
                            "section": section, "cells": cells, "header": r == 1 and header is not None})
    return out


def _words(pdf_path: Path):
    """Rendition words in reading order, one entry per token, with page and box."""
    import pdfplumber

    stream, images, sizes = [], [], {}
    with pdfplumber.open(pdf_path) as pdf:
        for page in pdf.pages:
            sizes[page.page_number] = (float(page.width), float(page.height))
            words = page.extract_words(x_tolerance=3, y_tolerance=3)
            for w in sorted(words, key=lambda w: (round(w["top"]), w["x0"])):
                for t in tokens(w["text"]):
                    stream.append((t, page.page_number, (w["x0"], w["top"], w["x1"], w["bottom"])))
            for im in page.images:
                images.append((page.page_number, (im["x0"], im["top"], im["x1"], im["bottom"])))
    return stream, images, sizes


def _union(boxes, pad=2.0, size=None):
    x0 = min(b[0] for b in boxes) - pad
    y0 = min(b[1] for b in boxes) - pad
    x1 = max(b[2] for b in boxes) + pad
    y1 = max(b[3] for b in boxes) + pad
    w, h = size
    return (max(0.0, x0), max(0.0, y0), min(w, x1), min(h, y1))


def align(sources: list[dict], rendition: Path) -> list[dict]:
    """Locates each source block in the rendition. Words are taken in order from a cursor, so a
    repeated phrase resolves to the occurrence that follows the previous block."""
    stream, images, sizes = _words(rendition)
    cursor, image_index, out, page_index = 0, 0, [], {}
    last_page = 1
    for src in sources:
        hits = []
        if src["kind"] == "image":
            if image_index < len(images):
                page, box = images[image_index]
                hits = [(page, box)]
            image_index += 1
            matched = 1.0 if hits else 0.0
        else:
            want = tokens(src["text"] if src["kind"] != "table-row" else " ".join(src["cells"]))
            # Table rows are matched as a bag of words in a window: wrapped cells interleave lines.
            window = stream[cursor:cursor + len(want) * PARAMS["window"] + 20]
            remaining = list(want)
            picked = []
            for offset, (t, page, box) in enumerate(window):
                if t in remaining:
                    remaining.remove(t)
                    picked.append(offset)
                    if not remaining:
                        break
                elif src["kind"] != "table-row" and picked and offset - picked[-1] > 3:
                    # Paragraphs must be contiguous: restart if the run broke.
                    remaining, picked = list(want), []
                    if t in remaining:
                        remaining.remove(t)
                        picked.append(offset)
            matched = (len(want) - len(remaining)) / len(want) if want else 0.0
            if picked and matched >= PARAMS["min_match"]:
                hits = [(window[o][1], window[o][2]) for o in picked]
                cursor += picked[-1] + 1
        if hits:
            pages = sorted({p for p, _ in hits})
            parts = [(p, _union([b for q, b in hits if q == p], size=sizes[p])) for p in pages]
            page, region = parts[0]
            extra = {"continues": [{"page": p, "region": [round(v, 1) for v in r]} for p, r in parts[1:]]} if len(parts) > 1 else {}
            approximate = matched < 1.0
            last_page = parts[-1][0]
        else:
            # Not found in the rendition: cite the page where the previous block ended.
            page, region, extra, approximate = last_page, (0, 0) + sizes[last_page], {}, True
        index = page_index.get(page, 0)
        page_index[page] = index + 1
        meta = {k: src[k] for k in ("kind", "source", "section", "ocr") if src.get(k) not in (None, False)}
        if src.get("cells"):
            meta["cells"] = src["cells"]
        out.append(block(page, index, src["text"], region, sizes[page], "pt", **meta, **extra,
                         **({"approximate": True} if approximate else {})))
    return out


def docx(path, max_pages: int, outdir: Path, seconds: int) -> dict:
    path = Path(path)
    check_package(path, "docx")
    safe = outdir / "sanitized.docx"
    neutralized = sanitize(path, safe)
    sources = source_blocks(safe)
    rendition = render(safe, outdir, seconds)
    safe.unlink(missing_ok=True)
    import pdfplumber
    with pdfplumber.open(rendition) as pdf:
        pages = len(pdf.pages)
    if pages > max_pages:
        raise Refused("too_many_pages")
    blocks = align(sources, rendition)
    return {"blocks": blocks, "pages": pages, "view": {"kind": "pdf", "pages": pages},
            "engine": {"extractor": "python-docx", "renderer": renderer_version(), "renderParams": PARAMS,
                       "ocr": ocr.version(), "externalTargetsNeutralized": neutralized,
                       "approximate": sum(1 for b in blocks if b.get("approximate"))}}
