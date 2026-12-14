# FolioTrace

Gestor documental con citas verificables. H0 preparó la interfaz, la API y el corpus. H0.1 añadió un ensayo aislado en el worker: ingiere dos revisiones de un PDF ficticio, indexa sus bloques en pgvector y responde con una cita. H1 protege el flujo: inicio de sesión con Google, espacios privados por invitación, roles, Administración (Miembros, Catálogos, Parámetros y Auditoría) y una biblioteca que busca, cita y sirve archivos solo dentro del espacio autorizado. H2.1 añade la carga de PDF a la biblioteca propia: cuarentena privada, versiones, importación idempotente, trabajos con reintentos y revocación si se retira el permiso durante la importación. H2.2 añade formatos: OCR para PDF escaneados e imágenes (PNG, JPEG, TIFF), DOCX con una vista fija renderizada y versionada, y XLSX con hojas, tablas, rangos y fórmulas. H2.3 añade fuentes externas: Google Drive con Picker (simulado en desarrollo) y carpetas locales de solo lectura, cada una como conexión administrable del espacio, con importación idempotente, reimportación por versión y procedencia verificable. H3 mide la búsqueda: compara búsqueda léxica, vectorial e híbrida con modelos de embeddings reales sobre un corpus etiquetado. Con lo medido elige la búsqueda vectorial con EmbeddingGemma 300M, servida localmente con llama.cpp. H4 integra el chat: responde en streaming (SSE) dentro de un alcance visible, cita la versión, la página y la región de su evidencia, se abstiene cuando la evidencia no responde la pregunta, recibe adjuntos y propone o ejecuta acciones según la política del espacio y el rol. H5 prepara la operación: distribución autoalojada con Docker Compose, roles de base de datos de mínimo privilegio, una API externa para identidades de servicio con un consumidor de ejemplo, métricas, retención configurable y respaldo con restauración ensayada. Usar exclusivamente datos ficticios.

Para instalar FolioTrace en un servidor propio usar `deploy/install.sh` y el [runbook](docs/runbook.md). Lo que sigue describe el entorno de desarrollo.

## Arranque local

Requisitos: Docker Compose v2, Node 24 con npm, SDK .NET 10.0.405, Python 3.12 y OpenSSL. Desde la raíz, en Bash, crear la clave local una sola vez y conservarla mientras exista el volumen.

~~~sh
test -f .env || (umask 077; echo POSTGRES_PASSWORD=$(openssl rand -hex 24) > .env)
set -a; . ./.env; set +a
export FOLIO_OBJECTS_DIR=$PWD/var/objects Folio__Objects=$PWD/var/objects ASPNETCORE_ENVIRONMENT=Development
export FOLIO_WORKER_USER=$(id -u):$(id -g)
export Folio__Oidc__Authority=http://127.0.0.1:5090 Folio__Oidc__ClientId=folio-dev Folio__Oidc__ClientSecret=folio-dev-secret
# H2.3: Google Drive simulado, clave que sella las credenciales de las fuentes y carpetas autorizadas.
D=http://127.0.0.1:5091
export Folio__Drive__ClientId=folio-drive-dev Folio__Drive__ClientSecret=folio-drive-dev-secret Folio__Drive__ApiKey=folio-drive-dev-key Folio__Drive__AppId=000000000000
export Folio__Drive__AuthUrl=$D/o/oauth2/v2/auth Folio__Drive__TokenUrl=$D/token Folio__Drive__RevokeUrl=$D/revoke Folio__Drive__UserInfoUrl=$D/v1/userinfo Folio__Drive__ApiBase=$D/ Folio__Drive__PickerUrl=$D/picker
test -f var/sources.key || (umask 077; mkdir -p var; openssl rand -base64 32 > var/sources.key)
export Folio__Sources__Key=$(cat var/sources.key)
export Folio__Sources__LocalRoots="compartida=$PWD/var/carpeta;archivo=$PWD/var/archivo"
mkdir -p var/objects var/carpeta var/archivo
node infra/oidc-dev.mjs &
node infra/drive-dev.mjs &
docker compose up -d --wait --build
# H5: migraciones pendientes y contraseñas de los roles de mínimo privilegio (infra/009.sql).
test -f var/db-roles.env || (umask 077; printf 'FOLIO_API_DB_PASSWORD=%s\nFOLIO_WORKER_DB_PASSWORD=%s\n' $(openssl rand -hex 16) $(openssl rand -hex 16) > var/db-roles.env)
set -a; . var/db-roles.env; set +a
docker compose exec -T -e FOLIO_API_DB_PASSWORD -e FOLIO_WORKER_DB_PASSWORD db /infra/migrate.sh
export Folio__DbUser=folio_api Folio__DbPassword=$FOLIO_API_DB_PASSWORD Folio__Telemetry__MetricsToken=metrics-dev-token
dotnet restore apps/api/Host --locked-mode
dotnet build apps/api/Host --no-restore
dotnet run --project apps/api/Host --no-build --urls http://127.0.0.1:5080
~~~

