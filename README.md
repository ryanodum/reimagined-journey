# Field service management platform

This repository contains the architecture and executable PostgreSQL schema for the 448-feature FSM benchmark. The root manifest reconciles both supplied references and preserves the behavior, tiers, prerequisites, limits and evidence for each feature. Product decisions for all 53 source discrepancies are recorded separately.

The [verification handoff](HANDOFF.md) lists the checks that passed and the work remaining in each area.

## Blueprint

| Artifact | Use |
| --- | --- |
| [System architecture](architecture/system.md) | Six client applications, three backend services, package boundaries, deployment, identity, scheduling and storage. |
| [Parity manifest](parity-manifest.json) | Look up a feature ID for its source requirements, design contract, policy rule and verified runtime evidence. |
| [PostgreSQL schema](db/) and [physical ERD](architecture/relations.mmd) | Ordered, transactional DDL and the foreign keys read from an installed database. Tables use tenant-isolated keys, PostGIS geometry/geography and pgvector where applicable. |
| [Policy specification](architecture/policy.md), [authorization bindings](architecture/authorization.json) and [commercial predicates](architecture/entitlements.json) | Plans, billing terms, seats, add-ons, role grants, record scope, field visibility, preview, worker and AI authorization. |
| [Resolution register](architecture/resolutions.json) | Source discrepancy, evidence, affected IDs and the behavior selected for this platform. |
| [Event catalog](architecture/events.tsv) | Topic, producer, typed payload, subscribers and idempotency key. |
| [Transport contracts](architecture/transports.md), [provider catalog](architecture/adapters.tsv) and [typed provider ports](architecture/integration-ports.d.ts) | Date-versioned API, callback and streaming entry points, production transports, simulator operations and supported capabilities. |
| [Acceptance scenarios](tests/scenarios/acceptance.json) | Twelve cross-domain fixtures with inputs, steps, failure cases and observable results. |
| [Blueprint tests](tests/blueprint/) | Source reconciliation, per-feature contract checks, database behavior, isolation, commercial cases, SQLite offline constraints and physical ERD comparison. |

The pnpm workspace declares all six applications, the API, worker and gateway services, and the shared packages. The contract package exports the provider interfaces.

## Run the core service

After installing the dependencies below, run `pnpm dev:core` to start the API and background worker. It creates disposable local PostgreSQL and Redis instances, binds their ports to loopback, and prints the demo tenant ID and owner credentials. Stopping the launcher removes its temporary data. For an existing deployment, `pnpm db:migrate` requires a privileged `FSM_MIGRATION_DATABASE_URL`. The API uses separate application and identity login roles through `FSM_DATABASE_URL` and `FSM_IDENTITY_DATABASE_URL`.

The worker discovers open tenants every 30 seconds. Set `FSM_WORKER_TENANTS` to a comma-separated UUID list to pin its assignments, or set `FSM_WORKER_DISCOVERY_INTERVAL_MS` to change the refresh interval.

Field, library and intake uploads default to PostgreSQL. Set `FSM_STORAGE_MODE=s3` on the API and worker to offload committed uploads to S3 or R2. Set `FSM_STORAGE_ENDPOINT`, `FSM_STORAGE_BUCKET`, `FSM_STORAGE_REGION` (use `auto` for R2), `FSM_STORAGE_ACCESS_KEY_ID` and `FSM_STORAGE_SECRET_ACCESS_KEY` on both processes. Use a private bucket and credentials with object read, write and delete permissions. For local development, `FSM_STORAGE_MODE=simulator` uses a filesystem store. Set `FSM_STORAGE_DIRECTORY` to the same persistent directory for both processes. Downloads continue to use the staged bytes until the worker verifies the upload and commits the storage switch.

Each tenant starts with a 5 GiB media allowance. The migration owner can change `tenants.storage_quota_bytes`. Set `FSM_MAX_TOTAL_STORAGE_BYTES` consistently on the API and worker for a shared installation-wide ceiling. Quotas count logical media bytes from the original upload through deletion, including existing PostgreSQL assets.

