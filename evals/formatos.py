"""H2.2 fixtures for the v0.2 ingestion matrix: scanned PDF, images, DOCX and XLSX. Fictional data.

    python evals/formatos.py --generate   # rewrite evals/h2.2/* and casos.json (needs fonts-dejavu)
    python evals/formatos.py              # verify the saved labels against the files

Each case names a file, a question, the answer text and where the evidence must be: page (or
sheet) and a labelled region in the unit of the format (PDF points, image pixels or cells), or
the DOCX source block and the page of the pinned rendition. Questions without evidence check
abstention. Diagram labels live in diagrama.json and are evaluated separately.
"""
import io
import json
import re
import sys
import zipfile
from pathlib import Path

root = Path(__file__).parent
out = root / "h2.2"
FONT = "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"
BOLD = "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"


def font(size, bold=False):
    from PIL import ImageFont
    return ImageFont.truetype(BOLD if bold else FONT, size)


def draw_lines(img, lines, x, y, size, gap=1.5, bold=False, fill=20):
    """Draws lines and returns the pixel box of each one."""
    from PIL import ImageDraw
    d, f, boxes = ImageDraw.Draw(img), font(size, bold), []
    for i, line in enumerate(lines):
        top = y + int(i * size * gap)
        d.text((x, top), line, font=f, fill=fill)
        boxes.append(d.textbbox((x, top), line, font=f))
    return boxes


def union(boxes, margin):
    return [min(b[0] for b in boxes) - margin, min(b[1] for b in boxes) - margin,
            max(b[2] for b in boxes) + margin, max(b[3] for b in boxes) + margin]


def scanned_pdf(cases):
    """v1.pdf rasterized at 150 dpi without text layer; page 2 keeps /Rotate 90."""
    import pypdfium2 as pdfium
    from PIL import ImageFilter
    from reportlab.lib.utils import ImageReader
    from reportlab.pdfgen.canvas import Canvas

    src = pdfium.PdfDocument(str(root / "v1.pdf"))
    pdf = Canvas(str(out / "escaneo.pdf"), pagesize=(500, 650), invariant=1)
    for i in range(len(src)):
        page = src[i]
        rotation = page.get_rotation()
        page.set_rotation(0)
        w, h = page.get_size()
        raw = page.render(scale=150 / 72, grayscale=True).to_pil().filter(ImageFilter.GaussianBlur(0.6))
        pdf.setPageSize((w, h))
        pdf.setPageRotation(rotation)
        buf = io.BytesIO()
        raw.save(buf, "JPEG", quality=70)
        pdf.drawImage(ImageReader(io.BytesIO(buf.getvalue())), 0, 0, w, h)
        pdf.showPage()
    pdf.save()
    for case in json.loads((root / "ajuste.json").read_text()):
        if case["citation"]:
            cases.append({"id": f"escaneo-p{case['citation']['page']}", "file": "escaneo.pdf", "format": "pdf",
                          "question": case["question"], "answer": case["answer"],
                          "expect": {"page": case["citation"]["page"], "region": case["citation"]["region"],
                                     "unit": "pt", "ocr": True}})


