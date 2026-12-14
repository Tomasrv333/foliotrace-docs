# Runbook de operación (H5)

Cómo instalar, operar, respaldar y restaurar FolioTrace autoalojado. Todo se ejecuta desde la raíz del repositorio en el servidor, con Docker Engine y Compose v2. El destino de producción (D5) y la licencia (D7) siguen abiertos: este runbook vale para cualquier servidor Linux con Docker.

## 1. Instalación

~~~sh
git clone <repo> foliotrace && cd foliotrace
deploy/install.sh                         # búsqueda léxica y respuestas extractivas, sin modelos
deploy/install.sh --models granite        # + embeddings locales Granite multilingüe (Apache-2.0)
deploy/install.sh --models gemma          # + EmbeddingGemma 300M (términos de Gemma, opcional)
deploy/install.sh --models granite --generator   # + chat generativo local Qwen3 1.7B
~~~

install.sh genera una sola vez deploy/.env (modo 600) con contraseñas aleatorias para postgres, folio_api y folio_worker, la clave que sella las credenciales de las fuentes y el token de métricas. Construye las imágenes, aplica las migraciones y arranca db, worker, api y web. La web queda en http://127.0.0.1:3000.

Observado en el ensayo (4 vCPU, sin modelos y en reposo): unos 170 MB de RAM entre db, worker, api y web; imágenes de 360 MB (api), 400 MB (web) y 970 MB (worker). El OCR y LibreOffice usan más memoria al importar, así que conviene un servidor de 2 vCPU y 4 GB como mínimo. Con Granite y Qwen sumar unos 2,5 GB de RAM y 1,7 GB de disco para var/models (el H3 midió 720 MiB para el modelo de embeddings).

Después de instalar:

1. Crear el cliente OAuth de Google (tipo «Aplicación web») con la URI de redirección `<FOLIO_PUBLIC_ORIGIN>/api/app/auth/callback`. Escribir GOOGLE_CLIENT_ID y GOOGLE_CLIENT_SECRET en deploy/.env y ejecutar `deploy/folio up`.
2. Poner un proxy TLS delante de la web y fijar FOLIO_PUBLIC_ORIGIN con https. Ejemplo con Caddy: `docs.ejemplo.com { reverse_proxy 127.0.0.1:3000 }`. No publicar directamente el puerto 3000.
3. Crear el primer propietario: `deploy/folio invite --space-name "Mi empresa" --email persona@empresa.com --role owner`. La orden imprime el enlace de invitación de un solo uso.
4. Opcional: Google Drive (GOOGLE_DRIVE_*), carpetas locales de solo lectura (FOLIO_LOCAL_FOLDERS con la carpeta del servidor y FOLIO_LOCAL_ROOTS=`compartida=/srv/folders/compartida`), formatos habilitados (FOLIO_FORMATS).

Copiar deploy/.env a un gestor de secretos fuera del servidor. Sin FOLIO_SOURCES_KEY no se pueden leer las credenciales de las fuentes tras una restauración.

## 2. Arquitectura desplegada

| Servicio | Red | Usuario | Notas |
| --- | --- | --- | --- |
| db (PostgreSQL 17 + pgvector) | backend | postgres | Sin puerto publicado. Volumen `data`. |
| migrate | backend | root | Una vez por arranque: migraciones pendientes (infra/migrate.sh) y contraseñas de los roles. |
| worker | backend | 1654 | Rol de base `folio_worker`. Sin salida a Internet: parsers, OCR y LibreOffice aislados. |
| api | backend + edge | app (1654) | Rol de base `folio_api`. Se niega a arrancar como propietario o superusuario. |
| web | edge | node | Único puerto publicado, en loopback. Hace de proxy de /api. |
| embed, llm | backend | 65534 | Perfiles opcionales, modelos de solo lectura. |

La red `backend` es interna: no tiene ruta a Internet. Solo la API sale, hacia Google y un proveedor de modelos si se configura.

### Roles de base de datos (infra/009.sql)

- `folio_api`: lee y escribe filas, no posee tablas, no crea objetos ni roles. Tiene BYPASSRLS para las consultas globales (sesiones, membresías) y baja a `folio_app` con RLS en cada consulta de espacio.
- `folio_worker`: solo trabajos de ingestión, versiones, fragmentos, cargas vencidas, auditoría y lectura de membresías y permisos. No puede leer sesiones, invitaciones, credenciales de fuentes, chats ni integraciones.
- `postgres`: solo migraciones, respaldos y herramientas de operador.

