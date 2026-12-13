# ADR 010 · Reindexar sin volver a importar (R1)

Estado: aceptado · 13 de diciembre de 2026. Primer ítem del roadmap después del MVP.

## Contexto

Hasta H5 cada fragmento guardaba un solo vector y su modelo, y la búsqueda filtraba por el modelo configurado en la API. Cambiar de modelo (D7 puede preferir Granite sobre EmbeddingGemma, D5 puede traer otro) dejaba un espacio sin resultados hasta reimportar todos sus originales, que además pueden venir de fuentes que ya no están disponibles. La spec pide un índice nuevo preparado aparte y un cambio atómico.

## Decisiones

- **Modelo activo por espacio** (`index_state`, migración 012). La búsqueda, el chat y la API externa embeben la pregunta con el modelo del espacio, no con el de la instancia. La migración asigna a cada espacio con fragmentos el modelo que usa la mayoría de ellos.
- **El índice activo no cambia de sitio.** `fragment.embedding` sigue siendo el índice consultado, así que ninguna consulta de recuperación cambió. Los vectores de otro modelo (el índice en preparación y el anterior, guardado para volver atrás) viven en `fragment_vector`, con clave foránea en cascada al fragmento.
- **Preparación desde el texto guardado.** `fragment.body` es exactamente el texto que se embebió al importar, así que el worker no vuelve a leer originales: por lotes, cuando la cola de importaciones está vacía, embebe los fragmentos que aún no tienen vector del modelo destino. El avance es la proporción de fragmentos cubiertos y se calcula en vivo, por eso incluye lo que se importe durante la preparación.
- **Cambio en una transacción por espacio, hecho por el worker.** Con un bloqueo exclusivo sobre la fila de `index_state`, el worker comprueba que no falte ningún fragmento, guarda los vectores actuales en `fragment_vector`, mueve los nuevos a `fragment`, registra el modelo nuevo y el anterior y audita. Cada publicación de una importación toma esa fila en modo compartido y compara el modelo con el que embebió; si el espacio cambió entretanto, la importación se reintenta (`index_switched`). Así ningún espacio mezcla modelos. La API no recibe permiso de escritura sobre fragmentos: solo encola, pide activar o cancela.
- **Vuelta atrás barata.** Es una ejecución hacia el modelo anterior que se activa sola al completarse. Como sus vectores se guardaron, solo calcula los fragmentos importados después del cambio. Se conserva un único índice anterior; los demás se descartan al activar.
- **Cancelar no borra lo preparado.** El índice activo no se toca y una ejecución posterior hacia el mismo modelo continúa donde quedó.
- **Solo modelos alcanzables.** La API rechaza preparar un modelo con el que no puede embeber preguntas (`model_unavailable`), y el worker marca la ejecución como fallida si no lo tiene (`embedder_missing`). Los modelos extra se configuran con `Folio__Embedder__Others` y `FOLIO_EMBED_MODELS` (`modelo=url;...`); la distribución añade el servicio opcional `embed-next`.
- **Similitud mínima.** Si el espacio no publicó otro valor que la calibración de la instancia, se aplica la del modelo activo (umbrales congelados de H3); un valor publicado por el espacio siempre gana.
- **Permiso nuevo** `index.manage` para propietarios y administradores. Cinco rutas nuevas en contracts/openapi.json; la matriz de H1 pasa a 51 rutas.
- **Doble de prueba.** `folio-lexical-hash-v1-512` es el doble léxico con otra dimensión. Permite probar el cambio de punta a punta sin descargar modelos y está fijado en C# y Python con el mismo vector de referencia.

## Pruebas

- Worker (`tests/test_reindex.py`, PostgreSQL real): preparación sin tocar el índice activo, importación durante la preparación cubierta antes del cambio, cambio con dimensiones 512, índice anterior conservado completo, importaciones posteriores con el modelo nuevo, vuelta atrás que solo calcula lo nuevo, cambio durante una importación (reintento `index_switched`), cancelación y modelo inexistente.
- API (`apps/api/e2e/r1.mjs`, worker de Compose como `folio_worker`): estado y permisos, preparación con búsqueda aún en el modelo viejo, activación con la misma primera evidencia, otro espacio intacto, importación tras el cambio, vuelta atrás, cancelación y auditoría sin texto de documentos.
- Núcleo: vector del doble 512 igual al de Python, configuración de modelos extra, permisos y similitud efectiva.
- Regresión: H1, H2.1, H2.2, H2.3, H5, demo H0.1 y prueba web (con la página Índice a 390, 1024 y 1440 px).

## Límites

- La búsqueda es exacta (sin índice HNSW). Si R3 introduce HNSW, el índice se construye sobre `fragment.embedding` y conviene filtrar por modelo; `fragment_vector` no necesita uno.
- Durante el cambio, las importaciones de ese espacio esperan el bloqueo; en espacios grandes la transacción mueve todos sus vectores. Para el volumen de la spec (unos 10 000 fragmentos) es del orden de segundos.
- El CI ejercita el cambio con los dobles léxicos. El paso real EmbeddingGemma ↔ Granite queda para cuando D7 elija modelo (mismo camino, otro `embed-next`).
