"""R3 scale corpus: the volume scenario of the spec with fictional documents.

    python evals/scale/corpus.py --out var/scale/corpus [--docs 500] [--pages 20] [--scanned 0.2] \\
        [--queries 2000] [--seed 7]

Writes <out>/docs/NNNN.pdf, <out>/manifest.json (document, pages, scanned) and
<out>/queries.json. Native documents have a text layer (Helvetica 10 pt, A4, six paragraphs per
page, about 400 words per page). A `--scanned` share of the documents has no text layer: each
page is drawn at 150 dpi, slightly blurred and stored as JPEG, so ingestion must OCR it like a
scanned office document. The default is the spec scenario: 500 PDF of 20 pages, 20 % scanned,
2,000 questions per month.

Every paragraph states one fact (an action, the area it belongs to, a value) in different
sentence shapes. `queries.json` has questions built from a sampled paragraph (`known`, with the
document and page that hold it) and questions on topics absent from the corpus (`absent`). The
questions measure latency and whether an approximate index returns what the exact search does;
they are not a quality benchmark (that is evals/h3).

Needs reportlab and Pillow (evals/requirements.txt) and the DejaVu fonts for scanned pages.
"""
import argparse
import io
import json
import random
import textwrap
from pathlib import Path

FONT = "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"
ORG = "GRUPO ALTAMIRA  /  EJEMPLO FICTICIO"
KINDS = ["Política", "Procedimiento", "Manual", "Reglamento", "Instructivo", "Acta", "Informe", "Contrato marco"]
SUBJECTS = ["compras", "tesorería", "talento humano", "seguridad de la información", "mantenimiento", "logística",
            "servicio al cliente", "archivo y correspondencia", "contabilidad", "salud y seguridad en el trabajo",
            "gestión ambiental", "calidad", "jurídica", "tecnología", "comunicaciones", "auditoría interna",
            "nómina", "cartera", "inventarios", "flota de vehículos", "infraestructura", "riesgos", "proyectos",
            "capacitación", "bienestar laboral"]
ACTIONS = ["aprobar una orden de compra", "registrar un proveedor nuevo", "solicitar un anticipo", "legalizar los gastos de viaje",
           "reportar un incidente", "pedir vacaciones", "radicar una factura", "renovar una póliza", "dar de baja un activo",
           "solicitar acceso a un sistema", "programar un mantenimiento preventivo", "presentar una queja de un cliente",
           "archivar un expediente", "cerrar el mes contable", "pagar a un proveedor", "contratar personal temporal",
           "actualizar los datos de un empleado", "devolver un equipo", "cambiar una contraseña", "solicitar un certificado laboral",
           "reservar una sala", "aprobar horas extra", "conciliar las cuentas bancarias", "hacer un inventario físico",
           "despachar un pedido", "recibir mercancía", "notificar un accidente de trabajo", "evaluar a un proveedor",
           "publicar un comunicado", "responder un derecho de petición", "revisar un contrato", "abrir una caja menor",
           "reembolsar la caja menor", "asignar un vehículo", "reportar un daño locativo", "cerrar un proyecto",
           "inscribirse a una capacitación", "solicitar un préstamo de nómina", "trasladar a un empleado", "destruir documentos"]
UNITS = [("días hábiles", 2, 45), ("días calendario", 3, 90), ("horas", 4, 72), ("semanas", 1, 8)]
ROLES = ["el jefe de área", "la gerencia financiera", "el comité de compras", "la coordinación de talento humano",
         "el oficial de seguridad", "la dirección administrativa", "el líder del proceso", "la revisoría fiscal",
         "el almacenista", "la mesa de ayuda"]
AMOUNTS = ["un salario mínimo", "dos salarios mínimos", "cinco salarios mínimos", "diez salarios mínimos",
           "cincuenta salarios mínimos", "cien salarios mínimos"]
