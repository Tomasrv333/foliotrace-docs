"""Isolated PDF parsing. Runs in a child process with CPU, memory and page limits.

    python -m folio.sandbox <path> <max_pages>

Prints the blocks as JSON on stdout. Exit code 2 means too many pages, 3 an unreadable PDF.
The parent (folio.jobs) applies resource limits and a wall-clock timeout; nothing from the
document is logged.
"""
import json
import sys

TOO_MANY_PAGES = 2
INVALID_PDF = 3


def main(argv) -> int:
    path, max_pages = argv[0], int(argv[1])
    import pdfplumber

    from .extract import extract

    try:
        with pdfplumber.open(path) as pdf:
            pages = len(pdf.pages)
    except Exception:
        return INVALID_PDF
    if pages == 0:
        return INVALID_PDF
    if pages > max_pages:
        return TOO_MANY_PAGES
    try:
        blocks = extract(path)
    except Exception:
        return INVALID_PDF
    json.dump([{"page": b.page, "index": b.index, "text": b.text, "region": list(b.region),
                "pageSize": list(b.page_size)} for b in blocks], sys.stdout)
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