infra/oidc-dev.mjs es un emisor OIDC simulado para desarrollo y CI: pide un correo y lo devuelve verificado. Para Google real, registrar un cliente web con la redirect URI exacta `<origen web>/api/app/auth/callback` y exportar `Folio__Oidc__ClientId`, `Folio__Oidc__ClientSecret` y `Folio__PublicOrigin` sin `Folio__Oidc__Authority`. Fuera de Development la cookie de sesión exige HTTPS. La base se publica solo en 127.0.0.1 para la API del host.

El acceso es solo por invitación, también para el primer propietario. Con la API compilada, crear un espacio y su invitación:

~~~sh
dotnet run --project apps/api/Host --no-build -- invite --space-name "Estudio Norte" --email ana@norte.example --role owner
~~~

La orden imprime el enlace /invitacion#token, de un solo uso. Abrirlo, entrar con ese correo y aceptar. Desde Miembros se invita al resto.

En otra terminal, desde la raíz:

~~~sh
cd apps/web
npm ci
npm run build
npm start -- -H 127.0.0.1
~~~

Abrir http://127.0.0.1:3000. Next.js reenvía /api a la API (FOLIO_API, por defecto http://127.0.0.1:5080) para que el navegador use un solo origen. Para desarrollo usar npm run dev -- -H 127.0.0.1 en lugar del arranque de producción. Detener los procesos con Ctrl+C y ejecutar docker compose down para conservar los volúmenes. La base y el worker permanecen dentro de la red de Compose.

## Verificación

Con ambos procesos activos, desde la raíz:

~~~sh
python3 -m venv /tmp/folio-venv
source /tmp/folio-venv/bin/activate
python -m pip install -r evals/requirements.txt
python evals/corpus.py
python evals/formatos.py
python infra/verify.py
docker compose ps
dotnet run --project apps/api/Tests
node apps/api/e2e/h1.mjs
node apps/api/e2e/h2.mjs
node apps/api/e2e/h22.mjs
node apps/api/e2e/h23.mjs
cd apps/web
npm audit
npx playwright install chromium
npm test
~~~

apps/api/e2e/h1.mjs es la validación de salida de H1. Crea dos empresas con el operador, siembra los mismos PDF con los mismos identificadores en ambas (python -m folio.seed en el worker) y comprueba inicio de sesión con PKCE, invitaciones de un solo uso, la matriz RBAC de 42 rutas por cinco perfiles contra el contrato, que búsqueda, citas y archivos no crucen espacios, RLS, parámetros, auditoría, revocación y verificación de origen. Escribe out/h1.json y out/h1-fixture.json, que usa npm test para recorrer la interfaz con un propietario, un lector y una cuenta sin invitación. Ver docs/adr/003-identidad-rbac-h1.md.

Con Chromium instalado se puede omitir la descarga y ejecutar CHROMIUM=/usr/bin/chromium npm test. El flujo de GitHub Actions reproduce las pruebas en un entorno nuevo. El control de secretos es heurístico. Revisar el diff antes de publicar.

## Biblioteca propia (H2.1)

Un editor o propietario usa Subir archivo en la Biblioteca, o el icono de cada fila para añadir una revisión. La API guarda los bytes en `<FOLIO_OBJECTS_DIR>/.incoming`, comprueba tamaño y firma, y al completar registra la versión pendiente y su trabajo. El worker de Compose (`python server.py`) ejecuta los trabajos: analiza el PDF en un proceso con límites, publica los fragmentos y activa la versión. Para procesar la cola una vez sin el servicio: `docker compose run --rm worker python -m folio.jobs --once`. Subir los mismos bytes al mismo documento no crea otra versión. Un error queda visible en la fila y se puede reintentar.

