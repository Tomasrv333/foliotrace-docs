# ADR 009 · Integraciones, despliegue y preparación de la publicación (H5)

Estado: aceptado en lo técnico · 13 de diciembre de 2026. Quedan abiertas las decisiones D5 (destino y presupuesto), D6 (retención definitiva, volumen y consumidores) y D7 (licencia, nombre y dirección visual), que no bloquean lo aquí descrito.

## Contexto

H5 pide un consumidor externo de ejemplo, M2M cuando aplique, telemetría, restauración, runbook, distribución autoalojable y preparación de la publicación open source. Criterios de salida: identidades de servicio aisladas, recuperación ensayada, instalación desde cero, licencia elegida y costo observado. Desde H1 y H2.1 quedaba pendiente que la API y el worker dejaran de conectarse como propietarios de la base, y desde H2.2 aislar LibreOffice de la red. H4 dejó una prueba web intermitente (hoja de cálculo).

## Decisiones

### Roles de base de datos de mínimo privilegio

Migración 009: `folio_api` y `folio_worker` son logins sin propiedad, sin superusuario y sin CREATE en el esquema. La API conserva BYPASSRLS para lo global (sesiones, membresías, cola de tokens) y sigue bajando a `folio_app` con RLS en cada consulta de espacio. El worker solo recibe la ruta de ingestión; para el `FOR SHARE` sobre la membresía PostgreSQL exige UPDATE, que se concede solo en `membership.created_at`. Fuera de Development la API se niega a arrancar como propietaria o superusuario. infra/migrate.sh aplica migraciones pendientes (tabla `schema_migration`) y fija las contraseñas.

Consecuencia comprobada: el e2e de H2.1 falló con `InsufficientPrivilege` hasta conceder ese UPDATE, es decir, la prueba detecta privilegios de más y de menos. H1, H2.1, H2.2, H2.3 y H5 pasan con la API como `folio_api` y el worker como `folio_worker`.

### Identidades de servicio y API externa v1

- Un cliente de servicio pertenece a un espacio, tiene scopes (`documents.read`, `search.query`) y nunca un rol. Solo propietarios lo gestionan (`integrations.manage`).
- OAuth 2.0 client credentials (RFC 6749 §4.4) con Basic o campos de formulario; audiencia `foliotrace-api-v1`; tokens opacos de 10 minutos guardados con hash, revocables al instante. Se eligió token opaco frente a JWT porque la revocación inmediata pesa más que evitar una consulta por solicitud, y no hay otro emisor que validar.
- Secretos con prefijo `fts_` y hash SHA-256 (son aleatorios de 256 bits, no contraseñas). La rotación conserva el secreto anterior durante un periodo de gracia configurable (24 h por defecto, máximo 7 días).
- `/api/v1/documents` (cursor opaco), `/api/v1/documents/{id}` y `/api/v1/search`, que reutiliza la búsqueda de la web en el espacio del cliente por RLS. Errores con códigos estables, cuota por cliente y minuto (429 con Retry-After). No acepta cookies. No hay escrituras en v1, por eso no hay claves de idempotencia todavía.
- Los dos consumidores de la propuesta de D6 están cubiertos: intranet o ERP (`documents.read`) y bot de preguntas (`search.query`). examples/consumer es el ejemplo ejecutable y lo usan el e2e y el ensayo de restauración.

### Telemetría sin dependencias nuevas

MeterListener sobre los medidores de ASP.NET Core, Kestrel, Npgsql, runtime de .NET y los propios (`folio.api.v1.*`, `folio.chat.*`, `folio.retention.*`), servidos en `/metrics` en formato Prometheus solo con token. Las etiquetas son plantillas de ruta, métodos, estados y resultados. Los logs pasan a JSON fuera de Development y se elimina el log de solicitudes de ASP.NET, que escribía la URL completa con la pregunta de búsqueda. OpenTelemetry con exportador OTLP queda como opción cuando D5 elija dónde recolectar: los nombres de los medidores ya son compatibles.

### Distribución autoalojada

