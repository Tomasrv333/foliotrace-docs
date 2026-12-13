#!/bin/sh
# Applies the numbered migrations of infra/ that are not applied yet, in order, and sets the
# passwords of the login roles of infra/009.sql. Idempotent: run it on every install or upgrade.
#
#   Inside Compose (deploy/compose.yaml runs it as the `migrate` service):
#     PGHOST=db PGPASSWORD=... FOLIO_API_DB_PASSWORD=... FOLIO_WORKER_DB_PASSWORD=... infra/migrate.sh
#   Development (from the repository root, database of compose.yaml):
#     docker compose exec -T -e FOLIO_API_DB_PASSWORD -e FOLIO_WORKER_DB_PASSWORD db sh < infra/migrate.sh
#     (with MIGRATIONS piped: see README)
#
# Migrations already applied before this script existed are recorded on the first run; every
# migration is written to be re-runnable (IF NOT EXISTS, guarded DO blocks).
set -eu
DIR=${MIGRATIONS:-$(dirname "$0")}
PSQL="psql -X -q -v ON_ERROR_STOP=1 -U ${PGUSER:-postgres} -d ${PGDATABASE:-folio}"
$PSQL -c "CREATE TABLE IF NOT EXISTS schema_migration(version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())"
for file in "$DIR"/0*.sql; do
  version=$(basename "$file" .sql)
  applied=$($PSQL -At -c "SELECT 1 FROM schema_migration WHERE version='$version'")
  if [ "$applied" != "1" ]; then
    echo "migrate: $version"
    $PSQL -f "$file"
    $PSQL -c "INSERT INTO schema_migration(version) VALUES ('$version')"
  fi
done
# Login roles: a role without a password cannot log in, so an empty variable leaves it closed.
for pair in "folio_api:${FOLIO_API_DB_PASSWORD:-}" "folio_worker:${FOLIO_WORKER_DB_PASSWORD:-}"; do
  role=${pair%%:*}
  password=${pair#*:}
  if [ -n "$password" ]; then
    printf '%s\n' "ALTER ROLE $role PASSWORD :'password';" | $PSQL -v password="$password"
  fi
done
$PSQL -At -c "SELECT 'migrate: at ' || max(version) FROM schema_migration"
