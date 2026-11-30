# Field service management platform

This repository contains the architecture and executable PostgreSQL schema for the 448-feature FSM benchmark. The root manifest reconciles both supplied references and preserves the behavior, tiers, prerequisites, limits and evidence for each feature. Product decisions for all 53 source discrepancies are recorded separately.

## Blueprint

| Artifact | Use |
| --- | --- |
| [System architecture](architecture/system.md) | Six client applications, three backend services, package boundaries, deployment, identity, scheduling and storage. |
| [Parity manifest](parity-manifest.json) | Look up a feature ID to find its area, source locations, table names, resolver, UI routes, policy, contract test and behavioral acceptance criterion. |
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

The running API accepts a JSON body with `tenantId`, `email` and `password` at `POST /v1/session/login`. Use the returned bearer token with `GET /v1/me` or `POST /api/graphql/2026-11-01`. A core GraphQL query is `{ viewer { memberId roleKey } regionalSettings { country currency timezone } }`. Team commands assign roles, change permissions and deactivate or reactivate an existing member. Mutations take an idempotency key. The authenticated transport derives permissions from the database. `pnpm check:core` runs the strict TypeScript checker, policy tests and live PostgreSQL, HTTP and worker suites.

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

The [API guide](services/api/README.md) documents the supported routes, headers and local startup. The [runtime evidence register](architecture/runtime-evidence.json) links verified portions of features to running code and tests. The commercial policy engine evaluates the full 448-feature rule set. The only HTTP business operations wired so far concern identity, team administration and regional settings.

## Verification boundary

A feature marked `specified` has a traceable design contract. The PostgreSQL and SQLite suites exercise concrete invariants including journal balance and immutability, same-client relationships, tenant boundaries, capacity, offline state, credit application, payroll locks, metering and royalties. The 12 acceptance fixtures describe runtime verification across clients and services. The blueprint tests do not establish external integrations, native device support or end-to-end product parity.
