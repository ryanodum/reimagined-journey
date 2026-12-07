# Independent review and audit

**Audited revision** `998955f` · December 6, 2026. This audit is independent of the earlier workflow audits ([code audit](CODE-AUDIT.md), [user journey audit](USER-JOURNEY-AUDIT.md)) and does not repeat their remediated findings. It covers security, money correctness, reliability, build health and maintainability across the API, worker, domain packages, connectors, database migrations, the five Next.js apps and the Expo field app.

## Verdict

The security fundamentals are strong: no tenant-isolation break, SQL injection, command injection, SSRF, stored XSS, payment tampering or webhook-forgery path was found, and every test suite passes on a clean database. The app is not ready for untrusted production traffic, mainly for availability reasons: several anonymous endpoints can stall the whole platform, and four money and payroll paths produce wrong charges or stop billing.

| Severity | Count | Theme |
|---|---|---|
| High | 4 | Platform-wide stalls reachable anonymously (2), wrong or stopped billing (2) |
| Medium | 18 | Privilege rules, rate limiting, lost messages, token rotation, payroll and scheduling integrity |
| Low | 20 | Hardening, hygiene and edge cases |

Nothing was rated Critical.

## How this was done

Seven parallel source reviews, one per area: authentication and tenant isolation; anonymous and customer surfaces; webhooks, connectors and worker; money; uploads, parsing and exports; client apps; scheduling and field sync. Each finding below carries one of three evidence labels.

- **Reproduced**: the behaviour was run (a timing script or a test command) in this session.
- **Traced**: the full code path was read end to end by a reviewer and the cited lines were re-read during consolidation; it was not executed.
- **Plausible**: the code path is confirmed but the impact depends on something outside the repository (provider behaviour, deployment topology, a physical device).

### Checks run

| Check | Result |
|---|---|
| Runtime and domain tests, 121 files in 11 batches on disposable PostgreSQL 16.9 / PostGIS 3.5.2 / pgvector 0.8.1 | 328 of 328 passed |
| Worker tests (PostgreSQL and Redis) | 7 of 7 passed |
| Schema, isolation and ERD drift test (`tests/blueprint/postgres.sh`) | Passed |
| Blueprint unit tests and manifest drift check | 475 passed; 448 features reconciled |
| Policy tests | 19 of 19 passed |
| Strict TypeScript: core, five web apps, mobile app and mobile tools | All passed |
| Production builds: staff workspace and Client Hub | Both passed |
| `pnpm install --frozen-lockfile` on a fresh clone | **Exits 1** (see BUILD-01) |
| `pnpm audit` | 10 advisories: 1 high, 3 moderate, 6 low (see BUILD-02) |
| Secret scan of tracked files | Nothing found |
| Migration history across all 22 commits | Append-only since the first merge; upgrade path intact |

Not run: the Python Playwright browser suites, the Central, Backoffice and Sites production builds, Expo exports, and anything needing live provider credentials or a physical device. The runtime suite ran on Node 22.23; the repository requires Node 24.

## High

### AVAIL-01 · Slow work runs inside transactions that hold the business-wide write lock and one of 12 pooled connections

