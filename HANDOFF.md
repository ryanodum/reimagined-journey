# Field service platform handoff

## Wave 2 commercial polish, Opus remediation & turnkey QA · December 7, 2026

Wave 2 merges four commercial UX, business-logic, ops, and QA tracks (`db/264`–`db/267`, merged at `8b0b6da`), followed by unified Opus 5.5 remediation (`db/268`, commit `b09db3f`) and final Opus 5.5 sign-off polish (`db/269`). Apply [migration 264](db/264-wave2-track1-office-ux.sql) through [migration 269](db/269-wave2-signoff-polish.sql) in numeric order before deploying the updated API, workers, and web applications.

- **Office commercial UX (Track 1 · `db/264`):** One-place invoice flow (inline lines, PDF, pay link, Send/Resend drawer, savepoint preview, catalog/profile taxable defaults), `/settings/payments`, optional bookable client service address & office hub, shared `CatalogItemPicker` typeahead + Pricebook/Client CSV importers (with strict thousands-only opening-balance parsing), Quote Send drawer + append-only `quote_deliveries.customer_message` + worker custom message delivery, direct office request booking, Dispatch Pro helper/replace safety, RoutePanel geocoding, job-currency `CostPanel` expenses + one-off profitability, and role-aligned navigation.
- **Customer brand trust, booking & Hub (Track 2 · `db/265`):** Public `GET /v1/hub/brand` & cacheable `GET /v1/hub/brand/logo` (served on both Portal and Sites origins for pre-login Hub, Recurring Authorizations, Service Response, and live Arrival tracker), live recomputed arrival ETA, server-side booking geocode + pin fallback + first-open-day auto-jump + running estimate, canonical `site_domains.is_primary` SEO host with audited `siteCommand` + Settings toggle, validated drawn Change-Order signatures rendered as vector paths in CO PDFs, Hub `Payments & credits` reconciliation (cash + credits + referral rewards), policy-compliant non-gated review links, equipment service history, reschedule windows, and tip presets.
- **Email-first login & field UX (Track 3 · `db/266`):** Email-first `POST /v1/session/login` with verified post-password multi-workspace picker and enumeration-safe email/phone recovery across Web, Central, and Mobile (eliminating 36-char tenant UUID entry), non-blocking queue-backed visit edits on weak signal, multi-photo gallery/camera capture & markup, staff-verified Customer Presentation Mode hiding internal cost/markup, unified Wrap-up → Invoice → Sign (or Skip → Pay) → Collect/Pay-link flow, on-site Add Equipment, local date/time pickers & chemical picklists with `"Other"`, TruckStock search/billing toggle, and completed Spanish mobile copy.
- **Commercial precision, ops probes & `dev:demo` (Track 4 · `db/267`–`db/269`):** Non-billed warranty truck-stock cost reflected across `one_off_profit`, Divisional P&L, and `earn_commissions` (proportionally scaled by invoice share on multi-invoice `invoice_paid` commissions), proportional progress-stage material costing, validated active `commercial_projects.business_unit_id` + Divisional P&L `Unassigned` row, separated voided vs effective built-in report totals, backdated active-term membership billing (default-off checkbox for past start dates, posting-date `past_due_since`), out-of-lock customer-filtered Stripe reconciliation with 50-minute Hub re-dispatch cutoff, QBO clock-skew-safe pagination, `/health` & `/ready` probes (`HEAD`-exempt, dedicated probe pool, opt-in `FSM_READY_CHECK_REDIS=1`) + `/api/health` on all five Next.js apps, Backoffice Books proxy port fix (`4000`), and turnkey `npm run dev:demo` multi-persona HVAC/plumbing showcase. [Manual QA Playbook](MANUAL_QA_PLAYBOOK.md) · [Wave 2 remediation tests](tests/runtime/wave2-opus-remediation.test.ts)

