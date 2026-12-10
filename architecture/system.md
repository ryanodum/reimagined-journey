# Field service management platform

## Deployment and ownership

The API and workers share a PostgreSQL 16 primary. Each business location is a tenant. A head office has its own tenant for invitations, aggregated facts and royalty statements. A person can have independent memberships and permissions in several tenants. Cross-location queries read authorized Central projections. Financial source documents, accounting grants and bank tokens stay with the operating location.

| Monorepo path | Runtime and responsibility |
| --- | --- |
| apps/web | Next.js/TypeScript staff workspace. CRM, estimates, dispatch, AR, communications, marketing, reporting, app management and settings. |
| apps/portal | Next.js passwordless Client Hub. Contact-bound sessions, signature and payment flows. A preview principal can read a projection only. |
| apps/sites | Next.js host-routed public renderer. Resolve verified hostname to tenant and immutable release, then serve published pages, intake and chat. Cache keys include hostname, locale and release. |
| apps/central | Next.js head-office workspace. Accepted unit grants and scoped projections determine each chart, drilldown and royalty export. |
| apps/backoffice | Next.js operator workspace. Case-scoped bookkeeper assignments and expiring, audited support grants govern data access. |
| apps/mobile | Expo React Native, SQLite, durable file cache and OS keychain. Native modules handle geofences, vehicle UI, card-present SDKs, image markup, OCR and signature capture. |
| services/api | Fastify + GraphQL Yoga. Staff, customer, public intake and operator schemas expose typed domain commands and projections. Public integrations use a pinned date-versioned schema. |
| services/worker | BullMQ with Redis for due work and leased delivery. PostgreSQL stores the recoverable outbox, due times, handler receipts and financial postings. |
| services/api (integration routes) | REST endpoints terminate provider webhooks, voice streams, OAuth and scoped MCP. Resolve a verified connection to a tenant before dispatch. |
| packages/policy | Entitlements, role grants, resource predicates, field masks, support/preview and AI scope decisions. Imported by UI, API and workers. |
| packages/domains | Platform, CRM, intake, quoting, dispatch, workforce, AR, accounting, engagement, AI, reporting and Central modules. A command owns its local transaction. |
| packages/connectors | Ports grouped by business contract. Production and simulator implementations share schemas, error types, idempotency and callback verification. |
| packages/contracts | Generated GraphQL clients, command schemas, event envelope versions, ID types and normalized errors. |
| packages/ui, packages/i18n | Accessible staff/portal design primitives, shared formatting and English/Spanish message catalogs. |
| db, infra, tests | Ordered PostgreSQL DDL, release configuration, blueprint tests, provider contract suites and end-to-end scenarios. |

The workspace layout above defines deployable boundaries. The root manifest identifies the maturity of each feature. A route or resolver listed at the architecture stage describes a contract. Promotion to verified behavior requires an implementation and an executable behavioral test.

```mermaid
flowchart LR
  staff[Web / mobile / Central / backoffice] --> api[API and policy engine]
  portal[Client Hub] --> api
  sites[Public sites] --> api
  providers[Provider callbacks] --> edge[Webhook / voice / OAuth / MCP gateway]
  edge --> api
  api --> db[(PostgreSQL and outbox)]
  api --> objects[(Private object storage)]
  db --> worker[Outbox dispatcher and workers]
  worker <--> redis[(Redis / BullMQ)]
  worker --> ports[Typed provider adapters]
  ports --> external[Live providers or local simulators]
  external --> edge
```

## Command boundaries and tenant isolation

Authenticate the actor, resolve its membership or contact-bound grant server-side, and begin a transaction. Bind the validated tenant with transaction-local settings. Check entitlement, role/action, scope, record state and field projections before reading protected values or invoking a side effect. Actor and caller-provided tenant IDs cannot establish membership. Runtime roles have neither object ownership nor BYPASSRLS. Migrations run under a separate credential. Read replicas and scheduled exports enforce the same actor and scope. The public schema carries no application-table grants by default. Grant domain roles the minimum table and column privileges needed by their handlers. A dedicated identity service owns credential tables.

