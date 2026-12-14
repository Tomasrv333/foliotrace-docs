# ADR 010 · Escala y costo con el escenario de la spec (R3)

Estado: medido · 14 de diciembre de 2026. Alimenta D5 (destino, presupuesto y límites), que sigue abierta.

## Contexto

D5 pedía fijar presupuesto con un costo observado y el roadmap posterior al MVP (R3) pedía decidir HNSW con datos. Hasta ahora las cifras de la página de opciones eran estimaciones. Este banco mide el escenario de la spec en el mismo Compose que se distribuye, en un contenedor con 4 vCPU (los mismos núcleos que un Hetzner CX33) y EmbeddingGemma 300M en CPU.

## Cómo se midió

- Corpus ficticio reproducible (`evals/scale/corpus.py`, semilla 7): 500 PDF de 20 páginas, unas 400 palabras por página; 100 documentos escaneados sin capa de texto (150 dpi, JPEG). 2 000 preguntas: 1 700 construidas desde un párrafo y 300 sobre temas ausentes.
- `folio.scale` ingiere cada PDF con el mismo camino que un trabajo de ingestión: objeto privado, parser en el sandbox con los límites de producción (OCR de Tesseract en páginas sin texto), embeddings por el servicio `embed` y una transacción con los fragmentos. Dos documentos a la vez, que es el límite operativo propuesto para D5.
- Las preguntas se recuperan con la forma de la consulta del chat (`ChatRunner`): embedding de la pregunta y coseno exacto sobre las versiones activas con `LIMIT topK*3`, topK 3. Se mide además el paso léxico que añade la búsqueda híbrida.
- HNSW (pgvector 1.0.0, m 16, ef_construction 64) se construye sobre `embedding::vector(768)` como índice parcial por modelo y se compara con la búsqueda exacta: cuánto del top 10 exacto devuelve.
- Prueba de carga de D6: nueve copias perturbadas de cada fragmento (970 000 en total) en el mismo espacio.
- Recursos con `docker stats` cada 5 s (`evals/scale/sample.py`); costo con `evals/scale/cost.py` y precios fechados en `evals/scale/precios.json`.

Resultados completos en `evals/runs/scale-500.json` y la proyección en `evals/runs/scale-500-costo.md`.

## Resultados

### Ingesta

| Medida | Valor |
| --- | --- |
| Documentos, páginas, páginas con OCR | 500, 10 000, 2 000 · 0 errores |
| Fragmentos | 97 342 (9 por página nativa, 12,7 por página escaneada), 242 caracteres de media |
| Tiempo total con 2 trabajos | 2 h 29 min (67 páginas por minuto) |
| Por documento nativo / escaneado | 20 s / 68 s (mediana); p95 58 s / 106 s |
| Embedding | 92 % del tiempo de un documento nativo: 0,13 s por fragmento y trabajo |
| OCR | 2,2 s por página escaneada; el documento escaneado más lento tardó 51 s en el parser |

El cuello de botella es el embedding en CPU, no el OCR. Un documento nuevo típico queda buscable en menos de un minuto; la carga inicial de 500 documentos es una tarea de una tarde.

Límite que hay que ajustar: el parser tiene un tope de pared de 240 s (`FOLIO_PARSE_SECONDS` 120 × 2). A 2,2 s por página, un escaneo de más de unas 100 páginas se rechazaría como `limits_exceeded` en este hardware, aunque la propuesta de D5 admite 300 páginas. Antes de desplegar conviene que el tope escale con las páginas (por ejemplo 3 s por página escaneada) o subir `FOLIO_PARSE_SECONDS` a 600.

### Almacenamiento

| Medida | Valor |
| --- | --- |
| Base de datos | 0,54 GB (tabla de fragmentos 0,50 GB; vectores de 768 dimensiones y texto) |
| Índice HNSW | 0,33 GB adicionales |
| Objetos | 0,48 GB (los PDF nativos ficticios no incrustan fuentes; documentos reales de oficina pesan de 5 a 20 veces más) |