apps/api/e2e/h2.mjs es la validación de salida de H2.1: carga y publicación, la misma solicitud repetida y concurrente, bytes repetidos, validación de formato, tamaño y sesión, reintentos, revocación por baja y por cambio de rol con la importación pendiente (detiene y arranca el worker) y aislamiento por API y RLS. Escribe out/h2.json. Las pruebas del worker incluyen los casos con base de datos (revocación mientras se analiza, lease vencido, reintentos y barrido de cargas). Ver docs/adr/004-biblioteca-propia-h2.1.md.

## Formatos (H2.2)

La biblioteca acepta `.pdf`, `.docx`, `.xlsx`, `.png`, `.jpg`, `.jpeg`, `.tif` y `.tiff`. Para habilitar menos, exportar `Folio__Formats=pdf,docx` en la API y `FOLIO_FORMATS` con la misma lista en el worker. La API comprueba la firma de los bytes según la extensión; el worker comprueba el paquete, rechaza macros y aplica límites. El worker de Compose incluye Tesseract 5.3 y LibreOffice 24.2: las páginas PDF sin texto y las imágenes pasan por OCR, y cada DOCX se renderiza una vez a una vista fija que se guarda con la versión. Las citas llevan página y región en la unidad del formato (puntos, píxeles o celdas), el bloque de origen del DOCX o la hoja y el rango del XLSX. `GET .../versions/{version}/view` abre la vista que corresponde a la cita.

Con la base migrada y el worker reconstruido (`docker compose up -d --build`), desde la raíz:

~~~sh
docker compose run --rm -v ./evals:/evals:ro -v ./out:/out worker python -m folio.matrix --evals /evals --out /out
docker compose run --rm -v ./evals:/evals:ro -v ./out:/out worker python -m folio.diagrams --evals /evals --out /out
node apps/api/e2e/h22.mjs
~~~

folio.matrix aplica la matriz v0.2 a los archivos ficticios de evals/h2.2 (generados con `python evals/formatos.py --generate`) y escribe out/h2.2.json y una imagen anotada por caso en out/h2.2/; debe terminar con passed true. folio.diagrams evalúa aparte la interpretación de diagramas y escribe out/h2.2-diagramas.json. apps/api/e2e/h22.mjs repite el flujo por la API y escribe out/h22.json. Ver docs/adr/005-formatos-h2.2.md.

## Fuentes (H2.3)

En Administración › Fuentes, un propietario o administrador crea conexiones: Google Drive (se autoriza aparte del inicio de sesión) o una carpeta local elegida entre las que autoriza el operador. Un editor usa Importar en la Biblioteca: en Drive elige archivos con Picker y en la carpeta navega y marca archivos; antes de confirmar ve el destino y que se crea una copia. Los Google Docs se exportan a DOCX y las Hojas a XLSX; el resto se descarga si su formato está habilitado. Volver a importar un archivo (icono de cada fila) crea una revisión solo si sus bytes cambiaron. La biblioteca muestra el origen de cada documento, filtra por fuente y la cita enlaza al original. Deshabilitar o desconectar una fuente, o que deje de responder, impide importar desde ella pero no afecta a las copias ni a las demás fuentes. Ver docs/adr/006-fuentes-h2.3.md.

Configuración de la API:

- `Folio__Sources__Key`: 32 bytes en base64 que sellan (AES-GCM) los tokens de las conexiones. Guardarla fuera del repositorio y de la base; sin ella no se puede autorizar Drive.
- `Folio__Sources__PreviousKeys` (F3): claves anteriores separadas por comas, que solo abren credenciales hasta que la API las resella con la primaria (cada `Folio__Sources__ResealIntervalMinutes`, 60 por defecto; 0 lo desactiva). `dotnet run --project apps/api/Host -- sources-keys` cuenta las credenciales por clave y `sources-reseal` resella a demanda. Prueba: `node apps/api/e2e/f3.mjs` con los servicios de h23.mjs.
- `Folio__Sources__LocalRoots`: carpetas autorizadas, `nombre=/ruta;otro=/ruta`. Montarlas en modo lectura para el proceso de la API. Las conexiones guardan solo el nombre; no se siguen enlaces ni se sale de la raíz.
- `Folio__Drive__ClientId`, `Folio__Drive__ClientSecret`, `Folio__Drive__ApiKey` y `Folio__Drive__AppId` habilitan Drive. Las URL (`AuthUrl`, `TokenUrl`, `RevokeUrl`, `UserInfoUrl`, `ApiBase`, `PickerUrl`) solo se definen para el simulador.