Tenant-owned rows use composite keys. The final migration applies a restrictive tenant fence to every business relation with a tenant key and the root tenants table. New table migrations must install their fence in the same transaction. The verification suite inspects the catalog and tests reads and writes as a non-owner role. All pooled commands use SET LOCAL and end in COMMIT or ROLLBACK. Cross-tenant fan-out establishes a separate transaction per authorized source unit.

Writes accept an idempotency key and expected revision where the operation can race. Acquire aggregate locks in stable ID order, validate again under the lock, then commit domain changes, audit facts and the outbox together. Retries return the recorded result for an identical request. Reuse of a key for another request returns a conflict. External payment commands create a durable attempt before provider I/O. A timeout resumes the same attempt and merchant idempotency key.

## Event bus and delivery

The topic catalog specifies producer, typed payload, consumers and business de-duplication key. Envelopes carry event ID, tenant ID, topic, schema version, aggregate type/ID/version, recorded time, correlation ID and optional causation ID. A relay leases due rows using FOR UPDATE SKIP LOCKED and enqueues an event pointer after commit. Lost queue messages can be recreated from durable outbox state and consumer receipts. Consumers apply their local changes and receipt atomically. External effects carry the same stable provider key through retries.

Callbacks verify the provider's signature over original bytes, replay window and merchant/connection binding before normalization. Store the provider event ID and lifecycle transition before enqueueing. Providers may deliver events more than once or out of order. Illegal backward transitions leave the projection unchanged and retain diagnostic evidence. Transient delivery failures retry with exponential backoff and jitter, respecting Retry-After. Permanent errors enter a dead-letter queue with attempt history. Replay rechecks active grants and preserves the original business idempotency key. Sensitive documents, contact text, credentials, card details and voice recordings travel by access-controlled reference.

## Financial, temporal and media boundaries

Amounts use ISO currency with integer minor units. Quantities, rates, exchange and tax factors use decimals and explicit rounding. A posting transaction balances each journal before commit. Chargebacks, correction of paid records and write-off reversals append compensating entries. Accounting connectors maintain per-location remote object IDs, revisions and reconciliation status. Rendering a report or receiving a duplicate callback cannot create a posting.

The clock contract separates UTC instants, civil dates and tenant IANA zones. Recurrences retain wall-clock intent through DST. A late reminder verifies the current appointment revision. Visit generation and invoice generation have distinct schedules, cursors and idempotency keys. A route optimizer operates on a snapshot with preconditions on all affected items. Record snapshots persist the rule, price, tax, wage and template revisions used at approval or posting.

Use S3-compatible object storage with private buckets and short-lived downloads. Authorize both source object and target record before reusing media. Upload sessions enforce byte count, allowed MIME, checksum and malware scan before publication. A thumbnail or embedding carries the source asset's access conditions. Strip location metadata on public publication. SQLite and the media cache preserve pending uploads across restarts. A device rechecks the member session before replaying commands; the server re-evaluates current access.

## Production operations and verification

A release applies ordered SQL migrations atomically, checks schema compatibility and rolls out workers that can consume old and new event versions. Schema evolution uses additive columns and backfills before switching readers. Observe request/tenant correlation IDs, queue lag, callback failures, sync age, payment-clearing mismatches, outbox age and undelivered exports. Use encrypted volume snapshots and WAL archiving with recovery drills. Backup/restore for operators and per-customer portability exports have separate authorization and retention.

Integration credentials belong to a secret manager. The database stores vault references and external object identifiers. The simulator has a separate namespace and signing secret. A provider-facing run needs its provider's credentials, country/device eligibility, app approvals or commercial partner access where applicable. Acceptance fixtures use a seeded clock, stable event IDs, independent tenants, controlled failures and the ordinary callback receiver. Each feature has an architecture contract check and a behavioral acceptance specification. The scenario catalog supplies cross-domain fixtures and numerical oracles.

## Reading the schema

The SQL modules are the physical data model. The generated Mermaid file reflects all declared foreign keys in the installed database, including compound tenant keys. In that graph the many-side marker represents the referencing collection, and a key or unique index in the SQL can further restrict its cardinality. Domain notes explain invariants that require transactional application services.