`deploy/folio db-check` muestra con qué rol se conecta la API y qué puede hacer.

## 3. Operación diaria

~~~sh
deploy/folio ps                 # estado y salud
deploy/folio logs api           # últimas 200 líneas (JSON)
deploy/folio up                 # aplicar cambios de deploy/.env o actualizar
deploy/folio retention          # ejecutar ahora la retención y ver qué borró
deploy/folio sources-keys       # credenciales selladas por cada clave de las fuentes
~~~

Actualizar: `git pull && deploy/install.sh` (idempotente: construye, migra y reinicia). Hacer un respaldo antes.

### Integraciones externas (M2M)

Un propietario crea identidades de servicio en Administración > Integraciones, o el operador con `deploy/folio service-client --space <id> --name "Intranet" --scopes documents.read,search.query`. El secreto se muestra una sola vez. Cada identidad pertenece a un espacio y solo tiene permisos de lectura (`documents.read`, `search.query`).

- Tokens: OAuth 2.0 client credentials en `POST /api/v1/oauth/token`, opacos, de 10 minutos (Folio__Api__TokenMinutes).
- Rotación: «Rotar secreto» emite uno nuevo; el anterior sigue válido 24 h (Folio__Api__RotationGraceHours, máximo 7 días) para cambiarlo sin corte.
- Revocación: inmediata, también para los tokens ya emitidos.
- Cuotas: 120 solicitudes por minuto y cliente, 10 tokens por minuto (FOLIO_API_REQUESTS_PER_MINUTE). El contador es por instancia de API.
- Ejemplo de consumidor: examples/consumer/consumer.mjs. Contrato: contracts/openapi.json (rutas /api/v1).

### Telemetría

- Logs: JSON en stdout. No incluyen URLs, consultas, correos, prompts ni texto de documentos. Rotarlos con la configuración de Docker (`log-opts max-size`).
- Métricas: `GET /metrics` en la API con `Authorization: Bearer <FOLIO_METRICS_TOKEN>`, formato Prometheus. Incluye duración de solicitudes por plantilla de ruta, Kestrel, Npgsql, runtime de .NET, tokens y solicitudes de la API externa, respuestas del chat (estado, tiempo hasta el primer texto, tiempo de generación) y borrados de retención. La ruta no se publica a través de la web: el recolector debe estar en la red de Docker o en el servidor.
- Ingestión y búsquedas (O2): `folio_ingestion_jobs{state}` (trabajos por estado, todos los espacios), `folio_ingestion_oldest_pending` (segundos que lleva en cola el más antiguo), `folio_ingestion_ready_p50`/`_p95` (carga a lista, última hora), `folio_search_requests_total{kind,outcome}` y `folio_search_duration` (ms; app y `/api/v1`). Los indicadores de ingestión se recalculan cada 15 s solo si hay `FOLIO_METRICS_TOKEN`.
- Tablero (O2, opcional): `deploy/install.sh --observability` añade el perfil `observability` (Prometheus y Grafana) y genera `FOLIO_GRAFANA_PASSWORD`. Grafana queda en `http://127.0.0.1:3001` (usuario `admin`; `FOLIO_GRAFANA_BIND`/`FOLIO_GRAFANA_PORT` lo cambian) con el tablero «FolioTrace · Operación»: cola, tiempos y errores de ingestión, búsquedas y respuestas por resultado con su latencia, códigos HTTP, rutas más lentas, API externa y conexiones a PostgreSQL. Prometheus raspa `api:8080/metrics` dentro de la red de Docker con el token y guarda 30 días (`FOLIO_PROMETHEUS_RETENTION`). Ninguno publica la API ni `/metrics` hacia fuera. Para exponer Grafana, ponerlo detrás del mismo proxy TLS que la web. Sus volúmenes no van en los respaldos.
- Por espacio: Administración > Operación (propietarios y administradores, permiso `operations.read`) muestra importaciones, búsquedas, respuestas del asistente, latencia p50/p95 y errores de las últimas 24 horas, 7 o 30 días en la zona horaria de quien lo mira. Las búsquedas se suman por hora en `operation_stat` (migración 017) sin el texto consultado y se borran a los 90 días.
- Costo observado: con las métricas y `deploy/folio compose exec db psql -U postgres -d folio -c "SELECT count(*), sum(pages) FROM document_version"` se obtienen las entradas de la fórmula de costo del plan (páginas, consultas, tiempo de inferencia). El precio unitario depende del destino de D5.

