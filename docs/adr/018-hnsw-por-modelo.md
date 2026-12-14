# ADR 018 · Índice HNSW por modelo y límites para escaneos largos

Estado: adoptado · 14 de diciembre de 2026. Corrige los cuatro hallazgos del banco de escala (ADR 011) antes de desplegar.

## Contexto

El banco R3 midió que la recuperación del chat tarda 0,7 s con 97 000 fragmentos y 7,7 s con diez veces más, porque compara la pregunta con todos los fragmentos. Un índice HNSW lo baja a milisegundos, pero el banco encontró cuatro obstáculos:

1. Con la consulta del chat y de `/search` el planificador no usa el índice aunque exista.
2. HNSW necesita dimensiones fijas y `fragment.embedding` no las tiene, porque R1 permite cambiar de modelo por espacio.
3. La construcción paralela de pgvector falla en Docker («could not resize shared memory segment») porque `/dev/shm` tiene 64 MB.
4. El parser tenía un tope fijo de 240 s de pared: un escaneo de más de unas 100 páginas se rechazaba como `limits_exceeded`.

## Decisión

### Consulta que el índice puede servir (`apps/api/Core/VectorQuery.cs`)

La consulta del chat (`ChatRunner`) y de la búsqueda (`/spaces/{id}/search` y `/api/v1/search`) se reescribió en dos niveles. La subconsulta interna recorre solo `fragment`:

- ordena por la misma expresión del índice, `embedding::vector(N) <=> pregunta::vector(N)`, sin desempate por `id` (el desempate va en la consulta externa);
- lleva el modelo como literal (`f.model='...'`, validado con `^[A-Za-z0-9._-]{1,120}$`), lo que prueba el predicado del índice parcial;
- comprueba versión activa y lista, papelera (`deleted_at IS NULL`) y origen en una subconsulta escalar. El planificador la deja como filtro del recorrido del índice en vez de convertirla en un join por el que empezar, que era lo que pasaba con la consulta anterior.

Cada búsqueda fija `hnsw.ef_search = 100` y `hnsw.iterative_scan = relaxed_order`, así el índice sigue buscando cuando el filtro descarta candidatos (documentos en la papelera, versiones anteriores, otro origen o espacio). El chat limitado a una lista de documentos usa la distancia exacta: son pocos fragmentos y no necesita índice.

### Un índice parcial por modelo (`infra/018.sql`)

`folio_vector_index(model, dims)` crea `fragment_hnsw_<md5>` con `USING hnsw ((embedding::vector(dims)) vector_cosine_ops) WHERE model = '<model>'` (m 16, ef_construction 64, `maintenance_work_mem` 512 MB) y lo registra en `vector_index`. Es `SECURITY DEFINER` y solo `folio_worker` puede ejecutarla: la API y el worker siguen sin DDL. El worker la llama:

- antes de publicar una versión (una consulta barata si el índice ya existe; si el modelo es nuevo se crea casi vacío);
- justo después de que una reindexación (R1) activa un modelo en un espacio.

La migración crea el índice de cada modelo que ya tiene fragmentos. Los modelos de más de 2 000 dimensiones no admiten HNSW en pgvector y siguen con búsqueda exacta. Mientras un índice no existe la búsqueda funciona igual, solo que más lenta.

La construcción no es concurrente (una función corre en una transacción): bloquea escrituras en `fragment`, no lecturas, mientras dura. Con 117 000 fragmentos fueron 18 s; las importaciones esperan, las búsquedas no.

### Memoria compartida

`compose.yaml` y `deploy/compose.yaml` dan `shm_size: 1gb` al servicio `db`. Reproducido: con 64 MB la construcción paralela falla; con 1 GB, 122 000 fragmentos de 768 dimensiones se indexan en 17 s, frente a 41 s en serie.

### Tope del parser por páginas (`workers/ingestion/folio/jobs.py`)

