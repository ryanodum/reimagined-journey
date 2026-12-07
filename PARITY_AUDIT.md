# Field Service Platform — Jobber and Housecall Pro parity audit

## Combined remediation verification · December 7, 2026

Commit `2db4ad77516c45ecef4548c39650502f06219696` resolves the 14 follow-up findings on merged main `42feca0`. The combined run reconciled 448 benchmark features, applied 190 migrations with zero on repeat, and reproduced the LF catalog ERD. All 9 SQL blueprints, 475 Python blueprints, 19 policy tests, 7 Redis worker tests and 432 runtime/domain tests passed. The frozen install, zero-advisory audit, eight TypeScript targets, five production builds, two mobile Chromium workflows and enterprise Chromium script passed. The run used local providers and Expo Web. [Findings, test evidence and gate counts](GAP_VERIFICATION_REPORT.md#combined-review-remediation--december-7-2026)

## Wave 4 verification · 2026-12-06

All **55 capabilities** across 12 domains and **six structural foundations** are marked complete. All **12 lifecycle scenarios** passed against the API, PostgreSQL and local provider simulators. The generated manifest preserves all **448 benchmark features** in their original order. [Capability and foundation evidence](architecture/unified-parity.json) · [Generated manifest](parity-manifest.json)

| Verification | Result |
| --- | --- |
| Fresh PostgreSQL 16.16 with PostGIS 3.7.0 and pgvector 0.8.7 | 179 migrations applied, 0 pending on repeat. Generated catalog ERD matches the checked-in diagram. |
| SQL and Python blueprints | 9/9 SQL scripts and 475/475 Python tests passed. |
| Policy and worker suites | 19/19 policy tests and 7/7 worker tests passed with Redis 7.4.7. |
| TypeScript | Root, web, portal, sites, central, backoffice and integration declarations passed. Mobile also passed. |
| Waves 0–3 | 5/5, 4/4, 4/4 and 8/8 Node tests passed. |
| Existing E2E-01–E2E-12 | 12/12 scenarios, 19/19 Node tests passed. |
| T01–T12 | 12/12 lifecycles, 21/21 Node tests passed. The parity entry point reuses the underlying scenarios. |
| Offline regression coverage | 1/1 snapshot batching, 19/19 device state and 8/8 field record tests passed. |

The existing E2E files, Waves 0–3 and the parity suite also passed together on one database (61/61 Node tests, zero skipped). All three language coverage tests passed. One worker run timed out waiting for startup under concurrent load. The complete worker suite passed on an isolated rerun.

The migration replay used the same database. Bootstrapping a second database in a cluster that already has the `fsm_report_reader` role hits an existing role-creation conflict. The fresh-cluster run and the same-database replay both passed.

### Lifecycle evidence

Run the suite with `bash tools/core-database.sh test tests/runtime/parity-t01-t12.test.ts`. Each lifecycle has a named result in the [parity entry point](tests/runtime/parity-t01-t12.test.ts).

| Lifecycle | Result | Observed behavior |
| --- | --- | --- |
| T01 · Intake and booking | Pass | Branded intake rejects ineligible polygon and ZIP locations and offers a drive-time slot. The staff workflow matches and merges the duplicate customer. In the Hub, the customer confirms that job’s visit, sees the property equipment and reads the property inspection date on the delivered quote. [Scenario](tests/runtime/e2e-01.test.ts) |
| T02 · Tiered proposal | Pass | A categorized assembly enters a Good/Better/Best proposal. The customer selects a tier and add-on, sees financing terms, signs and pays the deposit. Conversion copies the winning lines into a job with versioned change orders. Staff margin projections follow role and price permissions. [Scenario](tests/runtime/proposal-membership-scenarios.ts) |
| T03 · Service membership | Pass | Enrollment bills the saved card. Renewal and recovery produce invoice and payment records. A repair quote receives the member discount. Completing tune-ups consumes the allowance and a further completion is rejected. [Scenario](tests/runtime/proposal-membership-scenarios.ts) |
| T04 · Progress invoicing | Pass | A paid deposit and the first paid milestone retain their original values. An approved scope increase reprices the remaining percentage and remainder milestones. Both are issued and checkout rejects a partial payment. [Scenario](tests/runtime/e2e-03.test.ts) |
| T05 · Dispatch and arrival | Pass | Seven-day routing reconciles fixed and anytime visits. A crew swap updates future assignments. The arrival link shows the assigned technician’s name, photo, bio, ETA and map coordinates and expires on a schedule revision. [Scenario](tests/runtime/e2e-05.test.ts) |
| T06 · Offline field work | Pass | A cached SQLite day survives restart. Replay uploads and annotates a photo, saves the checklist and timer, deducts the truck part once and completes the visit. A refreshed snapshot shows the reconciled quantity. [Scenario](tests/runtime/e2e-06.test.ts) |
| T07 · Job costing and payroll | Pass | Frozen labor, overtime and OCR-matched supplier costs feed job margin and alerts. Closing the job earns a gross-profit commission and a spiff. Confirming payroll locks the entries. [Scenario](tests/runtime/e2e-07.test.ts) |
| T08 · Accounting | Pass | QuickBooks and Xero reconcile the invoice, payment, tip, refund, fees and payout. One-way mode skips remote edits. Two-way mode resolves conflicts both ways and retries interrupted operations. [Scenario](tests/runtime/e2e-08.test.ts) |
| T09 · Calls and receptionist | Pass | An inbound call identifies the booked client, active job, open quote and outstanding balance. The scenario verifies voicemail transcription, after-hours voice and SMS booking, human escalation and missed-call SMS recovery. [Scenario](tests/runtime/e2e-09.test.ts) |
| T10 · Reviews and retention | Pass | Completed work triggers a throttled Google review request. A segmented SMS and postcard campaign respects STOP. The ledger records an earned referral credit applied to one invoice. [Scenario](tests/runtime/e2e-10.test.ts) |
| T11 · Permissions and AI | Pass | Owner, manager, configured dispatcher and technician accounts exercise equipment, inventory, commissions, pricing, memberships and phone permissions. AI and MCP enforce scope and deactivation revokes OAuth access. [Scenario](tests/runtime/e2e-11.test.ts) |
| T12 · Franchise and export | Pass | Central calculates pre-tax royalties for independent units. Commissions and memberships export as CSV and PDF. The workspace ZIP contains the seeded equipment, membership, stock, commission and call IDs. [Scenario](tests/runtime/e2e-12.test.ts) |

T06 required an additive migration for offline inventory receipts. The device queues photo annotations and part usage. Replay resolves uploaded assets, enforces the technician’s current permissions and records the inventory movement once. [Migration](db/246-offline-inventory.sql) · [Field workflow](tests/runtime/e2e-06.test.ts)

T11 represents a dispatcher with a manager account and explicit permission overrides. Payment, financing, accounting, telephony and marketing scenarios use local adapters. The checks exercise the API, workers and device store. Browser journeys, physical devices and live provider accounts are outside this verification run.

## Historical baseline and implementation plan

The following sections preserve the assessment of commit `63b256c` before Waves 0–4. Their inventory, gaps and workstation observations describe that baseline.

<details>
<summary>Read the original audit and execution plan</summary>

## 1. Executive Summary & Existing Repository Profile

This repository is **not** a thin prototype—it is an already-substantial, PostgreSQL-backed monorepo built to satisfy a 448-feature Jobber benchmark (`29` areas) with early extension tables for equipment, memberships, and purchase orders:

| Layer | Current Inventory |
| --- | --- |
| **Database (`db/`)** | `588` tables across `121+` ordered SQL migrations (PostgreSQL 16 + PostGIS + pgvector), tenant-isolated via composite keys and restrictive Row-Level Security (`db/99-isolation.sql`, `fsm.tenant_id()`). |
| **Backend Services (`services/`)** | `services/api` (Fastify + GraphQL Yoga, date-versioned API `/api/graphql/2026-11-01` + REST routes), `services/worker` (BullMQ + Redis + PostgreSQL durable outbox/receipts), `services/gateway`. |
| **Domain & Shared Packages (`packages/`)** | `packages/domains` (~190 TypeScript domain modules), `packages/connectors` (~48 dual-mode production/simulator adapters), `packages/policy` (centralized RBAC/entitlement/field-mask engine), `packages/contracts`, `packages/ui`, `packages/i18n`. |
| **Client Applications (`apps/`)** | `apps/web` (Next.js Office workspace), `apps/portal` (passwordless Client Hub), `apps/sites` (public booking, websites, arrival tracking), `apps/central` (multi-location/franchise Central), `apps/backoffice` (bookkeeping & support operator console), `apps/mobile` (Expo React Native + SQLite offline cache + vehicle/terminal modules). |
| **Automated Tests (`tests/`)** | 475 blueprint contract tests (`tests/blueprint/`), 19 policy tests (`packages/policy/test/`), 189+ runtime/domain tests including `e2e-01`–`e2e-12` (`tests/runtime/`), worker queue tests (`tests/worker/`), 60+ Chromium browser journeys (`tests/browser/`), and mobile tests (`apps/mobile/tests/`). |

### Where the Real Gaps Are
The codebase already achieves **deep Jobber parity** across CRM, booking, quoting optional items, dispatch/routing, offline field work, time/overtime/payroll, double-entry billing/progress invoicing/payments, bookkeeping, AI Receptionist, Copilot/MCP, reporting, RBAC, developer platform, and Franchise Central.

The primary parity gaps are concentrated in **Housecall Pro (HCP) flagship differentiators** and **Jobber + HCP union depth**:

- **Summary across 61 Unified Parity Capabilities:**
  - `COMPLETE`: **33**
  - `PARTIAL`: **21**
  - `MOCK_ONLY`: **0**
  - `MISSING`: **7** (Good/Better/Best multi-option proposals, Membership auto-discounts & benefit redemptions, Warehouse/Truck Stock inventory & low-stock alerts, Technician Commissions, Native VoIP/Ring Groups/Caller ID Screen-Pop/Voicemail Transcription, plus `T03` Membership E2E lifecycle)

---

## 2. Verification of the 5 Structural Foundations (+ Dual-Mode Adapters)

Before adding features, all five structural foundations required by the specification were audited directly against `db/`, `packages/`, and `services/`:

| # | Foundation | Audit Status | Verified Architecture | Required Refactor / Extension |
| --- | --- | --- | --- | --- |
| **F1** | **Immutable Money Ledger** | `COMPLETE` | [`db/30-finance.sql`](db/30-finance.sql) implements `chart_accounts`, `book_periods`, `journal_entries`, and `journal_lines` enforced by PostgreSQL triggers `guard_journal_header()`, `guard_journal_line()`, and deferrable `check_journal_sealed()`. Sealed journals are strictly append-only; balances are derived from ledger/allocations rather than mutable balance columns. | **Additive only:** add journal posting templates for membership auto-billing charges and technician commission accruals/payouts. No ledger rewrite needed. |
| **F2** | **Decoupled Schedules** | `COMPLETE` | [`db/20-field.sql`](db/20-field.sql) (`visit_patterns`, `billing_schedules`), [`db/141-recurring-billing.sql`](db/141-recurring-billing.sql), [`packages/domains/src/jobs-schedules.ts`](packages/domains/src/jobs-schedules.ts), and [`packages/domains/src/recurring-billing.ts`](packages/domains/src/recurring-billing.ts) independently schedule visits and billing cycles with separate cursors and idempotency keys. | **Extend to Memberships:** decouple membership billing renewals (monthly/annual auto-charge) from periodic maintenance entitlement reminders/redemptions. |
| **F3** | **Centralized Policy Engine** | `COMPLETE` | [`packages/policy/src/index.ts`](packages/policy/src/index.ts) evaluates `authorize()` / `authorizeNamed()` combining RBAC (`db/01-authorization.sql`), plan entitlements (`architecture/entitlements.json`), field projections (`cost`/`price`/`financial`/`internal`), and AI/MCP/preview/worker guards. | **Additive grants:** register named operations & `role_capabilities` for Equipment CRUD, Memberships, Internal Inventory/POs, Commissions, Native VoIP, Good/Better/Best Quotes, and Native Change Orders. Preserve existing 448-feature contract in `parity-manifest.json`. |
| **F4** | **Durable Event & Job Engine** | `COMPLETE` | [`db/00-core.sql`](db/00-core.sql) (`outbox_events`), [`services/worker/src/queue.ts`](services/worker/src/queue.ts) (BullMQ per-tenant queues, Redis relay/consumer, `FOR UPDATE SKIP LOCKED`, stalled-lock recovery, DLQ, durable receipts). | **Register new handlers:** membership renewal billing & benefit-due reminders, low-stock alerts, expanded automation triggers (`job`/`visit`/`payment`/`membership`), two-way accounting inbound pull, SMS/postcard drip steps, and commission accruals. |
| **F5** | **Multi-Entity Relational Graph** | `PARTIAL` | `clients` → `properties` → `contacts` / `property_contacts` / `contact_methods` are complete in [`db/10-customer-sales.sql`](db/10-customer-sales.sql). `property_equipment` & `equipment_history` exist in [`db/50-platform.sql`](db/50-platform.sql). | **Schema refactor needed:** (1) add `'date'` type to `custom_field_definitions` & `date_value` to `custom_field_values`; (2) enrich `property_equipment` with `equipment_type`, `notes`, `equipment_photos`; (3) add `living_area_sqm` (square footage) to `property_insights`. |
| **F6** | **Dual-Mode External Adapters** | `PARTIAL` | [`architecture/adapters.tsv`](architecture/adapters.tsv) & [`packages/connectors/src/`](packages/connectors/src/) implement 49 typed ports with `production` + `simulator` modes. | **Extend adapters:** add two-way delta pull + conflict simulation in `accounting.ts`; native VoIP human call/ring-group/voicemail-transcription simulation in `telephony.ts`; SMS campaign & direct postcard order dispatch adapters callable from unified Campaigns. |

---

## 3. Domain-by-Domain Parity Audit Matrix (12 Unified Domains)

### Domain 1: CRM, Multi-Property Graph & Customer Equipment
| ID | Capability | Status | Evidence | Concrete Gaps |
| --- | --- | --- | --- | --- |
| `D01-01` | Clients, 1:N properties, distinct billing vs service address, pins, merge, archive/restore | `COMPLETE` | `db/10-customer-sales.sql`, `packages/domains/src/crm.ts`, `tests/runtime/crm-merge.test.ts` | None. |
| `D01-02` | Multi-contacts, roles, per-contact email/SMS prefs, lead lifecycle, UTM, tags, CSV/vCard | `COMPLETE` | `packages/domains/src/crm-files.ts`, `tests/runtime/e2e-01.test.ts` | None. |
| `D01-03` | Typed custom fields (`text`, `number`, `area`, **`date`**, `dropdown`, `boolean`) | `PARTIAL` | `db/10-customer-sales.sql`, `db/108-custom-fields.sql`, `packages/domains/src/custom-fields.ts` | **`date` field type is missing** from DB CHECK constraint, `custom_field_values`, domain logic, reporting, and UI. |
| `D01-04` | Property Equipment / Asset Registry (HCP Parity) | `PARTIAL` | `db/50-platform.sql`, `db/232-extensions.sql`, `packages/domains/src/service-extensions.ts` | Only `recordEquipmentService` exists. Missing `equipment_type`, photo gallery linkage, full CRUD/list/retire APIs, warranty expiration filters, Web UI tab, Mobile field view, and Client Hub view. |
| `D01-05` | Property Enrichment (lot size, **sq ft**, year built, est. value) | `PARTIAL` | `db/10-customer-sales.sql` (`property_insights`), `packages/connectors/src/property.ts` | Missing structured `living_area_sqm` / square footage field on `property_insights` and adapter output. |

### Domain 2: Lead Intake, Online Booking & Client Self-Service Portal
| ID | Capability | Status | Evidence | Concrete Gaps |
| --- | --- | --- | --- | --- |
| `D02-01` | Multi-page branded request forms & direct online booking builder | `COMPLETE` | `packages/domains/src/intake.ts`, `packages/domains/src/booking.ts`, `apps/sites/components/booking-form.tsx` | None. |
| `D02-02` | Smart availability, PostGIS geo-fencing, drive-time slot recommendations | `COMPLETE` | `packages/domains/src/booking-routing.ts`, `tests/runtime/e2e-01.test.ts` | Add optional ZIP/postal allowlist alongside polygon geofence + membership priority-booking boost. |
| `D02-03` | Branded passwordless Client Hub & staff read-only preview delegate | `COMPLETE` | `packages/domains/src/client-hub.ts`, `packages/domains/src/wallet.ts`, `apps/portal/components/Hub.tsx` | Surface active memberships/benefits, assigned tech photo on upcoming visits, and Good/Better/Best proposal picker. |

### Domain 3: Visual Pricebook, Multi-Option Proposals & Sales Pipeline
| ID | Capability | Status | Evidence | Concrete Gaps |
| --- | --- | --- | --- | --- |
| `D03-01` | Visual Flat-Rate Pricebook (categories, photos, cost/markup, taxability, Service Assemblies) | `PARTIAL` | `db/10-customer-sales.sql`, `packages/domains/src/pricebook.ts`, `apps/web/components/Pricebook.tsx` | `catalog_items` lacks `catalog_categories` hierarchy/category FK and explicit default `taxable` boolean flag. |
| `D03-02` | **Good / Better / Best Side-by-Side Multi-Option Proposals** | `MISSING` | `db/10-customer-sales.sql` (only `quote_lines.is_optional` exists) | Needs `quote_options` table + `quote_lines.option_id` FK for mutually exclusive side-by-side tiers combined with optional add-ons, per-tier margin calculation, Client Hub/mobile side-by-side selector, PDF rendering, and winning-tier job conversion. |
| `D03-03` | Optional add-ons, templates, margin calculator, e-sign, deposits, salesperson attribution | `COMPLETE` | `packages/domains/src/quotes*.ts`, `tests/runtime/e2e-02.test.ts` | None. |
| `D03-04` | **Versioned Change Orders on Active Jobs** | `PARTIAL` | `packages/domains/src/job-agreements.ts` (DocuSign-only envelope) | Needs native `job_change_orders` & `job_change_order_lines` with structured price/line deltas, native Client Hub/on-site e-signature, and atomic job-line & progress-billing schedule recalculation on approval (with optional DocuSign sync). |
| `D03-05` | Visual Kanban Sales Pipeline, aging, tasks & conversion analytics | `COMPLETE` | `packages/domains/src/pipeline.ts`, `apps/web/components/Pipeline.tsx`, `tests/browser/pipeline.py` | None. |

### Domain 4: Scheduling, Dispatch, Routing, Crews & Recurring Work
| ID | Capability | Status | Evidence | Concrete Gaps |
| --- | --- | --- | --- | --- |
| `D04-01` | Dispatch board (Month, Week, Day, Timeline/Resource, Split Map, Backlog, Day Sheets) | `COMPLETE` | `packages/domains/src/dispatch*.ts`, `apps/web/components/schedule/*`, `tests/browser/dispatch.py` | None. |
| `D04-02` | Arrival windows, Find a Time, multi-day route optimization & service rounds | `COMPLETE` | `packages/domains/src/dispatch-routes.ts`, `tests/runtime/e2e-05.test.ts` | None. |
| `D04-03` | Multi-staff assignment & Named Crews propagating changes to future visits | `COMPLETE` | `db/120-current-crews.sql`, `tests/runtime/e2e-05.test.ts` | None. |
| `D04-04` | Multi-visit one-off & recurring/as-needed jobs with decoupled schedules & queues | `COMPLETE` | `packages/domains/src/jobs*.ts`, `tests/runtime/e2e-04.test.ts` | None. |
| `D04-05` | Outbound iCal/Google/Outlook calendar feeds | `COMPLETE` | `packages/domains/src/dispatch-exports.ts`, `tests/runtime/dispatch-exports.test.ts` | None. |

### Domain 5: Service Plans / Memberships (HCP Parity)
| ID | Capability | Status | Evidence | Concrete Gaps |
| --- | --- | --- | --- | --- |
| `D05-01` | Membership plan authoring (billing cadence, entitlements, category/global discounts, priority booking) | `PARTIAL` | `db/50-platform.sql` (`membership_offers`, `membership_benefits`) | Schema lacks discount mode (percent/fixed), category scoping, and priority flag; **zero domain/API/UI implementation**. |
| `D05-02` | Member enrollment, lifecycle (`active`/`past_due`/`expiring`/`canceled`), equipment link & auto-billing | `PARTIAL` | `db/50-platform.sql`, `db/232-extensions.sql`, `tests/runtime/membership-renewal.test.ts` | Missing `past_due`/`paused` states, `membership_equipment` join, auto-invoice & saved-method auto-charge on renewal, failed-payment recovery, API, Web UI, and Client Hub view. |
| `D05-03` | **Automatic Member Discounts & Benefit Balance Redemption on Visit Completion** | `MISSING` | `db/50-platform.sql` (`membership_redemptions` table unused) | Missing automatic member discount evaluation in quote/invoice pricing, benefit balance decrement upon visit completion, and automated maintenance visit-due reminders. |

### Domain 6: Field Mobile Execution, Offline Mode, Checklists & Inventory/POs
| ID | Capability | Status | Evidence | Concrete Gaps |
| --- | --- | --- | --- | --- |
| `D06-01` | Offline-first field workspace, SQLite cache & sync-status queue | `COMPLETE` | `packages/domains/src/field-sync.ts`, `apps/mobile/src/field/*`, `tests/runtime/e2e-06.test.ts` | None. |
| `D06-02` | Notes (`@mentions` + read receipts), photo markup annotation & semantic media library | `COMPLETE` | `packages/domains/src/field-records*.ts`, `packages/domains/src/media-library.ts` | None. |
| `D06-03` | Reusable checklists/forms, waivers & chemical/pesticide compliance logs | `COMPLETE` | `packages/domains/src/field-records-checklists.ts`, `packages/domains/src/field-records-chemicals.ts` | None. |
| `D06-04` | **Warehouse & Technician Truck Stock Inventory, Job Allocation/Deduction & Low-Stock Alerts (HCP Parity)** | `MISSING` | Only external supplier reservations (`supplier_offers`) exist | Missing `inventory_locations` (warehouse/truck), `inventory_stock_levels`, `inventory_movements`, low-stock alert notifications, job part deduction, and Web/Mobile truck stock UI. |
| `D06-05` | Vendor registry & Purchase Orders linked to vendors/jobs with receiving | `PARTIAL` | `db/50-platform.sql` (`purchase_orders`), `packages/domains/src/supplier-materials.ts` | Coupled to Home Depot/Ply connectors. Needs standalone `vendors` table, direct PO creation against internal catalog items, and receiving into internal warehouse/truck stock. |
| `D06-06` | Multi-language UI (EN/ES) & CarPlay/Android Auto bridge | `COMPLETE` | `packages/domains/src/vehicle.ts`, `apps/mobile/modules/fsm-vehicle/*`, `tests/runtime/language-coverage.test.ts` | None. |

### Domain 7: Time Tracking, GPS, Payroll Prep & Technician Commissions
| ID | Capability | Status | Evidence | Concrete Gaps |
| --- | --- | --- | --- | --- |
| `D07-01` | Manual/visit/offline timers, Crew Clock-in/out, geofence timers & GPS waypoints | `COMPLETE` | `packages/domains/src/workforce.ts`, `packages/domains/src/workforce-location.ts`, `tests/runtime/e2e-07.test.ts` | None. |
| `D07-02` | Live Fleet Map overlay & Uber-style "On My Way" customer arrival link | `PARTIAL` | `packages/domains/src/partner-fleet.ts`, `packages/domains/src/service-notices.ts`, `apps/sites/app/arrival/[token]/status.tsx` | Arrival link lacks assigned technician name/photo/bio and inline map preview. |
| `D07-03` | Activity categories, unpaid break timers & overtime rules (daily/weekly/double/7th-day) | `COMPLETE` | `packages/domains/src/workforce-payroll.ts`, `tests/runtime/e2e-07.test.ts` | None. |
| `D07-04` | Payroll prep, pay periods, tip splitting, reimbursements, paid lock & Gusto/QBO payroll sync | `COMPLETE` | `packages/domains/src/workforce-payroll.ts`, `packages/domains/src/workforce-qbo.ts` | None. |
| `D07-05` | **Technician Commission Rules (Flat, % Revenue, % Gross Profit, Tiered/Spiffs) & Payroll Integration (HCP Parity)** | `MISSING` | None (`0` files) | Needs `commission_rules`, `commission_tiers`, `commission_entries`, `payroll_extras.kind='commission'`, calculation engine on job completion/payment, payroll inclusion, Web UI, and Commissions report. |

### Domain 8: Billing Ledger, Progress Invoicing, Payments & Financing
| ID | Capability | Status | Evidence | Concrete Gaps |
| --- | --- | --- | --- | --- |
| `D08-01` | Standalone/job/consolidated/batch invoicing, terms, void/write-off, statements, credits, bulk allocations | `COMPLETE` | `packages/domains/src/financial-*.ts`, `tests/runtime/e2e-03.test.ts` | None. |
| `D08-02` | Progress invoicing, scope recalculation, discounts & tax profiles/overrides | `COMPLETE` | `packages/domains/src/financial-progress.ts`, `packages/domains/src/tax-settings.ts` | None. |
| `D08-03` | Cards, Apple/Google Pay, auto-pay, ACH/Plaid/check-scan, Tap to Pay, tips, refunds, payouts, disputes | `COMPLETE` | `packages/domains/src/invoice-checkout.ts`, `field-terminal.ts`, `customer-bank.ts`, `payment-payouts.ts` | None. |
| `D08-04` | Embedded Consumer Financing (pre-qual on quotes/invoices, completion-triggered funding) | `PARTIAL` | `packages/domains/src/money-services.ts`, `apps/portal/components/ConsumerFunding.tsx` | Surface instant monthly pre-qualification estimates on quotes & invoices before job creation. |

### Domain 9: Job Costing, Expenses, OCR & Accounting Sync
| ID | Capability | Status | Evidence | Concrete Gaps |
| --- | --- | --- | --- | --- |
| `D09-01` | Real-time job costing, frozen historical hourly labor costs & profit-threshold alerts | `COMPLETE` | `db/231-one-off-profit.sql`, `packages/domains/src/workforce-costs.ts`, `tests/runtime/e2e-07.test.ts` | None. |
| `D09-02` | Expenses, batch PDF supplier OCR, email-forwarding ingestion, receipt scan & PO/job matching | `COMPLETE` | `packages/domains/src/expense-*.ts`, `services/worker/src/expense-ocr.ts`, `tests/runtime/expense-intake.test.ts` | None. |
| `D09-03` | **Two-Way Accounting Sync (QBO + Xero)** with conflict resolution & optional one-way lock | `PARTIAL` | `packages/domains/src/accounting-sync.ts`, `packages/connectors/src/accounting.ts`, `tests/runtime/e2e-08.test.ts` | Currently one-way push (plus QBO initial import). Needs `sync_direction` (`two_way` \| `one_way_push`), inbound pull for QBO & Xero remote edits/payments, conflict queue (`accounting_sync_conflicts`), and resolution (`keep_local` / `accept_remote`). |
| `D09-04` | Bookkeeping bank feeds, categorization queue, reconciliation & P&L/BS/CF/TB statements | `COMPLETE` | `packages/domains/src/bookkeeping-*.ts`, `tests/runtime/bookkeeping.test.ts` | None. |

### Domain 10: Unified Communications, VoIP Phone & Workflow Automations
| ID | Capability | Status | Evidence | Concrete Gaps |
| --- | --- | --- | --- | --- |
| `D10-01` | **Native VoIP Calling, IVR Call Trees, Ring Groups, Real-Time Caller ID Screen-Pop & Voicemail Transcription** | `MISSING` | Only external Quo (`marketplace-calls.ts`) and AI Receptionist voice exist | Needs `voip_ring_groups`, `voip_ring_group_members`, `voip_calls`, `voip_voicemails`, `call_tracking_sources`; native inbound/outbound human call control, real-time Caller ID screen-pop API (client + active jobs + open quotes + derived AR balance), voicemail transcription, Web dialer/screen-pop UI, and simulator webhooks. |
| `D10-02` | Shared two-way SMS/MMS Message Center & unified client history | `COMPLETE` | `packages/domains/src/communications.ts`, `apps/web/components/CommunicationInbox.tsx` | None. |
| `D10-03` | Automated customer notices (booking, reminders, reschedule recalc, On My Way, follow-ups, surveys) | `COMPLETE` | `packages/domains/src/service-notices.ts`, `tests/runtime/service-notices.test.ts` | None. |
| `D10-04` | **Visual Custom Automation Builder (Full Trigger/Condition/Action Matrix)** | `PARTIAL` | `packages/domains/src/automations.ts`, `apps/web/components/AutomationEditor.tsx` | Expand beyond `quote`/`invoice` to `job`, `visit`, `payment`, `membership` triggers; add `value_threshold` condition; add `send_sms`, `remove_tag`, `create_task`, `update_stage`, `archive_stale` actions. |

### Domain 11: Websites, Reputation, Retention & Marketing Suite
| ID | Capability | Status | Evidence | Concrete Gaps |
| --- | --- | --- | --- | --- |
| `D11-01` | AI Website Builder, previews, embedded forms/reviews, subdomain/DNS & web chat | `COMPLETE` | `packages/domains/src/websites.ts`, `packages/domains/src/website-chat.ts` | None. |
| `D11-02` | Email, **SMS & Multi-Step Drip Campaigns** with segmentation, AI copy & attribution | `PARTIAL` | `packages/domains/src/retention-campaigns.ts`, `packages/domains/src/marketing-campaign-*.ts` | Add `channel` (`email` \| `sms` \| `postcard`) and `campaign_drip_steps` multi-step delayed execution with SMS opt-in/STOP compliance. |
| `D11-03` | Automated **Postcard / Direct Mail** triggers & campaigns | `PARTIAL` | `packages/domains/src/partner-marketing.ts` (SendJim partner only) | Add native postcard order & campaign channel with deterministic local simulator alongside SendJim adapter. |
| `D11-04` | Automated review requests, throttling, unified inbox with AI replies & competitor benchmarking | `COMPLETE` | `packages/domains/src/retention-reviews.ts`, `tests/runtime/e2e-10.test.ts` | None. |
| `D11-05` | Rewarded referrals (strict single-invoice accounting), social posting, showcases, Brand Kit & AI calendar | `COMPLETE` | `packages/domains/src/referrals.ts`, `packages/domains/src/marketing-*.ts`, `tests/runtime/e2e-10.test.ts` | None. |

### Domain 12: Native AI Suite, Reporting, RBAC, API & Multi-Location
| ID | Capability | Status | Evidence | Concrete Gaps |
| --- | --- | --- | --- | --- |
| `D12-01` | 24/7 AI Receptionist (Voice & SMS, KB, booking/reschedule/cancel, escalation, missed-call SMS, metering) | `COMPLETE` | `packages/domains/src/receptionist-*.ts`, `tests/runtime/e2e-09.test.ts` | None. |
| `D12-02` | Native AI Copilot (Admin Web/Voice + Request Quote Auto-Draft + Non-Admin Sandbox) & OAuth MCP | `COMPLETE` | `packages/domains/src/staff-assistant.ts`, `request-ai.ts`, `services/api/src/developer.ts`, `tests/runtime/e2e-11.test.ts` | None. |
| `D12-03` | Built-in reports, Insights KPIs, heatmap, revenue goals, scheduled reports & AI Custom Reports | `PARTIAL` | `packages/domains/src/report-datasets.ts`, `packages/domains/src/custom-reports.ts` | Add **`commissions`** and **`memberships`** built-in report datasets (expanding from 25 to 27 datasets) with CSV/PDF export. |
| `D12-04` | Security, RBAC, MFA/step-up, activity history, deletion audit log & portability export | `COMPLETE` | `packages/policy/src/index.ts`, `packages/domains/src/portability.ts`, `tests/runtime/e2e-11.test.ts` | Include equipment, memberships, inventory, and commissions in portability export. |
| `D12-05` | Developer Platform (versioned GraphQL/REST, rate limit, signed webhooks/DLQ, OAuth2 Marketplace) | `COMPLETE` | `packages/domains/src/developer-*.ts`, `db/50-platform.sql` (`revoke_member_connections`) | None. |
| `D12-06` | Multi-Location & Franchise Central + Pre-Tax Royalty Calculation Engine | `COMPLETE` | `packages/domains/src/central.ts`, `apps/central/*`, `tests/runtime/e2e-12.test.ts` | None. |

---

## 4. Foundational Refactor & Phase 2/3 Execution Plan

All schema additions will be shipped as **ordered, additive, tenant-fenced (RLS) SQL migrations** (`db/238-*.sql` through `db/246-*.sql`), preserving 100% compatibility with all existing migrations (`00`–`237`), PostgreSQL RLS invariants, and the 448-feature `parity-manifest.json` contract.

### Wave 0 — Foundational Schema & Policy Extensions (Before Domain Features)
1. **`db/238-foundational-crm-pricebook.sql`**:
   - Extend `custom_field_definitions.field_type` CHECK to include `'date'` and add `custom_field_values.date_value date` with strict type-exclusivity CHECK.
   - Extend `property_equipment` with `equipment_type text`, `notes text`, `updated_at timestamptz` and add `equipment_photos` (RLS-fenced).
   - Add `living_area_sqm numeric` to `property_insights`.
   - Add `catalog_categories` (hierarchical, RLS-fenced) and `catalog_items.category_id` + `catalog_items.taxable boolean NOT NULL DEFAULT true`.
   - Add `booking_forms.allowed_postal_codes text[]` for ZIP-based service-area eligibility fallback alongside PostGIS polygons.
2. **Policy & Role Capability Extensions**:
   - Add additive `role_capabilities` & `packages/policy/src/index.ts` named operations for `equipment`, `memberships`, `inventory`, `commissions`, `voip`, `change_orders`, and `quote_options`.

### Wave 1 — Sales Proposals, Change Orders & Memberships (Domains 1, 2, 3, 5)
3. **`db/239-proposals-and-change-orders.sql`**:
   - `quote_options` (Good/Better/Best mutually exclusive tiers per quote, `is_recommended`, `position`, `summary`), `quote_lines.option_id`, `quote_acceptances.selected_option_id`.
   - Native `job_change_orders` & `job_change_order_lines` (`draft` → `sent` → `approved`/`declined`/`void`), capturing signed revision digest, atomically mutating `job_lines`, and triggering `progress_contracts` recalculation.
   - Instant financing pre-qualification estimator helper surfaced on quotes & invoices.
4. **`db/240-service-memberships.sql`**:
   - Extend `membership_offers` (`discount_mode`, `discount_bps`, `discount_fixed_minor`, `discount_category_id`, `priority_booking`, `billing_interval`), `service_memberships` (`state` adds `'past_due'`, `'paused'`; `payment_method_id`, `auto_charge`, `past_due_since`), `membership_equipment` join, and `membership_benefit_reminders`.
   - Implement `packages/domains/src/memberships.ts`, API routes (`services/api/src/memberships.ts`), worker auto-billing & benefit-reminder handler (`services/worker/src/memberships.ts`), automatic member discount integration in `quote-pricing.ts` / `financial-invoices.ts`, visit-completion benefit redemption hook in `jobs-visits.ts`, plus Web & Client Hub UI.

### Wave 2 — Internal Inventory/POs, Commissions & Arrival UX (Domains 6, 7)
5. **`db/241-inventory-and-vendors.sql`**:
   - `vendors`, `inventory_locations` (`warehouse` | `truck`, optional `member_id`), `inventory_stock_levels` (`quantity_on_hand`, `reorder_point`, `reorder_quantity`), `inventory_movements` (`receive` | `transfer` | `allocate` | `deduct` | `adjust`), `inventory_alerts`, and `purchase_orders.vendor_id` + `destination_location_id`.
   - Implement `packages/domains/src/inventory.ts`, API, worker low-stock alerts, Web inventory/PO workspace, and Mobile truck-stock deduction.
6. **`db/242-technician-commissions.sql`**:
   - `commission_rules` (`flat` | `percent_revenue` | `percent_gross_profit` | `tiered` | `spiff`, scope by member/role/category/service), `commission_tiers`, `commission_entries` (linked to `job_id`/`invoice_id`/`payment_id`/`member_id`, immutable once included in a paid `pay_period_id`), and extend `payroll_extras.kind` CHECK to include `'commission'`.
   - Implement `packages/domains/src/commissions.ts`, payroll summary/approval integration, API, and Web UI.
7. **On My Way Arrival Enrichment**:
   - Extend `packages/domains/src/service-notices.ts` + `services/api/src/service-notices.ts` + `apps/sites/app/arrival/[token]/status.tsx` to return assigned tech display name, photo/avatar ref, and bio alongside live ETA/coordinates and inline map preview.

### Wave 3 — Two-Way Accounting Sync, Native VoIP, Automations & Multi-Channel Campaigns (Domains 9, 10, 11, 12)
8. **`db/243-two-way-accounting.sql`**:
   - Add `accounting_connections.sync_direction` (`two_way` | `one_way_push`), `last_pull_cursor`, and `accounting_sync_conflicts` (`local_snapshot`, `remote_snapshot`, `resolution`, `resolved_by`, `resolved_at`).
   - Implement inbound delta pull + conflict resolution in `packages/domains/src/accounting-sync.ts` and `packages/connectors/src/accounting.ts` for both QBO and Xero (with deterministic simulator conflict injection).
9. **`db/244-native-voip.sql`**:
   - `voip_ring_groups`, `voip_ring_group_members`, `call_tracking_sources`, `voip_calls` (inbound/outbound human calls, recording ref, attribution, linked client/request), `voip_voicemails` (audio ref + transcript).
   - Implement `packages/domains/src/voip.ts` (including real-time Caller ID screen-pop resolving client, active jobs, open quotes, and derived AR balance), dual-mode telephony adapter hooks, API routes, and Web screen-pop/dialer panel.
10. **`db/245-automations-and-campaigns.sql`**:
    - Expand `automation_definitions.trigger_object` (`quote`, `job`, `visit`, `invoice`, `payment`, `membership`), `automation_conditions.field` (`value_minor`), and `automation_actions.action` (`send_sms`, `remove_tag`, `create_task`, `update_stage`, `archive_stale`).
    - Expand `campaign_drafts` with `channel` (`email` | `sms` | `postcard`), add `campaign_drip_steps` & `postcard_orders` with deterministic local postcard simulator.
11. **Reporting & Portability Extensions**:
    - Add `commissions` and `memberships` datasets to `packages/domains/src/report-datasets.ts` (27 built-in reports) and include new domain records in `packages/domains/src/portability.ts`.

### Wave 4 — End-to-End Parity Verification Suite (`T01`–`T12`)
12. Build/extend automated integration verification tests proving all 12 real-world lifecycles (`T01`–`T12`) end-to-end against real PostgreSQL + PostGIS + local simulators (extending `tests/runtime/e2e-01`–`e2e-12` and adding dedicated `tests/runtime/parity-t01-t12.test.ts` / `e2e-membership.test.ts`).

---

## 5. Local Environment Readiness Check

During Phase 1 inspection of the current workstation, the following local runtime prerequisites were observed:
- **Node.js:** `v22.15.0` installed (`package.json` specifies `node >= 24`; native TypeScript execution in `services/api/src/main.ts` and `tools/migrate.ts` relies on Node 24 or `--experimental-strip-types`).
- **Package Manager:** `pnpm` is not yet activated on PATH (`corepack` is present; `node_modules/` is not yet installed).
- **Database / Cache:** Docker CLI `28.0.4` is installed, but the Docker Desktop Linux engine daemon is not currently running, and local `psql` is not installed.
- **Python:** Python `3.13.3` is installed; `.venv` with `tools/requirements.txt` (`openpyxl`, etc.) is not yet created. Note: 473 of 475 `tests/blueprint` assertions already pass out-of-the-box without `.venv` (only `openpyxl` import and Windows CRLF line-ending normalization in `test_features.py` failed).

</details>