### Retención (D6, propuesta configurable)

En Parámetros de cada espacio: `retention.chatDays` (180 días sin actividad; 0 conserva los chats) y `retention.trashDays` (30 días en la papelera antes de purgar el documento con sus versiones, fragmentos, citas y objetos; un cambio se aplica también a lo que ya está en la papelera). Las versiones se conservan mientras exista su documento. La API ejecuta la retención cada hora (FOLIO_RETENTION_INTERVAL_MINUTES, 0 la desactiva) y audita cuántas conversaciones y documentos borró, nunca su contenido.

### Cambio de modelo de embeddings (R1)

Cada espacio responde con su modelo activo. Para pasar de un modelo a otro (por ejemplo de EmbeddingGemma a Granite, o al revés) sin reimportar:

1. Descargar el modelo nuevo: `python3 infra/embed/pull.py --model <nombre> --out <FOLIO_MODELS_DIR>`.
2. En deploy/.env: `FOLIO_EMBED_NEXT_FILE=<archivo .gguf>`, `FOLIO_EMBED_OTHERS=<nombre>=http://embed-next:8080` y añadir `embed-next` a `COMPOSE_PROFILES`. `deploy/folio up`.
3. En Administración > Índice de cada espacio, elegir el modelo y «Preparar índice» (o para todos: `deploy/folio compose exec worker python -m folio.reindex --model <nombre> --all --activate`). El espacio sigue respondiendo con el índice activo; la página muestra el avance. El cambio ocurre en una transacción cuando todos los fragmentos tienen vector nuevo, incluidos los importados durante la preparación.
4. Si algo empeora, «Volver al anterior»: reutiliza los vectores guardados y solo calcula los fragmentos importados después del cambio.
5. Cuando todos los espacios estén en el modelo nuevo, hacerlo el predeterminado (`FOLIO_EMBED_URL`, `FOLIO_EMBED_MODEL`, `FOLIO_EMBED_FILE`) y dejar el anterior en `FOLIO_EMBED_OTHERS` mientras se quiera poder volver atrás.

Si un espacio queda en un modelo que la instancia ya no tiene configurado, su búsqueda responde 503 `index_model_unavailable` y sus importaciones se reintentan con `embedder_missing`: volver a configurarlo o reindexar ese espacio. La similitud mínima sigue al modelo activo mientras el espacio no haya publicado otro valor en Parámetros.

### Rotación de la clave de las fuentes (F3)

FOLIO_SOURCES_KEY sella (AES-256-GCM) los tokens de Google Drive de cada conexión. Cada credencial guarda el identificador de la clave que la selló (los 12 primeros caracteres hexadecimales de su SHA-256), nunca la clave. Rotarla no exige volver a autorizar las fuentes:

1. Hacer un respaldo y copiar deploy/.env al gestor de secretos.
2. `deploy/folio rotate-sources-key`: genera una clave nueva como FOLIO_SOURCES_KEY, mueve la actual a FOLIO_SOURCES_PREVIOUS_KEYS (separadas por comas), reinicia la API, resella en el acto y muestra el estado. Copiar la clave nueva al gestor de secretos.
3. Desde ese momento solo la clave nueva sella; las anteriores solo abren. La API resella en segundo plano lo que quede (cada FOLIO_SOURCES_RESEAL_INTERVAL_MINUTES, 60 por defecto; la primera pasada a los 30 s del arranque) y audita cada conexión como `source.credential_resealed` con los identificadores de origen y destino.
4. `deploy/folio sources-keys` muestra cuántas credenciales sella cada clave. Cuando `previousRemovable` es true, ninguna credencial depende de las anteriores: quitarlas de FOLIO_SOURCES_PREVIOUS_KEYS y `deploy/folio up`.
5. Conservar cada clave retirada en el gestor de secretos mientras existan respaldos anteriores a la rotación: restaurar uno de ellos exige esa clave en FOLIO_SOURCES_PREVIOUS_KEYS (la API resella después con la primaria).

