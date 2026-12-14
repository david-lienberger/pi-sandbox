#!/usr/bin/env bash
# db.sh create [NAME] | drop [DBNAME] | prune | psql [args]
# Throwaway databases on the sandbox Postgres sidecar (host $PIS_PG_HOST).
#   eval "$(db.sh create myapp)"   creates DB pis_myapp_<rand> and exports the Spring env vars
#   db.sh drop                     drops the DB created in this container
#   db.sh prune                    drops every pis_* database (leftovers from killed runs)
# Exports: SPRING_DATASOURCE_URL/USERNAME/PASSWORD, plus PG* for psql.
set -euo pipefail
: "${PIS_PG_HOST:?no Postgres sidecar. On the host run: ./setup.sh --postgres, then restart pis}"
export PGHOST="$PIS_PG_HOST" PGPORT="${PIS_PG_PORT:-5432}" PGUSER="$PIS_PG_USER" PGPASSWORD="$PIS_PG_PASSWORD"
STATE=/tmp/pis-db; mkdir -p "$STATE"
case "${1:-}" in
  create)
    base="$(printf '%s' "${2:-app}" | tr -c 'a-zA-Z0-9' '_' | cut -c1-30)"
    db="pis_${base}_$(od -An -N3 -tx1 /dev/urandom | tr -d ' \n')"
    psql -q -d postgres -c "CREATE DATABASE \"$db\"" >&2
    echo "$db" >> "$STATE/created"
    cat <<OUT
export PGHOST=$PGHOST PGPORT=$PGPORT PGUSER=$PGUSER PGPASSWORD=$PGPASSWORD PGDATABASE=$db
export SPRING_DATASOURCE_URL=jdbc:postgresql://$PGHOST:$PGPORT/$db
export SPRING_DATASOURCE_USERNAME=$PGUSER
export SPRING_DATASOURCE_PASSWORD=$PGPASSWORD
export SPRING_FLYWAY_URL=jdbc:postgresql://$PGHOST:$PGPORT/$db
export SPRING_FLYWAY_USER=$PGUSER
export SPRING_FLYWAY_PASSWORD=$PGPASSWORD
OUT
    echo "database $db created" >&2 ;;
  drop)
    dbs="${2:-$(cat "$STATE/created" 2>/dev/null || true)}"
    [ -n "$dbs" ] || { echo "nothing to drop" >&2; exit 0; }
    for db in $dbs; do
      psql -q -d postgres -c "DROP DATABASE IF EXISTS \"$db\" WITH (FORCE)" >&2 && echo "dropped $db" >&2
    done
    rm -f "$STATE/created" ;;
  prune)
    for db in $(psql -At -d postgres -c "select datname from pg_database where datname like 'pis\\_%'"); do
      psql -q -d postgres -c "DROP DATABASE IF EXISTS \"$db\" WITH (FORCE)" >&2 && echo "dropped $db" >&2
    done ;;
  psql) shift; exec psql "$@" ;;
  *) echo "usage: db.sh create [NAME] | drop [DBNAME] | prune | psql [args]" >&2; exit 2 ;;
esac