def images(cases):
    from PIL import Image

    img = Image.new("L", (1240, 900), 250)
    head = draw_lines(img, ["Papelería Andina S.A.S."], 80, 70, 44, bold=True)
    body = draw_lines(img, ["Recibo de caja menor N.º 0042", "Fecha: 3 de marzo de 2026",
                            "Concepto: resmas de papel y tóner"], 80, 220, 34)
    total = draw_lines(img, ["Total pagado: 84.500 COP"], 80, 520, 40, bold=True)
    img.save(out / "recibo.png")
    cases += [
        {"id": "png-total", "file": "recibo.png", "format": "image", "question": "¿Cuál es el total pagado en el recibo?",
         "answer": "84.500", "expect": {"page": 1, "region": union(total, 20), "unit": "px", "ocr": True}},
        {"id": "png-concepto", "file": "recibo.png", "format": "image", "question": "¿Qué concepto tiene el recibo 0042?",
         "answer": "tóner", "expect": {"page": 1, "region": union(body, 20), "unit": "px", "ocr": True}},
    ]

    # A phone photo: pixels stored sideways and EXIF orientation 6 (rotate 90° clockwise to show).
    upright = Image.new("L", (900, 1200), 248)
    box = draw_lines(upright, ["Acta de entrega de equipos", "Portátil asignado: serie FT-7781",
                               "Recibe: Laura Méndez"], 70, 160, 36)
    stored = upright.rotate(90, expand=True)
    exif = Image.Exif()
    exif[0x0112] = 6
    stored.convert("RGB").save(out / "acta-girada.jpg", quality=92, exif=exif)
    cases.append({"id": "jpg-exif", "file": "acta-girada.jpg", "format": "image",
                  "question": "¿Qué serie tiene el portátil asignado?", "answer": "FT-7781",
                  "expect": {"page": 1, "region": union(box, 20), "unit": "px", "ocr": True}})

    pages, expect = [], None
    for n, lines in enumerate([["Inventario de bodega · hoja 1", "Sillas plegables: 24 unidades"],
                               ["Inventario de bodega · hoja 2", "Proyectores portátiles: 3 unidades"]], start=1):
        page = Image.new("L", (1000, 700), 252)
        boxes = draw_lines(page, lines, 60, 120, 38)
        pages.append(page)
        if n == 2:
            expect = union(boxes, 20)  # OCR keeps the paragraph (both lines) as one block
    pages[0].save(out / "inventario.tiff", save_all=True, append_images=pages[1:], compression="tiff_lzw")
    cases.append({"id": "tiff-p2", "file": "inventario.tiff", "format": "image",
                  "question": "¿Cuántos proyectores portátiles hay en bodega?", "answer": "Proyectores portátiles: 3",
                  "expect": {"page": 2, "region": expect, "unit": "px", "ocr": True}})


def diagram():
    """A fictional approval flow for the separate diagram evaluation: nodes, regions and edges."""
    from PIL import Image, ImageDraw

    img = Image.new("RGB", (1560, 520), "white")
    d = ImageDraw.Draw(img)
    nodes = [("Solicitud", 60), ("Revisión de Finanzas", 440), ("Aprobación", 860), ("Pago", 1240)]
    labels = []
    for name, x in nodes:
        box = (x, 180, x + 300, 320)
        d.rounded_rectangle(box, 18, outline=(20, 60, 80), width=5)
        f = font(26)
        tb = d.textbbox((0, 0), name, font=f)
        tx = x + (300 - (tb[2] - tb[0])) // 2
        d.text((tx, 232), name, font=f, fill=(20, 40, 50))
        labels.append({"label": name, "region": list(box)})
    for (_, a), (_, b) in zip(nodes, nodes[1:]):
        d.line((a + 302, 250, b - 8, 250), fill=(20, 60, 80), width=5)
        d.polygon([(b - 4, 250), (b - 26, 238), (b - 26, 262)], fill=(20, 60, 80))
    d.text((60, 60), "Flujo de aprobación de gastos", font=font(36, True), fill=(10, 30, 40))
    img.save(out / "diagrama.png")
    edges = [[a[0], b[0]] for a, b in zip(nodes, nodes[1:])]
    (out / "diagrama.json").write_text(json.dumps({"file": "diagrama.png", "nodes": labels, "edges": edges},
                                                  ensure_ascii=False, indent=2) + "\n")


FILLER = ("La prestación del servicio se realizará en las sedes del cliente indicadas en el anexo operativo, "
          "con el personal, los insumos y los horarios descritos en ese documento. ")