### Búsqueda

| Consulta (2 000 preguntas) | p50 | p95 |
| --- | --- | --- |
| Embedding de la pregunta | 23 ms | 64 ms |
| Coseno exacto (lo que hace hoy el chat) | 705 ms | 810 ms |
| Paso léxico (búsqueda híbrida) | 325 ms | 690 ms |
| Recuperación del chat completa, 1 persona | 729 ms | 849 ms |
| Recuperación del chat, 4 personas a la vez | 1 830 ms | 2 978 ms |
| Coseno con HNSW, ef_search 40 | 5 ms | 8 ms |
| Coseno con HNSW, ef_search 100 | 5 ms | 7 ms |

HNSW devuelve el 91 % (ef_search 40) al 93 % (ef_search 200) del top 10 exacto. El corpus sintético repite plantillas de frases, así que muchos fragmentos quedan casi a la misma distancia y el orden entre ellos cambia; la cifra es un piso. La construcción tarda 41 s con `maintenance_work_mem` de 1 GB.

### Diez veces el corpus (prueba de carga de D6)

Con 973 420 fragmentos (las copias se cargan en 2,5 min) la base ocupa 5,2 GB más 3,9 GB de índice HNSW.

| Consulta (200 preguntas) | p50 | p95 |
| --- | --- | --- |
| Coseno exacto | 7,7 s | 9,7 s |
| Paso léxico | 3,5 s | 7,5 s |
| Coseno con HNSW, ef_search 40 a 200 | 16 a 20 ms | 22 a 28 ms |

HNSW conserva el 91 % al 93 % del top 10 exacto. Construir el índice tardó 37 min porque el grafo ya no cabe en 1 GB de `maintenance_work_mem` y se construyó en serie: a esa escala hay que crearlo en segundo plano (`CREATE INDEX CONCURRENTLY`), que es justo lo que propone R1. Sin índice, 10 veces el volumen deja el chat inutilizable; con índice sigue por debajo de 30 ms.

Hallazgos que cambian el código:

1. Crear el índice no basta. Con la consulta actual (fragmento unido a documento y versión, filtro por espacio y modelo) el planificador de PostgreSQL sigue eligiendo el recorrido secuencial aun con 97 000 fragmentos; el banco solo usa el índice desactivando el ordenamiento en la sesión. La consulta del chat y de `/api/v1/search` tiene que reescribirse para ordenar primero sobre `fragment` por el índice (subconsulta con `LIMIT` y `hnsw.iterative_scan`) y filtrar versiones activas después, con un test que verifique el plan.
2. HNSW necesita dimensiones fijas, y la columna `embedding` no las tiene porque conviven modelos. El índice debe ser parcial por modelo (`WHERE model = ...`, sobre `embedding::vector(N)`), creado al activar un modelo. Encaja con R1 (reindexar sin reimportar).
3. La construcción paralela de pgvector usa memoria compartida y Docker da 64 MB en `/dev/shm`: falló con «could not resize shared memory segment». En `deploy/compose.yaml` hay que dar `shm_size` al servicio `db` (por ejemplo 1 GB) o construir en serie.

### Generación

Treinta preguntas con su evidencia (topK 3) y el prompt grounding-v1 al servicio `llm` local (Qwen3 1.7B Q4_K_M, contexto 8 192, 4 hilos), con la misma petición que `HttpGenerator` (esquema JSON, sin razonamiento):

| Medida | Valor |
| --- | --- |
| Tiempo por respuesta | 9,3 s mediana, 13,1 s p95 |
| Tokens de entrada / salida | 464 / 67 de media |
| Costo por 1 000 preguntas por API | Gemini 2.5 Flash-Lite USD 0,07; 3.1 Flash-Lite USD 0,22; Gemini 3.8 Flash (tarifa 2027) USD 1,20 |

Con topK 3 la evidencia ronda 230 tokens, no los 3 000 que suponía la página de opciones: la generación por API cuesta unos centavos de dólar al mes en el escenario de la spec.

