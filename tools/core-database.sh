#!/usr/bin/env bash
# Throwaway PostgreSQL cluster for a local Core API session or HTTP integration tests.
set -euo pipefail
cd "$(dirname "$0")/.."
mode=${1:-}
case "$mode" in test|worker-test|serve) ;; *) echo "Usage: $0 test|worker-test|serve" >&2; exit 2 ;; esac

docker build -q -t fsm-blueprint-pg:16 infra/postgres >/dev/null
umask 077
admin_password=$(openssl rand -hex 24)
app_password=$(openssl rand -hex 24)
identity_password=$(openssl rand -hex 24)
container=$(docker run -d --rm -p 127.0.0.1::5432 --tmpfs /var/lib/postgresql/data:rw \
    -e POSTGRES_PASSWORD="$admin_password" fsm-blueprint-pg:16)
redis_container=''
worker_pid=''
cleanup() {
  if [[ -n "$worker_pid" ]]; then kill "$worker_pid" 2>/dev/null || true; wait "$worker_pid" 2>/dev/null || true; fi
  if [[ -n "$redis_container" ]]; then docker rm -f "$redis_container" >/dev/null 2>&1 || true; fi
  docker rm -f "$container" >/dev/null 2>&1 || true
}
trap cleanup EXIT
for _ in {1..120}; do
  if docker exec "$container" pg_isready -h 127.0.0.1 -U postgres >/dev/null; then break; fi
  sleep 1
done
port=$(docker port "$container" 5432/tcp | sed -n 's/^127\.0\.0\.1://p')
test -n "$port"
admin_url="postgresql://postgres:$admin_password@127.0.0.1:$port/postgres"
FSM_MIGRATION_DATABASE_URL="$admin_url" node tools/migrate.ts
sql=(docker exec -i "$container" psql -X -q -U postgres -v ON_ERROR_STOP=1)
"${sql[@]}" -v app_pwd="$app_password" -v identity_pwd="$identity_password" <<'SQL'
CREATE ROLE fsm_core_api LOGIN PASSWORD :'app_pwd' IN ROLE fsm_app_runtime;
CREATE ROLE fsm_core_identity LOGIN PASSWORD :'identity_pwd' IN ROLE fsm_identity_runtime;
SQL
export FSM_DATABASE_URL="postgresql://fsm_core_api:$app_password@127.0.0.1:$port/postgres"
export FSM_IDENTITY_DATABASE_URL="postgresql://fsm_core_identity:$identity_password@127.0.0.1:$port/postgres"

if [[ "$mode" != "test" ]]; then
  worker_password=$(openssl rand -hex 24)
  "${sql[@]}" -v worker_pwd="$worker_password" <<'SQL'
CREATE ROLE fsm_core_worker LOGIN PASSWORD :'worker_pwd' IN ROLE fsm_worker_runtime;
SQL
  export FSM_WORKER_DATABASE_URL="postgresql://fsm_core_worker:$worker_password@127.0.0.1:$port/postgres"
  redis_password=$(openssl rand -hex 24)
  redis_container=$(docker run -d --rm -p 127.0.0.1::6379 redis:7.4-alpine redis-server \
      --requirepass "$redis_password" --maxmemory-policy noeviction --save "" --appendonly no)
  redis_port=$(docker port "$redis_container" 6379/tcp | sed -n 's/^127\.0\.0\.1://p')
  export FSM_REDIS_URL="redis://:$redis_password@127.0.0.1:$redis_port"
fi
if [[ "$mode" == "worker-test" ]]; then
  FSM_TEST_DATABASE_URL="$admin_url" node --test tests/worker/*.test.ts
elif [[ "$mode" == "test" ]]; then
  FSM_TEST_DATABASE_URL="$admin_url" node --test tests/runtime/*.test.ts
else
  FSM_BOOTSTRAP_DATABASE_URL="$admin_url" node tools/local-owner.ts
  FSM_WORKER_TENANTS=$("${sql[@]}" -Atc "SELECT id FROM tenants ORDER BY id")
  export FSM_WORKER_TENANTS
  node services/worker/src/main.ts &
  worker_pid=$!
  node services/api/src/main.ts
fi