FORMS = ["el formato F-{n:03d}", "la plantilla P-{n:03d}", "el portal interno, opción {n}", "el sistema de gestión, módulo {n}"]
ABSENT = ["¿Cuál es la receta del ajiaco que se sirve en la cafetería?", "¿Qué equipo de fútbol patrocina la empresa?",
          "¿Cuántos satélites tiene la empresa en órbita?", "¿Cuál es el horario del gimnasio del edificio?",
          "¿Qué raza de perro es la mascota de la oficina?", "¿Cuál es la contraseña del wifi de invitados?",
          "¿Qué película se proyecta en la fiesta de fin de año?", "¿Cuánto cuesta el parqueadero de bicicletas?",
          "¿Quién ganó el concurso de fotografía interno?", "¿Qué día se fumiga la planta de producción en Marte?",
          "¿Cuál es la política de mascotas en teletrabajo?", "¿Cuál es el plato del día del restaurante?",
          "¿Qué música suena en la recepción?", "¿Cuántos árboles sembró el equipo de ventas en la luna?",
          "¿Cuál es el color oficial del uniforme de natación?"]


def fact(rng: random.Random, subject: str):
    action, role = rng.choice(ACTIONS), rng.choice(ROLES)
    unit, lo, hi = rng.choice(UNITS)
    n = rng.randint(lo, hi)
    form = rng.choice(FORMS).format(n=rng.randint(1, 250))
    amount = rng.choice(AMOUNTS)
    shapes = [
        f"Para {action} en el proceso de {subject}, el plazo máximo es de {n} {unit} y la aprobación corresponde a {role}.",
        f"En {subject}, quien necesite {action} debe diligenciar {form}; {role} responde en un máximo de {n} {unit}.",
        f"El trámite para {action} dentro de {subject} requiere visto bueno de {role} cuando supera {amount}, con respuesta en {n} {unit}.",
        f"{role.capitalize()} es responsable de {action} en el área de {subject} y debe hacerlo en {n} {unit} desde la solicitud.",
    ]
    sentence = rng.choice(shapes)
    filler = rng.sample([
        "La solicitud queda registrada con fecha y hora para efectos de trazabilidad.",
        "Si la información está incompleta, el plazo empieza a contar desde que se corrige.",
        "Las excepciones se documentan por escrito y se informan al comité correspondiente.",
        "Este lineamiento aplica a todas las sedes y a los contratistas que presten servicios en ellas.",
        "El incumplimiento reiterado se reporta al superior inmediato y a la oficina de control interno.",
        "Los soportes se conservan en el expediente digital del proceso durante el tiempo de retención definido.",
        f"Para dudas sobre este punto se consulta a {rng.choice(ROLES)}.",
        f"La versión vigente del procedimiento se publica en el portal interno del área de {subject}.",
    ], k=rng.randint(2, 3))
    questions = [
        f"¿Cuál es el plazo para {action} en {subject}?",
        f"¿Quién aprueba {action} en el proceso de {subject}?",
        f"¿En cuánto tiempo responden si quiero {action} en {subject}?",
        f"¿Qué se necesita para {action} en {subject}?",
    ]
    return " ".join([sentence] + filler), rng.choice(questions)


def build(rng: random.Random, number: int, pages: int):
    kind, subject = rng.choice(KINDS), rng.choice(SUBJECTS)
    title = f"{kind} de {subject} · código {number:04d}"
    content = []
    for _ in range(pages):
        content.append([fact(rng, subject) for _ in range(6)])
    return title, content


def native_pdf(path: Path, title: str, content):
    from reportlab.lib.pagesizes import A4
    from reportlab.pdfgen.canvas import Canvas

    pdf = Canvas(str(path), pagesize=A4, invariant=1)
    w, h = A4
    for number, paragraphs in enumerate(content, start=1):
        pdf.setFont("Helvetica-Bold", 8)
        pdf.drawString(56, h - 40, ORG)
        pdf.setFont("Helvetica-Bold", 12)
        pdf.drawString(56, h - 70, title)
        y = h - 100
        pdf.setFont("Helvetica", 10)
        for text, _ in paragraphs:
            for line in textwrap.wrap(text, 98):
                pdf.drawString(56, y, line)
                y -= 13
            y -= 13
        pdf.setFont("Helvetica", 8)
        pdf.drawString(w / 2 - 20, 30, f"Página {number} de {len(content)}")
        pdf.showPage()
    pdf.save()