| Verification gate | Result |
| --- | --- |
| Fresh PostgreSQL installation and replay | 201 migrations applied, then 0 |
| Catalog ERD | Byte-for-byte LF match |
| Manifest and blueprints | 448 features in 29 areas reconciled, 475 Python tests and 9 SQL suites passed |
| Policy, domains and Redis worker | 19 policy tests, 8 domain tests, and 7 worker tests passed |
| Runtime | **553/553** full runtime sweep across 140 files on `b09db3f`, plus **65/65** across all 6 Wave 2 suites on `db/269` (`wave2-opus-remediation` 13/13, `wave2-inventory-commissions` 4/4, `wave2-track1` 14/14, `wave2-track2` 10/10, `wave2-track3` 14/14, `wave2-track4` 10/10) |
| TypeScript | All 8 targets + blueprint declarations passed |
| Production builds | All 5 Next.js apps (`web`, `portal`, `sites`, `central`, `backoffice`) + Expo web export passed (`apps/sites` re-verified with `/v1/hub/brand/logo`) |
| Turnkey `dev:demo` smoke test | 8/8 services healthy, `/ready` HTTP 200, email-first persona sign-ins verified, clean teardown |

## Wave 1 review remediation · December 7, 2026

Implementation commit `1a47bc171979cee78f83db102db01bee5554770b` follows the four-track merge at `326ea4f8165514e041b302bb456484c667931fce`. Apply [migration 263](db/263-wave1-opus-remediation.sql) before deploying the revised API and workers. It marks legacy pending membership charges with an unacknowledged processor attempt for reconciliation, restores missing membership billing start dates, and disables competing legacy registrations of a shared push token until its device registers again.

The nine mandatory fixes cover business-unit saves, job-currency billing and deposits, global and tenant upload limits, delivery of contractor-executed waivers, offline timer evidence and audit history, mobile session clock skew, membership charge recovery, vCard property identity, and net payroll tips. The additional review fixes cover office workflows, Hub reads, signed records, site routing, field admission and shared devices, notices, accounting snapshots, provider connections, and deposit recognition. Full-suite verification also exposed fixes needed in site preview, wallet default selection, spoken rescheduling confirmation and mobile Spanish copy. [Cross-track regression tests](tests/runtime/wave1-opus-remediation.test.ts)

| Verification gate | Result |
| --- | --- |
| Fresh PostgreSQL installation and replay | 195 migrations applied, then 0 |
| Catalog ERD | Byte-for-byte LF match across 625 public tables and 1,859 public-to-public foreign keys |
| Manifest and blueprints | 448 features in 29 areas reconciled, 475 Python tests and 9 SQL suites passed |
| Policy, domains and Redis worker | 19 policy tests, 8 domain tests across 3 files, and 7 worker tests across 5 files passed |
| Runtime | 492 tests across 135 files passed, including the 12 new remediation tests and all 52 tests in the four Wave 1 track suites |
| Benchmark coverage within runtime | All 12 numbered E2E files passed (19 tests), as did the T01–T12 parity suite (21 tests) |
| TypeScript | Root, blueprint, web, portal, sites, central, backoffice and mobile passed |
| Next.js production builds | Web, portal, sites, central and backoffice passed with `CIRCLE_NODE_TOTAL=3 OMP_THREAD_LIMIT=1` |

Verification used Node 24.23.0, PostgreSQL 16.16, PostGIS 3.7.0, pgvector 0.8.7 and Redis 7.4.2 in WSL. Each runtime, domain and worker test file used its own disposable database clone. The WSL root filesystem became read-only during verification, so the final runs used a memory-backed Linux mirror and database. All Node suites reported zero failures, cancellations, skips and todos.

## Combined Fix Packs 1–4 · December 7, 2026

Remediation commit `2db4ad77516c45ecef4548c39650502f06219696` follows the combined `42feca0` baseline. Apply `db/257-opus-review-remediation.sql` and `db/258-review-nit-fixes.sql` before deploying the updated API and workers. Configure `FSM_HUB_ORIGIN` (or `FSM_PORTAL_ORIGIN`) with an HTTPS URL for all production customer-facing Client Hub links (automations, memberships, change orders, invoices, PDFs, quotes, service notices, recurring mandates, and checkout return URLs). Dispatchers can opt into cross-day rebalancing (which now tracks per-visit free-window capacity across existing loads and moved stops) and choose whether an arrival SMS includes a tracking link.

