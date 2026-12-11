#!/usr/bin/env bash
# Throwaway PostgreSQL cluster for a local Core API session or HTTP integration tests.
set -euo pipefail
cd "$(dirname "$0")/.."
mode=${1:-}
if [[ "$mode" == scenario ]]; then
  scenario_id=${2:-all}
  if [[ "$scenario_id" != all && ! "$scenario_id" =~ ^E2E-(0[1-9]|1[0-2])$ ]]; then
    echo "Choose E2E-01 through E2E-12, or all." >&2
    exit 2
  fi
  mode=test
fi
case "$mode" in test|worker-test|serve|workspace|demo|browser-test|browser-run) ;; *) echo "Usage: $0 test|worker-test|serve|workspace|demo|browser-test" >&2; exit 2 ;; esac

# Independent runtime suites use loopback clients. Give each batch a fresh
# database so logins in unrelated suites do not consume its source allowance.
if [[ "$mode" == test && $# == 1 && -z "${scenario_id:-}" ]]; then
  run_batches() {
    local batch_size=$1 offset
    shift
    local cases=("$@")
    for ((offset=0; offset<${#cases[@]}; offset+=batch_size)); do
      bash tools/core-database.sh test "${cases[@]:offset:batch_size}"
    done
  }
  cases=()
  for path in tests/runtime/*.test.ts packages/domains/test/*.test.ts; do
    [[ "$path" == tests/runtime/e2e-*.test.ts ]] || cases+=("$path")
  done
  run_batches 6 "${cases[@]}"
  run_batches 4 tests/runtime/e2e-*.test.ts
  exit 0
fi

# The showcase verifies bootstrap against a pristine schema before creating its personas.
if [[ "$mode" == test && $# -gt 2 && -z "${scenario_id:-}" ]]; then
  rest=()
  for path in "${@:2}"; do
    if [[ "$path" != tests/runtime/wave2-track4-commercial-precision.test.ts ]]; then rest+=("$path"); fi
  done
  if (( ${#rest[@]} < $# - 1 )); then
    bash tools/core-database.sh test tests/runtime/wave2-track4-commercial-precision.test.ts
    if (( ${#rest[@]} )); then bash tools/core-database.sh test "${rest[@]}"; fi
    exit 0
  fi
fi

# Each set of browser workflows runs against its own fresh account under the normal API limits.
if [[ "$mode" == browser-test ]]; then
  python -c 'import playwright' || { echo "Install tests/browser/requirements.txt first." >&2; exit 1; }
  export NEXT_TELEMETRY_DISABLED=1
  apps=(web sites portal)
  if [[ "${2:-}" != lifecycle ]]; then apps+=(central backoffice); fi
  for app in "${apps[@]}"; do
    npm run build --prefix "apps/$app"
  done
  if [[ "${2:-}" == lifecycle ]]; then
    mobile_export=$(mktemp -d)
    trap 'rm -rf -- "$mobile_export"' EXIT
    (cd apps/mobile && CI=1 EXPO_NO_TELEMETRY=1 ./node_modules/.bin/expo export --platform web \
      --max-workers 2 --output-dir "$mobile_export")
    FSM_EXPO_DIST="$mobile_export" bash tools/core-database.sh browser-run lifecycle
    exit 0
  fi
  bash tools/core-database.sh browser-run customers
  bash tools/core-database.sh browser-run sales
  bash tools/core-database.sh browser-run dispatch
  bash tools/core-database.sh browser-run field
  bash tools/core-database.sh browser-run billing
  bash tools/core-database.sh browser-run money
  bash tools/core-database.sh browser-run accounting
  bash tools/core-database.sh browser-run central
  bash tools/core-database.sh browser-run backoffice
  bash tools/core-database.sh browser-run developer
  bash tools/core-database.sh browser-run reporting
  bash tools/core-database.sh browser-run enterprise
  bash tools/core-database.sh browser-run engagement
  bash tools/core-database.sh browser-run servicing
  bash tools/core-database.sh browser-run marketplace
  bash tools/core-database.sh browser-run customer-integrations
  bash tools/core-database.sh browser-run marketing-tools
  exec bash tools/core-database.sh browser-run customer-notices
fi
if [[ "$mode" == browser-run ]]; then
  case "${2:-}" in
    lifecycle)
      suites=(tests/browser/service_lifecycle.py tests/browser/launch_onboarding_flow.py)
      export FSM_TEST_DISPATCH_EMAIL='dispatcher@lifecycle.example.test' FSM_TEST_FIELD_EMAIL='tech@lifecycle.example.test'
      export FSM_TEST_ADMIN_EMAIL='admin@lifecycle.example.test' FSM_QUOTE_MESSAGES_MODE=simulator
      export FSM_CONNECT_ONBOARDING_MODE=simulator FSM_SAAS_BILLING_MODE=simulator
      export FSM_MOBILE_PORT="${FSM_MOBILE_PORT:-3216}"
      export FSM_MOBILE_ORIGIN="http://127.0.0.1:$FSM_MOBILE_PORT"
      ;;
    customer-keyboard)
      : "${FSM_WEBKIT_WEBDRIVER_URL:?Start a local WebKitWebDriver and set its URL.}"
      suites=(tests/browser/customer_keyboard_webkit.py)
      ;;
    customers) suites=(tests/browser/public_booking.py apps/web/tests/staff-browser.py tests/browser/form_editor.py tests/browser/client_hub.py tests/browser/customer_handoffs.py tests/browser/document_settings.py tests/browser/team_history.py tests/browser/office_today.py tests/browser/office_role_access.py tests/browser/office_live_access.py) ;;
    sales) suites=(tests/browser/quote_editor.py tests/browser/quote_editor_recovery.py tests/browser/quote_approval.py tests/browser/pipeline.py tests/browser/seller_conversion.py tests/browser/pricebook.py) ;;
    dispatch) suites=(tests/browser/dispatch.py tests/browser/dispatch_backlog.py tests/browser/calendar_tools.py tests/browser/operational_layout.py) ;;
    field) suites=(tests/browser/jobs.py tests/browser/workforce.py tests/browser/field_records.py tests/browser/field_terminals.py tests/browser/media_library.py) ;;
    billing) suites=(tests/browser/billing.py tests/browser/billing_retry.py tests/browser/billing_workspace_switch.py tests/browser/invoice_checkout.py tests/browser/invoice_attachments.py tests/browser/invoice_imports.py tests/browser/billing_pagination.py) ;;
    money) suites=(tests/browser/financial_services.py) ;;
    reporting) suites=(tests/browser/reports.py tests/browser/custom_reports.py tests/browser/tax_expenses.py tests/browser/report_schedules.py tests/browser/office_design.py tests/browser/request_bucket.py) ;;
    developer) suites=(tests/browser/assistant_access.py tests/browser/developer_console.py tests/browser/assistant_insights.py) ;;
    enterprise) suites=(tests/browser/enterprise_panels.py); export FSM_SEED_FIELD_DAY=true ;;
    engagement) suites=(tests/browser/automations.py tests/browser/receptionist.py tests/browser/retention.py tests/browser/receptionist_operations.py) ;;
    central) suites=(tests/browser/central.py) ;;
    backoffice) suites=(tests/browser/bookkeeping.py tests/browser/support_security.py) ;;
    accounting) suites=(tests/browser/recurring_billing.py tests/browser/accounting.py tests/browser/quickbooks_migration.py) ;;
    servicing) suites=(tests/browser/invoice_delivery.py tests/browser/customer_bank.py tests/browser/spanish_operations.py) ;;
    marketplace) suites=(tests/browser/marketplace_continued.py tests/browser/property_bids.py tests/browser/partner_marketing.py) ;;
    customer-integrations) suites=(tests/browser/customer_partners.py tests/browser/marketplace_providers.py tests/browser/supplier_materials.py) ;;
    marketing-tools) suites=(tests/browser/marketing_studio.py tests/browser/request_ai.py tests/browser/websites.py) ;;
    customer-notices) suites=(tests/browser/service_notices.py) ;;
    *) echo "Unknown browser suite group" >&2; exit 2 ;;
  esac
  # Design checks exercise accounts at different stages of setup and can consume a
  # full reporting cost window. Seed their own workspaces under the normal limits.
  shared_suites=()
  isolated_suites=()
  for suite in "${suites[@]}"; do
    case "$suite" in
      tests/browser/office_today.py|tests/browser/office_design.py|tests/browser/request_bucket.py|tests/browser/office_role_access.py|tests/browser/office_live_access.py)
        isolated_suites+=("$suite") ;;
      *) shared_suites+=("$suite") ;;
    esac
  done
  if (( ${#isolated_suites[@]} )); then
    case "${3:-}" in
      '')
        if (( ${#shared_suites[@]} )); then
          bash tools/core-database.sh browser-run "$2" shared
        fi
        for suite in "${isolated_suites[@]}"; do
          bash tools/core-database.sh browser-run "$2" "$suite"
        done
        exit 0 ;;
      shared)
        suites=("${shared_suites[@]}") ;;
      *)
        if [[ " ${isolated_suites[*]} " != *" $3 "* ]]; then
          echo "Unknown isolated browser check" >&2
          exit 2
        fi
        suites=("$3") ;;
    esac
  fi
  mode=browser-test
  export FSM_PORT="${FSM_PORT:-4210}" FSM_WEB_PORT="${FSM_WEB_PORT:-3210}" FSM_SITES_PORT="${FSM_SITES_PORT:-3211}" FSM_PORTAL_PORT="${FSM_PORTAL_PORT:-3212}"
  export FSM_CENTRAL_PORT="${FSM_CENTRAL_PORT:-3213}" FSM_BACKOFFICE_PORT="${FSM_BACKOFFICE_PORT:-3215}"
  if [[ "${2:-}" == customer-integrations ]]; then
    export FSM_PARTNER_SIM_ORIGIN="http://127.0.0.1:$FSM_PORT" FSM_PARTNER_MAIL_DOMAIN=inbound.example.test
  fi
  export FSM_DEMO_PASSWORD
  FSM_DEMO_PASSWORD=$(openssl rand -hex 25)
fi
local_workspace=false
db_label="$mode"
if [[ "$mode" == demo ]]; then export FSM_READY_CHECK_REDIS=1; fi
if [[ "$mode" == workspace || "$mode" == demo || "$mode" == browser-test ]]; then
  local_workspace=true
  db_label=workspace
fi
umask 077
admin_password=$(openssl rand -hex 24)
app_password=$(openssl rand -hex 24)
identity_password=$(openssl rand -hex 24)
container=''
native_dir=''
redis_pid=''
redis_container=''
worker_pid=''
portal_test_certs=''
demo_dir=''
ui_pids=()
cleanup() {
  for pid in "${ui_pids[@]}"; do kill "$pid" 2>/dev/null || true; done
  for pid in "${ui_pids[@]}"; do wait "$pid" 2>/dev/null || true; done
  if [[ -n "$worker_pid" ]]; then kill "$worker_pid" 2>/dev/null || true; wait "$worker_pid" 2>/dev/null || true; fi
  if [[ -n "$redis_container" ]]; then docker rm -f "$redis_container" >/dev/null 2>&1 || true; fi
  if [[ -n "$container" ]]; then docker rm -f "$container" >/dev/null 2>&1 || true; fi
  if [[ -n "$redis_pid" ]]; then kill "$redis_pid" 2>/dev/null || true; wait "$redis_pid" 2>/dev/null || true; fi
  if [[ -n "$native_dir" ]]; then
    pg_ctl -D "$native_dir/pg" -m fast -w stop >/dev/null 2>&1 || true
    rm -rf -- "$native_dir"
  fi
  if [[ -n "$demo_dir" ]]; then rm -rf -- "$demo_dir"; fi
  if [[ -n "$portal_test_certs" ]]; then rm -rf -- "$portal_test_certs"; fi
}
trap cleanup EXIT
if [[ "$mode" == demo && "${FSM_DEMO_NATIVE:-0}" == 1 ]]; then
  export PATH="$(pg_config --bindir):$PATH"
  native_dir=$(mktemp -d)
  free_port() { node --input-type=module -e "import net from 'node:net'; const s=net.createServer().listen(0,'127.0.0.1',()=>{console.log(s.address().port);s.close()})"; }
  port=$(free_port)
  printf '%s\n' "$admin_password" > "$native_dir/admin-password"
  initdb -D "$native_dir/pg" -U postgres --auth-host=scram-sha-256 --auth-local=trust --pwfile="$native_dir/admin-password" >/dev/null
  pg_ctl -D "$native_dir/pg" -o "-k '$native_dir' -h 127.0.0.1 -p $port" -l "$native_dir/postgres.log" -w start >/dev/null
  sql=(psql -h "$native_dir" -p "$port" -d postgres -X -q -U postgres -v ON_ERROR_STOP=1)
else
  docker build -q -t fsm-blueprint-pg:16 infra/postgres >/dev/null
  container=$(docker run -d --rm --label "fsm.disposable.mode=$db_label" -p 127.0.0.1::5432 --tmpfs /var/lib/postgresql/data:rw \
      -e POSTGRES_PASSWORD="$admin_password" fsm-blueprint-pg:16)
  for _ in {1..120}; do
    if docker exec "$container" pg_isready -h 127.0.0.1 -U postgres >/dev/null; then break; fi
    sleep 1
  done
  port=$(docker port "$container" 5432/tcp | sed -n 's/^127\.0\.0\.1://p')
  sql=(docker exec -i "$container" psql -X -q -U postgres -v ON_ERROR_STOP=1)
fi
test -n "$port"
admin_url="postgresql://postgres:$admin_password@127.0.0.1:$port/postgres"
FSM_MIGRATION_DATABASE_URL="$admin_url" node tools/migrate.ts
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
  if [[ -n "$native_dir" ]]; then
    redis_port=$(free_port)
    cat > "$native_dir/redis.conf" <<REDIS
bind 127.0.0.1
port $redis_port
requirepass $redis_password
dir "$native_dir"
save ""
appendonly no
maxmemory-policy noeviction
REDIS
    redis-server "$native_dir/redis.conf" > "$native_dir/redis.log" 2>&1 &
    redis_pid=$!
  else
    redis_container=$(docker run -d --rm -p 127.0.0.1::6379 redis:7.4-alpine redis-server \
        --requirepass "$redis_password" --maxmemory-policy noeviction --save "" --appendonly no)
    redis_port=$(docker port "$redis_container" 6379/tcp | sed -n 's/^127\.0\.0\.1://p')
  fi
  export FSM_REDIS_URL="redis://:$redis_password@127.0.0.1:$redis_port"
fi
export FSM_MONEY_SIM_SECRET="${FSM_MONEY_SIM_SECRET:-$(openssl rand -hex 32)}"
if [[ "$mode" == "worker-test" ]]; then
  FSM_TEST_DATABASE_URL="$admin_url" node --test tests/worker/*.test.ts
elif [[ "$mode" == "test" ]]; then

  if [[ "${scenario_id:-}" == all ]]; then
    cases=(tests/runtime/e2e-*.test.ts)
  elif [[ -n "${scenario_id:-}" ]]; then
    cases=("tests/runtime/${scenario_id,,}.test.ts")
  elif (( $# > 1 )); then
    cases=("${@:2}")
    for path in "${cases[@]}"; do
      if [[ ! "$path" =~ ^(tests/runtime|packages/domains/test)/[a-z0-9-]+\.test\.ts$ || ! -f "$path" ]]; then
        echo "Choose an existing domain or runtime test file." >&2
        exit 2
      fi
    done
  else
    cases=(tests/runtime/*.test.ts packages/domains/test/*.test.ts)
  fi
  # This process-death test identifies the actual replacement API executor. A
  # concurrently running API would legitimately acquire its abandoned lease.
  concurrent_cases=()
  for path in "${cases[@]}"; do
    if [[ "$path" == tests/runtime/office-operation-recovery.test.ts ]]; then
      FSM_TEST_DATABASE_URL="$admin_url" node --test "$path"
    else
      concurrent_cases+=("$path")
    fi
  done
  if (( ${#concurrent_cases[@]} )); then
    FSM_TEST_DATABASE_URL="$admin_url" node --test --test-concurrency="${FSM_TEST_CONCURRENCY:-2}" "${concurrent_cases[@]}"
  fi
else
  if [[ "$local_workspace" == true ]]; then
    export FSM_API_ORIGIN="http://127.0.0.1:${FSM_PORT:-4000}"
    export FSM_SEED_WORKSPACE=true
    export FSM_HUB_ORIGIN="http://127.0.0.1:${FSM_PORTAL_PORT:-3102}"
    if [[ "${2:-}" == customer-keyboard ]]; then
      portal_https_port=${FSM_WEBKIT_PORTAL_TLS_PORT:-3218}
      if [[ -z "${FSM_WEBKIT_CERT_FILE:-}" && -z "${FSM_WEBKIT_KEY_FILE:-}" ]]; then
        portal_test_certs=$(mktemp -d)
        FSM_WEBKIT_CERT_FILE="$portal_test_certs/cert.pem"
        FSM_WEBKIT_KEY_FILE="$portal_test_certs/key.pem"
        openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=localhost \
          -addext 'subjectAltName=DNS:localhost,IP:127.0.0.1' -keyout "$FSM_WEBKIT_KEY_FILE" -out "$FSM_WEBKIT_CERT_FILE" >/dev/null 2>&1
        export FSM_WEBKIT_LOCAL_CERT=true
      fi
      : "${FSM_WEBKIT_CERT_FILE:?Set both TLS certificate and key paths.}" "${FSM_WEBKIT_KEY_FILE:?Set both TLS certificate and key paths.}"
      node tests/browser/portal-tls.mjs "$portal_https_port" "$FSM_PORTAL_PORT" "$FSM_WEBKIT_CERT_FILE" "$FSM_WEBKIT_KEY_FILE" &
      ui_pids+=("$!")
      export FSM_HUB_ORIGIN="https://127.0.0.1:$portal_https_port"
    fi
    export FSM_PORTAL_ORIGIN="$FSM_HUB_ORIGIN"
    export FSM_CENTRAL_ORIGIN="http://127.0.0.1:${FSM_CENTRAL_PORT:-3103}"
    export FSM_HUB_MAIL_MODE=simulator
    if [[ "$mode" != demo ]]; then
      echo "Local Client Hub mailbox: bash tools/local-hub-mail.sh $container avery@example.test"
      echo "Local quote mailbox: bash tools/local-quote-messages.sh $container avery@example.test"
    fi
  fi
  seeded_tenant=$(node --input-type=module -e "import {randomUUID} from 'node:crypto'; process.stdout.write(randomUUID())")
  if [[ "$mode" == demo ]]; then
    demo_dir=$(mktemp -d)
    export NEXT_TELEMETRY_DISABLED=1 FSM_NEXT_MODE="${FSM_NEXT_MODE:-production}"
    if [[ "$FSM_NEXT_MODE" == production ]]; then
      for app in web portal sites central backoffice; do
        (cd "apps/$app" && node node_modules/next/dist/bin/next build --webpack)
      done
    fi
    export FSM_DEMO_PASSWORD="${FSM_DEMO_PASSWORD:-Northstar-Demo-2026}" FSM_QUOTE_MESSAGES_MODE=simulator
    export FSM_SITE_TEXT_PROVIDER=simulator FSM_SITE_MODERATION_MODE=simulator
    export FSM_WORKER_HEARTBEAT_FILE="$demo_dir/worker.json"
    export FSM_MOBILE_PORT="${FSM_MOBILE_PORT:-3180}" FSM_DEMO_MAIL_PORT="${FSM_DEMO_MAIL_PORT:-3106}"
    export FSM_MOBILE_ORIGIN="http://127.0.0.1:$FSM_MOBILE_PORT"
    export FSM_EXPO_DIST="$demo_dir/mobile"
    FSM_BOOTSTRAP_TENANT_ID="$seeded_tenant" FSM_BOOTSTRAP_DATABASE_URL="$admin_url" node tools/demo-seed.ts
    mailbox_password=$(openssl rand -hex 24)
    "${sql[@]}" -v pwd="$mailbox_password" <<'SQL'
CREATE ROLE demo_mail_reader LOGIN PASSWORD :'pwd';
CREATE VIEW public.demo_customer_mail AS
  SELECT recipient,body_text,delivered_at FROM fsm_hub_mail.local_mailbox
  WHERE recipient IN ('sarah.chen@example.test','ops@harborplaza.example.test');
GRANT SELECT ON public.demo_customer_mail TO demo_mail_reader;
SQL
    export FSM_DEMO_MAIL_DATABASE_URL="postgresql://demo_mail_reader:$mailbox_password@127.0.0.1:$port/postgres"
    (cd apps/mobile && CI=1 EXPO_NO_TELEMETRY=1 ./node_modules/.bin/expo export --platform web \
      --max-workers 2 --output-dir "$FSM_EXPO_DIST")
  else
    FSM_BOOTSTRAP_TENANT_ID="$seeded_tenant" FSM_BOOTSTRAP_DATABASE_URL="$admin_url" node tools/local-owner.ts
  fi
  if [[ "$mode" == workspace || "${2:-}" == backoffice ]]; then FSM_BOOTSTRAP_DATABASE_URL="$admin_url" node tools/local-books.ts; fi
  if [[ "$mode" == workspace || "${2:-}" == money || "${2:-}" == servicing ]]; then FSM_BOOTSTRAP_DATABASE_URL="$admin_url" node tools/local-money.ts; fi
  if [[ "$mode" == browser-test && "${2:-}" == lifecycle ]]; then
    "${sql[@]}" -v tenant="$seeded_tenant" -v manager="$FSM_TEST_DISPATCH_EMAIL" \
      -v tech="$FSM_TEST_FIELD_EMAIL" -v admin="$FSM_TEST_ADMIN_EMAIL" <<'SQL'
WITH testers(email,role,name) AS (VALUES
  (:'manager','manager','Lifecycle dispatcher'), (:'tech','field_crew','Lifecycle field technician'),
  (:'admin','admin','Lifecycle administrator')
), invited AS (
  INSERT INTO identities(email,password_hash)
    SELECT t.email,o.password_hash FROM testers t CROSS JOIN identities o WHERE o.email='owner@fsm.test'
    RETURNING id,email
)
INSERT INTO members(tenant_id,identity_id,display_name,role_key,state,activated_at)
  SELECT :'tenant',i.id,t.name,t.role,'active',now() FROM invited i JOIN testers t USING(email);
SQL
  fi
  FSM_WORKER_TENANTS=$("${sql[@]}" -Atc "SELECT string_agg(id::text,',' ORDER BY id) FROM tenants")
  export FSM_WORKER_TENANTS
  node services/worker/src/main.ts &
  worker_pid=$!
  if [[ "$local_workspace" == true ]]; then
    export FSM_DEFAULT_FORM_TOKEN
    FSM_DEFAULT_FORM_TOKEN=$("${sql[@]}" -At -v tenant="$seeded_tenant" <<'FORM'
SELECT l.public_token FROM intake_links l JOIN booking_forms f ON (f.tenant_id,f.id)=(l.tenant_id,l.form_id)
WHERE f.tenant_id=:'tenant'::uuid AND f.is_default;
FORM
)
    export FSM_WEB_ORIGIN="http://127.0.0.1:${FSM_WEB_PORT:-3100}"
    export FSM_SITES_ORIGIN="http://127.0.0.1:${FSM_SITES_PORT:-3101}"
    export FSM_PORTAL_ORIGIN="$FSM_HUB_ORIGIN"
    wait_for_demo_endpoint() {
      local endpoint=$1 deadline=$((SECONDS + 90)) pid
      while (( SECONDS < deadline )); do
        for pid in "$worker_pid" "${ui_pids[@]}"; do
          kill -0 "$pid" 2>/dev/null || { echo "A demo service exited while waiting for $endpoint" >&2; return 1; }
        done
        if curl --silent --fail --max-time 3 "$endpoint" >/dev/null; then return 0; fi
        sleep 1
      done
      echo "Demo service unavailable at $endpoint" >&2
      return 1
    }
    launch_ui(){
      local app=$1 port=$2
      local next_args=(dev --webpack)
      if [[ "$mode" == browser-test || "${FSM_NEXT_MODE:-development}" == production ]]; then next_args=(start); fi
      (cd "apps/$app" && exec node node_modules/next/dist/bin/next "${next_args[@]}" --hostname 127.0.0.1 --port "$port") &
      ui_pids+=("$!")
      if [[ "$mode" == demo ]]; then wait_for_demo_endpoint "http://127.0.0.1:$port/api/health"; fi
    }
    export FSM_BACKOFFICE_ORIGIN="http://127.0.0.1:${FSM_BACKOFFICE_PORT:-3105}"
    if [[ "$mode" == workspace || "$mode" == demo || "${2:-}" == backoffice ]]; then launch_ui backoffice "${FSM_BACKOFFICE_PORT:-3105}"; fi
    launch_ui web "${FSM_WEB_PORT:-3100}"
    launch_ui sites "${FSM_SITES_PORT:-3101}"
    launch_ui portal "${FSM_PORTAL_PORT:-3102}"
    if [[ "$mode" != browser-test || "${2:-}" == central ]]; then launch_ui central "${FSM_CENTRAL_PORT:-3103}"; fi
    echo "Staff workspace http://127.0.0.1:${FSM_WEB_PORT:-3100}/today"
  fi
  if [[ "$mode" == demo ]]; then
    node apps/mobile/tools/serve-web.ts &
    ui_pids+=("$!")
    node --import ./tools/demo-mailbox.ts services/api/src/main.ts &
    ui_pids+=("$!")
    for endpoint in "$FSM_API_ORIGIN/health" "$FSM_API_ORIGIN/ready" "$FSM_MOBILE_ORIGIN/"; do
      wait_for_demo_endpoint "$endpoint"
    done
    test -s "$FSM_WORKER_HEARTBEAT_FILE"
    hq=$("${sql[@]}" -Atc "SELECT id FROM tenants WHERE display_name='Northstar Franchise HQ'")
    cat <<CHEATSHEET

Northstar demo  |  password for every persona: $FSM_DEMO_PASSWORD
Workspace $seeded_tenant
Owner       $FSM_WEB_ORIGIN/today     owner@northstar.example.test
Dispatcher  $FSM_WEB_ORIGIN/today     dispatcher@northstar.example.test
Estimator   $FSM_WEB_ORIGIN/quotes    estimator@northstar.example.test
Field tech  $FSM_MOBILE_ORIGIN        tech@northstar.example.test
Customers   http://127.0.0.1:$FSM_DEMO_MAIL_PORT   sarah.chen@example.test or ops@harborplaza.example.test
            Open the newest Client Hub link. Request another at $FSM_HUB_ORIGIN/?tenant=$seeded_tenant
HQ admin    $FSM_CENTRAL_ORIGIN       hq@northstar.example.test  |  HQ workspace $hq
Books       $FSM_BACKOFFICE_ORIGIN    books@fieldwork-ops.example.test
Support     $FSM_BACKOFFICE_ORIGIN/support   support@fieldwork-ops.example.test
Booking     $FSM_SITES_ORIGIN/book/$FSM_DEFAULT_FORM_TOKEN
Website     $FSM_SITES_ORIGIN/site/northstar.fieldwork.localhost
Manual QA   MANUAL_QA_PLAYBOOK.md
Ctrl-C ends the demo and removes its database.
CHEATSHEET
    wait -n "$worker_pid" "${ui_pids[@]}"
  elif [[ "$mode" == browser-test ]]; then
    export FSM_WEB_ORIGIN="http://127.0.0.1:$FSM_WEB_PORT" FSM_TEST_TENANT="$seeded_tenant" FSM_TEST_EMAIL="owner@fsm.test"
    export FSM_TEST_PASSWORD="$FSM_DEMO_PASSWORD" FSM_TEST_MAIL_CONTAINER="$container"
    if [[ -z "${FSM_CHROMIUM:-}" ]] && command -v chromium >/dev/null; then export FSM_CHROMIUM; FSM_CHROMIUM=$(command -v chromium); fi
    node services/api/src/main.ts &
    api_pid=$!
    ui_pids+=("$api_pid")
    # Wait for all four listeners before driving either browser through a login or publication.
    extra_ports=()
    if [[ "${2:-}" == customer-keyboard ]]; then extra_ports+=("$portal_https_port"); fi
    if [[ "${2:-}" == backoffice ]]; then extra_ports+=("$FSM_BACKOFFICE_PORT"); fi
    if [[ "${2:-}" == central ]]; then extra_ports+=("$FSM_CENTRAL_PORT"); fi
    if [[ "${2:-}" == lifecycle ]]; then
      node apps/mobile/tools/serve-web.ts &
      ui_pids+=("$!")
      extra_ports+=("$FSM_MOBILE_PORT")
    fi
    python - "$FSM_PORT" "$FSM_WEB_PORT" "$FSM_SITES_PORT" "$FSM_PORTAL_PORT" "${extra_ports[@]}" <<'PYREADY'
import socket, sys, time
for port in map(int,sys.argv[1:]):
    until=time.monotonic()+90
    while True:
        try:
            with socket.create_connection(("127.0.0.1",port), timeout=1):
                break
        except OSError:
            if time.monotonic()>until:
                raise RuntimeError(f"Local service on {port} did not start")
            time.sleep(.2)
PYREADY
    kill -0 "$api_pid"
    kill -0 "$worker_pid"
    if [[ "${2:-}" == central ]]; then
      python tests/browser/app_icons.py "$FSM_WEB_ORIGIN" "$FSM_SITES_ORIGIN" "$FSM_PORTAL_ORIGIN" "$FSM_CENTRAL_ORIGIN"
    elif [[ "${2:-}" == backoffice ]]; then
      python tests/browser/app_icons.py "$FSM_BACKOFFICE_ORIGIN"
    fi
    for suite in "${suites[@]}"; do
      python "$suite"
      echo "Passed $suite"
    done
  else
    node services/api/src/main.ts
  fi
fi
