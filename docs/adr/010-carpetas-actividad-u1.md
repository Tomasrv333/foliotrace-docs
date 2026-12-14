# ADR 010 · Carpetas y actividad de ingestión (U1)

Estado: aceptado · 13 de diciembre de 2026. Primer ítem del roadmap posterior al MVP que no espera decisiones (U1 en la página «Roadmap después del MVP» de Notion).

## Contexto

Desde H0 las entradas Carpetas y Actividad del lateral mostraban un texto de relleno. H4 ya había creado la carpeta como catálogo del espacio (`folders`, migración 008) y la columna `document.folder`, que solo el agente podía cambiar («Mueve «Acta» a la carpeta Legal»). La cola `ingestion_job` (H2.1) guardaba estado, intentos y errores, pero solo se veía el último trabajo de cada documento en la Biblioteca. El roadmap pide: árbol, mover y contar en Carpetas; trabajos, estado, errores y reintento en Actividad.

## Decisiones

1. **La carpeta sigue siendo una entrada del catálogo `folders`.** Migración 010 añade `catalog_entry.parent`, con clave foránea al mismo catálogo y espacio y un CHECK que solo la permite en `folders` y distinta de la propia clave. Así el árbol es dato por espacio, el agente valida contra el mismo catálogo y desactivar una carpeta conserva sus referencias, como cualquier entrada.
2. **Árbol validado en Core.** `Folders.CheckParent` rechaza ciclos (`folder_cycle`), padres de otro catálogo o inexistentes (`unknown_parent`, también si el padre es de otra empresa) y profundidad mayor de 6 contando el subárbol que se mueve (`folder_too_deep`). La API lo comprueba bajo un bloqueo consultivo por espacio, para que dos cambios simultáneos no formen un ciclo. Crear y reordenar carpetas sigue siendo `catalogs.write` (propietario y administrador), en Catálogos o desde Carpetas.
3. **Mover es `documents.move`** (propietario y editor, la misma tabla que H4). `POST /documents/move` recibe de 1 a 100 documentos y una carpeta activa o `null` (sin carpeta). Es todo o nada: si un documento no existe en el espacio (por ejemplo, uno de otra empresa) responde 404 y no mueve ninguno. Repetirlo no cambia nada. Cada cambio queda en Auditoría como `document.moved` con `by: person`; el agente registra `by: agent`.
4. **Conteos y filtros.** `GET /folders` devuelve el árbol con documentos directos y del subárbol, los que no tienen carpeta y el total, con la misma regla de visibilidad que la Biblioteca (documento con alguna versión no rechazada). `GET /documents` acepta `folder=<clave>`, `deep=true` para incluir subcarpetas y `folder=_none` para los que no tienen carpeta; `_none` no es una clave válida del catálogo, así que no puede chocar con una carpeta.
5. **Actividad.** `GET /jobs` lista los trabajos del espacio del más reciente al más antiguo, con documento, versión, archivo, origen, quién lo pidió, intentos, código de error (nunca contenido) y si se puede reintentar; conteos por estado; filtro por estado y paginación por clave (`before` = último trabajo de la página anterior). Basta `documents.read`, como `GET /jobs/{job}`; reintentar sigue siendo `POST /jobs/{job}/retry` con `documents.write`. Índices nuevos: documentos por carpeta y trabajos por espacio y fecha.
6. **Aislamiento.** Las tres rutas declaran permiso con `Require`, figuran en contracts/openapi.json (la matriz de H1 pasa a 49 rutas) y consultan dentro de `Db.Space` (RLS) nombrando otra vez el espacio en el SQL.
7. **Interfaz.** Carpetas: árbol a la izquierda con conteo del subárbol, «Todos los documentos» y «Sin carpeta»; a la derecha los documentos de la selección, con «Incluir subcarpetas», selección múltiple y «Mover a…» si el rol lo permite, y un campo para crear una carpeta (o subcarpeta de la seleccionada) si puede editar catálogos. Una columna por debajo de 1160 px. Actividad: pestañas por estado con su conteo, una fila por trabajo con estado en texto y forma, error legible y botón de reintento; se refresca mientras hay trabajos en cola o en proceso. Catálogos muestra y permite elegir la carpeta superior.

## Pruebas

- `apps/api/e2e/u1.mjs` (6 grupos): importación de dos empresas; árbol con anidación, ciclos, padre inexistente o de otra empresa, `parent` en otro catálogo y profundidad; mover con lector, administrador y no miembro rechazados, deduplicación, todo o nada con un documento de otra empresa, carpeta inexistente o inactiva, límites y auditoría; conteos de carpeta y subárbol y filtros directo, profundo y sin carpeta; dos empresas con la misma clave de carpeta sin cruzar conteos ni movimientos; actividad con conteos, orden, paginación sin solapes, filtro, error legible, reintento por permiso y RLS de `ingestion_job` en la base.
- `apps/api/e2e/h1.mjs`: las tres rutas nuevas en la matriz RBAC × 5 perfiles; el editor gana `documents.move` en la tabla esperada.
- Unitarias (`FolderTests`): ciclos, profundidad contando el subárbol, subárbol completo y que `_none` no sea clave válida.
- `apps/web/smoke.mjs`: la carga aparece lista en Actividad y se filtra por estado; el propietario crea «Viajes», mueve un documento y ve el conteo; el lector ve ambas vistas sin crear, mover ni reintentar. Sin desbordamiento horizontal a 390, 1024 y 1440 px.

## Límites

- Sin arrastrar y soltar ni renombrado en línea; renombrar o desactivar sigue en Catálogos.
- Permisos por carpeta (F5) esperan D2; el modelo no cambia para ello (ADR 003).
- El filtro por carpeta dentro de la búsqueda y el chat es R4.
- Actividad no cancela trabajos en cola; la revocación por permiso sigue siendo la del worker.