infra/drive-dev.mjs es un Google Drive simulado para desarrollo y CI (puerto 5091): OAuth con PKCE y renovación, revocación, `files.get`, descarga, exportación y la semántica de `drive.file`, más una página que responde como Picker. Cada cuenta empieza con archivos ficticios de evals/. Nunca usarlo en producción.

### Registrar Google Drive real

1. En Google Cloud Console, en el mismo proyecto del inicio de sesión o en otro, habilitar **Google Drive API** y **Google Picker API**.
2. En la pantalla de consentimiento OAuth, añadir el alcance `https://www.googleapis.com/auth/drive.file` (no requiere verificación restringida) además de `openid` y `email`.
3. Crear o reutilizar un cliente OAuth de tipo aplicación web y añadir la redirect URI exacta `<origen web>/api/app/sources/drive/callback`. Añadir el origen web como origen de JavaScript autorizado (Picker se abre en el navegador).
4. Crear una clave de API restringida a Google Picker API y a ese origen web.
5. Exportar en la API `Folio__Drive__ClientId`, `Folio__Drive__ClientSecret`, `Folio__Drive__ApiKey`, `Folio__Drive__AppId` (número del proyecto) y `Folio__Sources__Key`, sin las variables de URL del simulador. Reiniciar la API.
6. En Fuentes, crear una conexión de Google Drive y pulsar Autorizar. La web cargará Google Picker real desde `apis.google.com`.

apps/api/e2e/h23.mjs es la validación de salida de H2.3 y de H2: tres orígenes en una biblioteca, administración por rol, consentimiento separado, `drive.file`, idempotencia, reimportación por versión, seguridad de la carpeta, fallo, revocación y desconexión de una fuente sin afectar a las demás, revocación durante la importación y aislamiento entre empresas. Necesita el simulador, las dos carpetas (`FOLIO_LOCAL_ROOT`, por defecto var/carpeta, y `FOLIO_ARCHIVE_ROOT`, var/archivo) y el worker de Compose. Escribe out/h23.json.

## Búsqueda y RAG (H3)

La búsqueda de la biblioteca usa un modelo de embeddings real cuando se configura. Sin configurarlo sigue el doble léxico determinista, que usan el desarrollo sin modelo y las pruebas de H0.1 a H2.3. El modelo elegido es EmbeddingGemma 300M (GGUF de Docker Hub, digest fijado en infra/embed/models.json). Corre en el servicio `embed` de Compose (llama.cpp en CPU, perfil `embed`).

~~~sh
python3 infra/embed/pull.py                         # descarga y verifica el GGUF en var/models
export FOLIO_EMBED_URL=http://embed:8080 FOLIO_EMBED_MODEL=embeddinggemma-300m-q8_0           # worker
export Folio__Embedder__Url=http://127.0.0.1:8090 Folio__Embedder__Model=embeddinggemma-300m-q8_0  # API
docker compose --profile embed up -d --wait --build
for m in infra/0*.sql; do docker compose exec -T db psql -U postgres -d folio -v ON_ERROR_STOP=1 < "$m"; done
dotnet run --project apps/api/Host --no-build --urls http://127.0.0.1:5080
~~~

El worker y la API deben usar el mismo modelo. Cada fragmento guarda el modelo con el que se indexó y la búsqueda solo compara fragmentos de ese modelo, así que cambiar de modelo exige volver a importar. El piso de similitud calibrado del modelo (0,5305) es el valor por defecto de `retrieval.minSimilarity`.

Evaluación (corpus en evals/h3, generado con `python evals/h3/corpus.py --generate` y verificado sin argumentos):

~~~sh
docker compose run --rm -v ./evals:/evals:ro -v ./out:/out worker python -m folio.bench --evals /evals --out /out \
  --split reserva --thresholds /evals/h3/umbrales.json --lexical-double \
  --embedder embeddinggemma-300m-q8_0=http://embed:8080 --expect /evals/runs/h3-reserva.json
