#!/bin/sh
# Restore of a FolioTrace backup (H5) into an EMPTY installation: new server or after
# `deploy/folio down -v`. Uses the same deploy/.env (database passwords may differ; the
# sources key must be the one of the backed-up installation).
#
#   deploy/folio restore backups/20261213T200000Z
#
# Steps: check SHA256SUMS, start only the database, create the cluster roles (infra/roles.sql),
# pg_restore, unpack the objects, start everything (migrate applies newer migrations and sets
# the login passwords), then verify objects against the database and the counts against the
# manifest of the backup. Exits non-zero if anything differs.
set -eu
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(dirname "$HERE")
ENV_FILE=${FOLIO_ENV_FILE:-$HERE/.env}
IN=${1:?usage: restore.sh <backup dir>}
IN=$(cd "$IN" && pwd)
compose() { docker compose -f "$HERE/compose.yaml" --env-file "$ENV_FILE" "$@"; }
password=$(sed -n 's/^POSTGRES_PASSWORD=//p' "$ENV_FILE" | tail -1)
(cd "$IN" && sha256sum -c SHA256SUMS)
compose up -d --wait db
# On a fresh volume the image's first start runs initdb with a temporary server that already
# answers pg_isready before it creates the folio database; wait until folio really accepts queries.
for _ in $(seq 60); do
  compose exec -T db psql -U postgres -d folio -Atqc "SELECT 1" >/dev/null 2>&1 && break
  sleep 1
done
tables=$(compose exec -T db psql -U postgres -d folio -At -c "SELECT count(*) FROM pg_tables WHERE schemaname='public'")
if [ "$tables" != "0" ]; then
  echo "restore: the database is not empty ($tables tables). Restore only into a new installation (deploy/folio down -v)." >&2
  exit 1
fi
compose exec -T db psql -U postgres -d folio -v ON_ERROR_STOP=1 -q < "$ROOT/infra/roles.sql"
compose exec -T db pg_restore -U postgres -d folio --exit-on-error < "$IN/db.dump"
compose run --rm --no-deps -T --user 0:0 --entrypoint sh worker -c \
  'tar -xzf - -C /objects && chown -R 1654:1654 /objects && chmod 750 /objects' < "$IN/objects.tar.gz"
"$HERE/folio" up
compose run --rm --no-deps -T --user 0:0 -e DATABASE_URL="postgresql://postgres:$password@db/folio" \
  -v "$ROOT/infra:/infra:ro" -v "$IN:/backup:ro" worker python /infra/verify_objects.py --objects /objects --expect /backup/manifest.json
echo "restore: $IN restored and verified"
