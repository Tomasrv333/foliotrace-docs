"""H3 corpus: fictional policies of one organization, with labeled questions.

Independent from the H0.1 template: eight documents with different topics and vocabulary,
values that repeat across documents (plazos, días, montos) so the document matters, one
document with a page rotated 90 degrees and one with two revisions whose values change.

    python evals/h3/corpus.py --generate   # writes the PDFs, ajuste.json and reserva.json
    python evals/h3/corpus.py              # verifies that every label resolves in its PDF

Each answerable question names the paragraph that holds its evidence and a literal span of
that paragraph (`answer`). Question kinds: `literal` reuses the evidence vocabulary,
`parafrasis` asks the same thing with other words, `sin_respuesta` has no evidence in the
corpus (some ask a near miss: the topic is there, the fact is not).

Split: ajuste tunes thresholds; reserva is evaluated once with the frozen thresholds. For the
six shared documents, each fact sends its literal question to one split and its paraphrase to
the other, alternating. Two documents (comite, vacaciones) appear only in reserva.
"""
import json
import sys
import textwrap
from pathlib import Path

root = Path(__file__).parent
ORG = "COOPERATIVA ALAMEDA  /  EJEMPLO FICTICIO"
HELD_OUT_DOCS = {"comite", "vacaciones"}