### Recursos

Picos de memoria por servicio con `docker stats` (la memoria de PostgreSQL incluye su caché activa):

| Fase | db | embed | worker | llm |
| --- | --- | --- | --- | --- |
| Ingesta (2 trabajos con OCR) | 243 MB | 763 MB | 613 MB | — |
| 2 000 preguntas | 716 MB | 762 MB | 244 MB | — |
| Construcción HNSW (1 GB de memoria de mantenimiento) | 960 MB | 762 MB | 119 MB | — |
| 10 veces el corpus | 5,4 GB | 762 MB | 128 MB | — |
| Generación local | — | 762 MB | 40 MB | 4,3 GB |

Durante la ingesta el embedding usa 3,3 de los 4 núcleos: la CPU, no la memoria, es el límite. Sumando API, web y sistema (1,3 GB estimados), el escenario de la spec necesita unos 3,1 GB de RAM con generación por API y 7,3 GB con el generador local. Diez veces el volumen necesita unos 7,4 GB solo para servir: ya no cabe con margen en 8 GB.

## Decisión

- Adoptar HNSW por modelo (ef_search 100 por defecto) con la consulta reescrita y prueba de plan. A la escala de la spec baja la recuperación del chat de 0,7 s a unos 30 ms y deja de competir por CPU con el embedding cuando hay varias personas.
- Mantener dos trabajos de ingestión simultáneos: con 4 vCPU el embedding ya ocupa la CPU; más trabajos no aceleran y empeoran la latencia de las consultas mientras se importa.
- Ajustar el tope del parser para escaneos largos antes de desplegar.
- Para D5: el escenario de la spec cabe en un VPS de 4 vCPU y 8 GB con generación por API (unos USD 10 al mes en Hetzner CX33). El generador local o crecer hacia 10 veces el volumen piden 16 GB (CX43, unos USD 18). El tope de USD 30 propuesto cubre ambos; no cubre DigitalOcean (USD 48 o 96).
- El paso léxico (325 ms con 97 000 fragmentos) también escala mal: si la búsqueda híbrida vuelve a usarse, hay que limitar el `ts_rank_cd` a los candidatos del índice GIN o precalcular pesos.

### Costo mensual proyectado (precios de lista del 13 de diciembre de 2026)

| Opción de D5 | Escenario de la spec, generación por API | Spec, generación local | 10 veces el volumen, API |
| --- | --- | --- | --- |
| Hetzner CX33 (4 vCPU, 8 GB) | USD 9,86 | no cabe | no cabe |
| Hetzner CX43 (8 vCPU, 16 GB) | USD 17,94 | USD 17,79 | USD 20,66 |
| DigitalOcean 8 GB | USD 48,16 | no cabe | no cabe |
| DigitalOcean 16 GB | USD 96,16 | USD 96,01 | USD 98,88 |

Incluye servidor, 14 copias diarias completas en R2 (10,5 GB en la spec, dentro de los 10 GB gratis casi por completo) y Gemini 2.5 Flash-Lite. Azure gestionado (USD 120 a 180) y VPS + Neon (USD 25 a 40) quedan como estimaciones de la página de D5. Todos los planes de Hetzner Cloud aparecían agotados el 13 de diciembre: el costo bajo depende de conseguir stock. Detalle y supuestos en `evals/runs/scale-500-costo.md`.

## Límites de esta medición

- Corpus sintético en español con frases de plantilla: sirve para tiempos, tamaños y comparación de índices, no para medir calidad de respuesta (eso es evals/h3 y evals/h4). La exactitud por página de las preguntas no es significativa porque cada pregunta tiene unos 60 párrafos equivalentes en 20 documentos.
- No se midieron la API ni la web en el banco: su memoria es una estimación (350 MB y 250 MB) en `cost.py`.
- Contenedor de la nube con 4 vCPU; las vCPU compartidas de un VPS barato pueden rendir menos. La primera medición en el destino elegido (O3) debe repetir `evals/scale/run.sh`.
