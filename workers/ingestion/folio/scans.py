"""PDF with selective OCR and images (PNG, JPEG, TIFF). H2.2.

PDF: pages with a text layer keep the native extraction of H0.1. A page without any word is
rendered with PDFium at PARAMS dpi and read with Tesseract; pixel boxes are scaled by 72/dpi to
PDF points. PDFium renders the page after its /Rotate, the same space pdfplumber reports, so a
scanned rotated page cites like a native one.

Mixed pages (I1): a page with native text can also carry a scanned picture (a signed form pasted
into a report, a photographed receipt). Each image on such a page that is large enough
(MIXED["min_side_pt"] on both sides and MIXED["min_page_share"] of the page) and has no native
words over it (at most MIXED["max_words_inside"], so a searchable "sandwich" scan is not read
twice) is cropped from the same PDFium rendering and read with Tesseract. The OCR boxes are
moved back by the crop origin, so the region is in PDF points of the page like any native block,
and the block keeps the image box it came from in `image`. Logos and small pictures are skipped.

Images: EXIF orientation is applied first and the upright image is saved as the PNG view, so the
region (pixels of that PNG) and what the viewer shows are the same picture. Each TIFF frame is a
page. Pillow's decompression bomb check is an error, not a warning.
"""
import warnings
from pathlib import Path

from . import ocr
from .extract import extract
from .formats import LIMITS, Refused, block

MIXED = {"min_side_pt": 72.0, "min_page_share": 0.06, "max_words_inside": 3}


def _scanned_images(path, with_text: set[int]) -> dict[int, list[tuple]]:
    """Image boxes (PDF points) worth OCR on pages that also have native text."""
    import pdfplumber

    found = {}
    with pdfplumber.open(path) as doc:
        for page in doc.pages:
            if page.page_number not in with_text or not page.images:
                continue
            width, height = float(page.width), float(page.height)
            words = page.extract_words(x_tolerance=3, y_tolerance=3)
            boxes = []
            for im in page.images:
                x0, y0 = max(0.0, float(im["x0"])), max(0.0, float(im["top"]))
                x1, y1 = float(im["x1"]), float(im["bottom"])
                if x1 - x0 < MIXED["min_side_pt"] or y1 - y0 < MIXED["min_side_pt"]:
                    continue
                if (x1 - x0) * (y1 - y0) < MIXED["min_page_share"] * width * height:
                    continue
                covered = sum(1 for w in words
                              if x0 <= (w["x0"] + w["x1"]) / 2 <= x1 and y0 <= (w["top"] + w["bottom"]) / 2 <= y1)
                if covered > MIXED["max_words_inside"]:
                    continue
                box = (round(x0, 1), round(y0, 1), round(x1, 1), round(y1, 1))
                if box not in boxes:
                    boxes.append(box)
            if boxes:
                found[page.page_number] = boxes
    return found


def pdf(path, max_pages: int) -> dict:
    import pdfplumber
    import pypdfium2 as pdfium

    try:
        with pdfplumber.open(path) as doc:
            pages = len(doc.pages)
            sizes = [(float(p.width), float(p.height)) for p in doc.pages]
    except Exception:
        raise Refused("invalid_pdf")
    if pages == 0:
        raise Refused("invalid_pdf")
    if pages > max_pages:
        raise Refused("too_many_pages")
    try:
        native = extract(path)
    except Exception:
        raise Refused("invalid_pdf")
    out = [block(b.page, b.index, b.text, b.region, b.page_size, "pt") for b in native]
    with_text = {b.page for b in native}
    scanned = [n for n in range(1, pages + 1) if n not in with_text]
    try:
        mixed = _scanned_images(path, with_text)
    except Exception:
        raise Refused("invalid_pdf")
    ocr_images = []
    if scanned or mixed:
        scale = ocr.PARAMS["dpi"] / 72
        document = pdfium.PdfDocument(str(path))
        try:
            for number in sorted(set(scanned) | set(mixed)):
                image = document[number - 1].render(scale=scale, grayscale=True).to_pil()
                width, height = sizes[number - 1]
                if number in scanned:
                    for index, b in enumerate(ocr.blocks(image, 1 / scale, (width, height))):
                        out.append(block(number, index, b["text"], b["region"], (width, height), "pt",
                                         ocr=True, confidence=b["confidence"]))
                    continue
                index = sum(1 for b in out if b["page"] == number)
                for box in mixed[number]:
                    x0, y0, x1, y1 = box
                    crop = image.crop((int(x0 * scale), int(y0 * scale),
                                       min(image.width, int(x1 * scale) + 1), min(image.height, int(y1 * scale) + 1)))
                    found = ocr.blocks(crop, 1 / scale, (x1 - x0, y1 - y0))
                    ocr_images.append({"page": number, "region": list(box), "blocks": len(found)})
                    for b in found:
                        rx0, ry0, rx1, ry1 = b["region"]
                        region = (x0 + rx0, y0 + ry0, min(width, x0 + rx1), min(height, y0 + ry1))
                        out.append(block(number, index, b["text"], region, (width, height), "pt",
                                         ocr=True, confidence=b["confidence"], image=list(box)))
                        index += 1
        finally:
            document.close()
    out.sort(key=lambda b: (b["page"], b["index"]))
    engine = {"extractor": "pdfplumber"}
    if scanned or mixed:
        engine.update(ocr=ocr.version(), ocrPages=scanned, ocrParams=ocr.PARAMS)
    if mixed:
        engine.update(ocrImages=ocr_images, mixedParams=MIXED)
    return {"blocks": out, "pages": pages, "view": None, "engine": engine}


EXPECTED = {".png": "PNG", ".jpg": "JPEG", ".jpeg": "JPEG", ".tif": "TIFF", ".tiff": "TIFF"}


def image(path, max_pages: int, outdir: Path) -> dict:
    from PIL import Image, ImageOps, ImageSequence

    Image.MAX_IMAGE_PIXELS = LIMITS["image_pixels"]
    with warnings.catch_warnings():
        warnings.simplefilter("error", Image.DecompressionBombWarning)
        try:
            source = Image.open(path)
            kind = source.format
        except (Image.DecompressionBombError, Image.DecompressionBombWarning):
            raise Refused("limits_exceeded")
        except Exception:
            raise Refused("invalid_file")
        if kind != EXPECTED.get(Path(path).suffix.lower()):
            raise Refused("invalid_file")
        frames = getattr(source, "n_frames", 1)
        if frames > max_pages:
            raise Refused("too_many_pages")
        views = outdir / "view"
        views.mkdir(parents=True, exist_ok=True)
        out = []
        try:
            for number, frame in enumerate(ImageSequence.Iterator(source), start=1):
                upright = ImageOps.exif_transpose(frame)
                if upright.mode not in ("L", "RGB"):
                    upright = upright.convert("RGB")
                upright.save(views / f"{number}.png", optimize=False)
                size = (upright.width, upright.height)
                for index, b in enumerate(ocr.blocks(upright, 1.0, size)):
                    out.append(block(number, index, b["text"], b["region"], size, "px",
                                     ocr=True, confidence=b["confidence"]))
        except (Image.DecompressionBombError, Image.DecompressionBombWarning):
            raise Refused("limits_exceeded")
        except (OSError, ValueError, SyntaxError):
            raise Refused("invalid_file")
    return {"blocks": out, "pages": frames, "view": {"kind": "png", "pages": frames},
            "engine": {"extractor": "pillow", "ocr": ocr.version(), "ocrParams": ocr.PARAMS, "exifTransposed": True}}