# key -> title, revisions {label: [page paragraphs]}, rotated pages (1-based)
DOCS = {
    "garantia": dict(title="Política de garantía y devoluciones", rotated=[], revisions={"v1": [
        [("g1", "La garantía de los equipos de refrigeración cubre piezas y mano de obra durante dos años desde la fecha de entrega."),
         ("g2", "Para devolver un producto sin uso, el cliente dispone de treinta días calendario contados desde la recepción del pedido."),
         ("g3", "Los gastos de envío de una devolución corren por cuenta del comprador, salvo que el producto llegue con defecto de fábrica."),
         ("g4", "El reembolso se acredita en el mismo medio de pago en un máximo de diez días hábiles después de inspeccionar el producto.")],
        [("g5", "La garantía no cubre daños por golpes, humedad, instalación por personal no autorizado ni variaciones de voltaje."),
         ("g6", "Las solicitudes de garantía se registran en el portal de servicio con el número de serie y una fotografía de la placa del equipo."),
         ("g7", "Un técnico visita la sede del cliente en un plazo de cuarenta y ocho horas en las ciudades con oficina propia.")],
    ]}),
    "viajes": dict(title="Política de viajes y viáticos", rotated=[], revisions={
        "v1": [
            [("v1", "Toda comisión de servicio se solicita con al menos siete días de anticipación mediante el formulario de viaje aprobado por la jefatura."),
             ("v2", "El tope de alojamiento en viajes nacionales es de 180 000 pesos por noche, impuestos incluidos."),
             ("v3", "El viático diario de alimentación es de 95 000 pesos y no requiere facturas cuando la comisión dura menos de tres días.")],
            [("v4", "Los tiquetes aéreos se compran en clase económica; la clase ejecutiva solo se autoriza para trayectos de más de ocho horas."),
             ("v5", "La legalización de gastos se entrega a Tesorería dentro de los cinco días hábiles siguientes al regreso."),
             ("v6", "El uso de vehículo propio se reconoce a razón de 1 200 pesos por kilómetro recorrido, con el registro del odómetro.")],
        ],
        "v2": [
            [("v1", "Toda comisión de servicio se solicita con al menos diez días de anticipación mediante el formulario de viaje aprobado por la jefatura."),
             ("v2", "El tope de alojamiento en viajes nacionales es de 210 000 pesos por noche, impuestos incluidos."),
             ("v3", "El viático diario de alimentación es de 95 000 pesos y no requiere facturas cuando la comisión dura menos de tres días.")],
            [("v4", "Los tiquetes aéreos se compran en clase económica; la clase ejecutiva solo se autoriza para trayectos de más de ocho horas."),
             ("v5", "La legalización de gastos se entrega a Tesorería dentro de los cinco días hábiles siguientes al regreso."),
             ("v6", "El uso de vehículo propio se reconoce a razón de 1 200 pesos por kilómetro recorrido, con el registro del odómetro.")],
        ]}),
    "teletrabajo": dict(title="Reglamento de teletrabajo", rotated=[2], revisions={"v1": [
        [("t1", "El teletrabajo se autoriza hasta tres días por semana para cargos cuyas funciones no requieren presencia en planta."),
         ("t2", "La persona en teletrabajo debe estar disponible en el horario núcleo de nueve de la mañana a tres de la tarde."),
         ("t3", "La cooperativa entrega un auxilio mensual de conectividad de 60 000 pesos que se paga con la nómina.")],
        [("t4", "La conexión a los sistemas internos se hace únicamente por la VPN corporativa con autenticación de dos factores."),
         ("t5", "Los accidentes ocurridos durante la jornada en casa se reportan a Gestión Humana en las veinticuatro horas siguientes."),
         ("t6", "La jefatura puede revocar el teletrabajo con un aviso escrito de quince días cuando no se cumplan los compromisos.")],
    ]}),
    "seguridad": dict(title="Protocolo de seguridad de la información", rotated=[], revisions={"v1": [
        [("s1", "Las contraseñas tienen como mínimo catorce caracteres y se cambian cuando haya sospecha de exposición, no por calendario."),
         ("s2", "Las copias de respaldo de la base de socios se ejecutan cada noche y se conservan cifradas durante noventa días."),
         ("s3", "Un incidente de seguridad se informa al oficial de seguridad en menos de dos horas por la línea interna 4400.")],
        [("s4", "Los equipos portátiles usan cifrado de disco completo y se bloquean tras cinco minutos de inactividad."),
         ("s5", "Las memorias USB están deshabilitadas, excepto las del área de auditoría, que se registran por número de serie."),
         ("s6", "El acceso de un colaborador retirado se elimina el mismo día de su salida, según la orden de Gestión Humana.")],
    ]}),
    "mantenimiento": dict(title="Manual de mantenimiento de la cámara de frío", rotated=[], revisions={"v1": [
        [("m1", "La temperatura de la cámara de frío se mantiene entre dos y cuatro grados centígrados y se registra cada cuatro horas."),
         ("m2", "Los condensadores se limpian con aire comprimido una vez al mes, con el equipo desconectado."),
         ("m3", "Si la alarma de temperatura suena más de veinte minutos, el operario traslada el producto a la cámara de respaldo.")],
        [("m4", "El filtro del evaporador se reemplaza cada seis meses o antes si la presión diferencial supera los 150 pascales."),
         ("m5", "Solo el técnico certificado puede recargar refrigerante; el gas autorizado es R-290 en cantidades menores a 150 gramos."),
         ("m6", "La empaquetadura de la puerta se revisa cada semana con la prueba de la hoja de papel.")],
    ]}),
    "arrendamiento": dict(title="Contrato de arrendamiento de bodega", rotated=[], revisions={"v1": [
        [("a1", "El canon mensual de arrendamiento de la bodega 12 es de 4 800 000 pesos más IVA, pagadero dentro de los cinco primeros días de cada mes."),
         ("a2", "El contrato tiene una duración de tres años y se renueva automáticamente por periodos de un año."),
         ("a3", "El canon se reajusta cada año según el índice de precios al consumidor más un punto.")],
        [("a4", "El arrendatario entrega un depósito equivalente a dos cánones, que se devuelve al finalizar el contrato."),
         ("a5", "Para terminar el contrato antes de tiempo se debe avisar por escrito con noventa días de anticipación y pagar una multa de un canon."),
         ("a6", "Las reparaciones locativas menores corren por cuenta del arrendatario; las estructurales, por cuenta del arrendador.")],
    ]}),
    "comite": dict(title="Acta del comité de compras, marzo", rotated=[], revisions={"v1": [
        [("c1", "El comité aprobó la compra de dos montacargas eléctricos por un valor total de 310 millones de pesos."),
         ("c2", "Se eligió a Transportes del Valle como proveedor de distribución regional por su menor tiempo de entrega."),
         ("c3", "Las compras superiores a 50 millones de pesos requieren tres cotizaciones y la firma de la gerencia.")],
        [("c4", "Se aplazó la renovación de la flota de camiones hasta conocer el informe de consumo de combustible."),
         ("c5", "La próxima sesión del comité será el segundo martes de abril en la sala de juntas de la sede norte.")],
    ]}),
    "vacaciones": dict(title="Política de vacaciones y permisos", rotated=[], revisions={"v1": [
        [("p1", "Cada colaborador tiene derecho a quince días hábiles de vacaciones por año de servicio."),
         ("p2", "Las vacaciones se solicitan con un mes de anticipación y se pueden dividir en máximo tres periodos."),
         ("p3", "Por matrimonio se conceden cinco días hábiles de permiso remunerado.")],
        [("p4", "La licencia por luto es de cinco días hábiles por fallecimiento de un familiar hasta segundo grado."),
         ("p5", "Las vacaciones pendientes de más de dos periodos se programan de oficio por Gestión Humana.")],
    ]}),
}