With the deployment’s `FSM_WORKER_DATABASE_URL` and `FSM_WORKER_TENANTS` set, `pnpm --filter @fsm/worker queue:status` reports outstanding member-deactivation events, eligible retries, live relay leases, publications awaiting durable receipts, dead letters and the age of the oldest eligible event for each assigned tenant. The worker emits a separate `outbox.stalled` JSON record when BullMQ returns a job with an expired consumer lock to the queue. A subsequent `outbox.recovered` record includes the stall count and elapsed time from Redis enqueue to successful completion.

The running API accepts a JSON body with `tenantId`, `email` and `password` at `POST /v1/session/login`. Use the returned bearer token with `GET /v1/me` or `POST /api/graphql/2026-11-01`. A core GraphQL query is `{ viewer { memberId roleKey } regionalSettings { country currency timezone } }`. Team commands assign roles, change permissions and deactivate or reactivate an existing member. Mutations take an idempotency key. The authenticated transport derives permissions from the database. `pnpm check:core` runs the strict TypeScript checker, policy tests and live PostgreSQL, HTTP and worker suites.

## Run the staff workspace, booking site and Client Hub

Run `pnpm dev:workspace` after installing dependencies. The launcher starts the staff workspace, public site, Client Hub, Central and bookkeeping workbench alongside the API, worker and disposable databases. It prints the staff credentials, booking links and a customer mailbox command. All demo customer messages stay in the local database.

| Application | Local entry point | Try it |
| --- | --- | --- |
| Staff workspace | `http://127.0.0.1:3100/today` | Review today’s visits and attention items, find or add a customer, edit a property and contact, review a request, approve an assessment, and convert it to work. Publish a booking form, author a quote, send it for signature, and track the opportunity in Sales pipeline. |
| Public booking | `http://127.0.0.1:3101` | Choose Lawn care and search for **1 Main Street** in Burlington. The simulator also contains **115 State Street** in Montpelier, outside the service polygon. |
| Client Hub | Tenant link printed on startup, port 3102 | Enter **avery@example.test**. Run the printed mailbox command in another terminal, open the single-use sign-in link, then view or book work at Avery’s saved property. |
| Central | `http://127.0.0.1:3103` | Invite a location, accept from that location, and open its permitted head-office dashboards. |
| Bookkeeping workbench | `http://127.0.0.1:3105` | Operators sign in separately from field staff. An assignment grants access to one subscriber case. |

In the demo each booking creates real database records. Stopping the launcher removes its data. Configure `FSM_WEB_PORT`, `FSM_SITES_PORT`, `FSM_PORTAL_PORT`, `FSM_CENTRAL_PORT`, `FSM_BACKOFFICE_PORT` and `FSM_PORT` to run another isolated instance.

To repeat the customer-browser regression, install Python Playwright and Chromium, then run the browser gate. It starts its own disposable workspace. It opens desktop and phone-sized browsers, rejects an out-of-area address, changes the date, races two submissions for one slot, and compares the stored appointment with the displayed receipt.

```sh
python -m pip install -r tests/browser/requirements.txt
python -m playwright install chromium
pnpm test:browser
```

The same gate exercises passwordless Client Hub access, staff quote authoring and preview, customer selection and e-signature, the Sales Pipeline board, Pricebook imports and document settings. To run the cross-device quote test, use `pnpm --filter @fsm/mobile test:browser`. It opens the same quote in the React Native web renderer and the staff workspace and checks that a revision change requires fresh consent.

Run `pnpm test:service-lifecycle` to follow one assessment through customer approval, dispatch, field completion and payment. It builds the staff, booking, Client Hub and Expo web apps, provisions an isolated database with dispatcher, technician and administrator logins, and verifies the resulting payment and ledger. It uses the same Docker, Playwright and Chromium setup as the browser gate.

Run `pnpm dev:field` for a disposable workspace with visits, a field checklist and a labor rate. The staff workspace exposes Schedule, Jobs, Field records, Workforce and Field terminals. Select a visit in the Expo Field day screen to cache the assigned day and inspect queued changes. Run `pnpm test:field-mobile` for a Chromium field day with the network disabled during data entry and reload. The mobile package also exports Hermes bundles for iOS and Android.

