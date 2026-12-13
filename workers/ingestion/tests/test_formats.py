"""H2.2 format checks without the database: python -m unittest discover -s tests

They run the real sandbox (folio.jobs.parse) with Tesseract and LibreOffice, as the worker image
installs them. The full v0.2 matrix over the labelled fixtures is folio.matrix.
"""
import io
import json
import os
import shutil
import tempfile
import unittest
import zipfile
from pathlib import Path

from folio import jobs, office, sheets
from folio.formats import Refused

EVALS = Path(os.environ.get("FOLIO_EVALS") or Path(__file__).resolve().parent.parent.parent.parent / "evals")
FIXTURES = EVALS / "h2.2"


class Scratch(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def file(self, name: str, data: bytes) -> Path:
        path = self.tmp / name
        path.write_bytes(data)
        return path

    def refused(self, path: Path, code: str, env=None):
        old = {k: os.environ.get(k) for k in (env or {})}
        os.environ.update(env or {})
        try:
            with self.assertRaises(jobs.PermanentError) as caught:
                jobs.parse(path)
        finally:
            for k, v in old.items():
                if v is None:
                    os.environ.pop(k, None)
                else:
                    os.environ[k] = v
        self.assertEqual(str(caught.exception), code)


class Pdf(Scratch):
    def test_ocr_is_selective(self):
        native = jobs.parse(EVALS / "v1.pdf")
        self.assertFalse(any(b.get("ocr") for b in native["blocks"]))
        self.assertNotIn("ocr", native["engine"])
        scanned = jobs.parse(FIXTURES / "escaneo.pdf")
        self.assertEqual(scanned["engine"]["ocrPages"], [1, 2])
        self.assertTrue(all(b["ocr"] and b["unit"] == "pt" for b in scanned["blocks"]))

    def test_rotated_scan_uses_the_displayed_page_size(self):
        page2 = [b for b in jobs.parse(FIXTURES / "escaneo.pdf")["blocks"] if b["page"] == 2]
        self.assertTrue(page2)
        self.assertEqual(page2[0]["pageSize"], [650.0, 500.0], "page /Rotate 90 is cited upright")


class Images(Scratch):
    def test_exif_orientation_is_applied_to_text_and_view(self):
        out = self.tmp / "views"
        out.mkdir()
        result = jobs.parse(FIXTURES / "acta-girada.jpg", out)
        from PIL import Image
        with Image.open(out / "view" / "1.png") as view:
            self.assertEqual(view.size, (900, 1200), "upright view")
        self.assertEqual(result["blocks"][0]["pageSize"], [900.0, 1200.0])
        self.assertIn("FT-7781", result["blocks"][0]["text"])

    def test_signature_must_match_the_extension(self):
        png = (FIXTURES / "recibo.png").read_bytes()
        self.refused(self.file("disfrazado.jpg", png), "invalid_file")
        self.refused(self.file("disfrazado.docx", png), "invalid_file")
        self.refused(self.file("disfrazado.xlsx", png), "invalid_file")

    def test_decompression_bomb_is_refused(self):
        self.refused(self.file("grande.png", (FIXTURES / "recibo.png").read_bytes()), "limits_exceeded",
                     {"FOLIO_IMAGE_MAX_PIXELS": "1000"})

    def test_image_without_text(self):
        from PIL import Image
        buf = io.BytesIO()
        Image.new("L", (400, 300), 255).save(buf, "PNG")
        self.refused(self.file("blanco.png", buf.getvalue()), "no_text")


def repack(source: Path, target: Path, change):
    with zipfile.ZipFile(source) as zin, zipfile.ZipFile(target, "w", zipfile.ZIP_DEFLATED) as zout:
        for info in zin.infolist():
            data = change(info.filename, zin.read(info))
            if data is not None:
                zout.writestr(info, data)
        extra = change(None, None)
        for name, data in (extra or {}).items():
            zout.writestr(name, data)
    return target


class Docx(Scratch):
    def test_rendition_is_pinned_and_repagination_keeps_the_source(self):
        """Another engine or setting paginates differently. The stored rendition does not change,
        so the stored citation still opens its text, and the source anchor is the same block."""
        import pdfplumber

        first = self.tmp / "v"
        first.mkdir()
        stored = jobs.parse(FIXTURES / "contrato.docx", first)
        target = next(b for b in stored["blocks"] if "preaviso" in b["text"])
        self.assertEqual(target["page"], 2)

        # Same content with wider margins: the engine repaginates it.
        def margins(name, data):
            if name == "word/document.xml":
                return data.replace(b'w:left="1417"', b'w:left="3400"').replace(b'w:right="1417"', b'w:right="3400"')
            return data if name else None
        wide = repack(FIXTURES / "contrato.docx", self.tmp / "ancho.docx", margins)
        other = self.tmp / "w"
        other.mkdir()
        again = jobs.parse(wide, other)
        moved = next(b for b in again["blocks"] if "preaviso" in b["text"])
        self.assertEqual(moved["source"], target["source"], "same source block")
        self.assertNotEqual((moved["page"], moved["region"]), (target["page"], target["region"]), "repaginated")
        with pdfplumber.open(first / "view.pdf") as pdf:
            text = pdf.pages[target["page"] - 1].crop(target["region"]).extract_text()
        self.assertIn("30 días calendario", " ".join(text.split()))

    def test_external_targets_are_neutralized(self):
        rel = (b'<Relationship Id="rIdX" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" '
               b'Target="http://127.0.0.1:9/espia.png" TargetMode="External"/>')

        def add(name, data):
            if name == "word/_rels/document.xml.rels":
                return data.replace(b"</Relationships>", rel + b"</Relationships>")
            return data if name else None
        path = repack(FIXTURES / "contrato.docx", self.tmp / "externo.docx", add)
        result = jobs.parse(path)
        self.assertEqual(result["engine"]["externalTargetsNeutralized"], 1)

    def test_zip_bomb_is_refused(self):
        def bomb(name, data):
            if name is None:
                return {"word/media/relleno.bin": b"\0" * (8 * 1024 * 1024)}
            return data
        path = repack(FIXTURES / "contrato.docx", self.tmp / "bomba.docx", bomb)
        self.refused(path, "archive_too_large")

    def test_a_spreadsheet_named_docx_is_refused(self):
        self.refused(self.file("tabla.docx", (FIXTURES / "costos.xlsx").read_bytes()), "invalid_file")

    def test_alignment_follows_reading_order(self):
        blocks = jobs.parse(FIXTURES / "contrato.docx")["blocks"]
        self.assertFalse([b for b in blocks if b.get("approximate")])
        order = [(b["page"], b["region"][1]) for b in blocks if b.get("kind") != "image"]
        self.assertEqual(order, sorted(order))


class Xlsx(Scratch):
    def test_rows_cite_sheet_and_range_with_header(self):
        blocks = jobs.parse(FIXTURES / "costos.xlsx")["blocks"]
        row = next(b for b in blocks if b.get("range") == "Costos!B5:D5")
        self.assertEqual(row["cells"], [["Concepto", "Mes", "Valor"], ["Papelería", "enero", "84500"]])
        self.assertEqual((row["page"], row["region"], row["unit"], row["table"]), (1, [2.0, 5.0, 4.0, 5.0], "cell", "Gastos"))

    def test_formulas_saved_missing_and_computed(self):
        blocks = jobs.parse(FIXTURES / "costos.xlsx")["blocks"]
        notes = {k: v for b in blocks for k, v in (b.get("formulas") or {}).items()}
        self.assertEqual(notes["D9"], {"formula": "=SUM(D4:D8)", "cached": True})
        self.assertEqual(notes["B4"], {"formula": "=SUM(B2:B3)", "cached": False, "computed": 42})
        self.assertEqual(notes["D2"], {"formula": "=B2*C2", "cached": False}, "unsupported: marked, not computed")

    def test_deterministic_functions(self):
        grid = {(1, 1): 10, (1, 2): 2.5, (1, 3): None, (1, 4): True, (2, 1): "texto"}
        read = lambda c, r: grid.get((c, r))
        self.assertEqual(sheets.compute("=SUM(A1:A4)", read), 12.5)
        self.assertEqual(sheets.compute("=average($A$1:$A$2)", read), 6.25)
        self.assertEqual(sheets.compute("=COUNT(A1:B4)", read), 2)
        self.assertIsNone(sheets.compute("=SUM(A1:B1)", read), "text in the range")
        self.assertIsNone(sheets.compute("=SUM(Otra!A1:A2)", read), "other sheets are not computed")
        self.assertIsNone(sheets.compute("=A1*2", read))

    def test_macro_enabled_workbook_is_refused(self):
        def macro(name, data):
            if name == "[Content_Types].xml":
                return data.replace(b"spreadsheetml.sheet.main+xml", b"sheet.macroEnabled.main+xml")
            return data if name else None
        path = repack(FIXTURES / "costos.xlsx", self.tmp / "macro.xlsx", macro)
        self.refused(path, "macros_present")

    def test_cell_limit(self):
        self.refused(self.file("costos.xlsx", (FIXTURES / "costos.xlsx").read_bytes()), "too_many_cells",
                     {"FOLIO_MAX_CELLS": "10"})


class Office(unittest.TestCase):
    def test_tokens_keep_accents_and_numbers(self):
        self.assertEqual(office.tokens("Cláusula 7. 30 días"), ["cláusula", "7", "30", "días"])


if __name__ == "__main__":
    unittest.main()