# (doc, paragraph, answer span, literal question, paraphrase question)
FACTS = [
    ("garantia", "g1", "dos años", "¿Cuánto dura la garantía de los equipos de refrigeración?",
     "¿Por cuánto tiempo responde la cooperativa si se daña una nevera que compré?"),
    ("garantia", "g2", "treinta días calendario", "¿Cuántos días tengo para devolver un producto sin uso?",
     "Me arrepentí de una compra que no he usado, ¿hasta cuándo puedo regresarla?"),
    ("garantia", "g3", "por cuenta del comprador", "¿Quién paga los gastos de envío de una devolución?",
     "Si regreso un artículo, ¿a quién le toca pagar el transporte?"),
    ("garantia", "g4", "diez días hábiles", "¿En cuántos días se acredita el reembolso?",
     "¿Cuánto se demoran en devolverme la plata tras revisar lo que regresé?"),
    ("garantia", "g5", "variaciones de voltaje", "¿La garantía cubre daños por variaciones de voltaje?",
     "¿Qué situaciones quedan por fuera de la cobertura cuando un aparato se estropea?"),
    ("garantia", "g6", "número de serie", "¿Qué datos se necesitan para registrar una solicitud de garantía?",
     "¿Qué información debo tener a mano para reclamar por un equipo defectuoso?"),
    ("garantia", "g7", "cuarenta y ocho horas", "¿En qué plazo visita un técnico la sede del cliente?",
     "¿Qué tan rápido llega alguien de soporte a revisar el equipo en mi oficina?"),
    ("viajes", "v1", "diez días de anticipación", "¿Con cuántos días de anticipación se solicita una comisión de servicio?",
     "¿Qué tan pronto debo pedir permiso antes de viajar por trabajo?"),
    ("viajes", "v2", "210 000 pesos", "¿Cuál es el tope de alojamiento en viajes nacionales?",
     "¿Cuánto puedo gastar como máximo en hotel por noche dentro del país?"),
    ("viajes", "v3", "95 000 pesos", "¿Cuál es el viático diario de alimentación?",
     "¿Cuánto dinero me dan al día para comidas cuando estoy de viaje?"),
    ("viajes", "v4", "más de ocho horas", "¿Cuándo se autoriza la clase ejecutiva en tiquetes aéreos?",
     "¿En qué casos puedo volar en primera fila en vez de la tarifa básica?"),
    ("viajes", "v5", "cinco días hábiles siguientes al regreso", "¿Cuándo se entrega la legalización de gastos a Tesorería?",
     "Volví de la comisión, ¿cuánto tiempo tengo para rendir cuentas de lo que gasté?"),
    ("viajes", "v6", "1 200 pesos por kilómetro", "¿Cómo se reconoce el uso de vehículo propio?",
     "Si me desplazo en mi carro particular, ¿cuánto me reembolsan?"),
    ("teletrabajo", "t1", "hasta tres días por semana", "¿Cuántos días por semana se autoriza el teletrabajo?",
     "¿Cuántas jornadas semanales puedo trabajar desde mi casa?"),
    ("teletrabajo", "t2", "nueve de la mañana a tres de la tarde", "¿Cuál es el horario núcleo en teletrabajo?",
     "Cuando trabajo remoto, ¿en qué franja tengo que estar conectado sí o sí?"),
    ("teletrabajo", "t3", "60 000 pesos", "¿De cuánto es el auxilio mensual de conectividad?",
     "¿Cuánto me pagan al mes para cubrir el internet de la casa?"),
    ("teletrabajo", "t4", "VPN corporativa", "¿Cómo se hace la conexión a los sistemas internos en teletrabajo?",
     "Desde mi casa, ¿por qué medio entro a las aplicaciones de la empresa?"),
    ("teletrabajo", "t5", "veinticuatro horas siguientes", "¿En qué plazo se reportan los accidentes durante la jornada en casa?",
     "Me lastimé trabajando desde la casa, ¿cuánto tiempo tengo para avisar?"),
    ("teletrabajo", "t6", "aviso escrito de quince días", "¿Con qué aviso puede la jefatura revocar el teletrabajo?",
     "¿Me pueden quitar el trabajo remoto de un momento a otro?"),
    ("seguridad", "s1", "catorce caracteres", "¿Cuántos caracteres debe tener como mínimo una contraseña?",
     "¿Qué tan larga tiene que ser la clave para entrar a los sistemas?"),
    ("seguridad", "s2", "noventa días", "¿Durante cuánto tiempo se conservan las copias de respaldo de la base de socios?",
     "¿Por cuánto tiempo guardan los backups de la información de los asociados?"),
    ("seguridad", "s3", "menos de dos horas", "¿En cuánto tiempo se informa un incidente de seguridad?",
     "Si sospecho que hackearon mi computador, ¿qué tan rápido debo avisar?"),
    ("seguridad", "s4", "cinco minutos de inactividad", "¿Tras cuántos minutos de inactividad se bloquean los equipos portátiles?",
     "¿Cuánto tarda el laptop en cerrar la sesión solo si no lo toco?"),
    ("seguridad", "s5", "área de auditoría", "¿Quién puede usar memorias USB?",
     "¿Se permite conectar dispositivos de almacenamiento extraíbles?"),
    ("seguridad", "s6", "mismo día de su salida", "¿Cuándo se elimina el acceso de un colaborador retirado?",
     "Cuando alguien renuncia, ¿en qué momento le quitan los permisos de los sistemas?"),
    ("mantenimiento", "m1", "entre dos y cuatro grados", "¿Entre qué temperaturas se mantiene la cámara de frío?",
     "¿Qué tan fría debe estar la nevera grande del almacén?"),
    ("mantenimiento", "m2", "una vez al mes", "¿Cada cuánto se limpian los condensadores?",
     "¿Con qué frecuencia hay que soplar el polvo del intercambiador de calor?"),
    ("mantenimiento", "m3", "cámara de respaldo", "¿Qué hace el operario si la alarma de temperatura suena más de veinte minutos?",
     "Si el refrigerador pita por calor y no para, ¿qué hago con la mercancía?"),
    ("mantenimiento", "m4", "cada seis meses", "¿Cada cuánto se reemplaza el filtro del evaporador?",
     "¿Cada cuánto toca cambiar el filtro del equipo de enfriamiento?"),
    ("mantenimiento", "m5", "R-290", "¿Qué gas refrigerante está autorizado?",
     "¿Qué sustancia se usa para recargar el sistema de enfriamiento?"),
    ("mantenimiento", "m6", "cada semana", "¿Cada cuánto se revisa la empaquetadura de la puerta?",
     "¿Con qué frecuencia se comprueba que el sello de la puerta cierre bien?"),
    ("arrendamiento", "a1", "4 800 000 pesos", "¿Cuál es el canon mensual de arrendamiento de la bodega 12?",
     "¿Cuánto pagamos de alquiler al mes por el depósito?"),
    ("arrendamiento", "a2", "tres años", "¿Qué duración tiene el contrato de arrendamiento?",
     "¿Por cuánto tiempo firmamos el alquiler del local de almacenamiento?"),
    ("arrendamiento", "a3", "índice de precios al consumidor más un punto", "¿Cómo se reajusta el canon cada año?",
     "¿Cuánto sube la renta del almacén anualmente?"),
    ("arrendamiento", "a4", "dos cánones", "¿De cuánto es el depósito que entrega el arrendatario?",
     "¿Cuánta plata dejamos en garantía al alquilar el espacio?"),
    ("arrendamiento", "a5", "noventa días de anticipación", "¿Con cuánta anticipación se avisa la terminación anticipada del contrato?",
     "Si queremos dejar el local antes de tiempo, ¿qué debemos hacer?"),
    ("arrendamiento", "a6", "estructurales, por cuenta del arrendador", "¿Quién paga las reparaciones estructurales de la bodega?",
     "Si se agrieta una pared del depósito, ¿a quién le corresponde arreglarla?"),
    ("comite", "c1", "310 millones de pesos", "¿Por qué valor se aprobó la compra de montacargas eléctricos?",
     "¿Cuánto costaron las máquinas elevadoras que se autorizaron?"),
    ("comite", "c2", "Transportes del Valle", "¿Qué proveedor se eligió para la distribución regional?",
     "¿Qué empresa va a hacer las entregas en la región?"),
    ("comite", "c3", "tres cotizaciones", "¿Qué requieren las compras superiores a 50 millones de pesos?",
     "Para una adquisición grande, ¿qué trámites hacen falta?"),
    ("comite", "c4", "informe de consumo de combustible", "¿Por qué se aplazó la renovación de la flota de camiones?",
     "¿De qué depende que se cambien los vehículos de carga?"),
    ("comite", "c5", "segundo martes de abril", "¿Cuándo será la próxima sesión del comité de compras?",
     "¿Cuándo se vuelven a reunir los encargados de las adquisiciones?"),
    ("vacaciones", "p1", "quince días hábiles", "¿Cuántos días hábiles de vacaciones hay por año de servicio?",
     "¿Cuánto descanso anual me corresponde?"),
    ("vacaciones", "p2", "un mes de anticipación", "¿Con cuánta anticipación se solicitan las vacaciones?",
     "¿Qué tan pronto debo pedir mi descanso anual?"),
    ("vacaciones", "p3", "cinco días hábiles de permiso remunerado", "¿Cuántos días de permiso se conceden por matrimonio?",
     "Me voy a casar, ¿cuántos días libres pagos me dan?"),
    ("vacaciones", "p4", "cinco días hábiles", "¿Cuánto dura la licencia por luto?",
     "Murió mi abuela, ¿cuántos días puedo ausentarme?"),
    ("vacaciones", "p5", "de oficio por Gestión Humana", "¿Qué pasa con las vacaciones pendientes de más de dos periodos?",
     "Tengo muchos descansos acumulados sin tomar, ¿qué ocurre con ellos?"),
]

