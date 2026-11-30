#!/usr/bin/env bash
# Verify against a clean, private PostgreSQL cluster. Existing databases are never touched.
set -euo pipefail
cd "$(dirname "$0")/../.."
docker build -q -t fsm-blueprint-pg:16 infra/postgres >/dev/null
container=$(docker run -d --rm --network none --tmpfs /var/lib/postgresql/data:rw \
  -e POSTGRES_HOST_AUTH_METHOD=trust fsm-blueprint-pg:16)
trap 'docker rm -f "$container" >/dev/null 2>&1 || true' EXIT
for _ in {1..120}; do
  if docker exec "$container" pg_isready -h 127.0.0.1 -U postgres >/dev/null; then break; fi
  sleep 1
done
sql=(docker exec -i "$container" psql -X -q -v ON_ERROR_STOP=1 -U postgres)
mapfile -t migrations < <(printf '%s\n' db/*.sql | LC_ALL=C sort -t/ -k2,2n -k2,2)
{ echo 'BEGIN;'; for file in "${migrations[@]}"; do
    echo "\\echo Loading $file"
    cat "$file"; echo
  done; echo 'COMMIT;'; } | "${sql[@]}"
for test in tests/blueprint/sql/*.sql; do
  echo "Checking $test"
  "${sql[@]}" < "$test"
done
echo "Checking isolated simulator database"
"${sql[@]}" -c 'CREATE DATABASE fsm_simulator TEMPLATE template0'
"${sql[@]}" -d fsm_simulator --single-transaction < infra/simulator/schema.sql
for _ in 1 2; do "${sql[@]}" -d fsm_simulator < infra/simulator/seed.sql; done
"${sql[@]}" -d fsm_simulator < infra/simulator/test.sql
if [[ "${1:-}" == "--write-erd" ]]; then
  "${sql[@]}" -At < tools/catalog-erd.sql > architecture/relations.mmd
else
  "${sql[@]}" -At < tools/catalog-erd.sql | diff -u architecture/relations.mmd -
fi
"${sql[@]}" -Atc "SELECT 'PostgreSQL ' || current_setting('server_version') || ', PostGIS ' || postgis_lib_version() || ', pgvector ' || extversion FROM pg_extension WHERE extname='vector'"