Antes de parsear, el sandbox cuenta las páginas del PDF o los cuadros de la imagen (`folio.sandbox --pages`, con los límites base). El presupuesto de CPU es `FOLIO_PARSE_SECONDS` (120) más `FOLIO_PARSE_SECONDS_PER_PAGE` (3) por página, y el de pared es el doble. Un escaneo de 300 páginas tiene 1 020 s de CPU. Las páginas por encima de `FOLIO_MAX_PAGES` no suman presupuesto: ese archivo se rechaza con `too_many_pages`.

Un trabajo así dura más que el lease de 300 s, así que el worker renueva el lease cada tercio de su duración mientras parsea y calcula embeddings (`Heartbeat`). Antes otro worker habría tomado el trabajo a mitad de camino.

## Evidencia

`evals/scale/hnsw.py` siembra un espacio sintético (97 500 fragmentos activos de 768 dimensiones más versiones anteriores, 117 000 en total; un 10 % de documentos en la papelera) y compara 200 preguntas como `folio_app` con RLS. Resultado en `evals/runs/scale-hnsw.json`, contenedor de 4 vCPU:

| Consulta | Plan | p50 | p95 |
| --- | --- | --- | --- |
| Anterior, sin índice | recorrido completo | 900 ms | 1 229 ms |
| Anterior, con el índice creado | recorrido completo (no lo usa) | 925 ms | 1 140 ms |
| Nueva | `Index Scan using fragment_hnsw_…` | 19 ms | 40 ms |
| Nueva con distancia exacta | recorrido completo | 878 ms | 1 164 ms |

- La versión exacta de la consulta nueva devuelve lo mismo que la anterior en las 200 preguntas: la reescritura no cambia resultados, solo el plan.
- El índice devuelve el 90 % del top 9 exacto con vectores sintéticos. Con EmbeddingGemma el banco R3 midió 91 % a 93 % del top 10.
- Ningún resultado del índice pertenece a documentos en la papelera o a versiones inactivas.
- Construir el índice tardó 18 s.

Escaneo largo (`evals/runs/scale-escaneo-largo.json`): un PDF ficticio de 150 páginas escaneadas (`evals/scale/corpus.py --pages 150 --scanned 1`). Con el tope fijo anterior se rechaza con `limits_exceeded` a los 240 s. Con el presupuesto nuevo (570 s de CPU, 1 140 s de pared) termina en 276 s con OCR en las 150 páginas y 1 899 bloques.

Pruebas:

- `VectorQueryTests` (API) verifica contra PostgreSQL que el plan de la consulta real usa el índice del modelo, que la variante exacta no lo usa, que ambas coinciden y que no aparecen documentos ocultos. CI la ejecuta con `FOLIO_TEST_DATABASE`.
- `test_reindex` comprueba que los dos modelos de un cambio R1 tienen su índice con la expresión y el predicado correctos, que la función es idempotente, que rechaza nombres peligrosos y que no crea índice para más de 2 000 dimensiones.
- `test_formats` comprueba el presupuesto por páginas y `test_jobs` la renovación del lease.
- CI corre `evals/scale/hnsw.py` en pequeño y falla si el plan deja de usar el índice.

## Consecuencias

- Con el escenario de la spec la recuperación pasa de casi 1 s a unos 20 ms y deja de competir por CPU con la ingesta. Con diez veces el volumen, R3 midió 16 a 20 ms con índice frente a 7,7 s sin él.
- Un índice que ya ningún espacio usa (todos cambiaron de modelo) queda creado y vacío: ocupa poco y se puede borrar a mano.
- El paso léxico de la búsqueda híbrida (solo en evals/h3) sigue sin índice. Si vuelve al producto hay que limitarlo como dice el ADR 011.
- `folio.scale` borra el índice del producto antes de medir su propio `scale_hnsw` y lo reconstruye al terminar, para que los planes que mide no elijan uno u otro al azar.