# (split, question) without evidence in the corpus. Several are near misses on purpose.
UNANSWERABLE = [
    ("ajuste", "¿Cuál es el tope de alojamiento en viajes internacionales?"),
    ("ajuste", "¿Cuántos días de licencia de paternidad se conceden?"),
    ("ajuste", "¿Cuál es la tasa de interés de los créditos de libre inversión para socios?"),
    ("ajuste", "¿Qué antivirus se instala en los equipos portátiles?"),
    ("ajuste", "¿Quién es el representante legal de la cooperativa?"),
    ("ajuste", "¿Cuántos metros cuadrados tiene la bodega 12?"),
    ("ajuste", "¿Cuál es la marca de la cámara de frío?"),
    ("ajuste", "¿Cuál es el horario de atención del almacén los sábados?"),
    ("ajuste", "¿La garantía aplica para equipos comprados en el exterior?"),
    ("ajuste", "¿Cuánto cuesta la cuota de afiliación a la cooperativa?"),
    ("reserva", "¿Cuál es el viático de alimentación en viajes al exterior?"),
    ("reserva", "¿Qué pasa si pierdo el computador portátil en un viaje?"),
    ("reserva", "¿Cuántos días de incapacidad paga la cooperativa sin certificado médico?"),
    ("reserva", "¿Qué aseguradora cubre la bodega 12?"),
    ("reserva", "¿Cuál es el presupuesto anual del comité de compras?"),
    ("reserva", "¿Cuántas personas trabajan en el área de auditoría?"),
    ("reserva", "¿Cuál es la contraseña de la red wifi de invitados?"),
    ("reserva", "¿Cuánto pesa un montacargas eléctrico?"),
    ("reserva", "¿Se puede hacer teletrabajo desde otro país?"),
    ("reserva", "¿Cuál es el consumo eléctrico mensual de la cámara de frío?"),
    ("reserva", "¿Quién preside el comité de compras?"),
    ("reserva", "¿Hay dotación de uniformes para el personal de planta?"),
]

