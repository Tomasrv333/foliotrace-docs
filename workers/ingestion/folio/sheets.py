"""XLSX: sheets, tables, headers, ranges and saved formula results (H2.2).

The workbook is read twice with openpyxl: once for the values Excel saved (data_only) and once
for the formulas. Nothing is recalculated by a spreadsheet engine and external links are not
loaded. Each sheet is a "page" (from 1). Regions are the defined tables of the sheet and then
the islands of non-empty rows outside them. A region with a header row gives one block per data
row, carrying the header as context (Concepto: Transporte; Valor: 120000), so a citation points at
one row (Costos!B5:D5). A region without header is cut into chunks of CHUNK_ROWS rows. Each block's
citation is the sheet and range plus its cells, header included.

A formula whose result was not saved is marked as such. For SUM, AVERAGE, MIN, MAX and COUNT over
one range of the same sheet FolioTrace computes the result deterministically and labels it as
computed, never as the saved value. If a saved result disagrees with that computation, the cell
is flagged.
"""
import datetime as dt
import re
import warnings
from decimal import Decimal

from .formats import LIMITS, Refused, block, check_package

CHUNK_ROWS = 20
PARAMS = {"extractor": "openpyxl", "chunk_rows": CHUNK_ROWS, "functions": ["SUM", "AVERAGE", "MIN", "MAX", "COUNT"]}
SIMPLE = re.compile(r"^=\s*(SUM|AVERAGE|MIN|MAX|COUNT)\(\s*\$?([A-Z]{1,3})\$?(\d+)\s*:\s*\$?([A-Z]{1,3})\$?(\d+)\s*\)\s*$", re.I)


def show(value) -> str:
    if value is None:
        return ""
    if isinstance(value, bool):
        return "VERDADERO" if value else "FALSO"
    if isinstance(value, float):
        return str(int(value)) if value.is_integer() else repr(value)
    if isinstance(value, (dt.datetime, dt.date, dt.time)):
        if isinstance(value, dt.datetime) and value.time() == dt.time(0):
            return value.date().isoformat()
        return value.isoformat()
    return " ".join(str(value).split())


def quote(sheet: str) -> str:
    return sheet if re.fullmatch(r"[A-Za-z_][\w.]*", sheet) else "'" + sheet.replace("'", "''") + "'"


def a1(c0, r0, c1, r1) -> str:
    from openpyxl.utils import get_column_letter as col
    start = f"{col(c0)}{r0}"
    return start if (c0, r0) == (c1, r1) else f"{start}:{col(c1)}{r1}"


def compute(formula: str, values):
    """Deterministic result of a supported formula, or None. `values(col, row)` reads saved values."""
    from openpyxl.utils import column_index_from_string as idx
    m = SIMPLE.match(formula or "")
    if not m:
        return None
    fn, c0, r0, c1, r1 = m.group(1).upper(), idx(m.group(2).upper()), int(m.group(3)), idx(m.group(4).upper()), int(m.group(5))
    numbers = []
    for r in range(min(r0, r1), max(r0, r1) + 1):
        for c in range(min(c0, c1), max(c0, c1) + 1):
            v = values(c, r)
            if isinstance(v, bool) or v is None:
                continue
            if isinstance(v, (int, float, Decimal)):
                numbers.append(Decimal(str(v)))
            elif fn != "COUNT":
                return None  # text inside the range: not a plain numeric aggregate
    if fn == "COUNT":
        result = Decimal(len(numbers))
    elif not numbers:
        result = Decimal(0) if fn == "SUM" else None
    else:
        result = {"SUM": sum(numbers), "MIN": min(numbers), "MAX": max(numbers),
                  "AVERAGE": sum(numbers) / len(numbers)}[fn]
    if result is None:
        return None
    return int(result) if result == result.to_integral_value() else float(result)


