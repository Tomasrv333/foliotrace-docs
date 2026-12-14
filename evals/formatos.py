"""H2.2 fixtures for the v0.2 ingestion matrix: scanned PDF, images, DOCX and XLSX. Fictional data.

    python evals/formatos.py --generate   # rewrite evals/h2.2/* and casos.json (needs fonts-dejavu)
    python evals/formatos.py --generate-i1  # only the I1 fixtures (memorando.docx, mixto.pdf)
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


TEXTBOX = """<w:r xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
 xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"
 xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"
 xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
 xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape"
 xmlns:v="urn:schemas-microsoft-com:vml"><mc:AlternateContent><mc:Choice Requires="wps"><w:drawing>
<wp:anchor distT="0" distB="114300" distL="0" distR="0" simplePos="0" relativeHeight="2" behindDoc="0" locked="0"
 layoutInCell="1" allowOverlap="0"><wp:simplePos x="0" y="0"/>
<wp:positionH relativeFrom="column"><wp:posOffset>0</wp:posOffset></wp:positionH>
<wp:positionV relativeFrom="paragraph"><wp:posOffset>0</wp:posOffset></wp:positionV>
<wp:extent cx="4320000" cy="900000"/><wp:effectExtent l="0" t="0" r="0" b="0"/><wp:wrapTopAndBottom/>
<wp:docPr id="20" name="Cuadro de texto 1"/><wp:cNvGraphicFramePr/>
<a:graphic><a:graphicData uri="http://schemas.microsoft.com/office/word/2010/wordprocessingShape"><wps:wsp>
<wps:cNvSpPr txBox="1"/><wps:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="4320000" cy="900000"/></a:xfrm>
<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:solidFill><a:srgbClr val="F2F2F2"/></a:solidFill>
<a:ln w="9525"><a:solidFill><a:srgbClr val="404040"/></a:solidFill></a:ln></wps:spPr>
<wps:txbx><w:txbxContent>{paragraphs}</w:txbxContent></wps:txbx>
<wps:bodyPr rot="0" vert="horz" wrap="square" lIns="91440" tIns="45720" rIns="91440" bIns="45720" anchor="t"/>
</wps:wsp></a:graphicData></a:graphic></wp:anchor></w:drawing></mc:Choice>
<mc:Fallback><w:pict><v:shape id="Cuadro1" type="#_x0000_t202" style="width:340pt;height:71pt">
<v:textbox><w:txbxContent>{paragraphs}</w:txbxContent></v:textbox></v:shape></w:pict></mc:Fallback>
</mc:AlternateContent></w:r>"""


def memo(cases):
    """I1: a DOCX whose evidence lives in the header, the footer and a floating text box."""
    import docx
    from docx.oxml import parse_xml
    from docx.shared import Pt, Cm

    document = docx.Document()
    style = document.styles["Normal"]
    style.font.name, style.font.size = "DejaVu Sans", Pt(11)
    section = document.sections[0]
    section.page_height, section.page_width = Cm(27.94), Cm(21.59)
    section.top_margin = section.bottom_margin = section.left_margin = section.right_margin = Cm(2.5)
    section.header.paragraphs[0].text = "Memorando interno MI-2026-018 · Confidencial"
    section.footer.paragraphs[0].text = "Archivo central · Retención documental: 5 años"
    document.add_heading("Cierre contable de diciembre", 0)
    document.add_paragraph("Para: equipo de contabilidad. De: dirección financiera. Documento ficticio para pruebas.")
    anchor = document.add_paragraph("Las áreas deben revisar sus cuentas por pagar antes del cierre.")
    lines = ["Nota de tesorería: la fecha límite para enviar soportes es el 20 de enero de 2026."]
    xml = "".join(f"<w:p><w:r><w:t xml:space=\"preserve\">{t}</w:t></w:r></w:p>" for t in lines)
    anchor._p.append(parse_xml(TEXTBOX.replace("{paragraphs}", xml)))
    for _ in range(8):
        document.add_paragraph(FILLER * 3)
    document.add_paragraph("Las conciliaciones bancarias se archivan con el acta de cierre.")
    path = out / "memorando.docx"
    document.save(path)
    body = list(docx.Document(path).element.body.iterchildren())
    box = next(i for i, el in enumerate(body) if "cuentas por pagar" in "".join(el.itertext()))
    cases += [
        {"id": "docx-encabezado", "file": "memorando.docx", "format": "docx",
         "question": "¿Cuál es el número del memorando interno confidencial?", "answer": "MI-2026-018",
         "expect": {"page": 1, "source": "header/1/default/0", "unit": "pt", "repeats": 1}},
        {"id": "docx-pie", "file": "memorando.docx", "format": "docx",
         "question": "¿Cuál es la retención documental del archivo central?", "answer": "5 años",
         "expect": {"page": 1, "source": "footer/1/default/0", "unit": "pt", "repeats": 1}},
        {"id": "docx-cuadro", "file": "memorando.docx", "format": "docx",
         "question": "¿Cuál es la fecha límite para enviar soportes a tesorería?", "answer": "20 de enero de 2026",
         "expect": {"page": 1, "source": f"body/{box}/txbx[1]", "unit": "pt"}},
    ]


def mixed_pdf(cases):
    """I1: a report page with native text and a pasted scan, plus a small logo that is not read."""
    from PIL import Image, ImageFilter
    from reportlab.lib.utils import ImageReader
    from reportlab.pdfgen.canvas import Canvas

    W, H = 612, 792
    pdf = Canvas(str(out / "mixto.pdf"), pagesize=(W, H), invariant=1)
    pdf.setFont("Helvetica-Bold", 16)
    pdf.drawString(72, H - 90, "Informe de visita tecnica - Sede Norte")
    pdf.setFont("Helvetica", 11)
    for k, line in enumerate(["La visita se realizo el 4 de marzo de 2026 con el equipo de mantenimiento.",
                              "Se adjunta el acta de lectura firmada en sitio, escaneada a continuacion."]):
        pdf.drawString(72, H - 125 - 16 * k, line)
    scan = Image.new("L", (1250, 625), 246)
    boxes = draw_lines(scan, ["Acta de lectura en sitio", "Medidor de agua: lectura 004521",
                              "Firma: Carlos Ruiz"], 70, 90, 46)
    scan = scan.filter(ImageFilter.GaussianBlur(0.7))
    buf = io.BytesIO()
    scan.save(buf, "JPEG", quality=75)
    buf_scan = buf.getvalue()
    left, top, width, height = 72, 190, 400, 200
    pdf.drawImage(ImageReader(io.BytesIO(buf.getvalue())), left, H - top - height, width, height)
    logo = Image.new("L", (120, 120), 255)
    draw_lines(logo, ["FT"], 25, 30, 48, bold=True)
    buf = io.BytesIO()
    logo.save(buf, "PNG")
    pdf.drawImage(ImageReader(io.BytesIO(buf.getvalue())), W - 112, H - 112, 40, 40)
    pdf.drawString(72, H - 430, "Observaciones: sin novedades en la sede.")
    pdf.showPage()
    pdf.save()
    sx, sy = width / scan.width, height / scan.height
    region = union(boxes, 20)
    region = [round(left + region[0] * sx, 1), round(top + region[1] * sy, 1),
              round(left + region[2] * sx, 1), round(top + region[3] * sy, 1)]
    # A searchable scan: the same kind of image with native words over it. Not a case: the worker
    # test checks that it is not read twice.
    path = out / "sandwich.pdf"
    pdf = Canvas(str(path), pagesize=(W, H), invariant=1)
    pdf.drawImage(ImageReader(io.BytesIO(buf_scan)), 72, H - 400, 400, 200)
    for k in range(4):
        pdf.drawString(80, H - 222 - 20 * k, f"Linea {k} del texto reconocido previamente")
    pdf.drawString(72, H - 92, "Encabezado nativo")
    pdf.showPage()
    pdf.save()
    cases.append({"id": "pdf-mixto", "file": "mixto.pdf", "format": "pdf",
                  "question": "¿Cuál es la lectura del medidor de agua?", "answer": "004521",
                  "expect": {"page": 1, "region": region, "unit": "pt", "ocr": True}})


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
    memo(cases)
    mixed_pdf(cases)
    sheets(cases)
    diagram()
    cases.append({"id": "sin-evidencia", "file": None, "format": None, "question": "¿Cuál es el número de póliza del seguro?",
                  "answer": None, "expect": None})
    (out / "casos.json").write_text(json.dumps(cases, ensure_ascii=False, indent=2) + "\n")


def generate_i1():
    """Only the I1 fixtures: the H2.2 files stay byte for byte as they are."""
    cases = json.loads((out / "casos.json").read_text())
    extra = []
    memo(extra)
    mixed_pdf(extra)
    ids = {c["id"] for c in extra}
    kept = [c for c in cases if c["id"] not in ids and c["file"] is not None]
    tail = [c for c in cases if c["file"] is None]
    (out / "casos.json").write_text(json.dumps(kept + extra + tail, ensure_ascii=False, indent=2) + "\n")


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
            document = docx.Document(path)
            parts = e["source"].split("/")
            if parts[0] == "body":
                story, rest = document.element.body, parts[1:]
            else:  # header/<section>/<variant>/<n>
                section = document.sections[int(parts[1]) - 1]
                attr = parts[0] if parts[2] == "default" else f"{parts[2]}_page_{parts[0]}"
                story, rest = getattr(section, attr)._element, parts[3:]
            element = list(story.iterchildren())[int(rest[0])]
            text = "".join(element.itertext())
            if "img[" not in e["source"]:
                assert case["answer"] in text, (case["id"], text)
            else:
                assert element.xpath(".//a:blip")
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
    elif "--generate-i1" in sys.argv:
        generate_i1()
    verify()
