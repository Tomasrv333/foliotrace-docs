#!/bin/sh
# Backup of a self-hosted FolioTrace (H5): database (pg_dump custom format), private objects
# (tar.gz) and a manifest with counts and object checks, plus SHA256SUMS.
#
#   deploy/folio backup [dir]            # default backups/<UTC timestamp>
#   deploy/folio backup [dir] --quiesce  # stop api and worker during the copy (strict consistency)
#
# Not included on purpose: deploy/.env (secrets; keep it in a password manager or secret store)
# and var/models (re-downloadable, pinned by digest). Copy the folder off the server
# (object storage, another disk) and encrypt it at rest: it contains private documents.
set -eu
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(dirname "$HERE")
ENV_FILE=${FOLIO_ENV_FILE:-$HERE/.env}
OUT=""
QUIESCE=no
for arg in "$@"; do
  case "$arg" in
    --quiesce) QUIESCE=yes ;;
    *) OUT=$arg ;;
  esac
done
OUT=${OUT:-$ROOT/backups/$(date -u +%Y%m%dT%H%M%SZ)}
compose() { docker compose -f "$HERE/compose.yaml" --env-file "$ENV_FILE" "$@"; }
password=$(sed -n 's/^POSTGRES_PASSWORD=//p' "$ENV_FILE" | tail -1)
umask 077
mkdir -p "$OUT"
if [ "$QUIESCE" = yes ]; then compose stop api worker; fi
compose exec -T db pg_dump -U postgres -d folio -Fc > "$OUT/db.dump"
compose run --rm --no-deps -T --user 0:0 --entrypoint tar worker -C /objects -czf - . > "$OUT/objects.tar.gz"
compose run --rm --no-deps -T --user 0:0 -e DATABASE_URL="postgresql://postgres:$password@db/folio" \
  -v "$ROOT/infra:/infra:ro" worker python /infra/verify_objects.py --objects /objects > "$OUT/manifest.json"
if [ "$QUIESCE" = yes ]; then compose start worker api; fi
(cd "$OUT" && sha256sum db.dump objects.tar.gz manifest.json > SHA256SUMS)
echo "backup: $OUT"
cat "$OUT/SHA256SUMS"
