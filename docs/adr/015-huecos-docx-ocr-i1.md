# ADR 015 · Encabezados, pies y cuadros de texto de DOCX; OCR en páginas mixtas (I1)

Estado: aceptado · 14 de diciembre de 2026. Ítem I1 del roadmap después del MVP. Sin migración: los anclajes nuevos viajan en `fragment.location`, que ya es JSON.

## Contexto

H2.2 dejó dos huecos anotados en el ADR 005. En DOCX solo se leía el cuerpo: encabezados, pies y cuadros de texto quedaban fuera, aunque suelen llevar el número del documento, la clasificación o una nota destacada. En PDF, una página con cualquier palabra nativa no pasaba por OCR, así que un acta escaneada pegada dentro de un informe digital era invisible para la búsqueda.

## Decisiones

- **Encabezados y pies son bloques** de tipo `header` o `footer`, de cada sección y de sus tres variantes (predeterminada, primera página, páginas pares). Una sección enlazada a la anterior no agrega nada. El origen es `header/<sección>/<variante>/<n>` (por ejemplo `header/1/default/0`), con la misma idea que `body/<n>`.
- **Una sola cita para algo que se repite.** El encabezado se busca en cada página del render, solo en la franja superior o inferior (`margin_zone`, 20 % de la altura). La cita nombra la primera página y lista las demás en `repeats` (página y región). Así el encabezado no aparece diez veces en los resultados y el visor puede marcarlo en cualquier página.
- **Cuadros de texto** son bloques `textbox` con origen `<párrafo>/txbx[k]`, justo después del párrafo que los ancla. Un cuadro escrito dos veces (DrawingML y su respaldo VML en `mc:Fallback`) se lee una sola vez. Como flotan, se buscan en todo el render con una coincidencia en orden de las palabras, y no con la bolsa de palabras que basta para filas de tabla.
- **El cuerpo se alinea sin el ruido de los márgenes.** Las palabras de encabezados, pies y cuadros salen del flujo antes de alinear el cuerpo. Un párrafo que cruza de página ya no se corta por el encabezado de la página siguiente.
- **Imágenes repetidas.** Una imagen con la misma caja en varias páginas del render es del encabezado o del pie (un logotipo). Esas se asignan a las imágenes de encabezados y pies, y las del cuerpo conservan su orden. Antes, un logotipo en el encabezado corría el anclaje de todas las imágenes del cuerpo.
- **OCR en páginas mixtas.** En una página con texto nativo, cada imagen de al menos 1 pulgada por lado y 6 % de la página, sin más de 3 palabras nativas encima, se recorta del mismo render de PDFium y se lee con Tesseract. Las cajas se trasladan por el origen del recorte, así que la región está en puntos de la página como cualquier bloque nativo, y el bloque lleva `ocr`, `confidence` e `image` (la caja de la imagen de origen). Un escaneo que ya trae su capa de texto («sándwich») no se lee dos veces, y los logotipos pequeños se ignoran. El motor registra `ocrImages` y `mixedParams` en `document_version.engine`.
- **Contrato.** `contracts/citation.json` agrega los tipos `header`, `footer` y `textbox` y los campos `repeats` e `image`; la API los copia a la cita y el visor dice «Encabezado del documento; se repite en N páginas» o «Cuadro de texto».

## Validación

- Matriz v0.2 (`folio.matrix`) con cuatro casos nuevos sobre fixtures ficticios: `memorando.docx` (encabezado, pie y cuadro de texto) y `mixto.pdf` (informe nativo con un acta escaneada y un logotipo). Los 18 casos pasan, con el anclaje y la región vista de nuevo en el visor.
- Pruebas del worker: encabezado y pie con sus repeticiones y franja, cuadro sin duplicado, cuerpo sin bloques aproximados, logotipo del encabezado que no corre la imagen del cuerpo, página mixta con OCR solo de la imagen grande y escaneo con capa de texto que no se relee.
- `apps/api/e2e/h22.mjs` sube los ocho archivos y comprueba `repeats` en la cita.
- `python evals/formatos.py --generate-i1` regenera solo los fixtures nuevos; los de H2.2 no cambian.

## Límites

- Notas al pie, notas finales y comentarios de DOCX siguen sin indexarse.
- Un encabezado con campos (número de página) puede no coincidir en todas las páginas; esas páginas quedan fuera de `repeats`, pero la cita de la primera sigue siendo exacta.
- Un cuadro de texto con el mismo texto que otro bloque se asigna a la primera aparición libre en el render.
- Una imagen escaneada que ocupa toda la página con unas pocas palabras nativas encima (un sello digital) se lee con OCR; si tiene más de 3 palabras nativas encima, no.
