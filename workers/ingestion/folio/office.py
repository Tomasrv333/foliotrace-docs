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

Headers and footers (I1) of every section (default, first page, even pages) are blocks of kind
`header` or `footer` with source header/<section>/<variant>/<n>. They repeat, so each is found
on every page inside the top or bottom PARAMS["margin_zone"] of the page: the citation names the
first page and lists the others in `repeats`. Text boxes are blocks of kind `textbox` with source
<paragraph>/txbx[k], placed right after the paragraph that anchors them; they float, so they are
found anywhere in the rendition. Words of headers, footers and text boxes leave the stream before
the body is aligned.

Nothing in the document is executed: macro-enabled packages are refused, and relationships to
external targets (linked images, templates, OLE) are neutralized before rendering so LibreOffice
fetches nothing. Hyperlinks are kept as text. Footnotes, endnotes and comments are not indexed yet.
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

PARAMS = {"renderer": "libreoffice", "filter": "writer_pdf_Export", "min_match": 0.8, "window": 4,
          "margin_zone": 0.2, "skip": 3}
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


W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
NS = {"w": W, "mc": "http://schemas.openxmlformats.org/markup-compatibility/2006"}


def _textboxes(element) -> list[str]:
    """Text of the text boxes anchored in a paragraph, outermost first. A box written twice (the
    DrawingML choice and its VML fallback) counts once: the fallback is skipped."""
    from docx.text.paragraph import Paragraph

    from lxml import etree

    out = []
    for content in etree.XPath(".//w:txbxContent[not(ancestor::mc:Fallback)]", namespaces=NS)(element):
        if etree.XPath("ancestor::w:txbxContent", namespaces=NS)(content):
            continue  # a box nested in a box is read with its parent
        lines = []
        for p in content.iter(f"{{{W}}}p"):
            text = " ".join(Paragraph(p, None).text.split())
            if text:
                lines.append(text)
        if lines:
            out.append("\n".join(lines))
    return out


def _story(children, part, parent, prefix: str, zone: str, section) -> list[dict]:
    """Blocks of one story (the body, a header or a footer) in order, with their source anchor.

    Body paragraphs are `paragraph` or `heading`; in a header or footer they take the zone as
    kind. Text boxes become their own `textbox` block right after the paragraph that anchors them.
    """
    from docx.table import Table
    from docx.text.paragraph import Paragraph
    from PIL import Image

    out = []
    for i, element in enumerate(children):
        tag = element.tag.rsplit("}", 1)[-1]
        if tag == "p":
            paragraph = Paragraph(element, parent)
            text = " ".join(paragraph.text.split())
            try:
                style = (paragraph.style.name if paragraph.style is not None else "") or ""
            except Exception:
                style = ""
            heading = zone == "body" and style.startswith(("Heading", "Title", "Título"))
            if text:
                if heading:
                    section = text
                kind = "heading" if heading else ("paragraph" if zone == "body" else zone)
                out.append({"kind": kind, "text": text, "source": f"{prefix}/{i}", "section": section, "zone": zone})
            for k, box in enumerate(_textboxes(element), start=1):
                out.append({"kind": "textbox", "text": box, "source": f"{prefix}/{i}/txbx[{k}]",
                            "section": section, "zone": zone})
            for k, rel in enumerate(element.xpath(".//a:blip/@r:embed")):
                alt = " ".join(element.xpath(".//wp:docPr/@descr")).strip()
                recognized = ""
                related = part.related_parts.get(rel)
                if related is not None:
                    try:
                        with Image.open(io.BytesIO(related.blob)) as picture:
                            picture.load()
                            recognized = "\n".join(b["text"] for b in ocr.blocks(picture.convert("RGB")))
                    except Exception:
                        recognized = ""
                text = "\n".join(t for t in [f"Imagen: {alt}" if alt else "", recognized] if t)
                out.append({"kind": "image", "text": text or "Imagen", "source": f"{prefix}/{i}/img[{k + 1}]",
                            "section": section, "ocr": bool(recognized), "zone": zone})
        elif tag == "tbl":
            table = Table(element, parent)
            rows = [_cells(r) for r in table.rows]
            header = rows[0] if len(rows) > 1 and all(rows[0]) else None
            for r, cells in enumerate(rows, start=1):
                if not any(cells):
                    continue
                if header and r > 1:
                    text = "; ".join(f"{h}: {v}" for h, v in zip(header, cells) if v)
                else:
                    text = " | ".join(c for c in cells if c)
                out.append({"kind": "table-row", "text": text, "source": f"{prefix}/{i}/tr[{r}]",
                            "section": section, "cells": cells, "header": r == 1 and header is not None,
                            "zone": zone})
    return out