node apps/api/e2e/h3.mjs
~~~

`--split ajuste --tune` recalcula los umbrales (out/h3-umbrales.json). Solo se usa en ajuste: los umbrales se congelan en evals/h3/umbrales.json antes de evaluar reserva. Para comparar otros modelos, descargarlos con `pull.py --model <nombre>`, levantar un servidor por modelo con la imagen de infra/embed y pasar un `--embedder nombre=url` por cada uno. apps/api/e2e/h3.mjs valida por la API la paráfrasis con el piso calibrado, la cita de la página girada, la evidencia ausente, las citas tras una nueva revisión y el máximo de dos fragmentos por página. Escribe out/h3-e2e.json. Ver docs/adr/007-busqueda-rag-h3.md con la comparación, la decisión y el costo.

## Chat integrado (H4)

El panel Asistente pregunta a los documentos del espacio activo, a los de una fuente o a un documento elegido; el alcance se muestra junto a cada respuesta. La respuesta llega por SSE (`message.started`, `message.delta`, `citation.added`, `navigation.suggested`, `action.proposed`, `action.executed`, `action.denied`, `message.completed`, `message.failed`), cada evento con su id, y el navegador se reconecta con `Last-Event-ID`. La conversación queda guardada y es privada de quien la inició. Antes de mostrar texto, el modelo copia la frase que responde y la API comprueba que está en el fragmento citado; sin una cita verificada, el chat responde que no encuentra evidencia suficiente. Cada cita abre la versión, la página y la región por su identificador (`GET .../chat/citations/{id}`).

La generación usa Qwen3 1.7B (Apache-2.0, GGUF de Docker Hub, digest en infra/embed/models.json) servido por llama.cpp en CPU, en el servicio `llm` de Compose. Sin modelo configurado, o con el parámetro `agent.answerMode` en `extractive`, el chat responde con los fragmentos recuperados.

~~~sh
python3 infra/embed/pull.py --generator              # descarga y verifica el GGUF (1,1 GB)
export Folio__Generator__Url=http://127.0.0.1:8091 Folio__Generator__Model=qwen3-1.7b-q4_k_m   # API
docker compose --profile embed --profile llm up -d --wait --build
~~~

`Folio__Generator__ApiKey` permite usar un endpoint compatible con OpenAI en lugar del local, con el mismo puerto.

Acciones del agente: el catálogo está en `apps/api/Core/Agent.cs` y cada espacio elige el modo en Parámetros (deshabilitada, sugerir, confirmar o ejecutar dentro de lo admitido). Por defecto: cargar un archivo adjunto se ejecuta; etiquetar, renombrar y mover piden confirmación; sugerir etiquetas o carpeta solo propone. Eliminar, cambiar accesos, exportar o cambiar la configuración del agente nunca se hacen desde el chat. Las acciones salen solo del mensaje que escribe la persona (por ejemplo «Etiqueta este documento como Contratos» o «Mueve «Acta» a la carpeta Legal»), nunca del texto de un documento. Las etiquetas y carpetas se validan contra los catálogos `tags` y `folders`. Confirmar (`POST .../actions/{id}/confirm`) vuelve a comprobar vigencia, revisión de parámetros, versión del documento y permisos; una propuesta ya ejecutada devuelve el mismo resultado. Todo queda en Auditoría con la revisión de política usada.

Si se retira el acceso de una persona mientras recibe una respuesta, el stream se corta antes del siguiente evento, la respuesta queda revocada sin texto y se auditan `chat.stream_revoked` y `chat.answer_revoked`.

Validación, con los servicios de H3, el perfil `llm`, el simulador de Drive y la carpeta local:

~~~sh
node apps/api/e2e/h4.mjs
node evals/h4/bench.mjs --split reserva --expect evals/runs/h4-reserva.json
~~~

apps/api/e2e/h4.mjs recorre el chat por la API: SSE con citas verificadas y reconexión, abstención, alcance, privacidad y aislamiento, una acción permitida (adjunto), una con confirmación y revalidación, acciones denegadas por política, RBAC y riesgo, revocación durante una respuesta y la validación integrada del anexo v0.4 con tres orígenes. Escribe out/h4-e2e.json. evals/h4/bench.mjs compara la respuesta generada con la extractiva sobre las preguntas de H3 y escribe out/h4-<split>.json. Ver docs/adr/008-chat-h4.md.

