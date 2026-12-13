# ADR 008 · Chat integrado (H4)

Estado: aceptado · 13 de diciembre de 2026

## Contexto

H4 pide integrar primero el chat de consulta con alcance visible y citas navegables, y después adjuntos y acciones: una permitida, una que exija confirmación y una denegada según política y RBAC. También pide completar la validación integrada del anexo v0.4 y, desde H1, demostrar que una revocación durante una respuesta en curso corta la entrega de datos y queda auditada. H3 dejó un hallazgo abierto (ADR 007): con el piso de similitud elegido la búsqueda solo se abstiene en 3 de 12 preguntas sin evidencia, porque las casi respondibles se parecen a las paráfrasis. La generación debía comprobar que la evidencia responde de verdad y abstenerse sin inventar citas.

D4 (catálogo de acciones y niveles de autonomía) y D5 (proveedor y modelo) siguen pendientes. No hay clave de un proveedor externo y huggingface.co no es accesible desde el entorno.

## Modelo generativo

Igual que en H3, los modelos vienen de Docker Hub (`ai/*`, GGUF con digest fijado en infra/embed/models.json) y se sirven con el binario de llama.cpp de infra/embed, en CPU y sin claves. El servicio `llm` de Compose usa la misma imagen que `embed`.

| Modelo | Licencia | Tamaño | Resultado |
| --- | --- | --- | --- |
| **Qwen3 1.7B Q4_K_M** (`ai/qwen3:1.7b-q4_K_M`) | Apache-2.0 | 1,1 GB | Elegido. Unos 5 a 7 s por respuesta en 4 vCPU, español correcto, sigue el esquema JSON. |
| Granite 4.0 micro 3B Q4_K_M | Apache-2.0 | 1,9 GB | Descartado en la primera prueba de ajuste: el doble de lento y se abstenía también en preguntas literales. |

El adaptador (`HttpGenerator`) habla el protocolo de OpenAI (`/v1/chat/completions` con streaming y `response_format` con esquema JSON), así que un endpoint autoalojado o una API externa se conectan con `Folio__Generator__Url`, `Folio__Generator__Model` y `Folio__Generator__ApiKey` sin tocar Core. Sin generador configurado, o con el parámetro `agent.answerMode` en `extractive`, el chat responde con los fragmentos recuperados (la plataforma responde con búsqueda y fuentes cuando el modelo está deshabilitado).

## Respuesta con citas verificadas

`apps/api/Core/Grounding.cs` (versión `grounding-v1`):

1. La recuperación es la de H3 (vectorial con EmbeddingGemma, piso 0,5305, `retrieval.topK` fragmentos, dos por página) dentro del alcance de la conversación y del espacio, por RLS.
2. El modelo recibe los fragmentos numerados y responde un JSON con este orden: `evidencias` (número de fragmento y frase copiada literalmente) y después `respuesta`. llama.cpp convierte el esquema en una gramática, así que el orden se cumple.
3. Mientras llega el stream, la API lee `evidencias` y comprueba cada frase: debe estar dentro del fragmento que nombra (sin distinguir mayúsculas, tildes ni puntuación) y tener al menos tres palabras. Las demás se descartan. Sin ninguna frase verificada la respuesta es «No encuentro evidencia suficiente en los documentos para responder.» y no se muestra ninguna cita.
4. La primera frase de `respuesta` se retiene hasta saber si el modelo dice, con otras palabras, que el dato no está («no está especificado», «no se menciona»…). En ese caso también es una abstención.
5. Solo entonces se guardan las citas, se emiten `citation.added` y `navigation.suggested` y empieza el texto. Si al terminar la respuesta contiene cifras que no están en la evidencia citada (ni escritas en letras), el mensaje final se reemplaza por los fragmentos verificados y la ejecución lo registra en `run.revised`.
6. Las instrucciones del espacio (`agent.instructions`) se agregan como contexto de estilo y no cambian estas reglas. El contenido de los fragmentos se presenta como información, nunca como instrucciones.

El prompt, el esquema y las reglas se ajustaron solo con evals/h3/ajuste.json y se congelaron (commit 9d73a02) antes de evaluar reserva. La primera variante probada en ajuste pedía además un campo booleano «responde»; bajó la exactitud de 0,89 a 0,83 y se descartó.

## Evaluación

`evals/h4/bench.mjs` pasa las preguntas de evals/h3 por la API del chat, en un espacio nuevo con el corpus de H3, y compara la respuesta generada con la extractiva (la de H3) con la misma recuperación. Correcta significa responder citando un fragmento del documento etiquetado que contiene el dato, o abstenerse cuando no hay evidencia. También vuelve a comprobar que cada frase mostrada está en el fragmento citado.