PAGE = (612, 792)


def paragraphs(doc: dict, label: str):
    for page, paras in enumerate(doc["revisions"][label], start=1):
        for pid, text in paras:
            yield page, pid, text


def generate_pdf(key: str, doc: dict, label: str, path: Path):
    from reportlab.pdfgen.canvas import Canvas
    pdf = Canvas(str(path), pagesize=PAGE, invariant=1)
    width, height = PAGE
    for number, paras in enumerate(doc["revisions"][label], start=1):
        rotated = number in doc["rotated"]
        if rotated:
            # Content drawn in the unrotated page space of a page stored with /Rotate 90, as a
            # scanner or a printer driver would save it. Readers (poppler, pdf.js) show it
            # upright; citations use the visual page after the rotation.
            pdf.setPageRotation(90)
            pdf.translate(width, 0)
            pdf.rotate(90)
            w = height
        else:
            w = width
        top = (width if rotated else height) - 60
        pdf.setFillColorRGB(.03, .4, .37)
        pdf.setFont("Helvetica-Bold", 9)
        pdf.drawString(54, top, f"{ORG}  /  {key}  /  {label}")
        pdf.setFillColorRGB(.08, .18, .24)
        pdf.setFont("Helvetica-Bold", 18)
        pdf.drawString(54, top - 40, doc["title"] + (f" (continuación)" if number > 1 else ""))
        y = top - 84
        pdf.setFont("Helvetica", 11)
        chars = 95 if rotated or w > 700 else 82
        for _, text in paras:
            for line in textwrap.wrap(text, chars):
                pdf.drawString(54, y, line)
                y -= 15
            y -= 18  # paragraph gap: larger than the extractor's block gap
        pdf.setFont("Helvetica", 8)
        pdf.drawString(54, 36, f"Página {number}")
        pdf.showPage()
    pdf.save()


