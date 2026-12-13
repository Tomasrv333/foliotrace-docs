"""Formats accepted by the own library (H2.2) and the checks shared by their extractors.

Each extractor returns blocks in the citation unit of its format:

| format | page                 | region unit                                   | view kept for citations          |
|--------|----------------------|-----------------------------------------------|----------------------------------|
| pdf    | PDF page             | pt: PDF points after rotation, top-left origin | the original PDF                 |
| docx   | page of the rendition| pt on the fixed rendition (view.pdf)           | view.pdf, rendered once per version |
| image  | frame (TIFF) or 1    | px of the upright image (EXIF applied)         | one PNG per page                 |
| xlsx   | sheet, from 1        | cell: first column, first row, last column, last row (from 1) | none: the cells travel in the citation |

Extensions are configurable (FOLIO_FORMATS here, Folio__Formats in the API). D1 is still open:
the default list is .pdf, .docx, .xlsx, .png, .jpg, .jpeg, .tif and .tiff.
"""
import os
import zipfile

EXTENSIONS = {
    ".pdf": "pdf", ".docx": "docx", ".xlsx": "xlsx",
    ".png": "image", ".jpg": "image", ".jpeg": "image", ".tif": "image", ".tiff": "image",
}
CONTENT_TYPES = {
    "pdf": "application/pdf",
    "docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
}
# Main part that [Content_Types].xml must declare. A macro-enabled main part (docm, xlsm) is refused.
MAIN_PARTS = {
    "docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml",
    "xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml",
}
LIMITS = {
    # Archives: total uncompressed bytes, entries and compression ratio (zip bombs).
    "zip_bytes": int(os.environ.get("FOLIO_ZIP_MAX_MB", "200")) * 1024 * 1024,
    "zip_entries": 5000,
    "zip_ratio": 200,
    "image_pixels": int(os.environ.get("FOLIO_IMAGE_MAX_PIXELS", "60000000")),
    "cells": int(os.environ.get("FOLIO_MAX_CELLS", "200000")),
}


class Refused(Exception):
    """The same bytes would fail again. The message is a stable error code, never content."""


def enabled() -> set[str]:
    raw = os.environ.get("FOLIO_FORMATS")
    if not raw:
        return set(EXTENSIONS)
    return {e.strip().lower() if e.strip().startswith(".") else "." + e.strip().lower()
            for e in raw.split(",") if e.strip()} & set(EXTENSIONS)


def of_key(object_key: str) -> str:
    """Format of a stored object, from the extension the API put in its key ({version}.{ext})."""
    ext = os.path.splitext(object_key)[1].lower()
    if ext not in EXTENSIONS:
        raise Refused("unsupported_format")
    return EXTENSIONS[ext]


def check_package(path, fmt: str) -> None:
    """Office Open XML package: size limits, the expected main part and no macros or ActiveX."""
    try:
        with zipfile.ZipFile(path) as z:
            infos = z.infolist()
            if len(infos) > LIMITS["zip_entries"]:
                raise Refused("archive_too_large")
            total = 0
            for info in infos:
                total += info.file_size
                if total > LIMITS["zip_bytes"]:
                    raise Refused("archive_too_large")
                if info.compress_size and info.file_size / info.compress_size > LIMITS["zip_ratio"] and info.file_size > 1024 * 1024:
                    raise Refused("archive_too_large")
                name = info.filename.lower()
                if name.endswith("vbaproject.bin") or "/activex/" in name:
                    raise Refused("macros_present")
            types = z.read("[Content_Types].xml").decode("utf-8", "replace")
    except (zipfile.BadZipFile, KeyError, OSError, EOFError):
        raise Refused("invalid_file")
    if "macroEnabled" in types or "vbaProject" in types:
        raise Refused("macros_present")
    if MAIN_PARTS[fmt] not in types:
        raise Refused("invalid_file")


def block(page: int, index: int, text: str, region, page_size, unit: str, **extra) -> dict:
    return {"page": page, "index": index, "text": text, "region": [round(float(v), 1) for v in region],
            "pageSize": [round(float(v), 1) for v in page_size], "unit": unit, **extra}