def _regions(ws_values, ws_formulas):
    from openpyxl.utils import range_boundaries
    covered, regions = set(), []
    for table in ws_formulas.tables.values():
        c0, r0, c1, r1 = range_boundaries(table.ref)
        regions.append({"bounds": (c0, r0, c1, r1), "table": table.displayName, "header": bool(table.headerRowCount)})
        covered |= {(c, r) for c in range(c0, c1 + 1) for r in range(r0, r1 + 1)}

    def filled(c, r):
        return (c, r) not in covered and (ws_formulas.cell(r, c).value not in (None, "") or
                                          ws_values.cell(r, c).value not in (None, ""))

    group = []
    for r in range(1, (ws_formulas.max_row or 0) + 2):
        cols = [c for c in range(1, (ws_formulas.max_column or 0) + 1) if filled(c, r)] if r <= ws_formulas.max_row else []
        if cols:
            group.append((r, cols))
            continue
        if group:
            c0 = min(min(cs) for _, cs in group)
            c1 = max(max(cs) for _, cs in group)
            r0, r1 = group[0][0], group[-1][0]
            first = [ws_values.cell(r0, c).value for c in range(c0, c1 + 1)]
            header = r1 > r0 and all(isinstance(v, str) and v.strip() for v in first)
            regions.append({"bounds": (c0, r0, c1, r1), "table": None, "header": header})
            group = []
    return sorted(regions, key=lambda g: (g["bounds"][1], g["bounds"][0]))


def xlsx(path, max_pages: int) -> dict:
    import openpyxl

    check_package(path, "xlsx")
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("ignore")
            values = openpyxl.load_workbook(path, data_only=True, keep_links=False, keep_vba=False)
            formulas = openpyxl.load_workbook(path, data_only=False, keep_links=False, keep_vba=False)
    except Exception:
        raise Refused("invalid_file")
    names = formulas.sheetnames
    if len(names) > max_pages:
        raise Refused("too_many_pages")
    if sum((formulas[n].max_row or 0) * (formulas[n].max_column or 0) for n in names) > LIMITS["cells"]:
        raise Refused("too_many_cells")
    blocks, flagged = [], {"uncached": 0, "computed": 0, "mismatch": 0}
    for page, name in enumerate(names, start=1):
        wf, wv = formulas[name], values[name]
        hidden = wf.sheet_state != "visible"
        size = (wf.max_column or 1, wf.max_row or 1)
        index = 0
        for region in _regions(wv, wf):
            c0, r0, c1, r1 = region["bounds"]
            head = r0 if region["header"] and r1 > r0 else None
            first = r0 + 1 if head else r0
            header_cells = [show(wv.cell(head, c).value) for c in range(c0, c1 + 1)] if head else None
            step = 1 if head else CHUNK_ROWS
            for start in range(first, r1 + 1, step):
                end = min(r1, start + step - 1)
                rows, notes = [], {}
                for r in range(start, end + 1):
                    row = []
                    for c in range(c0, c1 + 1):
                        f = wf.cell(r, c).value
                        saved = wv.cell(r, c).value
                        text = show(saved)
                        if isinstance(f, str) and f.startswith("="):
                            note = {"formula": f, "cached": saved is not None}
                            result = compute(f, lambda cc, rr: wv.cell(rr, cc).value)
                            if saved is None:
                                flagged["uncached"] += 1
                                text = f"{f} (fórmula sin valor guardado"
                                if result is not None:
                                    note["computed"] = result
                                    flagged["computed"] += 1
                                    text += f"; cálculo determinista: {show(result)}"
                                text += ")"
                            elif result is not None and isinstance(saved, (int, float)) and abs(float(saved) - float(result)) > 1e-9:
                                note["computed"] = result
                                note["mismatch"] = True
                                flagged["mismatch"] += 1
                            notes[a1(c, r, c, r)] = note
                        elif f is not None and not isinstance(f, str) and saved is None:
                            text = show(f)  # array formulas and other objects: keep what openpyxl saw
                        row.append(text)
                    rows.append(row)
                top = start
                rng = a1(c0, top, c1, end)
                cells = ([header_cells] if header_cells else []) + rows
                label = f"Hoja {name}" + (f" · Tabla {region['table']}" if region["table"] else "") + f" · {quote(name)}!{rng}"
                lines = [label]
                if header_cells:
                    for row in rows:
                        lines.append("; ".join(f"{h}: {v}" if h else v for h, v in zip(header_cells, row) if v))
                else:
                    lines += [" | ".join(v for v in row if v) for row in rows]
                extra = {"sheet": name, "range": f"{quote(name)}!{rng}", "cells": cells}
                if header_cells:
                    extra["headerRow"] = head
                if region["table"]:
                    extra["table"] = region["table"]
                if notes:
                    extra["formulas"] = notes
                if hidden:
                    extra["hidden"] = True
                blocks.append(block(page, index, "\n".join(l for l in lines if l), (c0, top, c1, end), size, "cell", **extra))
                index += 1
    return {"blocks": blocks, "pages": len(names), "view": None,
            "engine": {**PARAMS, "openpyxl": openpyxl.__version__, "formulas": flagged}}
