"""PDF with selective OCR and images (PNG, JPEG, TIFF). H2.2.

PDF: pages with a text layer keep the native extraction of H0.1. A page without any word is
rendered with PDFium at PARAMS dpi and read with Tesseract; pixel boxes are scaled by 72/dpi to
PDF points. PDFium renders the page after its /Rotate, the same space pdfplumber reports, so a
scanned rotated page cites like a native one.

Images: EXIF orientation is applied first and the upright image is saved as the PNG view, so the
region (pixels of that PNG) and what the viewer shows are the same picture. Each TIFF frame is a
page. Pillow's decompression bomb check is an error, not a warning.
"""
import warnings
from pathlib import Path

from . import ocr
from .extract import extract
from .formats import LIMITS, Refused, block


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
    if scanned:
        scale = ocr.PARAMS["dpi"] / 72
        document = pdfium.PdfDocument(str(path))
        try:
            for number in scanned:
                image = document[number - 1].render(scale=scale, grayscale=True).to_pil()
                width, height = sizes[number - 1]
                for index, b in enumerate(ocr.blocks(image, 1 / scale, (width, height))):
                    out.append(block(number, index, b["text"], b["region"], (width, height), "pt",
                                     ocr=True, confidence=b["confidence"]))
        finally:
            document.close()
    out.sort(key=lambda b: (b["page"], b["index"]))
    engine = {"extractor": "pdfplumber"}
    if scanned:
        engine.update(ocr=ocr.version(), ocrPages=scanned, ocrParams=ocr.PARAMS)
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