The follow-up verification applied 191 migrations (zero on repeat), matched the catalog ERD byte-for-byte, reconciled all 448 features, and passed all 9 SQL blueprints, 475 Python blueprint tests, 19 policy tests, 7 Redis worker tests, 8 domain tests, 25 targeted runtime/E2E suites (including `tests/runtime/review-nit-fixes.test.ts` and `tests/runtime/opus-remediation.test.ts`), all 8 TypeScript targets, and all 5 Next.js production builds (`web`, `portal`, `sites`, `central`, `backoffice`). Physical background GPS and live provider reconciliation remain device and vendor acceptance items. [Per-finding evidence and verification details](GAP_VERIFICATION_REPORT.md#combined-review-remediation--december-7-2026)

The December 6 reliability revision fixes offline overnight clock-out and covers 18 additional journeys. Upgrading from `87b5207` adds five database migrations, including an accountant review for unresolved legacy Xero refund exports. [Journey results and rollout](audits/DECEMBER-6-RELIABILITY.md) · [Verification record](audits/evidence/reliability/verification.json)

The functional parity revision addresses the 39 workflow findings from `cb525a1` and adds equipment service-history and membership-renewal operations. Apply the 14 additional migrations before starting the revised API and workers. All 12 benchmark scenarios, 60 desktop journeys and 12 phone browser workflows passed. [Functional parity repair register](audits/FUNCTIONAL-PARITY-REMEDIATION.md) · [Verification evidence](audits/evidence/functional-parity-revisions.json)

The follow-up stress revision adds recoverable office commands, paged billing, faster invoice posting and field capture, independent tenant worker polling, and stable dispatch pagination. For a deployment already on `4facb85`, run the four new SQL migrations in order before starting the revised services. [Stress verification and rollout](audits/STRESS-REMEDIATION.md)

The earlier December 2 performance revision changes billing and reporting reads, Today refreshes, availability search, mobile sync, media processing and worker scheduling. Deploy the two new database migrations before the revised services. [Measurements, compatibility and rollout](audits/PERFORMANCE-REVISIONS.md)

The December 1 code and user-journey findings are tracked by their original IDs in the [audit remediation register](audits/REMEDIATION.md). The corresponding lifecycle changes appear in the [state-machine record](STATE-MACHINES.md#december-1-remediation-transitions).

The platform maps **448 feature IDs in 29 functional areas** to the supplied workbook and Markdown inventory. Every ID now includes a runtime behavior, its implementation and test evidence. The previous checkpoint, `298edad`, had 407 such IDs. The 41 additions are listed below. All 53 documented source discrepancies have recorded design decisions.

**Production parity remains open.** Coverage here counts distinct feature IDs with tested behavior. A feature can contain multiple rules, user surfaces, devices or external delivery steps. The top-level API and route names describe the blueprint. The shipped entry points and the scope of each proof appear in `verifiedRuntimeSubset` in the [feature manifest](parity-manifest.json).

The December 1 repair passed all 12 benchmark scenarios, 59 desktop browser journeys and 11 phone browser journeys. Deployment of the repair requires applying the 12 migrations after the audited revision. The existing-records section describes corrections applied during upgrade and circumstances requiring an operator decision. [Verification](audits/evidence/remediation-verification.json) · [Existing records](audits/REMEDIATION.md#existing-records-after-upgrade)

## Fieldwork application design

The office, field app, Client Hub, public booking, franchise Central and internal Backoffice use the approved Fieldwork interface. The office opens on Today with the signed-in team member’s work, and new accounts can open their setup checklist. Dispatch, client search, request review, quote editing, billing, weekly time, reporting and settings use the same navigation and controls on desktop and phone. [Approved Figma screens](https://www.figma.com/design/soTM44uL6wWD4aXhfORo0R/?node-id=17-47)

| Surface | Where to find the change |
| --- | --- |
| Office | `apps/web` opens at `/today`. The searchable client directory can show visits and balances when permitted. Request review sits alongside the queue. The report overview uses tenant reporting dates and keeps amounts in their original currency. |
| Field | `apps/mobile` opens on Today with Schedule, Clients, Timesheet and More in the dock. A visit has on-site and wrap-up views, plus a queue for work saved offline. The English and Spanish interfaces use bundled fonts. |
| Client Hub | `apps/portal` shows upcoming work, quotes, delivered invoices and payment status. A client can sign a quote or retry a declined payment. The business controls its branding and contact details. |
| Sites and booking | `apps/sites` uses Fieldwork controls for booking and chat. Published sites retain the business’s chosen colors, typography and content. |
| Franchise and operators | `apps/central` provides location switching and reporting. `apps/backoffice` provides bookkeeping, support and consent-scoped previews. Both adapt to narrow screens. |

Colors, typography, spacing, control sizes, fonts and shared controls live in `packages/ui`. Web apps import `@fsm/ui/fieldwork.css`. The native app imports `@fsm/ui/tokens` and `@fsm/ui/native-fonts`. Font licenses are included with the assets. [Shared UI package](packages/ui)

The reference supplies office, field and customer screens. Central, Backoffice and public booking apply the same system to their existing workflows. Customer communication uses the business’s configured contact options. Field wrap-up supports offline completion and authorized invoice collection. Live processor credentials and physical mobile-device certification remain separate verification work.

## Changes since the 407-ID checkpoint

| Area | Newly exercised IDs | What the workflows cover |
| --- | --- | --- |
| 11 · Expenses and profitability | OPS100 | Staff expense filters by worker, job, client, account and date, with matching detail and CSV. Paid Core accounts can access it with Bookkeeping. |
| 12 · Invoicing and receivables | FIN-030, FIN-035, FIN-049, OPS-SUP11, GAP-006 | Customer and document terms, invoice email/SMS delivery, overdue reminders, related-work attachments and effective-dated tax rates, groups and overrides. Issued invoices preserve their tax snapshots. |
| 13 · Payments | FIN-053, FIN-057, FIN-058, FIN-066, FIN-067, FIN-069, FIN-070, FIN-071 | Contact-owned saved cards, Plaid bank login, manual bank verification, approved check-image OCR, external payment recording, PDF receipts, allocation-level refunds and standard and instant payouts. |
| 14 · Customer communications | AP-105 | Verified inbound number routing between a human team and the entitled Receptionist. |
| 18 · AI Receptionist | AP-067, AP-068, AP-070, AP-071 | SMS conversations, published tenant knowledge, configurable voice and ambient audio, and verified existing-number call forwarding. |
| 19 · AI tools | AP-082, AP-084, AP-086 | Role-scoped business coaching, contextual list insights and support voice for field staff. |
| 22 · Accounting integrations | FIN-087 | Legacy QuickBooks sync and an eligible account’s cutover preserve its connection, mappings, acknowledged work and pending queue. |
| 25 · Integrations | AP-112, AP-116, AP-117, AP-118, AP-119, AP-123, AP-124, AP-128, AP-129, AP-130, AP-131, AP-132, AP-133, AP-136, GAP-003, GAP-004 | Zapier triggers and actions, Quo calling, CompanyCam photos, EagleView roof reports, ResponsiBid and CrewCal, Mailchimp audiences, Hatch, LoyalAs, Broadly, SendJim and NiceJob. Also scheduled CSV delivery and DocuSign agreements and change orders. |
| 26 · Developer platform | AP-139, AP-140 | Versioned GraphiQL developer sandbox, restricted private-app installations and independent marketplace publication review. |

## Verification

The December 7 verification covered the three tracks merged at `04da0ea`, through migration `252`. Each runtime, domain and worker test file ran against its own clone of a fresh WSL PostgreSQL database. The worker tests used Redis 7.4.2.

| Gate | Result |
| --- | --- |
| Source and architecture | The manifest matched both source inventories, covering 448 features in 29 areas. All 475 Python blueprint tests and nine SQL suites passed. All 185 migrations installed on PostgreSQL 16.16 with PostGIS 3.7.0 and pgvector 0.8.7. Replay applied zero. The catalog-generated ERD matched the checked-in diagram byte-for-byte, with 612 application tables and 1,821 foreign keys between public tables. |
| Dependencies and TypeScript | The frozen pnpm install passed and the audit reported zero advisories. All ten TypeScript checks passed across the root project, integration ports, policy, five Next.js apps and both mobile projects. |
| Policy, runtime and worker | All 19 policy tests and seven Redis worker tests passed. The runtime suite passed 379 tests across 124 files, and the domain suite passed eight across three files. The runtime total includes 13 production-hardening tests, five dispatch and business-unit tests, and four commercial project, call QA and replenishment tests. |
| Benchmark scenarios | All 12 numbered E2E files passed, with 19 tests. The separate T01–T12 parity file passed 21 tests. Both totals are included in the runtime count. |
| Design regressions | Dedicated checks exercise the default Today screen, role-restricted directory data, tenant-local conversion reporting, request filter persistence and payment decline and settlement. |
| Web applications | Optimized Next.js production builds passed for Web, Portal, Sites, Central and Backoffice on the combined checkout. |
| Browser workflows | Earlier Fieldwork verification passed all 58 registered Chromium workflows in 17 groups. Customers, dispatch, reporting, Backoffice, customer integrations and marketing tools passed on the final staff bundle. The other 11 groups passed on earlier integrated bundles with the same Portal, Sites, Central and Backoffice builds. |
| Mobile | The field gate passed both Chromium workflows on one Expo Web export. The field-day test verified that sign-out erases private drafts, offline reload restores a new draft, and queued photos and checklists reach the API on reconnect. The recovery test verified Spanish conflict resolution and one closed timer across midnight. Earlier releases verified iOS and Android Hermes exports and compiled the Android vehicle service and Stripe bindings. Physical devices, a linked iOS build and full Android native assembly remain open. |

The browser runs used the normal staff, customer, operator and franchise sign-in flows. The integrated runs include an invoice attachment travelling from staff upload to an authorized customer download, a scoped completed roof-report PDF, and the payment, scheduling and marketing flows. Signed callbacks and provider HTTP fixtures use local accounts and synthetic transactions.

The locale audit covered 471 mobile keys across 52 modules and 271 staff labels. The Spanish mobile dictionary contains 688 entries. Chromium exercised English and Spanish staff and Expo screens, including a new Spanish-language account and offline recovery.

## Benchmark acceptance tests

The numbered integration tests use disposable tenants, PostgreSQL transactions and local provider adapters. The field-day case also exercises a local SQLite store. Each case is linked below.

| Scenario | Workflow | Test |
| --- | --- | --- |
| E2E-01 | Lead attribution, duplicate matching, geographic rejection and availability | [Test](tests/runtime/e2e-01.test.ts) |
| E2E-02 | Quote options, gated reviews, deposit and consent | [Test](tests/runtime/e2e-02.test.ts) |
| E2E-03 | Progress billing, scope revision and partial-payment lock | [Test](tests/runtime/e2e-03.test.ts) |
| E2E-04 | Independent recurrence, automated charge failure and recovery | [Test](tests/runtime/e2e-04.test.ts) |
| E2E-05 | Dispatch disruption, routing and crew membership changes | [Test](tests/runtime/e2e-05.test.ts) |
| E2E-06 | Offline field capture and synchronization | [Test](tests/runtime/e2e-06.test.ts) |
| E2E-07 | Frozen labor costs, overtime and payroll lock | [Test](tests/runtime/e2e-07.test.ts) |
| E2E-08 | QBO and Xero export, reconciliation and recovery | [Test](tests/runtime/e2e-08.test.ts) |
| E2E-09 | After-hours Receptionist, booking, escalation and metering | [Test](tests/runtime/e2e-09.test.ts) |
| E2E-10 | Job closure, review eligibility, campaign targeting and referral credit | [Test](tests/runtime/e2e-10.test.ts) |
| E2E-11 | RBAC, AI and MCP permissions, deactivation and app revocation | [Test](tests/runtime/e2e-11.test.ts) |
| E2E-12 | Location royalties and CSV, vCard and PDF portability | [Test](tests/runtime/e2e-12.test.ts) |

## What remains

- **Private vendor contracts.** Wisetack financing, Deep Lawn measurement, Home Depot materials and Ply inventory need partner specifications, credentials and authenticated sandbox round trips. The repository identifies the missing evidence for each vendor. [Private provider register](architecture/private-provider-contracts.json)

- **Licensed integrations.** SendJim, Hatch and Broadly include configured Zapier handoffs. LoyalAs referral notifications can enter through Postmark and staff review. Direct LoyalAs account access remains unverified. ResponsiBid outbound contact updates require the company’s approved operation and field mapping. Acknowledgment by an intermediary proves acceptance there. Final delivery, licensed vendor billing and service-side processing require independent confirmation. [Marketing partners](architecture/partner-marketing.md) · [Hatch, LoyalAs and Broadly](architecture/customer-partner-integrations.md) · [EagleView and ResponsiBid](architecture/property-bids.md)

- **Live financial and communications rails.** Use approved merchant, banking, accounting, payroll and carrier accounts to test live authorizations, debit settlement, payout arrival, dispute outcomes, reconciliation, SMS deliverability and phone forwarding. The local banking tests use synthetic account data, signed simulated events and controlled provider responses. The check-scan test uses a generated image. [Bank verification](architecture/customer-bank.md) · [Financial services](architecture/financial-services.md) · [Voice and SMS](architecture/receptionist-runtime.md)

- **Devices and language.** Complete Android assembly with an installation of NDK 27.1.12297006 under accepted Android SDK terms, and link the iOS application with Xcode and CocoaPods. Physical iOS and Android devices, native Tap to Pay and reader hardware, CarPlay and Android Auto certification, camera capture and OS speech/locale dialogs need device or vendor acceptance. Spanish translation has measured coverage on the mobile workspace and selected staff workflows. Complete the remaining staff surfaces and review device/vendor dialogs with native speakers. The product continues to display names and other user-authored text as entered.

- **Feature depth.** Close the remaining subrequirements and extend acceptance evidence for each device, tier and supported country before claiming full parity. Individual proof limits and observations are recorded alongside the feature. The payout calendar currently includes published US bank holidays through 2030 and Canadian dates through 2027. [Feature evidence](architecture/runtime-evidence.json)

## Reproduce the local checks

Use Node 24, pnpm 11.25, Python 3.12 and Docker. The runtime uses PostgreSQL and Redis. Install FFmpeg with the flite speech filter, Poppler and Tesseract with English language data. Browser runs use Playwright Chromium. The initial dependency and image installations require registry access.

```sh
python3 -m venv .venv
. .venv/bin/activate
python -m pip install -r tools/requirements.txt -r tests/browser/requirements.txt
python -m playwright install chromium
pnpm install --frozen-lockfile
pnpm check:architecture
pnpm test:scenarios
pnpm check:core
pnpm test:browser
pnpm test:field-mobile
pnpm --filter @fsm/mobile test:browser
pnpm --filter @fsm/mobile test:invoice-signature
```

Start the local applications with `pnpm dev:workspace`. The launcher prints local addresses and the test sign-in details for its disposable database. See the [run instructions](README.md) and [mobile workspace](apps/mobile).

## Architecture and traceability

[Monorepo and service boundaries](architecture/system.md) · [Database migrations](db/) · [Physical ERD](architecture/relations.mmd) · [Policy matrix](architecture/authorization.json) · [Entitlements](architecture/entitlements.json) · [Event topics](architecture/events.tsv) · [Ambiguity decisions](architecture/resolutions.json) · [Acceptance register](tests/scenarios/acceptance.json)