Si `sources-keys` informa `unreadable` mayor que 0, hay credenciales selladas con una clave que la instancia no tiene (rol `missing`). La API no las abre ni las modifica: volver a poner esa clave en FOLIO_SOURCES_PREVIOUS_KEYS las recupera; si se perdió, esas conexiones deben autorizarse de nuevo en Fuentes. `deploy/folio sources-reseal` ejecuta una pasada de resellado a demanda.

## 4. Respaldo

~~~sh
deploy/folio backup                         # backups/<fecha UTC>/
deploy/folio backup /ruta/externa --quiesce # detiene api y worker durante la copia
~~~

Contenido: `db.dump` (pg_dump formato custom), `objects.tar.gz` (archivos privados y vistas), `manifest.json` (conteos por tabla y verificación de cada objeto contra su SHA-256) y `SHA256SUMS`. No incluye deploy/.env ni var/models.

Programarlo con cron (por ejemplo diario a las 02:00) y copiar la carpeta fuera del servidor cifrada en reposo: contiene documentos privados. Conservar al menos 7 diarios y 4 semanales mientras D6 no fije otra cosa. Sin `--quiesce` el respaldo es consistente para la base; un archivo subido durante la copia puede faltar en el tar, lo que la verificación de la restauración detecta.

## 5. Restauración

Solo sobre una instalación vacía (servidor nuevo o después de `deploy/folio down -v`), con el deploy/.env original o al menos su FOLIO_SOURCES_KEY (si el respaldo es anterior a una rotación, la clave de entonces va en FOLIO_SOURCES_PREVIOUS_KEYS):

~~~sh
deploy/folio restore backups/20261213T200000Z
~~~

El script comprueba SHA256SUMS, crea los roles del clúster (infra/roles.sql), ejecuta pg_restore, desempaqueta los objetos, arranca todo (las migraciones nuevas se aplican solas) y verifica que cada objeto exista con su SHA-256 y que los conteos coincidan con el manifiesto. Si algo difiere, termina con error.

Ensayo completo y automático: `deploy/rehearse.sh` instala desde cero en un proyecto aparte (puerto 3100), carga el corpus ficticio, consulta con el consumidor externo, respalda, destruye los volúmenes, restaura y compara las respuestas. CI lo ejecuta en cada cambio (job `selfhost`).

Objetivos medidos en el ensayo con el corpus de ejemplo: instalación y restauración de unos 20 s cada una sin contar la construcción de imágenes. El RPO es la frecuencia del respaldo (24 h con cron diario). Medir de nuevo con el volumen real cuando D6 lo defina.

## 6. Incidentes

| Síntoma | Qué revisar |
| --- | --- |
| La API no arranca: «must not connect as an owner or superuser» | Folio__DbUser debe ser folio_api. Ejecutar `deploy/folio migrate` para fijar su contraseña. |
| Importaciones en error `InsufficientPrivilege` | El worker usa folio_worker; aplicar migraciones pendientes. |
| Nadie puede entrar | GOOGLE_CLIENT_ID y la URI de redirección exacta; FOLIO_PUBLIC_ORIGIN con https detrás del proxy. |
| Búsqueda responde `embedder_unavailable` | `deploy/folio logs embed`; el modelo debe estar en FOLIO_MODELS_DIR. |
| Un secreto de integración se filtró | Revocar la integración en Administración (efecto inmediato) y crear otra. |
| Se filtró deploy/.env | Rotar contraseñas (editar deploy/.env y `deploy/folio up`: migrate fija las de los roles; la de postgres con `ALTER ROLE postgres PASSWORD`), revocar integraciones y regenerar el cliente de Google. Rotar FOLIO_SOURCES_KEY con `deploy/folio rotate-sources-key`, esperar `previousRemovable` en `deploy/folio sources-keys` y retirar la clave filtrada; como la base también pudo filtrarse, revocar y reautorizar las conexiones de Drive. |
| `sources-keys` informa credenciales `unreadable` | Falta en FOLIO_SOURCES_PREVIOUS_KEYS la clave que las selló (ver Rotación de la clave de las fuentes). |
| Disco lleno | Respaldos antiguos en backups/, imágenes viejas (`docker image prune`), logs de Docker. |

## 7. Pendiente de decisiones

- D5: destino, presupuesto y límites. Este runbook no despliega en ningún proveedor de pago.
- D6: retención definitiva, volumen esperado y contratos de los dos consumidores.
- D7: licencia, nombre y dirección visual. No hay archivo LICENSE hasta que se elija.