def office(cases):
    import docx
    from docx.shared import Pt, Cm
    from PIL import Image

    document = docx.Document()
    style = document.styles["Normal"]
    style.font.name, style.font.size = "DejaVu Sans", Pt(11)
    for s in document.sections:
        s.page_height, s.page_width = Cm(27.94), Cm(21.59)
        s.top_margin = s.bottom_margin = s.left_margin = s.right_margin = Cm(2.5)
    document.add_heading("Contrato de servicios de limpieza", 0)
    document.add_paragraph("Entre Estudio Norte S.A.S. y Brillo Total Ltda. Documento ficticio para pruebas.")
    document.add_heading("Cláusula 3. Pago", 1)
    document.add_paragraph("El plazo de pago es de 15 días hábiles contados desde la radicación de la factura.")
    document.add_heading("Cláusula 4. Tarifas", 1)
    table = document.add_table(rows=1, cols=2)
    table.style = "Table Grid"
    table.rows[0].cells[0].text, table.rows[0].cells[1].text = "Concepto", "Valor mensual"
    for concept, value in [("Limpieza de oficinas", "1.850.000 COP"), ("Limpieza de vidrios en altura", "640.000 COP"),
                           ("Desinfección de áreas comunes", "420.000 COP")]:
        row = table.add_row().cells
        row[0].text, row[1].text = concept, value
    document.add_heading("Cláusula 5. Obligaciones", 1)
    for _ in range(9):
        document.add_paragraph(FILLER * 3)
    document.add_heading("Cláusula 7. Terminación", 1)
    document.add_paragraph("Cualquiera de las partes puede terminar el contrato con un plazo de preaviso de "
                           "30 días calendario, mediante comunicación escrita.")
    stamp = Image.new("RGB", (520, 200), "white")
    draw_lines(stamp, ["SELLO JURÍDICA", "APROBADO 2026"], 40, 40, 44, bold=True, fill=(30, 30, 30))
    buf = io.BytesIO()
    stamp.save(buf, "PNG")
    document.add_picture(io.BytesIO(buf.getvalue()), width=Cm(6))
    pic = document.inline_shapes[-1]._inline.docPr
    pic.set("descr", "Sello de aprobación del área jurídica")
    document.add_paragraph("Firmado en Bogotá el 2 de febrero de 2026.")
    path = out / "contrato.docx"
    document.save(path)

    body = list(docx.Document(path).element.body.iterchildren())

    def anchor(text):
        for i, el in enumerate(body):
            if text in "".join(el.itertext()):
                return i
        raise AssertionError(text)

    tbl = anchor("Limpieza de vidrios en altura")
    cases += [
        {"id": "docx-pago", "file": "contrato.docx", "format": "docx", "question": "¿Cuál es el plazo de pago de las facturas?",
         "answer": "15 días hábiles", "expect": {"page": 1, "source": f"body/{anchor('plazo de pago')}", "unit": "pt"}},
        {"id": "docx-tabla", "file": "contrato.docx", "format": "docx", "question": "¿Cuál es el valor mensual de la limpieza de vidrios en altura?",
         "answer": "640.000 COP", "expect": {"page": 1, "source": f"body/{tbl}/tr[3]", "unit": "pt"}},
        {"id": "docx-terminacion", "file": "contrato.docx", "format": "docx", "question": "¿Qué plazo de preaviso hay para terminar el contrato?",
         "answer": "30 días calendario", "expect": {"page": 2, "source": f"body/{anchor('preaviso')}", "unit": "pt"}},
        {"id": "docx-imagen", "file": "contrato.docx", "format": "docx", "question": "¿Qué dice el sello del área jurídica?",
         "answer": "APROBADO 2026", "expect": {"page": 2, "source": f"body/{anchor('preaviso') + 1}/img[1]", "unit": "pt", "ocr": True}},
    ]


