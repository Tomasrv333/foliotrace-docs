"""Native-text PDF extraction into blocks with visual coordinates.

Coordinates follow contracts/citation.json: PDF points after the page
rotation, top-left origin, pages counted from 1. pdfplumber already reports
words in that space, including pages with /Rotate.
"""
from dataclasses import dataclass

import pdfplumber

PARAMS = {
    "extractor": "pdfplumber",
    "x_tolerance": 3,
    "y_tolerance": 3,
    # Lines whose vertical gap is below this fraction of the line height join the same block.
    "block_gap": 0.75,
    "padding": 2.0,
}


@dataclass(frozen=True)
class Block:
    page: int
    index: int
    text: str
    region: tuple[float, float, float, float]
    page_size: tuple[float, float]


def _lines(words):
    lines = []
    for word in sorted(words, key=lambda w: (round(w["top"]), w["x0"])):
        if lines and abs(lines[-1][0]["top"] - word["top"]) <= PARAMS["y_tolerance"]:
            lines[-1].append(word)
        else:
            lines.append([word])
    return lines


def _box(words):
    return (min(w["x0"] for w in words), min(w["top"] for w in words),
            max(w["x1"] for w in words), max(w["bottom"] for w in words))


def extract(path) -> list[Block]:
    blocks = []
    with pdfplumber.open(path) as pdf:
        for page in pdf.pages:
            words = page.extract_words(x_tolerance=PARAMS["x_tolerance"],
                                       y_tolerance=PARAMS["y_tolerance"])
            groups = []
            for line in _lines(words):
                top, bottom = _box(line)[1], _box(line)[3]
                if groups:
                    previous = groups[-1][-1]
                    height = _box(previous)[3] - _box(previous)[1]
                    if top - _box(previous)[3] < PARAMS["block_gap"] * height:
                        groups[-1].append(line)
                        continue
                groups.append([line])
            for index, group in enumerate(groups):
                flat = [w for line in group for w in line]
                x0, y0, x1, y1 = _box(flat)
                pad = PARAMS["padding"]
                region = (max(0, x0 - pad), max(0, y0 - pad),
                          min(page.width, x1 + pad), min(page.height, y1 + pad))
                text = "\n".join(" ".join(w["text"] for w in line) for line in group)
                blocks.append(Block(page.page_number, index, text,
                                    tuple(round(v, 1) for v in region),
                                    (float(page.width), float(page.height))))
    return blocks


def crop_text(path, page: int, region) -> str:
    """Text inside a cited region, used to verify that evidence still resolves."""
    with pdfplumber.open(path) as pdf:
        return pdf.pages[page - 1].crop(region).extract_text()
