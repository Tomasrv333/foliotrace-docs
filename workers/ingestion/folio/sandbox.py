"""Isolated parsing. Runs in a child process with CPU, memory and page limits.

    python -m folio.sandbox <path> <max_pages> <outdir>

The format comes from the object key's extension (the API derives it from the accepted
extension and checks the file signature). Prints {"blocks", "pages", "view", "engine"} as JSON on
stdout; derived views (DOCX rendition, image pages) are written under <outdir>. A refusal prints
{"error": code} and exits with REFUSED. The parent (folio.jobs) applies resource limits and a
wall-clock timeout; nothing from the document is logged.
"""
import json
import os
import sys
from pathlib import Path

REFUSED = 4


def extract(path: Path, max_pages: int, outdir: Path) -> dict:
    from . import formats

    fmt = formats.of_key(path.name)
    if fmt == "pdf":
        from .scans import pdf
        return pdf(path, max_pages)
    if fmt == "image":
        from .scans import image
        return image(path, max_pages, outdir)
    if fmt == "docx":
        from .office import docx
        return docx(path, max_pages, outdir, int(os.environ.get("FOLIO_PARSE_SECONDS", "120")))
    from .sheets import xlsx
    return xlsx(path, max_pages)


def main(argv) -> int:
    from .formats import Refused

    path, max_pages = Path(argv[0]), int(argv[1])
    outdir = Path(argv[2]) if len(argv) > 2 else Path(os.environ.get("TMPDIR", "/tmp"))
    try:
        result = extract(path, max_pages, outdir)
    except Refused as e:
        json.dump({"error": str(e)}, sys.stdout)
        return REFUSED
    if not result["blocks"]:
        json.dump({"error": "no_text"}, sys.stdout)
        return REFUSED
    json.dump(result, sys.stdout, ensure_ascii=False)
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