def _margins(document) -> tuple[list[dict], list[dict]]:
    """Headers and footers of every section (default, first page and even pages). A section that
    links to the previous one repeats it and adds nothing. Source: header/<section>/<kind>/<n>."""
    heads, feet = [], []
    for s, section in enumerate(document.sections, start=1):
        for zone, target in (("header", heads), ("footer", feet)):
            for variant, attr in (("default", zone), ("first", f"first_page_{zone}"), ("even", f"even_page_{zone}")):
                story = getattr(section, attr)
                if story.is_linked_to_previous:
                    continue
                target.extend(_story(list(story._element.iterchildren()), story.part, story,
                                     f"{zone}/{s}/{variant}", zone, None))
    return heads, feet


def source_blocks(path: Path) -> list[dict]:
    """Blocks of the DOCX with their source anchor, no layout yet: headers, then the body in
    order (text boxes after their paragraph), then footers."""
    import docx

    try:
        document = docx.Document(str(path))
    except Exception:
        raise Refused("invalid_file")
    body = _story(list(document.element.body.iterchildren()), document.part, document, "body", "body", None)
    try:
        heads, feet = _margins(document)
    except Exception:
        heads, feet = [], []
    return heads + body + feet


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


def _match(window, want, contiguous: bool):
    """Offsets in window that cover want, and the share of want covered. Paragraphs must be a run
    (a break of more than 3 tokens restarts); table rows are a bag of words."""
    remaining, picked = list(want), []
    for offset, (t, _page, _box) in enumerate(window):
        if t in remaining:
            remaining.remove(t)
            picked.append(offset)
            if not remaining:
                break
        elif contiguous and picked and offset - picked[-1] > 3:
            remaining, picked = list(want), []
    matched = (len(want) - len(remaining)) / len(want) if want else 0.0
    return picked, matched


def _sequence(window, want):
    """Best in-order occurrence of want in window: words follow each other with at most
    PARAMS["skip"] foreign words between them, and a word of want may be missing. Used where the
    text can be anywhere (text boxes, headers, footers), so a common word elsewhere is not taken."""
    if not want:
        return [], 0.0
    best, best_matched = [], 0.0
    firsts = set(want[:3])
    for start, (t, _p, _b) in enumerate(window):
        if t not in firsts:
            continue
        j = want.index(t)
        picked, pos = [start], start
        for w in want[j + 1:]:
            for nxt in range(pos + 1, min(len(window), pos + 2 + PARAMS["skip"])):
                if window[nxt][0] == w:
                    picked.append(nxt)
                    pos = nxt
                    break
        matched = len(picked) / len(want)
        if matched > best_matched:
            best, best_matched = picked, matched
            if matched == 1.0:
                break
    return best, best_matched


def _parts(hits, sizes):
    pages = sorted({p for p, _ in hits})
    return [(p, _union([b for q, b in hits if q == p], size=sizes[p])) for p in pages]


def _margin_hits(src, stream, sizes, used):
    """A header or footer repeats on many pages: find it on each page, inside the top or bottom
    PARAMS["margin_zone"] of the page. Returns [(page, [stream positions])]."""
    want = tokens(src["text"] if src["kind"] != "table-row" else " ".join(src["cells"]))
    if not want:
        return []
    zone, found, by_page = src["zone"], [], {}
    for pos, (t, page, box) in enumerate(stream):
        if pos in used:
            continue
        height = sizes[page][1]
        if (zone == "header" and box[1] <= height * PARAMS["margin_zone"]) or \
           (zone == "footer" and box[3] >= height * (1 - PARAMS["margin_zone"])):
            by_page.setdefault(page, []).append(pos)
    for page, positions in sorted(by_page.items()):
        window = [stream[p] for p in positions]
        if src["kind"] == "table-row":
            picked, matched = _match(window, want, False)
        else:
            picked, matched = _sequence(window, want)
        if picked and matched >= PARAMS["min_match"]:
            found.append((page, [positions[o] for o in picked]))
    return found


