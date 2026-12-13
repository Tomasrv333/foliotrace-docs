# ADR 007 · Búsqueda y RAG (H3)

Estado: aceptado · 13 de diciembre de 2026

## Contexto

Hasta H2 la búsqueda usaba vectores léxicos deterministas (folio-lexical-hash-v1), un doble de prueba que no entiende paráfrasis. H3 pide comparar búsqueda léxica, vectorial e híbrida sobre las mismas preguntas, medir Recall@k, precisión de citas, abstención, latencia y costo, fijar los umbrales tras la medición inicial y antes del conjunto reservado, y elegir una opción con sus razones.

En el entorno de desarrollo huggingface.co no es accesible. BGE-M3, el candidato de la especificación, no se pudo descargar. Docker Hub sí publica modelos GGUF como artefactos OCI (espacio `ai/`), y la imagen `docker/model-runner` trae el servidor de llama.cpp para CPU. Con eso se probaron tres modelos multilingües reales sin claves ni servicios externos.

## Corpus y conjuntos

`evals/h3/corpus.py` genera ocho documentos ficticios de una cooperativa (garantía, viajes, teletrabajo, seguridad, mantenimiento, arrendamiento, acta de comité y vacaciones), 18 páginas y 107 fragmentos. Es independiente de la plantilla de H0.1. Hay valores que se repiten entre documentos, una página guardada con `/Rotate 90` (teletrabajo, página 2) y un documento con dos revisiones cuyos valores cambian (viajes v1 y v2).

Cada pregunta etiquetada nombra el párrafo que contiene la evidencia y un fragmento literal de la respuesta. Hay tres tipos: `literal` (usa el vocabulario de la evidencia), `parafrasis` (lo pregunta con otras palabras) y `sin_respuesta` (no hay evidencia; varias son casi respondibles a propósito, como el tope de hotel en viajes internacionales).

- **Ajuste**: 47 preguntas (19 literales, 18 paráfrasis, 10 sin respuesta). Solo se usó para elegir modelo, método y umbrales.
- **Reserva**: 69 preguntas (28, 29 y 12). Cada hecho de los seis documentos compartidos manda su pregunta literal a un conjunto y su paráfrasis al otro. Los documentos de comité y vacaciones solo aparecen en reserva.

Los umbrales se congelaron en `evals/h3/umbrales.json` (commit f3e8a60, publicado antes de ejecutar reserva). El reporte de reserva guarda el hash de ese archivo.

## Métodos

`workers/ingestion/folio/retrieval.py` implementa los tres métodos sobre la versión activa y lista de cada documento de un espacio:

- **Léxica**: PostgreSQL full text, `to_tsvector('spanish', folio_unaccent(body))` en una columna generada con índice GIN (migración 007). La pregunta se convierte en un OR de términos y se ordena por `ts_rank_cd` normalizado.
- **Vectorial**: coseno exacto en pgvector, sin índice.
- **Híbrida**: fusión por ranking recíproco (RRF, k = 60) de las dos anteriores. El peso del ranking vectorial (1, 2, 3 o 5) se eligió en ajuste.

Los tres limitan la evidencia a dos fragmentos por página. La respuesta sigue siendo extractiva: cita el primer fragmento si supera el umbral y, si no, responde que falta evidencia. Para la híbrida la regla de abstención (coseno, término o ambos) también se eligió en ajuste.

`python -m folio.bench` ingiere el corpus en un espacio por modelo, responde las mismas preguntas con los tres métodos y escribe métricas, latencias, tiempos de ingestión y las pruebas de salida. `--tune` solo se admite en ajuste. El objetivo de ajuste es la exactitud: responder con el párrafo etiquetado o abstenerse cuando no hay evidencia. En caso de empate se prefiere mayor precisión de cita y el umbral más estricto, desplazado a la mitad del siguiente valor observado.

## Modelos

| Modelo | Fuente (Docker Hub) | Dim. | RAM del servidor | Licencia |
| --- | --- | --- | --- | --- |
| EmbeddingGemma 300M Q8_0 | ai/embeddinggemma:300M-Q8_0 | 768 | 720 MiB | Gemma Terms of Use |
| Granite Embedding multilingüe 278M F16 | ai/granite-embedding-multilingual:278M-F16 | 768 | 840 MiB | Apache-2.0 |
| Qwen3-Embedding 0.6B F16 | ai/qwen3-embedding:0.6B-F16 | 1024 | 2,4 GiB | Apache-2.0 |
| folio-lexical-hash-v1 (doble de prueba) | — | 256 | — | — |