## Integraciones, despliegue y operación (H5)

La API se conecta como `folio_api` y, si se exporta `FOLIO_WORKER_DATABASE_URL=postgresql://folio_worker:$FOLIO_WORKER_DB_PASSWORD@db/folio` antes de `docker compose up`, el worker como `folio_worker` (los dos sin propiedad ni DDL; ver infra/009.sql). Las herramientas de desarrollo que recrean datos (folio.demo, folio.seed, folio.bench) necesitan el propietario: pasarles `-e DATABASE_URL=postgresql://postgres:$POSTGRES_PASSWORD@db/folio`.

API externa para sistemas de terceros (`/api/v1`, contrato en contracts/openapi.json): un propietario crea una identidad de servicio en Administración > Integraciones, o el operador con `dotnet run --project apps/api/Host --no-build -- service-client --space <id> --name Intranet --scopes documents.read,search.query`. El sistema externo obtiene un token de 10 minutos con client credentials y lista documentos o busca con citas:

~~~sh
export FOLIO_URL=http://127.0.0.1:3000 FOLIO_CLIENT_ID=... FOLIO_CLIENT_SECRET=fts_...
node examples/consumer/consumer.mjs documents
node examples/consumer/consumer.mjs search "¿Qué plazo tengo para registrar gastos?"
~~~

Métricas Prometheus en `GET /metrics` de la API con `Authorization: Bearer $Folio__Telemetry__MetricsToken`. Retención de chats en Parámetros (`retention.chatDays`); `dotnet run ... -- retention` la ejecuta en el momento.

Validación:

~~~sh
FOLIO_METRICS_TOKEN=metrics-dev-token node apps/api/e2e/h5.mjs   # roles, M2M, consumidor, rotación, cuota, métricas, retención
deploy/rehearse.sh                                               # instalación limpia, respaldo, restauración y comparación
~~~

apps/api/e2e/h5.mjs escribe out/h5.json y deploy/rehearse.sh out/rehearsal/. Ver docs/adr/009-despliegue-h5.md y docs/runbook.md.

## Operación (O2)

Administración > Operación muestra a propietarios y administradores las métricas de su espacio: importaciones listas y fallidas (con el documento que falló), la cola actual, búsquedas por resultado, respuestas del asistente, latencia p50/p95 y errores, por hora (24 h) o por día (7 y 30 días). `GET /api/app/spaces/{space}/operations?days=1|7|30&tz=<IANA>` (permiso `operations.read`). Solo cifras agregadas: las búsquedas se suman por hora en `operation_stat` (migración 017) sin el texto consultado. Para toda la instancia, `/metrics` añade la cola de ingestión y las búsquedas, y `deploy/install.sh --observability` levanta Prometheus y Grafana con el tablero de deploy/observability (ver docs/runbook.md).

~~~sh
FOLIO_METRICS_TOKEN=metrics-dev-token node apps/api/e2e/o2.mjs   # permisos, ventanas, ingesta, búsquedas, chat, /metrics
~~~

## Reindexar sin volver a importar (R1)

Cada espacio tiene su modelo de embeddings activo (`index_state`). Cambiarlo no exige los originales: el worker calcula vectores del modelo nuevo desde el texto guardado de cada fragmento, en segundo plano, mientras el espacio sigue respondiendo con el índice activo, y el cambio se hace en una transacción por espacio. El índice anterior se conserva para volver atrás. Se opera en Administración > Índice (permiso `index.manage`, propietarios y administradores) o con `python -m folio.reindex --model M --space S|--all [--activate]` en el worker.

Los modelos disponibles son el configurado (`FOLIO_EMBED_*` / `Folio__Embedder__*`), los de `FOLIO_EMBED_MODELS` (worker) y `Folio__Embedder__Others` (API), ambos `modelo=url;...`, y los dos dobles léxicos (`folio-lexical-hash-v1` de 256 dimensiones y `folio-lexical-hash-v1-512`), que permiten probar el cambio sin descargar modelos:

~~~sh
docker compose run --rm -e DATABASE_URL=$ADMIN_DSN -e FOLIO_EVALS=/evals -v ./evals:/evals:ro worker python -m unittest discover -s tests -p "test_reindex.py"
node apps/api/e2e/r1.mjs   # preparar, activar, importar con el modelo nuevo, volver atrás y cancelar
~~~

Ver docs/adr/012-reindexacion-r1.md y la sección de cambio de modelo de docs/runbook.md.

## Trazas y retroalimentación del chat (R2)

Debajo de cada respuesta del asistente, quien preguntó puede abrir **Recuperación**: los fragmentos que miró la búsqueda en orden, con su similitud frente al piso, cuáles recibió el modelo (con su número de evidencia), cuáles quedaron fuera y por qué (bajo el piso, límite de dos por página o fuera del top K) y cuáles se citaron. También puede marcar la respuesta como **correcta** o **incorrecta**, con lo que debía responder y una nota. Una respuesta marcada es un caso de evaluación: quien preguntó lo descarga como JSON, y propietarios y administradores (`evals.read`) ven todos los casos del espacio en Administración > Evaluación y los descargan como JSON Lines. Las conversaciones siguen siendo privadas: nadie más lee la traza, y solo se comparte lo que la persona marca. Los fragmentos de documentos en la papelera no aparecen en trazas ni casos. Migración infra/013.sql.

~~~sh
node apps/api/e2e/r2.mjs   # traza, privacidad, valoración, exportación, repetición de casos y papelera
node evals/r2/replay.mjs --cases casos.jsonl --space <id> --email <miembro> [--strict]   # repetir casos tras un cambio
~~~

Ver docs/adr/013-trazas-retroalimentacion-r2.md.

## Carpetas y actividad (U1)

Carpetas muestra el árbol del espacio con el número de documentos de cada carpeta y sus subcarpetas, «Sin carpeta» y «Todos los documentos». Propietarios y editores (`documents.move`) seleccionan documentos y los mueven a otra carpeta activa o fuera de toda carpeta; propietarios y administradores (`catalogs.write`) crean carpetas y subcarpetas allí mismo, hasta 6 niveles, o en Catálogos eligiendo la carpeta superior. Mover no cambia versiones ni citas y queda en Auditoría. Actividad lista las importaciones del espacio (cargas y fuentes) con su estado, intentos, el error legible y, para quien puede subir, el botón de reintento. API: `GET /folders`, `POST /documents/move`, `GET /jobs` y `GET /documents?folder=<clave>&deep=true` o `folder=_none`.

Validación, con los mismos servicios que H2.1: `node apps/api/e2e/u1.mjs` (escribe out/u1.json). Ver docs/adr/010-carpetas-actividad-u1.md.

## Papelera

Retirar un documento desde la biblioteca (editor o propietario, permiso `documents.delete`) lo mueve a la papelera: deja de aparecer en la biblioteca, la búsqueda, el chat, las citas, los archivos y `/api/v1`, pero no se borra nada y la biblioteca ofrece deshacer. En la papelera (`trash.read`: propietario, administración y edición) se ve quién lo retiró y cuántos días le quedan; quien puede retirar lo restaura con sus revisiones, etiquetas y carpeta. Mientras está en la papelera no admite revisiones, reintentos ni reimportaciones (`document_in_trash`). El propietario puede eliminarlo antes de tiempo (`trash.purge`, con confirmación). La retención horaria purga lo que lleva más de `retention.trashDays` (30 por defecto, configurable en Parámetros) con sus versiones, fragmentos, citas de chats y objetos. Cada paso queda en la auditoría (`document.trashed`, `document.restored`, `document.purged`, `retention.documents_purged`). Migración infra/011.sql.

~~~sh
node apps/api/e2e/trash.mjs   # permisos, ocultación, restauración, purga manual y por retención, aislamiento entre espacios
~~~

## Escala y costo (R3)

Banco con el escenario de la spec: 500 PDF ficticios de 20 páginas (20 % escaneados, con OCR), 2 000 preguntas, HNSW frente a búsqueda exacta, 10 veces el corpus y generación local. Con Compose levantado con `--profile embed`, migraciones aplicadas y los modelos descargados (`python infra/embed/pull.py` y `--generator`):