The [staff browser test](apps/web/tests/staff-browser.py) exercises authenticated customer editing and request conversion. It reads the disposable test identity and origin from the environment variables listed at the top of the script.

The [private provider verification register](architecture/private-provider-contracts.json) lists the merchant specifications and sandbox evidence still needed for Wisetack, Deep Lawn, Home Depot and Ply.

## Domain design

| Areas | Domain model and operations |
| --- | --- |
| 01–05 | [Customers, intake, Client Hub, quotes and pipeline](architecture/customer-sales.md) |
| 06–10 | [Scheduling, jobs, mobile, checklists and workforce](architecture/field.md) and [mobile SQLite schema](architecture/mobile/cache.sql) |
| 11–13, 22–24 | [Costing, receivables, payments, accounting and managed bookkeeping](architecture/finance.md) |
| 14–19 | [Communications, automations, sites, marketing and AI](architecture/engagement.md) |
| 20, 25–26, 28–29 | [Reporting, integrations, developer platform, support and Central](architecture/platform.md) |
| 21, 27 | [Team administration, security and account controls](architecture/policy.md) |

## Reproduce the architecture gate

Use Node 24, pnpm 11.25, Python 3.12 and Docker with a running daemon. The database test starts an isolated temporary PostgreSQL 16 container with PostGIS and pgvector. It publishes no port and removes the test container when it exits. The first dependency installation and image build require access to the package and container registries. No service-provider credentials are needed.

```sh
python3 -m venv .venv
. .venv/bin/activate
python -m pip install -r tools/requirements.txt
pnpm install --frozen-lockfile
pnpm run check:architecture
```

For a feature change, update its curated row in `architecture/mappings`, its policy binding and its behavioral assertion. Running `pnpm blueprint:generate` rebuilds the root manifest. After an intentional schema change, `bash tests/blueprint/postgres.sh --write-erd` refreshes the catalog-derived diagram after all SQL tests pass. The normal gate detects drift without rewriting artifacts.

The [simulator design](architecture/simulation.md) and its [isolated database](infra/simulator/schema.sql) define virtual time, provider-side records and signed callback attempts. The simulator SQL suite runs twice-seeded fixtures in a separate database.

The [API guide](services/api/README.md) documents the supported routes, headers and local startup. The [runtime evidence register](architecture/runtime-evidence.json) links verified portions of features to running code and tests. The commercial policy engine evaluates the full 448-feature rule set. Staff GraphQL, public booking and Client Hub HTTP routes are available in the running workspace. Each runtime evidence entry describes the specific behavior its tests cover.

## Verification and coverage

Run `pnpm test:scenarios` for the numbered benchmark integration tests on disposable PostgreSQL. Run one case with `pnpm test:scenarios E2E-04`. The cases use local adapters, signed callbacks and separate application, identity and worker roles. The full runtime, policy and worker suites run with `pnpm check:core`. Browser and native checks exercise additional surfaces.

The manifest indexes all 448 benchmark IDs across 29 areas. Its `mappingGuide` explains each feature field. Use `tables`, `api`, `routes` and `tests` to read the blueprint. A design operation can ship as an HTTP endpoint or appear on a shared screen. For the implemented path, look up `verifiedRuntimeSubset.entryPoints` and its cited tests. Where available, `verifiedRuntimeSubset.surfaces` identifies the tested screen and interaction. The `runtimeSummary` counts IDs with at least one tested behavior. Each scenario in `executableScenarios` identifies the tested boundary. Private partner access, live settlement, device entitlements and physical hardware need separate deployment validation.

Open `/reports` for the 25 built-in datasets and `/reports/custom` for report generation and saved snapshots. Details, KPI cards and CSV exports use the same source predicates. The account benchmark keeps the selected dates and access rules. Each currency has its own total.

The subscriber bookkeeping workspace and the assigned operator workbench share case records, feeds and monthly close reports. Read the [financial architecture](architecture/finance.md) and [policy specification](architecture/policy.md) for the accounting and access rules.
