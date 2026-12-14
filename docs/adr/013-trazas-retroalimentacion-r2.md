# ADR 013 · Trazas de recuperación y retroalimentación (R2)

Estado: aceptado · 14 de diciembre de 2026

## Contexto

El roadmap posterior al MVP (ítem R2) pide ver, por respuesta del chat, qué fragmentos se recuperaron, con qué puntaje y cuáles se citaron; marcar una respuesta como correcta o incorrecta, y exportarla como caso de evaluación. Es la hipótesis diferencial del anexo v0.3: que la calidad del RAG se pueda inspeccionar y medir con preguntas reales, no solo con el corpus sintético de evals/h3. No depende de ninguna decisión pendiente.

Hasta H4 la ejecución de una respuesta guardaba solo un resumen (`run`: modelo, piso, top K, cuántos fragmentos, resultado) y las citas verificadas. Los candidatos descartados no quedaban en ningún lado, así que no se podía saber si una abstención indebida venía de la recuperación (el dato quedó bajo el piso) o del generador (el fragmento llegó y el modelo no lo usó).

## Decisión

**Traza por respuesta.** La recuperación del chat pide `topK × 3` candidatos ordenados por similitud y aplica el piso, el límite de dos fragmentos por página y el top K. Esa selección se movió a `Core/Traces.cs` (`Traces.Select`), que devuelve la evidencia de siempre y, además, una entrada por candidato con su rango, su similitud, el número de evidencia con que llegó al modelo y el motivo cuando quedó fuera: `below_floor`, `page_cap` u `over_top_k`. La misma función produce ambas cosas, así que la traza es exactamente lo que recibió el generador. Las pruebas unitarias comprueban que cada entrada ofrecida apunta al fragmento con ese número.

**Migración 013.** `chat_retrieval` guarda los candidatos de cada mensaje (clave por espacio, mensaje y rango; FK al fragmento con borrado en cascada) y `chat_feedback` la valoración (una por respuesta: veredicto, lo que debía responder, nota). Qué se citó no se duplica: sale de `chat_citation`. Ambas con RLS por espacio. La API inserta trazas y escribe valoraciones; el worker no las toca.

**Privacidad.** Las conversaciones ya eran privadas de quien las inicia (H4). La traza y la valoración siguen esa regla: solo la persona que preguntó las lee y escribe; para cualquier otra, incluidas propietaria y administración, la respuesta no existe (404). Marcar una respuesta es el acto explícito de compartirla: la interfaz lo dice al marcar («Queda como caso de evaluación del espacio») y desde ese momento la ven quienes tienen el permiso nuevo `evals.read` (propietario y administración). Quitar la valoración la saca de los casos. La auditoría registra `chat.feedback` y `chat.feedback_removed` con el veredicto y el tipo, nunca la pregunta, la nota ni la respuesta; la descarga queda como `evals.exported` con el número de casos.

**Papelera.** Toda lectura de trazas, citas y casos filtra `d.deleted_at IS NULL`. Los candidatos de documentos retirados no se muestran ni se exportan; el caso informa cuántos quedaron ocultos (`hidden`). Al restaurar vuelven tal cual. Si se purga el documento, sus filas de traza desaparecen por cascada.

**Caso de evaluación.** La traza y el caso tienen la misma forma (`foliotrace-eval-case-v1`): pregunta, alcance, respuesta, resultado, parámetros con que corrió (modelo de embeddings, piso, top K, prompt, generador, revisión de la política), tiempos, citas, candidatos y valoración. El tipo sale del veredicto y del resultado:

| Veredicto | Resultado | Tipo | Qué debe pasar al repetirlo |
| --- | --- | --- | --- |
| Correcta | Respondida | `respondida` | Responder citando alguno de los mismos documentos |
| Correcta | Abstención | `sin_evidencia` | Abstenerse |
| Incorrecta | Respondida | `respuesta_incorrecta` | Responder distinto (lo revisa una persona) |
| Incorrecta | Abstención | `abstencion_indebida` | Responder |

Solo se pueden marcar respuestas terminadas a preguntas (`answered` o `insufficient`); una acción del agente, una respuesta fallida o revocada devuelven 409 `not_evaluable`.

**Rutas nuevas** (contracts/openapi.json, matriz H1):

- `GET .../conversations/{c}/messages/{m}/trace` (documents.read, solo quien preguntó), con el texto de cada fragmento.
- `PUT` y `DELETE .../messages/{m}/feedback` (documents.read, solo quien preguntó).
- `GET /evals/cases?verdict=&format=json|jsonl` (evals.read). En JSON, sin texto de fragmentos, para la página; en JSON Lines, con texto, como descarga.

**Repetición.** `evals/r2/replay.mjs` vuelve a preguntar cada caso en una conversación nueva del espacio y lo juzga según la tabla. Con `--strict` falla si un caso correcto deja de pasar. Sirve para medir con preguntas reales un cambio de modelo (R1, D5), de prompt o de parámetros, junto a bench.mjs. Entra por el emisor OIDC simulado, así que corre en desarrollo o sobre una copia del espacio; contra producción esperaría a que /api/v1 tenga escritura (D6).

## Interfaz

Bajo cada respuesta a una pregunta: «Correcta», «Incorrecta» (abre lo que debía responder y una nota) y «Recuperación». La traza muestra una línea por candidato con rango, documento, versión, página, estado («[1] Citado», «[2] Enviado al modelo», «Bajo el piso»…), una barra de similitud con la marca del piso y el texto del fragmento en tres líneas. Tras marcar, «Descargar caso» baja el JSON. Administración > Evaluación lista los casos con filtro por veredicto, conteo por tipo, detalle con la traza y la descarga JSONL. Capturas a 390, 1024 y 1440 px en la prueba web (traza-*.png, evaluacion-*.png).

## Validación

- Pruebas unitarias nuevas en `TraceTests` (selección y motivos, tipos de caso, validación, permisos).
- `apps/api/e2e/r2.mjs` (8 comprobaciones, doble léxico y respuesta extractiva, en el paso principal de CI): traza completa y ordenada igual a lo que recibió el modelo y a las citas del stream; privacidad frente a administración, propietario y otro espacio; validación y cambio de veredicto con auditoría sin contenido; abstención como caso; exportación por rol y aislamiento entre espacios; repetición de casos con replay.mjs; papelera; quitar la valoración y perder la membresía.
- Matriz H1 con 4 rutas más; smoke web con la traza, la valoración y la página Evaluación.

## Límites y pendientes

- La traza se guarda para respuestas nuevas; las anteriores a la migración no tienen candidatos.
- La búsqueda de la Biblioteca (`/search`) no guarda traza; solo el chat.
- El texto de la respuesta guardada conserva el título del documento citado aunque luego vaya a la papelera (igual que en H4); la traza y el caso sí lo ocultan.
- La valoración es binaria. Una escala o etiquetas de error (recuperación, generación, cita) se pueden añadir sobre `chat_feedback` si se usan.
- Los casos no reemplazan los conjuntos ajuste/reserva: son preguntas reales sin etiquetado de fragmento esperado. Para convertir un caso en una pregunta etiquetada de evals/h3 hace falta revisión humana.