| Conjunto | Modo | Exactitud | Respondidas bien | Paráfrasis | Abstención correcta | Abstenciones indebidas | Precisión de cita | Frases sin verificar | Primer texto p50 / p95 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Ajuste (47) | Extractiva | 0,81 | 35 de 37 | 16 de 18 | 3 de 10 | 0 | 0,95 | 0 | 0,14 s / 0,15 s |
| Ajuste (47) | **Generada** | **0,92** | 33 de 37 | 14 de 18 | **10 de 10** | 4 | **1,00** | 0 | 7,4 s / 12,1 s |
| Reserva (69) | Extractiva | 0,81 | 53 de 57 | 25 de 29 | 3 de 12 | 3 | 0,98 | 0 | 0,14 s / 0,17 s |
| Reserva (69) | **Generada** | **0,90** | 51 de 57 | 24 de 29 | **11 de 12** | 6 | **1,00** | 0 | 7,1 s / 10,2 s |

Detalle por pregunta en evals/runs/h4-ajuste.json y evals/runs/h4-reserva.json.

- La generación resuelve el hallazgo de H3: en reserva se abstiene en 11 de las 12 preguntas sin evidencia (antes 3) y ninguna respuesta cita un fragmento que no contenga el dato.
- El costo son las abstenciones indebidas: 6 de 57 en reserva. Tres ya ocurrían en la recuperación (el fragmento queda bajo el piso, igual que en la extractiva). Las otras tres son paráfrasis o preguntas literales donde el modelo no encontró la frase aunque estaba en los fragmentos.
- El único error de reserva es una pregunta casi respondible: «¿Cuál es el viático de alimentación en viajes al exterior?» se respondió con el valor nacional citando su fragmento. La cita es real y abre la evidencia, pero la respuesta no aplica. Queda como riesgo conocido del modelo pequeño.
- La latencia es la de un modelo de 1,7B en CPU: unos 7 s hasta el primer texto, casi todo en procesar el prompt. La recuperación tarda unos 20 a 50 ms.

CI repite reserva con ambos modos y falla si la exactitud, la abstención o la precisión de cita bajan más de 0,05 respecto de evals/runs/h4-reserva.json, o si alguna frase mostrada no está en su fragmento.

## Conversación y streaming

- Migración 008: `conversation` (privada de quien la inicia), `chat_message`, `chat_event`, `chat_citation` y `action_proposal`, todas con RLS por espacio y claves compuestas.
- `POST .../conversations/{id}/messages` guarda la pregunta con su alcance (todo el espacio, una fuente o documentos) y una clave de idempotencia, y devuelve el id de la respuesta y la URL de eventos. La respuesta se produce en segundo plano (`ChatRunner`) y cada paso se guarda como evento numerado.
- `GET .../messages/{id}/events` es un stream SSE que lee esos eventos. Se puede reconectar con `Last-Event-ID` (el navegador lo hace solo con EventSource) y el mensaje final sobrevive a una recarga. Eventos: `message.started` (con el alcance para mostrarlo), `message.delta`, `citation.added`, `navigation.suggested` (`open_citation` con `citationId`), `action.proposed`, `action.executed`, `action.denied`, `message.completed` y `message.failed`.
- La navegación usa identificadores: el cliente pide `GET .../chat/citations/{id}` y la API resuelve versión, página, región y origen después de comprobar el acceso. El enfoque automático de la primera cita es una preferencia del usuario en el navegador.
- La pregunta no lleva el historial de la conversación al modelo: cada pregunta se responde con su propia evidencia, lo que mantiene la verificación simple. Se puede añadir más adelante si se mide.

## Revocación durante una respuesta

Dos defensas independientes:

- El stream vuelve a comprobar la sesión y la membresía antes de entregar cada evento. Si se perdió el acceso, deja de entregar, cierra la conexión y audita `chat.stream_revoked`.
- El generador comprueba la membresía cada 300 ms. Si se perdió, cancela la generación, deja la respuesta en estado `revoked` sin texto y audita `chat.answer_revoked`.

En la prueba e2e la persona se elimina del espacio al recibir `message.started`, con la recuperación y la generación todavía por delante: no llega ningún evento más (0 en la ejecución registrada), no llega `message.completed`, la respuesta queda revocada y vacía, y la conversación ya no es accesible. Una primera versión revocaba al recibir la primera cita, y en CI falló: con un modelo más rápido una respuesta corta llegó entera (citas, texto y cierre) antes de que la baja se aplicara. Eso no filtra nada que la persona no pudiera leer en ese momento, pero no prueba el corte, así que la prueba revoca antes.

## Acciones del agente

`apps/api/Core/Agent.cs` implementa el catálogo propuesto en el anexo v0.2 como código, con permiso, riesgo y modos admitidos. D4 sigue pendiente, así que la política de cada espacio solo elige un modo dentro de lo admitido, con Parámetros (revisión, publicación y reversión auditadas):

