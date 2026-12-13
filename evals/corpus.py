"""Generate fictional fixtures with --generate, otherwise verify saved evidence."""
import json
import sys
from pathlib import Path
from uuid import NAMESPACE_URL, uuid5

import pdfplumber
from jsonschema import validate, FormatChecker
from reportlab.pdfgen.canvas import Canvas

root = Path(__file__).parent
schema = json.loads((root.parent / "contracts/citation.json").read_text())


def key(name):
    return str(uuid5(NAMESPACE_URL, "folio.example/" + name))


def generate(version, days):
    pdf = Canvas(str(root / f"{version}.pdf"), pagesize=(500, 650), invariant=1)
    for rotation, lines in [
        (0, ["El plazo para registrar un gasto es de", f"{days} días desde la fecha de compra."]),
        (90, ["El equipo de Finanzas revisa los recibos."])
    ]:
        pdf.setPageRotation(rotation)
        if rotation:
            pdf.translate(650, 0)
            pdf.rotate(90)
        pdf.setFillColorRGB(.03, .4, .37)
        pdf.setFont("Helvetica-Bold", 12)
        pdf.drawString(40, 565, f"ESTUDIO NORTE    /    EJEMPLO    /    {version}")
        pdf.setFillColorRGB(.08, .18, .24)
        pdf.setFont("Helvetica-Bold", 24)
        pdf.drawString(40, 510, "Política de gastos")
        pdf.setFont("Helvetica", 16)
        for index, line in enumerate(lines):
            pdf.drawString(40, 440 - 24 * index, line)
        pdf.showPage()
    pdf.save()


for version, days, split in [("v1", 10, "ajuste"), ("v2", 15, "reserva")]:
    path = root / f"{split}.json"
    if "--generate" in sys.argv:
        generate(version, days)
        cases = []
        for page, question, answer, box in [
            (1, "¿Qué plazo tengo para registrar gastos?", f"{days} días", [35,185,405,250]),
            (2, "¿Quién revisa los recibos?", "Finanzas", [35,185,405,230])
        ]:
            citation = dict(workspace=key("norte"), document=key("gastos"),
                            version=key(version), fragment=key(version + str(page)),
                            page=page, region=box)
            cases.append(dict(question=question, answer=answer, citation=citation))
        cases.append(dict(question="¿Cuál es el importe máximo?", answer=None, citation=None))
        path.write_text(json.dumps(cases, ensure_ascii=False, indent=2) + "\n")
    with pdfplumber.open(root / f"{version}.pdf") as pdf:
        assert pdf.pages[1].rotation == 90
        for case in json.loads(path.read_text()):
            cite = case["citation"]
            if cite is None:
                assert case["answer"] is None
                continue
            validate(cite, schema, format_checker=FormatChecker())
            assert cite["version"] == key(version)
            evidence = pdf.pages[cite["page"]-1].crop(cite["region"]).extract_text()
            assert case["answer"] in evidence, evidence
            print(split, cite["page"], evidence)