def align(sources: list[dict], rendition: Path) -> list[dict]:
    """Locates each source block in the rendition.

    Headers and footers are found first on every page (they repeat), then text boxes anywhere in
    the rendition (they float beside the text that anchors them); their words leave the stream.
    Body blocks then take words in order from a cursor, so a repeated phrase resolves to the
    occurrence that follows the previous block and a page's header no longer breaks a paragraph
    that crosses the page."""
    stream, images, sizes = _words(rendition)
    used: set[int] = set()
    found: dict[int, tuple] = {}  # source index -> (hits, matched, repeats)

    for n, src in enumerate(sources):
        if src["zone"] in ("header", "footer") and src["kind"] != "image":
            pages = _margin_hits(src, stream, sizes, used)
            for _page, positions in pages:
                used.update(positions)
            if pages:
                first = [(stream[p][1], stream[p][2]) for p in pages[0][1]]
                repeats = [{"page": pg, "region": [round(v, 1) for v in _union([stream[p][2] for p in pos], size=sizes[pg])]}
                           for pg, pos in pages[1:]]
                found[n] = (first, 1.0, repeats)
    for n, src in enumerate(sources):
        if src["kind"] == "textbox" and n not in found:
            free = [p for p in range(len(stream)) if p not in used]
            picked, matched = _sequence([stream[p] for p in free], tokens(src["text"]))
            if picked and matched >= PARAMS["min_match"]:
                positions = [free[o] for o in picked]
                used.update(positions)
                found[n] = ([(stream[p][1], stream[p][2]) for p in positions], matched, [])

    # Images that repeat at the same box on several pages belong to a header or footer.
    seen: dict[tuple, list[int]] = {}
    for page, box in images:
        seen.setdefault(tuple(round(v) for v in box), []).append(page)
    margin_images = [(pages[0], box) for box, pages in seen.items() if len(set(pages)) > 1]
    body_images = [(page, box) for page, box in images if len(set(seen[tuple(round(v) for v in box)])) == 1]

    body = [stream[p] for p in range(len(stream)) if p not in used]
    cursor, image_index, margin_index, out, page_index = 0, 0, 0, [], {}
    last_page = 1
    for n, src in enumerate(sources):
        repeats = []
        hits, matched = [], 0.0
        if n in found:
            hits, matched, repeats = found[n]
        elif src["kind"] == "image":
            pool, at = (body_images, image_index) if src["zone"] == "body" else (margin_images, margin_index)
            if at < len(pool):
                hits = [pool[at]]
            if src["zone"] == "body":
                image_index += 1
            else:
                margin_index += 1
            matched = 1.0 if hits else 0.0
        elif src["zone"] == "body" and src["kind"] != "textbox":
            want = tokens(src["text"] if src["kind"] != "table-row" else " ".join(src["cells"]))
            # Table rows are matched as a bag of words in a window: wrapped cells interleave lines.
            window = body[cursor:cursor + len(want) * PARAMS["window"] + 20]
            picked, matched = _match(window, want, src["kind"] != "table-row")
            if picked and matched >= PARAMS["min_match"]:
                hits = [(window[o][1], window[o][2]) for o in picked]
                cursor += picked[-1] + 1
            else:
                hits = []
        if hits:
            parts = _parts(hits, sizes)
            page, region = parts[0]
            extra = {"continues": [{"page": p, "region": [round(v, 1) for v in r]} for p, r in parts[1:]]} if len(parts) > 1 else {}
            if repeats:
                extra["repeats"] = repeats
            approximate = matched < 1.0
            if src["zone"] == "body":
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