~~~sh
export POSTGRES_PASSWORD=... FOLIO_OBJECTS_DIR=$PWD/var/objects
evals/scale/run.sh                                         # corrida completa: unas 4 a 5 horas en 4 vCPU
DOCS=6 PAGES=3 QUERIES=40 GENERATE=2 OUT=out/scale-ci evals/scale/run.sh   # versión corta de CI
~~~

Escribe out/scale/scale.json, scale-ingest.jsonl, stats.jsonl (`docker stats`) y cost.md con la proyección por opción de D5. Los precios viven en evals/scale/precios.json con fecha y fuente; al cambiarlos basta `python evals/scale/cost.py --report out/scale/scale.json --prices evals/scale/precios.json --out out/scale`. Resultados de la corrida de referencia en evals/runs/scale-500.json y decisión en docs/adr/011-escala-costo-r3.md.

La búsqueda del chat y de la biblioteca usa un índice HNSW por modelo de embeddings (infra/018.sql, docs/adr/018-hnsw-por-modelo.md). El worker lo crea con `folio_vector_index` al publicar el primer documento de un modelo y al activar una reindexación; el servicio `db` necesita `shm_size` para construirlo en paralelo. El parser da a cada archivo `FOLIO_PARSE_SECONDS` (120) más `FOLIO_PARSE_SECONDS_PER_PAGE` (3) segundos de CPU por página, así que un escaneo de 300 páginas ya no se rechaza. Para comprobar que el plan usa el índice y medir la diferencia:

~~~sh
docker compose run --rm -e DATABASE_URL=postgresql://postgres:$POSTGRES_PASSWORD@db/folio -v ./evals:/evals worker \
  python /evals/scale/hnsw.py --fragments 97500 --out /evals/runs/scale-hnsw.json
FOLIO_TEST_DATABASE="Host=127.0.0.1;Username=postgres;Password=$POSTGRES_PASSWORD;Database=folio" dotnet run --project apps/api/Tests
~~~

## Ensayo H0.1

Con la base migrada, desde la raíz:

~~~sh
mkdir -p out
docker compose run --rm -e FOLIO_EVALS=/evals -v ./evals:/evals:ro worker python -m unittest discover -s tests
docker compose run --rm -v ./evals:/evals:ro -v ./out:/out worker python -m folio.demo --evals /evals --out /out
(cd apps/web && npm ci) && node evals/viewer.mjs out
~~~

El ensayo vacía las tablas de la base local antes de empezar. Importa v1, responde las preguntas de evals/ajuste.json, reimporta los mismos bytes para comprobar que no se duplica la versión, importa v2 y responde evals/reserva.json. Después abre las citas emitidas sobre v1 con v2 activa. out/run.json registra extracción, modelo de embeddings, búsqueda, versiones de paquetes y el resultado de cada caso; evals/runs/h0.1.json conserva la ejecución aceptada. Abrir out/index.html para usar el visor. viewer.mjs comprueba en Chromium 48 combinaciones de cita, zoom y giro, y guarda capturas en out/shots.

Los embeddings son vectores léxicos deterministas (folio-lexical-hash-v1, 256 dimensiones) y la respuesta es el bloque citado. Sirven para validar procedencia, versiones y visor sin descargar modelos. La evaluación semántica con un modelo real y la generación quedan para H3 y H4. Ver docs/adr/002-ensayo-h0.1.md.

## Evidencia

evals/corpus.py --generate regenera los PDF y etiquetas. La revisión 1 fija diez días y la 2 quince. La página 2 tiene rotación de 90 grados. Las coordenadas se expresan en puntos visuales tras la rotación, origen superior izquierdo, páginas desde 1. Reservar reserva.json para regresión. Estos ejemplos comparten plantilla y preguntas, por lo que se necesita un conjunto independiente antes de medir generalización en H3.

## Dependencias

Next y React se fijan en package-lock.json. Revisar npm audit al actualizar. La API usa el framework compartido. El worker fija sus paquetes con hashes en workers/ingestion/requirements.txt (uv pip compile workers/ingestion/requirements.in --generate-hashes --python-version 3.12 -o workers/ingestion/requirements.txt). Las imágenes se fijan por digest en compose.yaml. Revisar parches y avisos del SDK, Python, PostgreSQL y pgvector al renovar versiones. Las dependencias de evaluación se fijan con uv pip compile evals/requirements.in -o evals/requirements.txt y no se distribuyen con el worker.
