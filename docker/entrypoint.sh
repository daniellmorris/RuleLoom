#!/bin/sh
set -eu

mkdir -p /app/.ruleloom
npx --no-install prisma migrate deploy --schema /app/prisma/schema.prisma

exec "$@"
