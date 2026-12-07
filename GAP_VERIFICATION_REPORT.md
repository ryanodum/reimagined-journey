# Independent Parity Verification & Gap Report (Jobber Plus + Housecall Pro MAX)

## Combined review remediation · December 7, 2026

The follow-up to merged main `42feca0` resolves all 11 mandatory findings, all three high-priority recommendations and the merge cleanup. The remediation commit is `2db4ad77516c45ecef4548c39650502f06219696`. The earlier audit below describes its original checkout.

| Finding | Verified change | Implementation | Regression |
| --- | --- | --- | --- |
| FP2-MF1 · G-05, G-17 | Email and verified SMS delivery, per-item rollback, and staff delivery warnings. | [Channels L37](packages/domains/src/customer-plan-notices.ts#L37) · [Savepoint L20](services/worker/src/memberships.ts#L20) · [Change order L351](packages/domains/src/change-orders.ts#L351) | [Test L65](tests/runtime/opus-remediation.test.ts#L65) |
| FP2-MF2 · G-07 | Recurring authorization excludes billed inventory movements. | [Authorized terms L53](packages/domains/src/recurring-billing.ts#L53) | [Test L133](tests/runtime/opus-remediation.test.ts#L133) |
| FP2-MF3 · G-07 | Change orders exclude truck-stock lines from the scope snapshot and protect those lines against direct edits. | [Scope L168](packages/domains/src/change-orders.ts#L168) | [Test L143](tests/runtime/opus-remediation.test.ts#L143) |
| FP2-MF4 · G-06 | Hub writes require a customer membership grant. Cancel and renewal preference changes bind request ID, contact and membership, with replay detection. | [Hub command L611](packages/domains/src/client-hub.ts#L611) · [Write policy L290](packages/policy/src/index.ts#L290) · [Shared transition L314](packages/domains/src/memberships.ts#L314) | [Test L223](tests/runtime/opus-remediation.test.ts#L223) |
| FP3-MF1 · G-08 | An active arrival share starts native background updates when permission and task support allow them. Visit state, assignment, expiry and device identity govern reporting. | [Background task L193](apps/mobile/src/field/location-driver.native.ts#L193) · [Observation L13](apps/mobile/src/field/arrival-location.ts#L13) · [Visit guard L342](packages/domains/src/service-notices.ts#L342) | [Test L390](tests/runtime/opus-remediation.test.ts#L390) |
| FP3-MF2 · G-08 | Public GPS uses a phone observation or an eligible Force installation with arrival sharing. Staff can omit the link and use their supplied ETA during a routing outage. | [Public position L1](db/257-opus-review-remediation.sql#L1) · [ETA L378](packages/domains/src/service-notices.ts#L378) · [Opt-in L511](packages/domains/src/service-notices.ts#L511) | [Test L247](tests/runtime/opus-remediation.test.ts#L247) |
| FP3-MF3 · G-19 | Cross-day moves require opt-in, eligible working time and a free interval. Each move increments the schedule revision, fires the existing reminder triggers and records the old and new dates. | [Default L31](apps/web/components/schedule/RoutePanel.tsx#L31) · [Availability L201](packages/domains/src/dispatch-routes.ts#L201) · [Audit L253](packages/domains/src/dispatch-routes.ts#L253) · [Time-off scenario L344](tests/runtime/fixpack3-gps-dispatch-crm.test.ts#L344) | [Test L266](tests/runtime/opus-remediation.test.ts#L266) |
| FP3-MF4 · G-37 | Reopening and repaying invoices includes source-table and line-only jobs. Repayment re-earns eligible voided completion commissions. | [Reversal L56](db/257-opus-review-remediation.sql#L56) · [Re-earning L73](db/257-opus-review-remediation.sql#L73) | [Test L289](tests/runtime/opus-remediation.test.ts#L289) |
| FP4-MF1 · G-24 | Deployment mode controls simulator configuration, provisioning, simulated calls, webhook verification and the staff selector. | [Provider L57](packages/domains/src/voip.ts#L57) · [Provisioning L110](packages/domains/src/voip.ts#L110) · [Selector L368](apps/web/components/VoipPanel.tsx#L368) | [Test L328](tests/runtime/opus-remediation.test.ts#L328) |
| FP4-MF2 · G-39 | Client history gates messages and deduplicates matched carrier call IDs. Production automation links require a configured Hub origin. | [History L336](packages/domains/src/crm-transfer.ts#L336) · [Deduplication L113](db/257-opus-review-remediation.sql#L113) · [Origin L147](services/worker/src/automations.ts#L147) | [Test L355](tests/runtime/opus-remediation.test.ts#L355) |
| FP4-MF3 · G-29, G-30 | The nine requested panels use the staff locale. Chromium checks all six added routes in Spanish. | [Memberships L43](apps/web/components/MembershipsPanel.tsx#L43) · [Inventory L57](apps/web/components/InventoryPanel.tsx#L57) · [Replenishment L28](apps/web/components/ReplenishmentPanel.tsx#L28) · [Business units L42](apps/web/components/BusinessUnitsPanel.tsx#L42) · [Dispatch L81](apps/web/components/DispatchProPanel.tsx#L81) · [Commissions L48](apps/web/components/CommissionsPanel.tsx#L48) · [Authenticator L7](apps/web/components/AuthenticatorSettings.tsx#L7) · [Insights L34](apps/web/components/BusinessInsights.tsx#L34) · [Site editor L14](apps/web/components/websites/SitePageEditor.tsx#L14) · [Chromium L119](tests/browser/enterprise_panels.py#L119) | [Test L406](tests/runtime/opus-remediation.test.ts#L406) |
| FP1-SF1 · G-01 | The location switch checks pending field work and payment intents before changing the session. The confirmation names the data that will be discarded. | [Guard L201](apps/mobile/src/transport.ts#L201) · [Switch L269](apps/mobile/src/transport.ts#L269) · [Confirmation L52](apps/mobile/src/LocationSwitcher.tsx#L52) | [Test L445](tests/runtime/opus-remediation.test.ts#L445) |
| FP1-SF2 · G-03 | Offline reversals identify the original journal and mapped payment. QuickBooks voids the receipt and Xero deletes its mapped payment. Unmapped or previously exported reversals requiring reconciliation enter manual review. | [Journal linkage L171](packages/domains/src/financial-lifecycle.ts#L171) · [Sync L508](packages/domains/src/accounting-sync.ts#L508) · [QuickBooks L705](packages/connectors/src/accounting.ts#L705) · [Xero L289](packages/connectors/src/accounting.ts#L289) | [Test L455](tests/runtime/opus-remediation.test.ts#L455) |
| FP1-SF3 · G-18 | The mobile billing tab loads invoice and recurring-schedule state. The issue command checks again under a job lock. | [Mobile guard L229](apps/mobile/src/field/VisitServices.tsx#L229) · [Billing state L326](packages/domains/src/financial-staff.ts#L326) · [Issue guard L373](packages/domains/src/financial-staff.ts#L373) | [Test L368](tests/runtime/opus-remediation.test.ts#L368) |

The merge cleanup removes the membership rewrite and client-directory fallback, validates IVR ring-group IDs before querying PostgreSQL, and draws the revenue map on a vector canvas when no tile URL is configured. [Directory L4](apps/web/app/(workspace)/clients/page.tsx#L4) · [IVR validation L724](services/api/src/receptionist.ts#L724) · [Map tiles L90](apps/web/components/BusinessInsights.tsx#L90)

### Combined verification

| Gate | Observed result |
| --- | --- |
| Disposable WSL database | PostgreSQL 16.16, PostGIS 3.7.0 and pgvector 0.8.7. All 190 migrations applied on the first run and zero on repeat. |
| Catalog ERD | The regenerated LF file matched the committed bytes. SHA-256 `2fe484e5f19926ca0d2604ca6bab049027255500222d23105624c2559aab515b`. |
| Architecture and authorization | 9/9 SQL blueprints and 475/475 Python blueprints. The simulator schema, repeated seed and simulator SQL checks passed. Both source inventories reconciled to 448 features in 29 areas. |
| Dependencies and compilation | Frozen pnpm install passed. Audit reported zero known vulnerabilities. All eight TypeScript targets passed, including mobile and the integration declarations. All five Next.js production builds passed. |
| Policy and workers | 19/19 policy tests and 7/7 worker tests with Redis 7.4.2. |
| Runtime and domain | 424/424 runtime tests in 129 files and 8/8 domain tests in three files, with zero skips or cancellations. Node totals include parent tests. |
| Included runtime suites | Opus remediation 16, Fix Packs 1–4 28, production hardening 13, ServiceTitan 9, audit waves A–C 37, waves 0–3 21, E2E-01–12 19 and T01–T12 21. These counts are included above. |
| Chromium and language | Both Expo field workflows and the enterprise panel script passed. The latter visited six additional routes in Spanish. The nine-panel assertion found zero missing literal translation keys. |
| Repository | Staged diff whitespace check passed. Migrations through 256 and the three protected feature and authorization manifests retain their baseline contents. |

The browser runs exercised Expo Web and local provider adapters. Locked-phone behavior on physical iOS and Android devices and settlement with live accounting and telephony accounts need device and provider acceptance.

**Audited Commit:** `9af6f94` (`main`)  
**Audit Date:** 2026-12-07  
**Method:** Four parallel independent, read-only code audits (`claudeAgent/claude-opus-5-5`, `high` effort) across all 12 Unified Parity Domains (DB migrations, domain logic, connectors, API resolvers/routes, worker consumers, and all 6 client apps: `apps/web`, `apps/portal`, `apps/sites`, `apps/central`, `apps/backoffice`, `apps/mobile`). No claims in [`PARITY_AUDIT.md`](PARITY_AUDIT.md) were accepted at face value.

---

## 1. Executive Verdict

**The backend architecture is genuinely strong, but `PARITY_AUDIT.md`'s flat `55/55 COMPLETE` overstates real-world, end-to-end user parity.**

- **What genuinely holds up end-to-end:** Multi-tenant PostgreSQL RLS isolation, immutable double-entry money ledger, centralized RBAC/policy engine, core CRM/properties/contacts/merge/CSV-vCard, public multi-page booking & Client Hub core, web single-option quoting & Kanban pipeline, core dispatch board/crews/recurring schedules/iCal, time/overtime/payroll/Gusto sync, job costing & daily profit digests, review requests/inbox/AI replies, single-invoice-guarded referrals, social/brand-kit/marketing calendar, AI Receptionist core (excluding IVR menu UI), 27 built-in reports + safe AI custom report builder, and Franchise Central + pre-tax royalties.
- **Where parity breaks down in practice (5 systemic patterns):**
  1. **One P0 Offline Data-Loss Bug:** In `apps/mobile/src/transport.ts:45-47` + `packages/domains/src/field-sync-store.ts:244-255`, **any HTTP 401 (including routine 1-hour session expiry)** triggers a full sign-out wipe, permanently deleting unsynced visit completions, notes, photos, and truck-stock deductions without warning.
  2. **Mobile App Parity Cliff (HCP MAX Dealbreaker):** `apps/mobile/src` is missing almost every Wave 0–3 capability: Good/Better/Best on-site signing (crashes/rejected by server because `selectedOptionId` is never sent), pricebook picker, equipment registry, memberships selling/viewing, creating invoices / editing job lines, chemical compliance logs, technician commissions ("my earnings"), and business-line VoIP calling.
  3. **Backend-Only, Unwired & Raw-UUID UIs:**
     - **Zero UI callers** despite working backend APIs: `bulkTagClients`, `recordEquipmentService`, `replaceTaxRate`/`retireTaxRate`, `configureGreetingMenu` (IVR keypad menus), `adjustStock`/job allocate-release.
     - **Missing from main navigation (`apps/web/components/Shell.tsx:26-40,173-202`):** Inventory, Replenishment, Business Units, Dispatch Pro, Commercial Projects, Service Plans/Memberships, Bookkeeping, and Financial Services.
     - **Raw UUID inputs required in staff UI:** Custom fields on quotes/invoices/members (`CustomFieldSettings.tsx:241-256`), Business Unit assignment (`BusinessUnitsPanel.tsx:231-254`), Dispatch Pro visit lookup (`DispatchProPanel.tsx:297`, read-only with no Assign button), and technician arrival photo (`RosterEditor.tsx:99-101`).
     - **Buried financial controls:** Refunds and Disputes exist only inside admin Settings → Accounting (`AccountingDashboard.tsx`), not on invoices/payments.
  4. **Incomplete End-to-End Business Loops:**
     - **Truck-stock deductions are never billed or job-costed** (`inventory_movements` is isolated from `job_lines`/`invoices`/`workforce-costs`).
     - **Membership benefit period is locked to billing cadence** (a monthly-billed HVAC plan with 2 annual tune-ups resets allowances every month), benefit-due reminders & renewal/dunning outbox events have **no delivery consumer**, and there is **no tenant-wide membership/past-due list** or Client Hub self-service.
     - **Native Change Orders notify nobody on send** (no email/SMS/outbox event), and the Job overview's "Change orders" link (`JobOverview.tsx:119`) still routes to legacy DocuSign instead of native Change Orders.
     - **Offline payments (cash/check) cannot be refunded, reversed, or voided**, trapping mis-recorded or bounced checks permanently on invoices.
     - **Live "On My Way" tracking link cannot be triggered from normal web/mobile UI** (`trackingMemberId` is never passed; SQL `fsm.live_arrival` requires Force telematics with no phone-GPS fallback; ETA is manually typed).
     - **Native VoIP is missing core daily-driver features:** no self-serve number search/purchase (env-var Twilio config), no hold/mute/transfer/DTMF keypad, inbound ring-group calls aren't recorded and saved recordings have no playback route, call-tracking attribution never flows to client lead sources or revenue reports, and calls don't appear in unified client history.
  5. **No Real-Time Push Channel (SSE / WebSocket):** VoIP Caller ID screen-pop only polls every 5s *while the user is parked on `/communications/phone`* (invisible on every other page), and the Shared SMS Message Center (`CommunicationInbox.tsx`) never auto-refreshes and has no nav unread badge.

---

## 2. Prioritized Master Gap Register

### P0 — Data Loss & Broken Critical Flows (Fix Immediately)
| ID | Domain | Finding | Evidence | Impact |
| --- | --- | --- | --- | --- |
| **G-01** | D06 | **Offline mobile queue wiped on 401 session expiry or sign-out** | `apps/mobile/src/transport.ts:45-47`, `packages/domains/src/field-sync-store.ts:244-255`, `apps/mobile/src/App.tsx:212-216` | Routine 1-hour token expiry silently destroys unsynced visits, notes, photos, and stock deductions. |
| **G-02** | D03 | **Mobile cannot approve Good/Better/Best quotes on site** | `apps/mobile/src/quotes.ts:22,124-144`, `packages/domains/src/quotes-approval.ts:157` | Mobile never sends `selectedOptionId`; server rejects approval (`"Choose one of the proposal options"`). |
| **G-03** | D08 | **Offline payments (cash/check/other) cannot be reversed or refunded, blocking invoice void** | `packages/domains/src/processor-settlement.ts:127-160`, `packages/domains/src/financial-lifecycle.ts:55-140` | A bounced or mis-recorded check permanently locks the invoice from voiding or correction. |

### P1 — High-Severity Parity Gaps (Contractor Week-One Dealbreakers)
| ID | Domain | Finding | Evidence |
| --- | --- | --- | --- |
| **G-04** | D05 | **Membership benefit period coupled to billing period** (monthly plan cannot have 2 annual tune-ups) | `packages/domains/src/memberships.ts:227-228` |
| **G-05** | D05 | **Membership benefit reminders & renewal/dunning outbox events have zero delivery consumers** | `packages/domains/src/memberships.ts:219,372-386`, `db/240-service-memberships.sql:64-80`, `services/worker/src/memberships.ts:10` |
| **G-06** | D05 | **No tenant-wide Memberships overview / past-due worklist, no Client Hub self-service, no Mobile selling/viewing** | `services/api/src/memberships.ts:26`, `apps/portal/components/Hub.tsx:613-616`, `apps/mobile/src` (0 hits) |
| **G-07** | D06 | **Mobile & web truck-stock deductions never create job/invoice lines or feed job costing** | `packages/domains/src/field-sync.ts:374-383`, `packages/domains/src/inventory.ts` (isolated from `job_lines`/`workforce-costs`) |
| **G-08** | D07 | **Live "On My Way" link unreachable from normal web/mobile UI; requires Force telematics (no phone-GPS fallback); manual ETA** | `services/api/src/service-notices.ts:135-141`, `apps/mobile/src/field/NoticeControls.tsx:92`, `db/168-integration-connectors.sql:208-222`, `apps/web/components/ProviderWorkspace.tsx:601` |
| **G-09** | D07 | **Dispatch live map shows only Force/FleetSharp/Azuga telematics, not technician phone GPS** | `packages/domains/src/partner-fleet.ts:9-14`, `apps/web/components/schedule/ScheduleMap.tsx:25` |
| **G-10** | D08 | **Refunds & Disputes buried in admin-only Settings → Accounting** (absent from Invoice/Payment views & mobile) | `apps/web/components/AccountingResolution.tsx:64-90`, `apps/web/components/AccountingDashboard.tsx:3,537` |
| **G-11** | D08 | **Tax rate replacement (`replaceTaxRate`/`retireTaxRate`) is backend-only (zero UI)** | `packages/domains/src/tax-settings.ts:141-161`, `apps/web/components/TaxSettings.tsx` |
| **G-12** | D01 | **Bulk client tagging (`bulkTagClients`) & tag filtering are backend-only; client tags read-only in UI** | `packages/domains/src/crm.ts:706`, `apps/web/components/Directory.tsx:35,77-83`, `ClientRecord.tsx:394-403` |
| **G-13** | D01 | **Equipment service logging (`recordEquipmentService`) has zero UI callers in web or mobile; no mobile equipment view** | `packages/domains/src/service-extensions.ts:111`, `services/api/src/jobs.ts:76,145`, `apps/mobile/src` (0 hits) |
| **G-14** | D01 | **Custom field values on quotes, invoices & members require pasting raw UUIDs in Settings** | `apps/web/components/CustomFieldSettings.tsx:241-256` |
| **G-15** | D03 | **Pricebook photos unwired in UI & quote picker** (`catalog_items.image_asset_id` omitted in `Pricebook.tsx:44` & `QuoteContent.tsx:127-145,375-397`) | `apps/web/components/Pricebook.tsx:44`, `apps/web/components/quotes/QuoteContent.tsx:127-145,375-397` |
| **G-16** | D03 | **Quotes have no expiration / "valid until" date** | `db/10-customer-sales.sql` (`quotes`), `packages/contracts/src/quote-proposal.ts` |
| **G-17** | D03 | **Native Change Orders send no customer email/SMS on send; job nav link routes to legacy DocuSign** | `packages/domains/src/change-orders.ts:316-326`, `apps/web/components/jobs/JobOverview.tsx:119` |
| **G-18** | D03/D06 | **Mobile field app missing core HCP/Jobber workflows:** Pricebook picker, invoice creation/job-line editing, equipment, memberships, chemical logs, native waivers, commissions | `apps/mobile/src` |
| **G-19** | D04 | **Route optimization limited to anytime visits within one worker & one day; no depot start/end; straight-line default** | `packages/domains/src/dispatch-routes.ts:62,138-206`, `packages/domains/src/dispatch-routing.ts:7-18,99-104` |
| **G-20** | D04 | **Business Units & Dispatch Pro UIs ask for raw UUIDs; Dispatch Pro not on dispatch board and has no Assign button** | `apps/web/components/BusinessUnitsPanel.tsx:231-254`, `apps/web/components/DispatchProPanel.tsx:297-338` |
| **G-21** | D06 | **Service agreements / waivers depend on DocuSign (no native waiver builder or mobile signing)** | `packages/domains/src/job-agreements.ts:14-24` |
| **G-22** | D08 | **Commercial project progress billing lacks Schedule of Values, per-line % complete, AIA G702/G703 PDF & remote lien-waiver signing** | `packages/domains/src/commercial-projects.ts:230-243`, `apps/web/components/ProjectsPanel.tsx:281-350` |
| **G-23** | D10 | **No real-time push (SSE/WebSocket):** VoIP screen-pop only polls on `/communications/phone`; SMS inbox never refreshes & has no nav unread badge | `apps/web/components/VoipPanel.tsx:75-80,212-237`, `apps/web/components/CommunicationInbox.tsx:102-131` |
| **G-24** | D10 | **VoIP lacks self-serve number purchase/porting, hold/mute/transfer/DTMF keypad, inbound ring-group recording, recording playback, and mobile calling** | `packages/connectors/src/telephony.ts:161-188`, `packages/connectors/src/voip.ts:8-84`, `services/api/src/voip.ts:102-110,155`, `apps/web/components/VoipPanel.tsx:168-188` |
| **G-25** | D10 | **IVR phone menu (`configureGreetingMenu`) is backend-only (zero UI); cannot route keypress to a ring group** | `db/40-engagement.sql:894-904`, `services/api/src/receptionist.ts:643-689` |
| **G-26** | D10 | **Call tracking attribution never copies to client lead source or feeds Lead Sources report; UTM fields omitted in UI** | `packages/domains/src/voip.ts:153-177`, `packages/domains/src/report-datasets.ts:196-197`, `VoipPanel.tsx:339-354` |
| **G-27** | D11 | **Website builder has Up/Down buttons only (no drag-and-drop), approximation preview (no tablet), and manual Google review picking** | `apps/web/components/SitePageEditor.tsx:62-72,166-185`, `WebsiteEditor.tsx:389-454` |

### P2 — Medium-Severity Gaps (Navigation, UX, Reporting & Integration Nuances)
| ID | Domain | Summary & Evidence |
| --- | --- | --- |
| **G-28** | Cross | **Main navigation (`apps/web/components/Shell.tsx:26-40,173-202`) omits links** to Inventory, Replenishment, Business Units, Dispatch Pro, Commercial Projects, Service Plans, Bookkeeping (`/bookkeeping` unlinked anywhere), and Financial Services. |
| **G-29** | Cross | **Spanish i18n (`t()`) missing** on new Wave 1–3 & Track 2–3 panels (`MembershipsPanel`, `InventoryPanel`, `ReplenishmentPanel`, `BusinessUnitsPanel`, `DispatchProPanel`, `ProjectsPanel`, `CallQaPanel`, `CommissionsPanel`, `VoipPanel`). |
| **G-30** | Cross | **No Chromium Playwright browser tests** for the new Wave 0–3 & Track 2–3 web panels (`tests/browser/`). |
| **G-31** | D01 | No interactive map/draggable pin on client/property (`PropertyAddressFields.tsx:93-95,186-197`); no property archive; no lead-source picker or management UI (`RecordEditors.tsx:31`); no tenant-wide expiring-warranties list; required unique serial blocks unserialized units. |
| **G-32** | D02 | Booking service area takes raw GeoJSON/bbox rather than map polygon drawing (`FormBuilderScheduling.tsx:32-50`); Wisetack consumer financing is simulator-only pending live vendor contract and customers can't initiate pre-qual directly from quotes/invoices. |
| **G-33** | D03 | Pricebook list cannot browse/filter by category (`Pricebook.tsx:582-625`); G/B/B editor preview mixes all tiers' lines (`QuoteEditor.tsx:460-477`); no video attachments; quote PDF omits line/gallery images (`quote-pdf.ts:68`); Change Order lines lack pricebook picker, cost field, and PDF export. |
| **G-34** | D04 | Dispatch drag-and-drop refuses crew & multi-worker visits (`DispatchBoard.tsx:248-251`); required skills aren't enforced on assignment (`dispatch-commands.ts`); no "Unscheduled" jobs queue. |
| **G-35** | D05 | Plan authoring only accessible inside a client record (`ClientRecord.tsx:409`), UI only shows Monthly/Annual; `expired` membership state is never transitioned by any worker. |
| **G-36** | D06 | PO "Send" only flips status (no PDF/email to vendor, `inventory.ts:521-537`); Replenishment runs are manual-only (no worker schedule); `adjustStock`/allocate-release missing from `InventoryPanel.tsx`; no SKU/barcode search; customer inspection/photo reports not shown in Client Hub. |
| **G-37** | D07 | GPS waypoints table-only (not on dispatch map); QBO Payroll commissions require manual CSV upload + no generic ADP/Paychex CSV or Xero Payroll; invoice-reversal commission retraction misses job-completion-triggered commissions (`db/249:62-75`); `CommissionsPanel` lacks filters/totals/export/links; tech avatar requires typing a raw asset UUID (`RosterEditor.tsx:99-101`). |
| **G-38** | D08/D09 | Job profitability breakdown absent on Job detail page (`JobRecord.tsx` only shows threshold warning); recurring job profit is 30-day rolling only; OCR extracts header fields only (no line items/tax split); Two-way QBO/Xero `accept_remote` fails on remote invoice/refund edits, import/backfill is QBO-only, no QBO Desktop; Bookkeeping categorisation/reconcile is managed Backoffice-only (no self-serve subscriber queue); Check scan is customer ACH onboarding (no office check-deposit workflow); no Bluetooth mobile card reader (Tap-to-Pay / internet reader only). |
| **G-39** | D10/D11 | VoIP calls & Receptionist calls omitted from unified client history (`db/228-z-history.sql:8-16`); Call QA has no recording/transcript player or AI scoring; Automation Builder is form-based with minor-unit cents input (`AutomationEditor.tsx:232-238`), only 8 AM/7 PM send hours, no "before" triggers (e.g. 3 days before visit/renewal), and only 3 template variables; Postcards are text-only with no visual preview or pre-send cost. |
| **G-40** | D12 | Admin web AI chat is read-only (`tools: []`, `staff-assistant.ts:223`); mobile voice CRUD uses fixed action picker rather than free-form NL intent parsing; Revenue heatmap draws circles on a blank canvas instead of map tiles (`BusinessInsights.tsx:31-94`); MFA is SMS-only (no TOTP authenticator app / passkeys); Developer API is GraphQL-only (no public REST API despite `PARITY_AUDIT.md` wording). |

---

## 3. Domain-by-Domain Verified Status vs. `PARITY_AUDIT.md`

| Domain | `PARITY_AUDIT.md` Claim | Independent Opus 5.5 Verdict | Primary Reason for Downgrade |
| --- | --- | --- | --- |
| **D01 — CRM, Properties & Equipment** | `COMPLETE` | **`PARTIAL_OR_UI_GAP`** | Bulk tagging/filtering & equipment service logging are backend-only; quote/invoice/member custom fields need raw UUIDs; no mobile equipment. |
| **D02 — Intake, Booking & Client Hub** | `COMPLETE` | **`MOSTLY_VERIFIED`** | Core flows end-to-end; minor gaps in map-drawn geofence UI & live Wisetack financing initiation. |
| **D03 — Pricebook, Proposals, Change Orders & Pipeline** | `COMPLETE` | **`PARTIAL_OR_UI_GAP`** | Mobile G/B/B approval broken & no pricebook picker; pricebook photos unwired; no quote expiry; Change Orders send no customer notice & job nav links to legacy DocuSign. |
| **D04 — Scheduling, Dispatch, Routing & Crews** | `COMPLETE` | **`PARTIAL_OR_UI_GAP`** | Route optimization anytime/single-day/single-worker/no-depot; crew drag-drop blocked; Dispatch Pro & Business Units use raw UUIDs & aren't on dispatch board. |
| **D05 — Service Plans / Memberships** | `COMPLETE` | **`PARTIAL_OR_UI_GAP`** | Benefit period tied to billing cadence; reminders & renewal/dunning events undelivered; no tenant-wide list, Hub self-service, or mobile view. |
| **D06 — Field Mobile, Offline, Checklists & Inventory** | `COMPLETE` | **`PARTIAL_OR_UI_GAP` (+ P0 bug)** | 401 wipes offline queue; truck-stock deductions unbilled/uncosted; DocuSign-only waivers; no mobile invoicing/chemicals/equipment; manual replenishment & no PO PDF/email. |
| **D07 — Time, GPS, Payroll & Commissions** | `COMPLETE` | **`PARTIAL_OR_UI_GAP`** | Live "On My Way" requires Force telematics & unreachable from UI; fleet map lacks phone GPS; no mobile commissions; commission list lacks filters/export. |
| **D08 — Billing Ledger, Progress, Payments & Financing** | `COMPLETE` | **`PARTIAL_OR_UI_GAP`** | Offline cash/check payments irreversible; refunds buried in admin settings; tax-rate replacement backend-only; commercial projects lack SOV/AIA G702-G703/waiver PDFs. |
| **D09 — Job Costing, OCR, Bookkeeping & 2-Way Sync** | `COMPLETE` | **`PARTIAL_OR_UI_GAP`** | Job profit hidden off Job page; QBO/Xero two-way cannot `accept_remote` invoices/refunds; Bookkeeping is Backoffice-only & unlinked in nav; OCR header-only. |
| **D10 — Native VoIP, SMS & Automations** | `COMPLETE` | **`PARTIAL_OR_UI_GAP`** | No SSE/WS live push for screen-pop or SMS inbox; no self-serve number purchase, hold/mute/transfer, inbound recording/playback, IVR menu UI, or mobile calling; call tracking disconnected from lead sources. |
| **D11 — Websites, Reviews, Referrals & Marketing** | `COMPLETE` | **`MOSTLY_VERIFIED`** | Reviews, referrals, social, brand kit & calendar verified end-to-end; website editor lacks drag-drop/tablet preview; postcards text-only with no preview. |
| **D12 — AI Suite, BI Reports, RBAC, API & Central** | `COMPLETE` | **`MOSTLY_VERIFIED`** | Reports (27), Custom Report Builder, MCP & Franchise Central verified; web AI read-only, mobile voice structured-only, SMS-only MFA, GraphQL-only (no REST API). |

---

## 4. Recommended Prioritized Remediation Roadmap

If we proceed to close these gaps, the highest-leverage sequence is:

1. **Fix Pack 1 (P0 Safety & Financial Integrity):**
   - Stop wiping offline mobile queue/drafts on 401 expiry (require re-auth in place; warn before destructive manual sign-out) (`G-01`).
   - Fix mobile Good/Better/Best `selectedOptionId` & tier display + mobile Pricebook picker (`G-02`, `G-18`).
   - Add offline payment reversal / bounced-check refund workflow + surface Refunds & Disputes directly on Invoice/Payment detail views (`G-03`, `G-10`).
   - Wire Tax Rate replacement UI (`TaxSettings.tsx`) & Job profitability card directly on `JobRecord.tsx` (`G-11`, `G-38`).
2. **Fix Pack 2 (Closing Broken End-to-End Business Loops):**
   - Decouple Membership benefit reset period from billing cadence + wire worker delivery for benefit-due reminders & renewal/dunning notices + add tenant-wide `/memberships` workspace & past-due list + `expired` state transition (`G-04`, `G-05`, `G-06`, `G-35`).
   - Convert truck-stock deductions into optional/automatic job material lines & job costing + add PO PDF/vendor email & scheduled replenishment worker (`G-07`, `G-36`).
   - Fix Change Order customer email/SMS notifications on send + fix `/jobs/[id]/change-orders` route to native Change Orders + add Quote Expiration date + wire Pricebook photos into `Pricebook.tsx` & `QuoteContent.tsx` (`G-15`, `G-16`, `G-17`).
   - Add phone-GPS fallback + real route ETA for "On My Way" live arrival link and wire `trackingMemberId` from mobile/web dispatch (`G-08`, `G-09`).
3. **Fix Pack 3 (UI Wiring, Navigation, Live Push & VoIP Usability):**
   - Add SSE/WebSocket live push for global VoIP Caller ID screen-pop alerts & real-time SMS inbox refresh + nav unread badge (`G-23`).
   - Add main-nav entries in `Shell.tsx` (`G-28`), replace raw-UUID forms with real pickers (Custom Fields on Quote/Invoice/Member, Business Units, Dispatch Pro on Dispatch Board with Assign button, Roster photo upload) (`G-14`, `G-20`, `G-37`), and wire `bulkTagClients` + `recordEquipmentService` + `configureGreetingMenu` IVR UI (`G-12`, `G-13`, `G-25`).
   - Complete VoIP daily-driver parity: inbound call recording + playback route, hold/mute/transfer/DTMF, call-tracking → lead-source attribution, and calls in unified client history (`G-24`, `G-26`, `G-39`).
4. **Fix Pack 4 (Mobile Field Parity & Enterprise Polish):**
   - Expand `apps/mobile` for HCP MAX field workflows: invoice creation/job-line editing, equipment list & service logging, membership viewing/selling, chemical compliance logs, native waivers, and technician "my commissions" (`G-18`, `G-21`, `G-37`).
   - Add TOTP MFA, REST API facade for HCP integrators, dollar-unit inputs in Automation Editor, and Chromium Playwright tests for the new Wave 0–3 / Track 2–3 panels (`G-29`, `G-30`, `G-39`, `G-40`).