def scanned_pdf(path: Path, title: str, content, rng: random.Random):
    from PIL import Image, ImageDraw, ImageFilter, ImageFont
    from reportlab.lib.pagesizes import A4
    from reportlab.lib.utils import ImageReader
    from reportlab.pdfgen.canvas import Canvas

    dpi, (w, h) = 150, A4
    px = lambda pt: int(pt * dpi / 72)  # noqa: E731
    body, bold, small = ImageFont.truetype(FONT, px(10)), ImageFont.truetype(FONT, px(12)), ImageFont.truetype(FONT, px(8))
    pdf = Canvas(str(path), pagesize=A4, invariant=1)
    for number, paragraphs in enumerate(content, start=1):
        img = Image.new("L", (px(w), px(h)), 248)
        d = ImageDraw.Draw(img)
        d.text((px(56), px(32)), ORG, font=small, fill=30)
        d.text((px(56), px(58)), title, font=bold, fill=20)
        y = 92
        for text, _ in paragraphs:
            for line in textwrap.wrap(text, 92):
                d.text((px(56), px(y)), line, font=body, fill=rng.randint(10, 40))
                y += 13
            y += 13
        d.text((px(w / 2 - 20), px(h - 38)), f"Página {number} de {len(content)}", font=small, fill=30)
        img = img.filter(ImageFilter.GaussianBlur(0.5))
        buf = io.BytesIO()
        img.save(buf, "JPEG", quality=70)
        pdf.drawImage(ImageReader(io.BytesIO(buf.getvalue())), 0, 0, w, h)
        pdf.showPage()
    pdf.save()


def main(argv=None):
    p = argparse.ArgumentParser()
    p.add_argument("--out", required=True)
    p.add_argument("--docs", type=int, default=500)
    p.add_argument("--pages", type=int, default=20)
    p.add_argument("--scanned", type=float, default=0.2)
    p.add_argument("--queries", type=int, default=2000)
    p.add_argument("--absent", type=float, default=0.15, help="share of questions without evidence")
    p.add_argument("--seed", type=int, default=7)
    a = p.parse_args(argv)
    rng = random.Random(a.seed)
    out = Path(a.out)
    (out / "docs").mkdir(parents=True, exist_ok=True)
    scanned = set(rng.sample(range(a.docs), round(a.docs * a.scanned)))
    manifest, pool = [], []
    for i in range(a.docs):
        title, content = build(rng, i + 1, a.pages)
        name = f"{i + 1:04d}.pdf"
        path = out / "docs" / name
        if i in scanned:
            scanned_pdf(path, title, content, rng)
        else:
            native_pdf(path, title, content)
        manifest.append(dict(file=name, title=title, pages=a.pages, scanned=i in scanned, bytes=path.stat().st_size))
        for page, paragraphs in enumerate(content, start=1):
            for text, question in paragraphs:
                pool.append((name, page, question, text))
    queries = []
    absent = round(a.queries * a.absent)
    for n in range(a.queries - absent):
        name, page, question, text = rng.choice(pool)
        queries.append(dict(id=f"k{n:04d}", kind="known", question=question, file=name, page=page, evidence=text))
    for n in range(absent):
        queries.append(dict(id=f"a{n:04d}", kind="absent", question=rng.choice(ABSENT), file=None, page=None))
    rng.shuffle(queries)
    (out / "manifest.json").write_text(json.dumps(dict(seed=a.seed, docs=a.docs, pages=a.pages, scanned=a.scanned,
                                                       files=manifest), ensure_ascii=False, indent=1))
    (out / "queries.json").write_text(json.dumps(queries, ensure_ascii=False, indent=1))
    total = sum(m["bytes"] for m in manifest)
    print(json.dumps(dict(docs=a.docs, pages=a.docs * a.pages, scanned=len(scanned), queries=len(queries),
                          bytes=total)))


if __name__ == "__main__":
    main()