| Acción | Permiso | Riesgo | Modo por defecto | Modos admitidos |
| --- | --- | --- | --- | --- |
| Buscar y responder con fuentes | documents.read | bajo | ejecutar | fijo |
| Enfocar una cita | documents.read | bajo | ejecutar | fijo |
| Cargar un archivo adjunto | documents.write | bajo | ejecutar | todos |
| Sugerir etiquetas o carpeta | documents.read | bajo | sugerir | deshabilitada, sugerir |
| Etiquetar / renombrar | documents.write | medio | confirmar | todos (ejecutar habilita la automatización) |
| Mover a una carpeta | documents.move | medio | confirmar | deshabilitada, sugerir, confirmar |
| Eliminar, cambiar accesos, exportar, configurar el agente | — | alto | nunca desde el chat | — |

- RBAC va primero: una política nunca concede un permiso. Confirmar exige además `agent.actions.confirm`.
- Las acciones salen solo del mensaje que escribe la persona, con verbos explícitos (`Intents`), nunca del texto de un documento ni de la salida del modelo. Una instrucción escondida en un documento no puede ejecutar nada.
- Etiquetas y carpetas se validan contra los catálogos `tags` y `folders` (catálogo nuevo). La migración 008 añade `document_tag` y `document.folder`, y la biblioteca los muestra y filtra por etiqueta.
- Una propuesta guarda acción, objetivo, versión del documento, argumentos, vista previa, revisión de parámetros y vencimiento (`agent.proposalMinutes`, 15 min por defecto). Al confirmar se revalida todo: vencida (410), revisión de parámetros distinta o modo ya no admitido (409 `policy_changed`), nueva versión del documento (409 `target_changed`) o permiso retirado (403). En esos casos la propuesta queda desactualizada o vencida y hay que pedir otra. Confirmar dos veces devuelve el resultado anterior sin repetir el efecto.
- Un adjunto usa la misma sesión de carga, cuarentena, firma y límites que la biblioteca. La política de `upload.file` decide si se completa en el momento, se propone o se rechaza.
- Se auditan `agent.action.proposed`, `agent.action.executed`, `agent.action.denied`, `agent.action.refused` y `agent.action.rejected` con actor, objetivo, argumentos, revisión de parámetros y resultado.

## Validación integrada del anexo v0.4

apps/api/e2e/h4.mjs importa un PDF a la biblioteca propia, un DOCX desde Google Drive (simulado) y un XLSX desde la carpeta local. Los etiqueta con una misma etiqueta desde el chat, los muestra en una sola biblioteca filtrada por etiqueta y por origen, y pregunta a cada origen. Cada cita resuelve su versión. Una pregunta que necesita dos orígenes («plazo de pago del contrato y costo de la papelería en enero») recupera evidencia del DOCX de Drive y del XLSX local juntos (`run.retrievedDocuments`) y, en este contenedor, se responde con citas de ambos. La prueba exige la recuperación de los dos orígenes y que toda cita esté verificada dentro de los tres documentos; que la respuesta cite los dos se informa sin bloquear (ver límites). Al desconectar Drive, el chat sigue respondiendo sobre las copias. La revocación durante una importación ya se probó en H2.1 y H2.3, y durante un stream en esta prueba. En otra empresa con el mismo archivo, sus citas apuntan a su copia y las de una no se abren desde la otra.

## Interfaz

El panel Asistente deja de ser un ejemplo: selector de alcance (todo, fuente o documento) siempre visible, respuestas en streaming con el alcance usado, referencias «[n] Título · página» que abren la evidencia con la frase verificada y devuelven el foco, tarjetas de acción (pendiente, aplicada, denegada, vencida, desactualizada) con Confirmar y Descartar, adjuntos para quien puede cargar, conversación conservada al navegar y al recargar, y preferencia de enfoque automático.

## Límites y pendientes

- La latencia de unos 7 s hasta el primer texto se debe al modelo en CPU. Con GPU, un modelo mayor o una API, el mismo puerto sirve. Comparar costo y calidad con una API queda para cuando haya clave (D5).
- Las abstenciones indebidas (6 de 57) y el error de las preguntas casi respondibles se pueden medir de nuevo con otro modelo usando bench.mjs sin tocar el resto.
- El reconocimiento de acciones es por patrones en español. Es predecible y seguro frente a inyecciones, pero no entiende frases muy libres. Las llamadas a herramientas del modelo se pueden evaluar cuando se apruebe D4.
- Preguntas compuestas: el modelo de 1.7B a veces responde una sola parte. llama.cpp no da resultados idénticos en CPUs con distintas instrucciones, y en el primer CI la pregunta entre orígenes citó un solo documento aunque la recuperación trajo los dos. La respuesta seguía verificada; solo quedaba incompleta. Por eso la prueba no bloquea esa parte. Un modelo mayor o una API (D5) es la vía para mejorarlo; cambiar el prompt exigiría volver a evaluar en un conjunto nuevo.
- D4 sigue abierta: el catálogo y los modos por defecto son la propuesta del anexo v0.2, configurables por espacio.
- La licencia de Qwen3 (Apache-2.0) no plantea problemas para H5. La de EmbeddingGemma sigue pendiente de revisión (ADR 007).