Every staff write takes `SELECT … FROM tenants … FOR UPDATE` ([staff-context.ts:21](../services/api/src/staff-context.ts#L21)). The API has one pool of 12 connections with a 5-second checkout timeout ([main.ts:11](../services/api/src/main.ts#L11)), and no `lock_timeout`, `statement_timeout` or idle-in-transaction timeout is set anywhere outside custom reports. Several handlers take the same lock and then do slow work before committing:

| Entry point | Who can trigger it | Slow work under the lock | Where |
|---|---|---|---|
| Public booking or request form | Anyone | Decodes up to ten 64-megapixel photos, before the service-area check | [intake.ts:111](../packages/domains/src/intake.ts#L111), [intake.ts:167](../packages/domains/src/intake.ts#L167) |
| Inbound SMS or MMS | Anyone who can text the business's number | Up to ten media downloads, then an AI completion (30 s timeout) | [receptionist-webhooks.ts:64](../services/api/src/receptionist-webhooks.ts#L64), [:298](../services/api/src/receptionist-webhooks.ts#L298), [:366](../services/api/src/receptionist-webhooks.ts#L366) |
| Website chat | Any site visitor | AI completion inside an open transaction (holds a connection, not the tenant lock) | [website-chat.ts:116](../packages/domains/src/website-chat.ts#L116) |
| Developer webhook delivery (worker) | An installed third-party app with a slow endpoint | Outbound POST with a 10 s timeout under `FOR SHARE` | [developer-events.ts:181](../packages/domains/src/developer-events.ts#L181) |
| Staff uploads, site images, FAQ import | Staff | Up to 500 MB of chunk inserts, image decode, or an outbound fetch | [field-records-media.ts:55](../packages/domains/src/field-records-media.ts#L55), [websites.ts:570](../packages/domains/src/websites.ts#L570) |

**Impact.** Twelve concurrent form submissions with ten small-on-disk, large-in-pixels images each pin the entire pool for 16 to 38 seconds. One decodes while eleven wait on the lock, each holding a connection. Every other request on the platform, including rate-limit admission, then fails after 5 seconds, and the targeted business's staff cannot save anything. The per-address budget of 100 requests per 5 minutes is enough to sustain it, and a submission that later fails the service-area check rolls back and leaves no record.

**Evidence.** Traced, with the decode cost reproduced by two reviewers: an 8000×8000 PNG of about 200 KB takes 1.6 s in `sharp().stats()`, and ten take 16.7 s. Pool exhaustion itself was not load-tested.

**Fix.** Move decoding, downloads, AI calls and outbound HTTP outside the transaction (validate first, then open a short transaction to write). Set `lock_timeout` and `idle_in_transaction_session_timeout` on the runtime roles. Give public and webhook routes their own small pool so they cannot starve staff traffic.

### AVAIL-02 · Large JSON bodies are parsed before authentication

Fastify parses the whole body synchronously before the handler runs. Five routes raise the body limit far above the 64 KB default, and on one of them the only check is inside the handler:

- `POST /v1/expenses/inbound`: 37 MB, no schema, no rate budget, Basic-auth check after parsing ([expense-intake.ts:308](../services/api/src/expense-intake.ts#L308)).
- `POST /public/forms/:token/requests`: 140 MB ([public-forms.ts:140](../services/api/src/public-forms.ts#L140)).
- Website chat (150 MB), Client Hub requests (140 MB) and staff GraphQL (3.5 MB, parsed before the session check at [server.ts:281](../services/api/src/server.ts#L281)).

**Impact.** A 37 MB body of `{"Attachments":[{},{},…]}` sent anonymously to the inbound-mail route returns 401, but only after stalling the event loop for 6.5 s and using about 1.2 GB of memory. The API is a single Node process, so a handful of parallel requests stalls every business.

**Evidence.** Reproduced by a reviewer on a local Fastify instance with the same route options; the route configuration was re-read during consolidation.

**Fix.** Authenticate in an `onRequest` hook before the body is read. Take photos as streamed binary uploads, not base64 inside JSON, and cap JSON bodies at a few hundred kilobytes.

### BILL-01 · Resuming a paused membership bills every period it was paused

Pause and resume only change `state` ([memberships.ts:292](../packages/domains/src/memberships.ts#L292)); `renews_on` is untouched. The renewal function selects `state='active' AND renews_on<=today` and advances one period per call ([232-extensions.sql:39](../db/232-extensions.sql#L39)), and the worker bills every billable renewal event that has no cycle ([memberships.ts:11](../services/worker/src/memberships.ts#L11), [membership-billing.ts:46](../packages/domains/src/membership-billing.ts#L46)).

**Impact.** A $29 monthly plan paused on March 10 and resumed on July 15 produces renewal events for April, May, June and July on successive worker passes, and the saved card is charged 4 × $29 within minutes. The same catch-up happens when a past-due membership returns to active.

**Evidence.** Traced. No later migration redefines the function.

**Fix.** On resume, move `renews_on` to the next renewal after the resume date, or mark events for paused periods as non-billable.

### BILL-02 · One recurring cycle that cannot be reserved stops all recurring billing for that business

`issueDue` picks the earliest due schedule, issues its invoice and calls `reserveCycle` with no error handling ([recurring-billing-worker.ts:101](../packages/domains/src/recurring-billing-worker.ts#L101)). If the reservation throws, for example because a bank debit exceeds the gateway's per-transaction, daily or 30-day limit ([financial-payments.ts:86](../packages/domains/src/financial-payments.ts#L86)), the whole transaction rolls back, including the `retry_at` update that would have moved the schedule out of the way. The next poll picks the same schedule and fails the same way. Issuance runs before collection ([:196](../packages/domains/src/recurring-billing-worker.ts#L196)), so charges for already-issued cycles are never sent either. The worker only logs a generic message.

**Impact.** With a $2,500 bank-debit limit, a single $2,598 recurring invoice silently halts recurring invoicing and collection for every other customer of that business until someone intervenes.

**Evidence.** Traced.

**Fix.** Catch the reservation failure inside a savepoint, mark that schedule held with a `billing_error` and a later `retry_at` (as the permission and mandate branch already does), and continue with the next schedule.

## Medium

### Access control and sign-in

| ID | Finding | Where | Evidence | Fix |
|---|---|---|---|---|
| AUTH-01 | **An admin can create more admins and remove restrictions the owner placed on them.** Admin invitations are owner-only, but `assignTeamRole` accepts `admin` from any admin, and `setMemberPermission` lets an admin set their own denied permission back to "inherit". Only owner targets are protected. | [team.ts:40](../packages/domains/src/team.ts#L40), [:113](../packages/domains/src/team.ts#L113), [:145](../packages/domains/src/team.ts#L145), [:214](../packages/domains/src/team.ts#L214); rule bypassed: [146-staff-invitations.sql:44](../db/146-staff-invitations.sql#L44) | Traced | Require owner for assigning `admin` and for changing an admin's permissions; reject self-targeted permission changes. |
| AUTH-02 | **Bookkeeper login has no per-account throttle, and owner phone recovery checks the password outside it.** Staff and support logins charge both a per-address and a per-account bucket; the bookkeeper route charges only per address (100 per 5 minutes). Operator sessions reach every assigned business's books. `/v1/security/recover-phone` runs the same password check in a separate per-address bucket. | [bookkeeping.ts:131](../services/api/src/bookkeeping.ts#L131), [account-security.ts:87](../services/api/src/account-security.ts#L87) | Traced | Charge the `login_account` bucket on both routes. |
| AUTH-03 | **By default every user behind a web frontend shares one sign-in rate-limit bucket.** The API trusts a client address only when the frontend signs it, which is off unless three environment variables are set. Otherwise all browser logins arrive from the frontend's address, so 100 requests in 5 minutes locks out sign-in for every business, and the same applies to public forms, Client Hub sign-in, notices and chat. Nothing checks this at startup. The Backoffice proxy never signs. | [ingress.ts:10](../packages/contracts/src/ingress.ts#L10), [source.ts](../services/api/src/source.ts), [98-http-limits.sql:29](../db/98-http-limits.sql#L29) | Traced; depends on deployment | Refuse to start in production without ingress signing configured; sign in the Backoffice proxy. |
| AUTH-04 | **Anyone who knows a staff email can keep that account locked out.** The per-account bucket (15 per 5 minutes) is charged before the password check, is not tied to the caller's address, and is not reset by a successful sign-in. | [server.ts:259](../services/api/src/server.ts#L259) | Traced | Key the lockout on account plus source, or exempt remembered devices. |
| HUB-01 | **A Client Hub sign-in link is redeemed automatically and is not tied to the browser that requested it.** A customer of a business can send another customer their own link; the victim's browser silently signs in as the sender, and a card the victim then saves lands in the sender's account. | [Hub.tsx:246](../apps/portal/components/Hub.tsx#L246), [client-hub.ts:217](../packages/domains/src/client-hub.ts#L217) | Traced; needs a click within 30 minutes | Set a nonce cookie when the link is requested and require it at exchange, or show a confirmation naming the account. |

### Messaging and integrations

| ID | Finding | Where | Evidence | Fix |
|---|---|---|---|---|
| MSG-01 | **An inbound customer text is lost when its media or the AI reply fails.** The message row is inserted in the same transaction as the media download and AI call. An unsupported attachment (GIF, HEIC, video, PDF), an image over 5 MB, any MMS to a UK business, or an AI provider error rolls the message back, so staff never see it. This applies even with the AI agent off. | [receptionist-webhooks.ts:282](../services/api/src/receptionist-webhooks.ts#L282)–[:378](../services/api/src/receptionist-webhooks.ts#L378), [phone-media.ts:30](../packages/connectors/src/phone-media.ts#L30) | Traced; carrier redelivery not verified | Commit the inbound message first; process media and the reply afterwards. |
| MSG-02 | **A message that was never sent becomes permanently "uncertain".** The worker commits `submitting`, then sends on a second connection. If that checkout times out or the process dies first, the row is marked `uncertain` after two minutes and never retried. Affects customer texts, arrival notices and automation notices. | [communications.ts:48](../services/worker/src/communications.ts#L48), [automations.ts:350](../services/worker/src/automations.ts#L350) | Traced; frequency depends on pool pressure | Record a "send started" marker immediately before the provider call and retry rows that never reached it. |
| INT-01 | **A rotated QuickBooks or Xero refresh token is discarded when the surrounding work fails.** The token refresh and its save share the caller's transaction. If the next provider call fails, the rollback restores the old, now-invalid token and the connection needs re-authorising. The equivalent fix already exists for partner installs but was not applied here. | [accounting-access.ts:238](../packages/domains/src/accounting-access.ts#L238), [accounting-sync.ts:1074](../packages/domains/src/accounting-sync.ts#L1074) | Traced; impact depends on provider rotation | Save refreshed tokens on a separate connection, as `partner-credential-context.ts` does. |
| INT-02 | **Two parsers take tens of seconds of CPU on crafted input.** The receptionist FAQ import (staff-triggered, attacker-hosted page) took 48.9 s on a 749 KB page of unclosed `<script ` tags. The ResponsiBid webhook took 26.9 s on a 240 KB `SelectedServices` line. Both block the single API process. | [receptionist-faq.ts:42](../packages/connectors/src/receptionist-faq.ts#L42), [responsibid.ts:55](../packages/connectors/src/responsibid.ts#L55) | Reproduced in this session | Cap line and document length before matching and rewrite the patterns without overlapping quantifiers; run the FAQ parse off the event loop. |

### Money

| ID | Finding | Where | Evidence | Fix |
|---|---|---|---|---|
| BILL-03 | **Card-present payments emit no "paid" event, and multi-invoice payments emit one the consumer cannot read.** Terminal payments post the ledger correctly but skip the `payment.settled` event, the invoice revision bump and the history row, so review requests, campaign revenue and partner payment sync never see them. Batch payments send `invoiceIds`; the consumer reads `invoiceId`. | [field-terminal.ts:304](../packages/domains/src/field-terminal.ts#L304), [financial-batches.ts:540](../packages/domains/src/financial-batches.ts#L540), [retention.ts:90](../services/worker/src/retention.ts#L90) | Traced | Route terminal payments through the same paid-invoice update; emit one event per invoice or teach the consumer the array. |
| BILL-04 | **A new membership's first term is never invoiced.** Enrolment creates an active membership with no cycle; the worker bills renewals only, and no screen calls `billMembershipCycle`. A $199 annual plan collects nothing until the first renewal. | [memberships.ts:173](../packages/domains/src/memberships.ts#L173), [MembershipsPanel.tsx:168](../apps/web/components/MembershipsPanel.tsx#L168) | Traced; may be intended if the first fee is collected elsewhere | Bill the start-date cycle at enrolment, or state the rule in the UI. |
| BILL-05 | **A tax rate cannot be replaced.** There is no way to retire a rate or add a successor to an existing group. Properties with an explicit setting and jobs created before a change keep charging the old rate with no warning. | [tax-settings.ts:98](../packages/domains/src/tax-settings.ts#L98), [financial-invoices.ts:129](../packages/domains/src/financial-invoices.ts#L129) | Traced | Add effective-dated successor rates within a group. |
| BILL-06 | **A payout with a zero or negative net can never be recorded.** A day with more refunds than charges is rejected on every redelivery, leaving a permanent clearing difference. | [processor-settlement.ts:438](../packages/domains/src/processor-settlement.ts#L438) | Plausible; depends on the account debiting negative balances | Accept negative payouts as bank debits. |

### Field work, payroll and scheduling

| ID | Finding | Where | Evidence | Fix |
|---|---|---|---|---|
| FIELD-01 | **Offline timer events accept any device-supplied time.** The online timer uses server time and the geofence path bounds the device time to −30 s / +5 min, but the offline path only checks format, overlap and locked pay periods. A technician can start a timer yesterday and stop it tomorrow, producing about 40 payable, job-costed hours that a manager can approve, including entries ending in the future. A corrected device clock between start and stop also leaves the stop permanently rejected. | [field-sync.ts:37](../services/api/src/field-sync.ts#L37), [workforce.ts:264](../packages/domains/src/workforce.ts#L264), [:176](../packages/domains/src/workforce.ts#L176), [workforce-payroll.ts:271](../packages/domains/src/workforce-payroll.ts#L271) | Traced | Reject future times, cap age and duration, flag offline-sourced entries at approval. |
| FIELD-02 | **The "no new work on another day's visit" rule is enforced only in the app.** The server accepts timer, stock, note and completion commands for any assigned open visit regardless of its date, contrary to [STATE-MACHINES.md:355](../STATE-MACHINES.md#L355). | [field-sync.ts:238](../packages/domains/src/field-sync.ts#L238) | Traced | Add the local-day check server-side, keeping the exception for stopping a running timer. |
| SCHED-01 | **Reopening a recurring job that was closed with "cancel open visits" leaves its schedule empty.** Cancelled occurrences block regeneration and the worker only fills beyond the old horizon, so weeks or months have no visits and nothing reports it. | [jobs.ts:493](../packages/domains/src/jobs.ts#L493), [134-jobs-materialization.sql:53](../db/134-jobs-materialization.sql#L53) | Traced | Regenerate or restore future occurrences on reopen. |
| PERF-01 | **Two timesheet and profitability paths scale badly.** `workforceHome` runs one access query per non-archived job and three per member with no paging. Labour-cost queries filter `time_entries` by `job_id`, which has no index, and reports call them once per job. | [workforce-api.ts:170](../services/api/src/workforce-api.ts#L170), [231-one-off-profit.sql:11](../db/231-one-off-profit.sql#L11) | Traced; not measured | Make the home query set-based; add `time_entries(tenant_id, job_id)`. |

### Uploads and storage

| ID | Finding | Where | Evidence | Fix |
|---|---|---|---|---|
| UP-01 | **Large-upload capacity can be held by an idle connection, and there is no storage quota.** A slot is reserved on the declared `Content-Length` alone; one anonymous request every 15 s that sends headers and no body blocks every other photo upload over 8 MB on that route. Separately, all files live as `bytea` in the one database with no per-business or global cap; anonymous forms accept 10 × 10 MB per submission. | [upload-limit.ts:6](../services/api/src/upload-limit.ts#L6), [intake.ts:204](../packages/domains/src/intake.ts#L204) | Slot parking reproduced by a reviewer; growth traced | Reserve the slot when bytes arrive, per source; add quotas and move blobs to object storage. |

## Low

| ID | Finding | Where |
|---|---|---|
| L-01 | Workspace export and Central CSVs do not neutralise formulas, unlike the other exports. An anonymous booking with a street of `=HYPERLINK(…)` reaches the owner's `properties.csv`. | [portability.ts:15](../packages/domains/src/portability.ts#L15) |
| L-02 | The staff API budget is shared per business, so one crew member's script can rate-limit the whole account. | [server.ts:286](../services/api/src/server.ts#L286) |
| L-03 | Owner SMS codes are capped per challenge but have no cumulative lockout (about 7,200 guesses a day for someone holding the password). | [account-security.ts:82](../packages/domains/src/account-security.ts#L82) |
| L-04 | Replaying an OAuth authorization code is rejected but does not revoke the tokens issued from it. | [developer-oauth.ts:286](../packages/domains/src/developer-oauth.ts#L286) |
| L-05 | 53 of 109 `SECURITY DEFINER` functions omit `pg_temp` from `search_path` and use unqualified table names. Needs a separate SQL-execution primitive, which was not found. | e.g. [160-bookkeeping.sql](../db/160-bookkeeping.sql) |
| L-06 | Partner simulator connections and field push default to simulator mode regardless of `NODE_ENV=production`; every other rail refuses. | [partner-installs.ts:150](../packages/domains/src/partner-installs.ts#L150), [field-push.ts:5](../packages/domains/src/field-push.ts#L5) |
| L-07 | The worker serves only the businesses listed in `FSM_WORKER_TENANTS` at start; one added later gets no background processing and no alert. | [main.ts:51](../services/worker/src/main.ts#L51) |
| L-08 | Inbound texts from many numbers each open a billable AI conversation and an outbound reply, with no per-source limit on the webhook. | [receptionist-core.ts:339](../packages/domains/src/receptionist-core.ts#L339) |
| L-09 | Anonymous bookings reserve crew time with no email or phone verification, captcha or per-form cap. | [booking.ts:773](../packages/domains/src/booking.ts#L773) |
| L-10 | An unverified custom-domain claim never expires and blocks the real owner from connecting that hostname. Not a takeover: activation needs a DNS proof. | [site-domains.ts:54](../packages/domains/src/site-domains.ts#L54) |
| L-11 | Saved cards are tied to the contact for one-off payment but are client-wide elsewhere: another contact can see the last four digits, change the default or delete the card. | [wallet.ts:90](../packages/domains/src/wallet.ts#L90) |
| L-12 | Site-visit tracking has no throttle; Client Hub sign-in email can be re-triggered for any known address once a minute. | [marketing.ts:342](../services/api/src/marketing.ts#L342) |
| L-13 | No reserved names for site subdomains (`login`, `billing`, `support`). | [websites.ts:184](../packages/domains/src/websites.ts#L184) |
| L-14 | Commissions are not reversed when the paid invoice is refunded and reopened. | [242-technician-commissions.sql:157](../db/242-technician-commissions.sql#L157) |
| L-15 | Date handling: membership renewals drift off month-end (Jan 31 → Feb 28 → Mar 28); referral-credit journals use the UTC day; progress-installment due dates shift a day when the API runs ahead of UTC; user-supplied posting dates are unbounded; expense dates default to the UTC day. | [232-extensions.sql:42](../db/232-extensions.sql#L42), [retention-rewards.ts:214](../packages/domains/src/retention-rewards.ts#L214), [financial-progress.ts:249](../packages/domains/src/financial-progress.ts#L249) |
| L-16 | The refundable amount ignores a lost chargeback on the same payment. Plausible: a live processor is expected to refuse. | [processor-settlement.ts:160](../packages/domains/src/processor-settlement.ts#L160) |
| L-17 | "Schedule through" has no horizon cap, so a year typo creates tens of thousands of visits under the business-wide lock. Timed calendar events assigned to a worker do not block booking (may be intended). Assigned-scope access to a client never expires and counts cancelled visits (may be intended). | [jobs-schedules.ts:162](../packages/domains/src/jobs-schedules.ts#L162), [20-field.sql:844](../db/20-field.sql#L844), [crm.ts:164](../packages/domains/src/crm.ts#L164) |
| L-18 | Field app: on the web build, signing out while offline does not end the session and cached customer data stays unencrypted in browser storage; on iOS the background geofence task likely cannot read the token while the phone is locked (plausible, untested on a device); native cached data is not wiped on sign-out; unsent note drafts and camera photos are purged without notice on snapshot refresh. | [transport.ts:42](../apps/mobile/src/transport.ts#L42), [:118](../apps/mobile/src/transport.ts#L118), [field-sync-store.ts:424](../packages/domains/src/field-sync-store.ts#L424) |
| L-19 | Web apps: no CSP, frame-ancestors, HSTS or Referrer-Policy; no error boundaries, so an API restart shows the generic error page; several proxy routes have no timeout or error handling; the origin check is implemented three ways; some command IDs are minted per attempt, so a retry can duplicate a royalty rule or invitation. | [next.config.mjs](../apps/web/next.config.mjs), [central route.ts:8](../apps/central/app/api/central/%5Baction%5D/route.ts#L8), [Workspace.tsx:348](../apps/central/components/Workspace.tsx#L348) |
| L-20 | `scan_state` is hard-coded to `ready`; nothing scans uploads and nothing releases the one quarantined path, so Client Hub request photos can never be read back. The OCR worker reads receipts of up to 500 MB fully into memory. | [field-records-media.ts:59](../packages/domains/src/field-records-media.ts#L59), [client-hub.ts:1330](../packages/domains/src/client-hub.ts#L1330), [expense-ocr.ts:211](../packages/connectors/src/expense-ocr.ts#L211) |

## Build, tooling and maintainability

| ID | Finding | Detail |
|---|---|---|
| BUILD-01 | **A fresh clone cannot install or run scripts with the pinned pnpm.** | `pnpm install --frozen-lockfile` exits 1 with `ERR_PNPM_IGNORED_BUILDS` for `@stripe/stripe-terminal-react-native` and `msgpackr-extract`, and every `pnpm <script>` then fails its pre-run dependency check. `pnpm-workspace.yaml` lists a build decision only for `protobufjs`. Reproduced. Add both packages to `allowBuilds`. |
| BUILD-02 | Dependency advisories | `dompurify` (1 high, 1 moderate, 5 low) and `minimatch` (1 low) arrive through GraphiQL in the staff app; `minimatch` (2 moderate) through the mobile toolchain. The staff app uses no HTML sanitiser sink of its own, so exposure is limited to the developer sandbox page. |
| BUILD-03 | No CI, linter or formatter configuration | There is no workflow file, ESLint or Prettier config. All gates are run by hand. |
| BUILD-04 | Dense source style | About 160,000 lines of TypeScript carry 464 comment lines; 1,169 lines exceed 200 characters and 170 exceed 400. [server.ts:143](../services/api/src/server.ts#L143) registers every schema and resolver on one line. Type discipline is good (74 uses of `any` or suppression directives in total, no TODO markers). |
| BUILD-05 | Documentation drift | The handoff's verification table still reports 189 runtime tests and 121 migrations; the tree has 328 and 179. `services/gateway` is an empty package although the architecture describes three backend services. `next-env.d.ts` is tracked and rewritten by every build. |
| BUILD-06 | Every staff write in a business is serialised on one row lock | This is what makes several race conditions impossible, and it is also the amplifier behind AVAIL-01. It caps write throughput per business and should be a recorded design decision with lock timeouts around it. |

## What held up

- **Tenant isolation.** Every tenant-owned table has forced row-level security with a restrictive tenant fence. The tenant context is always set inside a transaction from the authenticated session. The API refuses to start with a superuser, RLS-bypassing or table-owning database login ([server.ts:103](../services/api/src/server.ts#L103)).
- **Sessions and passwords.** scrypt with timing-safe comparison and a dummy hash for unknown users; bearer tokens stored only as SHA-256 digests with one-hour expiry; role, permission and deactivation changes apply on the next request.
- **Webhooks.** Every inbound route verifies a signature over the raw body with a timing-safe compare before any side effect, fails closed without a secret, and binds the tenant to the signed payload.
- **Outbound requests.** Developer webhooks and FAQ fetches pin DNS to a vetted public address, refuse redirects and cap size; other fetches are host-pinned.
- **Money arithmetic and ledger.** Integer-only money end to end; rounding agrees between TypeScript and SQL; installments sum exactly; database triggers cap overpayment, over-refund and credit application; journals must balance; idempotency keys are tenant-scoped and payload-hashed. No double-charge path on retry was found.
- **Injection.** The custom report builder allow-lists every identifier and binds every value. Subprocesses use argument arrays with timeouts. There is no `dangerouslySetInnerHTML` or `innerHTML` anywhere in the apps.
- **Booking.** Double-booking is prevented by an advisory lock plus a database exclusion constraint. Prices come from the published form snapshot, never from the client.
- **Client sessions.** Staff tokens live only in HttpOnly, SameSite=Strict cookies. Proxy routes build upstream paths from fixed maps. The native app keeps its token in the Keychain/Keystore and its offline cache in an encrypted database.
- **Migrations.** Positional, checksummed and append-only across the whole merged history.

## Not covered

- Browser suites, three of five production builds and the Expo exports were not run.
- Record-scope checks were sampled across roughly 90 API files, not enumerated. Row-level-security policy expressions were scanned for presence and spot-checked, not read one by one.
- Not read or only skimmed: `accounting-sync.ts`, `pricebook.ts`, `crm-transfer.ts`, `intake.ts` beyond submission, routing and dispatch-route modules, most worker job handlers, most connector bodies, the staff assistant and request-AI surfaces, the OAuth endpoints in `developer.ts`, the Zapier integration, and most of the roughly 360 staff-app components beyond pattern searches.
- Nothing that needs live provider accounts, a deployed edge or physical devices was verified. Findings that depend on those are labelled Plausible.

## Suggested order of work

1. AVAIL-01 and AVAIL-02: move slow work out of transactions, authenticate before parsing, add lock and transaction timeouts, separate the public pool.
2. BILL-01 and BILL-02: stop the wrong charges and the billing stall.
3. AUTH-01, AUTH-02, AUTH-03 and FIELD-01: privilege rule, missing throttles, ingress signing check, timer bounds.
4. BUILD-01, then CI running the gates listed above on every push.
5. The remaining Medium findings, grouped by area.
