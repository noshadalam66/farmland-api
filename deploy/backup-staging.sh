#!/usr/bin/env bash
set -euo pipefail
umask 077

: "${PGDATABASE:?Set standard libpq connection settings for the offline source}"
: "${TERRAIN_ROOT:?Set the source terrain directory}"
if (( $# != 1 )) || [[ ! -d "$TERRAIN_ROOT" ]]; then
  echo "Usage: backup-staging.sh NEW_BACKUP_DIRECTORY" >&2
  exit 2
fi

terrain=$(cd -- "$TERRAIN_ROOT" && pwd -P)
destination=$(cd -- "$(dirname -- "$1")" && pwd -P)/$(basename -- "$1")
if [[ "$destination/" == "$terrain/"* ]]; then
  echo "Place the backup outside the terrain directory." >&2
  exit 2
fi
mkdir -- "$destination"
trap 'echo "Backup interrupted. Discard the incomplete bundle." >&2' ERR
pg_dump --format=custom --no-owner --no-acl --file="$destination/database.dump"
tar -C "$TERRAIN_ROOT" -cf "$destination/terrain.tar" .
(
  cd -- "$destination"
  sha256sum database.dump terrain.tar > SHA256SUMS
)