def cases():
    ajuste, reserva = [], []
    shared_index = 0
    for doc, pid, answer, literal, paraphrase in FACTS:
        page = next(p for p, q, _ in paragraphs(DOCS[doc], latest(doc)) if q == pid)
        base = dict(document=doc, paragraph=pid, page=page, answer=answer)
        lit = dict(question=literal, kind="literal", **base)
        par = dict(question=paraphrase, kind="parafrasis", **base)
        if doc in HELD_OUT_DOCS:
            reserva += [lit, par]
            continue
        if shared_index % 2 == 0:
            ajuste.append(lit); reserva.append(par)
        else:
            ajuste.append(par); reserva.append(lit)
        shared_index += 1
    for split, question in UNANSWERABLE:
        (ajuste if split == "ajuste" else reserva).append(
            dict(question=question, kind="sin_respuesta", document=None, paragraph=None, page=None, answer=None))
    return ajuste, reserva


def latest(doc: str) -> str:
    return list(DOCS[doc]["revisions"])[-1]


def manifest():
    return {"organization": ORG, "documents": [
        dict(key=k, title=d["title"], rotated=d["rotated"],
             revisions=[dict(label=label, file=f"{k}-{label}.pdf") for label in d["revisions"]])
        for k, d in DOCS.items()], "held_out_documents": sorted(HELD_OUT_DOCS)}


def verify():
    import pdfplumber
    sys.path.insert(0, str(root.parents[1] / "workers/ingestion"))
    from folio.extract import extract  # the same extractor the worker uses
    count = 0
    for key, doc in DOCS.items():
        for label in doc["revisions"]:
            path = root / f"{key}-{label}.pdf"
            blocks = extract(path)
            with pdfplumber.open(path) as pdf:
                for page in doc["rotated"]:
                    assert pdf.pages[page - 1].rotation == 90, (key, page)
            for page, pid, text in paragraphs(doc, label):
                flat = " ".join(text.split())
                hit = [b for b in blocks if b.page == page and " ".join(b.text.split()) == flat]
                assert len(hit) == 1, (key, label, pid, [b.text for b in blocks if b.page == page])
            count += 1
    for split in ("ajuste", "reserva"):
        data = json.loads((root / f"{split}.json").read_text())
        for case in data:
            if case["answer"] is None:
                continue
            text = dict((p, t) for _, p, t in paragraphs(DOCS[case["document"]], latest(case["document"])))[case["paragraph"]]
            assert case["answer"] in text, case
        kinds = {k: sum(c["kind"] == k for c in data) for k in ("literal", "parafrasis", "sin_respuesta")}
        print(split, len(data), kinds)
    print(f"{count} PDF ok")


if __name__ == "__main__":
    if "--generate" in sys.argv:
        for key, doc in DOCS.items():
            for label in doc["revisions"]:
                generate_pdf(key, doc, label, root / f"{key}-{label}.pdf")
        ajuste, reserva = cases()
        for name, data in [("ajuste", ajuste), ("reserva", reserva)]:
            (root / f"{name}.json").write_text(json.dumps(data, ensure_ascii=False, indent=1) + "\n")
        (root / "corpus.json").write_text(json.dumps(manifest(), ensure_ascii=False, indent=1) + "\n")
    verify()
