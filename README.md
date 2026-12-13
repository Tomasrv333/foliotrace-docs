# FolioTrace

Gestor documental con citas verificables. H0 incluye una interfaz en español con búsqueda local sobre ocho registros ficticios, seis rutas y un chat ilustrativo. H0.1 añade un ensayo aislado en el worker: ingiere dos revisiones de un PDF ficticio, indexa sus bloques en pgvector, responde con una cita y la abre en un visor HTML. La interfaz web, la API y la autenticación todavía no usan ese flujo. Usar exclusivamente datos ficticios.

## Arranque local

Requisitos: Docker Compose v2, Node 24 con npm, SDK .NET 10.0.405, Python 3.12 y OpenSSL. Desde la raíz, en Bash, crear la clave local una sola vez y conservarla mientras exista el volumen.

~~~sh
test -f .env || (umask 077; echo POSTGRES_PASSWORD=$(openssl rand -hex 24) > .env)
docker compose up -d --wait --build
for m in infra/0*.sql; do docker compose exec -T db psql -U postgres -d folio -v ON_ERROR_STOP=1 < "$m"; done
dotnet restore apps/api/Host --locked-mode
dotnet build apps/api/Host --no-restore
dotnet run --project apps/api/Host --no-build --urls http://127.0.0.1:5080
~~~

En otra terminal, desde la raíz:

~~~sh
cd apps/web
npm ci
npm run build
npm start -- -H 127.0.0.1
~~~

Abrir http://127.0.0.1:3000. Para desarrollo usar npm run dev -- -H 127.0.0.1 en lugar del arranque de producción. Detener los procesos con Ctrl+C y ejecutar docker compose down para conservar los volúmenes. La base y el worker permanecen dentro de la red de Compose.

## Verificación

Con ambos procesos activos, desde la raíz:

~~~sh
python3 -m venv /tmp/folio-venv
source /tmp/folio-venv/bin/activate
python -m pip install -r evals/requirements.txt
python evals/corpus.py
python infra/verify.py
docker compose ps
cd apps/web
npm audit
npx playwright install chromium
npm test
~~~

Con Chromium instalado se puede omitir la descarga y ejecutar CHROMIUM=/usr/bin/chromium npm test. El flujo de GitHub Actions reproduce las pruebas en un entorno nuevo. El control de secretos es heurístico. Revisar el diff antes de publicar.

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
