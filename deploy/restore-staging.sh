#!/usr/bin/env bash
set -euo pipefail
umask 077

: "${PGDATABASE:?Set standard libpq connection settings for a new restore database}"
: "${TERRAIN_ROOT:?Set a new restore terrain directory}"
if (( $# != 1 )) || [[ ! -d "$1" || -e "$TERRAIN_ROOT" || -L "$TERRAIN_ROOT" ]]; then
  echo "Usage: restore-staging.sh BACKUP_DIRECTORY (TERRAIN_ROOT must be new)" >&2
  exit 2
fi

source_bundle=$(cd -- "$1" && pwd -P)
(
  cd -- "$source_bundle"
  sha256sum database.dump terrain.tar | cmp SHA256SUMS -
)
existing=$(psql -X -At -v ON_ERROR_STOP=1 -c "
  SELECT EXISTS (
    SELECT FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname <> 'information_schema'
      AND left(n.nspname, 3) <> 'pg_'
  )")
if [[ "$existing" != f ]]; then
  echo "Restore requires a fresh database." >&2
  exit 2
fi

tmp_terrain=$(mktemp -d -- "${TERRAIN_ROOT}.XXXXXX")
trap 'rm -rf -- "$tmp_terrain"' EXIT
tar -xf "$source_bundle/terrain.tar" -C "$tmp_terrain" --no-same-owner --no-same-permissions
pg_restore --exit-on-error --single-transaction --no-owner --no-acl --dbname="$PGDATABASE" "$source_bundle/database.dump"
mv -T -n -- "$tmp_terrain" "$TERRAIN_ROOT"
if [[ -d "$tmp_terrain" ]]; then
  echo "Restore target appeared while restoring. Keep the API stopped and use a fresh target." >&2
  exit 1
fi