deploy/compose.yaml construye API (imagen aspnet, usuario no root), web (Next standalone, usuario node) y worker, con migrate como paso único. La red `backend` es interna, así que el worker (parsers, OCR y LibreOffice) no tiene salida a Internet; esto cierra el aislamiento pendiente de H2.2. deploy/install.sh genera los secretos y es idempotente para actualizar. deploy/folio agrupa las órdenes de operador.

El modelo de embeddings es seleccionable: la distribución usa Granite multilingüe (Apache-2.0) por defecto con `--models granite` y EmbeddingGemma solo como opción explícita (`--models gemma`) mientras se revisa su licencia en D7. Sin modelos funciona con búsqueda léxica y respuestas extractivas. El CI de H3 y H4 sigue midiendo EmbeddingGemma, que es el modelo de los umbrales congelados.

### Respaldo y restauración

pg_dump en formato custom, tar de los objetos y un manifiesto con conteos y verificación SHA-256 de cada objeto. La restauración solo se permite sobre una instalación vacía, crea los roles del clúster (infra/roles.sql), restaura y verifica contra el manifiesto. deploy/rehearse.sh ensaya instalación limpia, carga, consumo externo, respaldo, destrucción, restauración y comparación de respuestas; CI lo ejecuta en el job `selfhost`.

### Retención configurable

Parámetros `retention.chatDays` (180, 0 conserva) y `retention.trashDays` (30, para la futura papelera). La API borra conversaciones inactivas cada hora y audita solo el conteo. Las versiones se conservan mientras exista el documento. Son los valores propuestos para D6, no definitivos.

### Prueba web intermitente

La búsqueda de la web leía la pregunta del estado de React y aceptaba cualquier respuesta. Ahora lee el campo y solo muestra la respuesta de la última solicitud, y la prueba espera los resultados de su propia pregunta (`data-query`) antes de buscar el rango, con un mensaje que muestra lo encontrado si falta. El fallo de CI (el botón de `Costos!B5:D5` no apareció en 30 s) no se reprodujo en las ejecuciones locales.

## Revisión para la publicación

- Secretos: detect-secrets sobre el árbol y búsqueda de patrones de claves de Google, GitHub, OpenAI y claves privadas en toda la historia (11 commits). Solo aparecen credenciales del simulador (`folio-dev-*`) y hashes del corpus. deploy/.env, .env y backups/ están en .gitignore y .dockerignore.
- Datos de ejemplo: el corpus es ficticio y generado (ReportLab, python-docx, openpyxl, Pillow) con autor «anonymous» y fechas neutras; los correos usan dominios `.example`. Sin EXIF de cámara.
- La historia de Git contiene un correo personal de autor en commits antiguos. Antes de publicar, decidir si se conserva o se reescribe la historia (D7).
- Dependencias: npm MIT, Apache-2.0, ISC, BSD, 0BSD, CC-BY-4.0 (caniuse-lite) y LGPL-3.0 (binarios de libvips de sharp, enlazado dinámico); NuGet MIT y PostgreSQL (Npgsql); Python MIT, BSD, Apache y LGPL-3.0 (psycopg); imágenes con Tesseract (Apache-2.0), LibreOffice (MPL-2.0), PostgreSQL y pgvector (PostgreSQL). Fuente Geist (OFL, apps/web/public/OFL.txt) y skill frontend-design (Apache-2.0, con su licencia). Todas compatibles con Apache-2.0 o MIT para el código propio.
- Modelos: no se distribuyen en el repositorio; se descargan con digest fijado. Granite y Qwen3 son Apache-2.0; EmbeddingGemma usa los términos de Gemma (no OSI).

## Abierto

- Licencia (D7): no se añade LICENSE ni se publica el repositorio hasta la elección. Recomendación del plan: Apache-2.0.
- Costo observado (D5): las métricas y el manifiesto dan páginas, consultas, tiempo de inferencia y tamaño de respaldo; falta el precio unitario del destino.
- Rotación de la clave de sellado de fuentes, adaptadores de objetos en R2 o Azure y antivirus siguen pendientes y dependen del destino.
