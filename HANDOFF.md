# Field service platform handoff

The platform maps **448 feature IDs in 29 functional areas** to the supplied workbook and Markdown inventory. Every ID now includes a runtime behavior, its implementation and test evidence. The previous checkpoint, `298edad`, had 407 such IDs. The 41 additions are listed below. All 53 documented source discrepancies have recorded design decisions.

**Production parity remains open.** Coverage here counts distinct feature IDs with tested behavior. A feature can contain multiple rules, user surfaces, devices or external delivery steps. The top-level API and route names describe the blueprint. The shipped entry points and the scope of each proof appear in `verifiedRuntimeSubset` in the [feature manifest](parity-manifest.json).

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

| Gate | Result |
| --- | --- |
| Source and architecture | Both inventories reconciled. All 474 blueprint checks passed. The frozen pnpm lock verified across 16 workspace projects. All 121 migrations installed on PostgreSQL 16.9 with PostGIS 3.5.2 and pgvector 0.8.1. The physical diagram records 558 tables and 1,623 foreign keys. |
| Core, policy and worker | Strict TypeScript passed. All 19 policy tests, 187 runtime and domain tests across eight disposable database batches, and the PostgreSQL/Redis worker test passed. |
| Benchmark scenarios | All 12 scenarios passed together. The runner reported 13 passing tests because the marketing suite includes an additional Google Business Profile transport assertion. |
| Final code changes | A separate run of 14 tests passed against the final billing, banking, media-access, roof-report and customer-partner changes. It includes permitted and denied attachment access across plan and add-on combinations. |
| Web applications | Optimized builds passed for staff, Client Hub, Sites, Central and Backoffice. The unchanged Sites, Central and Backoffice application sources, reachable shared code and package dependency snapshots were compared with their successful builds. |
| Browser workflows | All 54 registered Chromium scripts passed across 17 groups. Earlier production builds from this checkpoint covered the unaffected workflows. The final staff and Hub builds covered billing, marketplace and customer servicing. |
| Mobile | iOS and Android Hermes exports passed. Expo generated both native projects and resolved the vehicle and Stripe modules. The Android vehicle service compiled against SDK 37, and seven Stripe Terminal Kotlin sources compiled against the vendor artifacts. The CarPlay Swift sources passed syntax validation on Linux. Chromium exercised an offline Expo field day, cross-device quote editing and consent renewal, and drawn invoice consent. Full Android Gradle assembly stopped because the licensed NDK 27.1.12297006 was unavailable. A linked iOS build requires Xcode and Apple SDKs. |

The browser runs used the normal staff, customer, operator and franchise sign-in flows. The integrated runs include an invoice attachment travelling from staff upload to an authorized customer download, a scoped completed roof-report PDF, and the payment, scheduling and marketing flows. Signed callbacks and provider HTTP fixtures use local accounts and synthetic transactions.

The locale audit covered 407 mobile keys in 48 modules, a 598-entry Spanish mobile dictionary, and 262 staff labels in ten job and billing components. Chromium exercised English and Spanish staff and Expo screens, including team history with user-authored names retained.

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
