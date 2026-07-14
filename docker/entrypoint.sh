#!/bin/sh
set -eu

mkdir -p "${RULE_LOOM_STORAGE_DIR:-/app/workspace}"

if [ "${RULE_LOOM_STORAGE_DRIVER:-file}" = "prisma" ]; then
  npx --no-install prisma migrate deploy --schema /app/prisma/schema.prisma
fi

exec "$@"