Los digests están fijados en `infra/embed/models.json` y `infra/embed/pull.py` los verifica al descargar. Cada modelo usa los prompts de consulta y documento con los que se entrenó (`MODELS` en embed.py y `EmbeddingModels` en Core, comprobados por una prueba).

## Resultados en reserva (69 preguntas, umbrales congelados)

La búsqueda léxica no depende del modelo y se muestra una vez.

| Opción | R@1 | R@5 | MRR@10 | R@1 paráfrasis | Exactitud | Precisión de cita | Abstención correcta | Abstenciones indebidas | p50 ms | p95 ms |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Léxica (full text) | 0,53 | 0,58 | 0,55 | 0,07 | 0,54 | 0,96 | 0,92 | 31 de 57 | 1,4 | 1,9 |
| Vectorial · doble léxico | 0,44 | 0,54 | 0,49 | 0,00 | 0,46 | 0,83 | 0,67 | 32 | 1,1 | 1,6 |
| **Vectorial · EmbeddingGemma** | **0,98** | **1,00** | **0,99** | **0,97** | **0,81** | 0,84 | 0,25 | 3 | 22 | 33 |
| Híbrida · EmbeddingGemma | 0,68 | 0,98 | 0,79 | 0,38 | 0,64 | 0,86 | 0,50 | 19 | 24 | 34 |
| Vectorial · Granite | 0,91 | 0,96 | 0,94 | 0,83 | 0,75 | 0,81 | 0,33 | 6 | 33 | 51 |
| Híbrida · Granite | 0,68 | 0,95 | 0,78 | 0,38 | 0,58 | 0,80 | 0,33 | 20 | 35 | 53 |
| Vectorial · Qwen3 0.6B | 0,86 | 0,89 | 0,87 | 0,72 | 0,70 | 0,74 | 0,17 | 5 | 224 | 301 |
| Híbrida · Qwen3 0.6B | 0,70 | 0,89 | 0,78 | 0,41 | 0,62 | 0,76 | 0,33 | 14 | 226 | 303 |

En ajuste el orden fue el mismo (vectorial con EmbeddingGemma: R@1 0,95, exactitud 0,81). Los detalles por pregunta están en `evals/runs/h3-ajuste.json` y `evals/runs/h3-reserva.json`. La latencia incluye el embedding de la pregunta y el SQL, medidos en un contenedor de 4 vCPU.

## Decisión

Se elige **búsqueda vectorial exacta con EmbeddingGemma 300M** y un piso de similitud de 0,5305.

- Es la mejor en ajuste y se confirma en reserva: recupera la evidencia correcta en primer lugar en 56 de 57 preguntas respondibles, 28 de 29 paráfrasis incluidas.
- Es la más barata de las reales: unos 22 ms por pregunta, 21 ms por fragmento al indexar y 720 MiB de RAM.
- La híbrida con RRF empeora con todos los modelos. La léxica pone primero fragmentos que comparten palabras pero no la respuesta, y en paráfrasis no aporta nada. La implementación queda en folio.retrieval para repetir la medición con otros corpus. No se activa.
- Granite (Apache-2.0) es la alternativa si la licencia de Gemma no fuera aceptable para la distribución (H5): R@1 0,91 y exactitud 0,75.
- Qwen3 0.6B es más lento (10 veces) y peor en este corpus.

La API usa el modelo configurado (`Folio__Embedder__Url` y `Folio__Embedder__Model`) y el worker el mismo (`FOLIO_EMBED_URL` y `FOLIO_EMBED_MODEL`). El piso calibrado del modelo pasa a ser el valor por defecto de `retrieval.minSimilarity`, y un espacio puede publicar otro. Sin esas variables sigue el doble léxico (desarrollo sin modelo y las pruebas de H0.1 a H2.3). Cambiar de modelo exige reindexar: los fragmentos guardan el modelo y la búsqueda solo compara los del modelo activo.

## Abstención: hallazgo abierto