def sheets(cases):
    from openpyxl import Workbook
    from openpyxl.worksheet.table import Table

    wb = Workbook()
    ws = wb.active
    ws.title = "Costos"
    ws["B1"] = "Gastos operativos del primer trimestre (ficticio)"
    ws.append([])
    rows = [("Concepto", "Mes", "Valor"), ("Transporte", "enero", 120000), ("Papelería", "enero", 84500),
            ("Transporte", "febrero", 135000), ("Cafetería", "febrero", 61000), ("Mensajería", "marzo", 47000)]
    for r, row in enumerate(rows, start=3):
        for c, v in enumerate(row, start=2):
            ws.cell(r, c, v)
    ws.add_table(Table(displayName="Gastos", ref="B3:D8"))
    ws["C9"], ws["D9"] = "Total", "=SUM(D4:D8)"
    hours = wb.create_sheet("Horas pendientes")
    for row in [("Proyecto", "Horas", "Tarifa", "Subtotal"), ("Auditoría interna", 12, 95000, "=B2*C2"),
                ("Migración de archivo", 30, 70000, "=B3*C3"), ("Total horas", "=SUM(B2:B3)", None, None)]:
        hours.append(row)
    path = out / "costos.xlsx"
    wb.save(path)
    # openpyxl never writes cached results. Store Excel's saved value for Costos!D9 only, so the
    # file has one formula with a saved result and the rest without.
    with zipfile.ZipFile(path) as z:
        parts = {i.filename: z.read(i) for i in z.infolist()}
    sheet1 = parts["xl/worksheets/sheet1.xml"].decode()
    sheet1, n = re.subn(r'(<c r="D9"[^>]*>)<f>SUM\(D4:D8\)</f><v\s*/?>(</v>)?', r"\1<f>SUM(D4:D8)</f><v>447500</v>", sheet1)
    if n == 0:
        sheet1, n = re.subn(r'(<c r="D9"[^>]*>)<f>SUM\(D4:D8\)</f>', r"\1<f>SUM(D4:D8)</f><v>447500</v>", sheet1)
    assert n == 1, "cached value not injected"
    parts["xl/worksheets/sheet1.xml"] = sheet1.encode()
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as z:
        for name, data in parts.items():
            z.writestr(name, data)
    cases += [
        {"id": "xlsx-tabla", "file": "costos.xlsx", "format": "xlsx", "question": "¿Cuánto costó la papelería en enero?",
         "answer": "Papelería; Mes: enero; Valor: 84500", "expect": {"page": 1, "range": "Costos!B5:D5", "unit": "cell"}},
        {"id": "xlsx-total", "file": "costos.xlsx", "format": "xlsx", "question": "¿Cuál es el total de la hoja de costos?",
         "answer": "447500", "expect": {"page": 1, "range": "Costos!C9:D9", "unit": "cell", "formula": "D9", "cached": True}},
        {"id": "xlsx-sin-valor", "file": "costos.xlsx", "format": "xlsx", "question": "¿Cuántas horas pendientes hay en total?",
         "answer": "cálculo determinista: 42", "expect": {"page": 2, "range": "'Horas pendientes'!A4:D4", "unit": "cell",
                                                         "formula": "B4", "cached": False, "computed": 42}},
    ]


def generate():
    out.mkdir(exist_ok=True)
    cases = []
    scanned_pdf(cases)
    images(cases)
    office(cases)
    sheets(cases)
    diagram()
    cases.append({"id": "sin-evidencia", "file": None, "format": None, "question": "¿Cuál es el número de póliza del seguro?",
                  "answer": None, "expect": None})
    (out / "casos.json").write_text(json.dumps(cases, ensure_ascii=False, indent=2) + "\n")


def verify():
    """Checks what can be checked without OCR or rendering: files, anchors, cells and the schema."""
    import docx
    import openpyxl
    from PIL import Image

    cases = json.loads((out / "casos.json").read_text())
    assert {c["format"] for c in cases if c["format"]} == {"pdf", "image", "docx", "xlsx"}
    for case in cases:
        if case["file"] is None:
            assert case["answer"] is None and case["expect"] is None
            continue
        path = out / case["file"]
        assert path.is_file(), path
        e = case["expect"]
        if case["format"] == "docx":
            body = list(docx.Document(path).element.body.iterchildren())
            index = int(e["source"].split("/")[1])
            text = "".join(body[index].itertext())
            if "img[" not in e["source"]:
                assert case["answer"] in text, (case["id"], text)
            else:
                assert body[index].xpath(".//a:blip")
        elif case["format"] == "xlsx":
            wb = openpyxl.load_workbook(path, data_only=True)
            sheet = wb.worksheets[e["page"] - 1]
            if "formula" in e:
                assert (sheet[e["formula"]].value is not None) == e["cached"], case["id"]
        elif case["format"] == "image":
            with Image.open(path) as img:
                assert getattr(img, "n_frames", 1) >= e["page"]
        print("ok", case["id"])
    diagram_labels = json.loads((out / "diagrama.json").read_text())
    assert len(diagram_labels["nodes"]) == 4 and len(diagram_labels["edges"]) == 3


if __name__ == "__main__":
    if "--generate" in sys.argv:
        generate()
    verify()
