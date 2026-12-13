#!/bin/sh
# Clean install and restore rehearsal (H5 exit criteria), on a separate Compose project so it
# never touches a running installation:
#   1. install from scratch with new secrets (deploy/.env.rehearsal), web on port 3100
#   2. create a space with the operator command and load the fictitious corpus (evals/)
#   3. create a service identity and query the external API through the web origin with the
#      example consumer (examples/consumer)
#   4. back up, destroy every volume, restore into the empty installation and verify objects
#      and counts against the backup manifest
#   5. query again with the same credentials and compare with step 3
#
#   deploy/rehearse.sh [--keep]     # --keep leaves the rehearsal running
# Requirements: those of deploy/install.sh plus Node 20+. Writes out/rehearsal/.
set -eu
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(dirname "$HERE")
export FOLIO_ENV_FILE=$HERE/.env.rehearsal COMPOSE_PROJECT_NAME=foliotrace-rehearsal FOLIO_HTTP_PORT=${FOLIO_HTTP_PORT:-3100}
OUT=$ROOT/out/rehearsal
rm -rf "$OUT" "$FOLIO_ENV_FILE"
mkdir -p "$OUT"
folio() { "$HERE/folio" "$@"; }
step() { echo; echo "== $*"; }
last_json() { tail -n 1; }
URL=http://127.0.0.1:$FOLIO_HTTP_PORT
start=$(date +%s)

step "1. instalación limpia"
"$HERE/install.sh"
install_seconds=$(( $(date +%s) - start ))
curl -fsS -o /dev/null -w "web /ingresar %{http_code}\n" "$URL/ingresar"
test "$(curl -s -o /dev/null -w '%{http_code}' "$URL/api/app/me")" = 401
folio db-check | last_json > "$OUT/db-check.json"
grep -q '"user":"folio_api"' "$OUT/db-check.json"
grep -q '"superuser":false' "$OUT/db-check.json"
# The worker (parsers, OCR, LibreOffice) has no route to the Internet.
if folio compose exec -T worker python -c "import urllib.request; urllib.request.urlopen('https://pypi.org', timeout=5)" 2>/dev/null; then
  echo "the worker reached the Internet" >&2; exit 1
fi
echo "worker sin salida a Internet: ok"

step "2. espacio y corpus ficticio"
space=$(folio invite --space-name "Ensayo" --email ensayo@example.com --role owner | last_json | sed 's/.*"space":"\([^"]*\)".*/\1/')
password=$(sed -n 's/^POSTGRES_PASSWORD=//p' "$FOLIO_ENV_FILE")
folio compose run --rm --no-deps -T -e DATABASE_URL="postgresql://postgres:$password@db/folio" -v "$ROOT/evals:/evals:ro" \
  worker python -m folio.seed --evals /evals --space "$space" --extra "$space" | last_json > "$OUT/seed.json"

step "3. identidad de servicio y consumidor externo"
client=$(folio service-client --space "$space" --name "Ensayo intranet" --scopes documents.read,search.query | last_json)
FOLIO_URL=$URL
FOLIO_CLIENT_ID=$(echo "$client" | sed 's/.*"clientId":"\([^"]*\)".*/\1/')
FOLIO_CLIENT_SECRET=$(echo "$client" | sed 's/.*"clientSecret":"\([^"]*\)".*/\1/')
export FOLIO_URL FOLIO_CLIENT_ID FOLIO_CLIENT_SECRET
query="¿Qué plazo tengo para registrar gastos?"
node "$ROOT/examples/consumer/consumer.mjs" documents > "$OUT/documents-before.txt"
node "$ROOT/examples/consumer/consumer.mjs" search "$query" > "$OUT/search-before.txt"
cat "$OUT/documents-before.txt"
head -n 2 "$OUT/search-before.txt"
test -s "$OUT/documents-before.txt"
grep -q "15" "$OUT/search-before.txt"

step "4. respaldo, destrucción y restauración"
folio backup "$OUT/backup"
folio down -v
restore_start=$(date +%s)
folio restore "$OUT/backup" > "$OUT/restore.log"
restore_seconds=$(( $(date +%s) - restore_start ))
tail -n 3 "$OUT/restore.log"

step "5. mismas respuestas tras restaurar"
node "$ROOT/examples/consumer/consumer.mjs" documents > "$OUT/documents-after.txt"
node "$ROOT/examples/consumer/consumer.mjs" search "$query" > "$OUT/search-after.txt"
diff "$OUT/documents-before.txt" "$OUT/documents-after.txt"
diff "$OUT/search-before.txt" "$OUT/search-after.txt"
du -sh "$OUT/backup" | cut -f1 > "$OUT/backup-size.txt"
printf '{"passed":true,"installSeconds":%s,"restoreSeconds":%s,"backup":"%s"}\n' \
  "$install_seconds" "$restore_seconds" "$(cat "$OUT/backup-size.txt")" | tee "$OUT/result.json"

if [ "${1:-}" != "--keep" ]; then folio down -v; rm -f "$FOLIO_ENV_FILE"; fi