Con el piso elegido, en reserva la búsqueda se abstiene correctamente en 3 de las 12 preguntas sin evidencia. Las otras 9 son casi respondibles (viático en el exterior, quién preside el comité) y su coseno (0,55 a 0,66) se solapa con el de las paráfrasis correctas. Los puntos de operación de ajuste (`operating_points` en h3-ajuste.json) muestran el costo de subir el piso: con 0,65 se abstiene en 8 de 10, pero deja sin respuesta 12 de 37 preguntas respondibles.

Se midió un reranker (Qwen3-Reranker 0.6B en llama.cpp) sobre los cinco mejores fragmentos. No separa mejor, porque esas preguntas también reciben puntajes de 0,99 o más, y cuesta unos 4,5 s por pregunta en CPU. No se activa.

La comprobación de que la evidencia responde de verdad la pregunta queda para H4, en el paso de generación. Allí el modelo responde solo con los fragmentos citados y debe poder decir que no están. El umbral de recuperación seguirá filtrando lo que no se parece en nada.

## Pruebas de salida

- **Documento girado**: las preguntas de la página 2 de teletrabajo (guardada con `/Rotate 90`) recuperan el párrafo correcto en primer lugar. Su región, recortada del PDF guardado, contiene la respuesta (bench y `apps/api/e2e/h3.mjs`).
- **Evidencia ausente**: con el piso calibrado la API responde `insufficient: true` y sin resultados ni cita. También responde así a una consulta sin términos útiles (e2e).
- **Citas tras actualizar la versión**: se citan párrafos de viajes v1 y luego se carga v2 como revisión del mismo documento. Las citas anteriores siguen resolviendo a v1 con su texto («siete días»), la misma pregunta cita ahora v2 («diez días») y la búsqueda no devuelve fragmentos de la versión inactiva (bench y e2e).
- **Dataset y reporte**: `evals/h3` y este ADR. CI repite reserva con el modelo elegido y falla si la exactitud, R@1, R@5 o la precisión de cita bajan más de 0,03 respecto del reporte aceptado, o si fallan las pruebas de versión o de rotación.

## Costo del escenario de planificación

Supuestos visibles: 500 PDF de 20 páginas (10 000 páginas), 2 000 consultas al mes, 5,9 fragmentos por página (lo medido en este corpus; documentos reales más densos lo suben), 4 vCPU como el entorno medido y una VM de 4 vCPU y 16 GB a USD 0,17 por hora (supuesto que se reemplaza al elegir hosting). El OCR (20 % de páginas) se midió en H2.2 y no cambia con el modelo.

| Modelo | Embeddings por página | Indexar 10 000 páginas | Por 100 documentos | Por 1 000 preguntas |
| --- | --- | --- | --- | --- |
| EmbeddingGemma | 0,13 s | 21 min (USD 0,06) | 4,3 min (USD 0,012) | 22 s (USD 0,001) |
| Granite | 0,14 s | 24 min (USD 0,07) | 4,7 min (USD 0,013) | 33 s (USD 0,002) |
| Qwen3 0.6B | 1,07 s | 3 h (USD 0,51) | 36 min (USD 0,10) | 3,7 min (USD 0,011) |

Reindexar al cambiar de modelo cuesta lo mismo que la indexación completa. Con un modelo local el costo marginal es casi nulo y domina el costo fijo de la VM encendida (unos USD 124 al mes con ese supuesto). El servidor de embeddings ocupa 720 MiB. La comparación con un proveedor por API no se hizo porque no hay clave; la API usa el mismo puerto HTTP compatible con OpenAI, así que se puede medir con el mismo bench cuando exista una.

## Consecuencias

- Compose añade el servicio `embed` (perfil `embed`): llama.cpp en CPU con el GGUF montado en solo lectura desde `FOLIO_MODELS_DIR`. CI cachea el modelo por digest.
- La migración 007 añade unaccent, la columna `tsv` generada y su índice GIN. Sirven a la búsqueda léxica del benchmark y a una futura búsqueda por términos.
- El modelo se descarga de Docker Hub sin autenticación, con límite de descargas. `pull.py` reintenta si recibe 429.
- La licencia de EmbeddingGemma (Gemma Terms of Use) no es OSI. El modelo no se distribuye con el repositorio y el operador lo descarga. La revisión de licencias de H5 debe confirmarlo o cambiar a Granite.
