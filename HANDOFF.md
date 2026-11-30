# Field service platform handoff

The repository reconciles **448 feature IDs in 29 areas** against the supplied workbook and Markdown inventory. **407 IDs** have documented runtime behavior and **41 IDs** currently have architecture and test contracts only. Each runtime entry names the behavior exercised, its entry points, implementation files and tests. The benchmark-parity claim remains open.

## Verified deliverables

| Deliverable | Included work |
| --- | --- |
| Architecture and source reconciliation | PostgreSQL migrations and physical ERD, tenant RLS, PostGIS and pgvector, the policy and event catalogs, all 53 ambiguity decisions and all 448 source mappings. |
| Core field service workflows | Staff CRM and booking, Client Hub, proposals, separate recurring visit and billing schedules, route changes, offline field capture and workforce costing. |
| Money and accounting | Double-entry receivables, staged and recurring billing, invoice payments, account-specific ACH limits, one-way QBO and Xero synchronization, operator bookkeeping, and franchise royalties with location-level books. |
| Customer communications and growth | Stateful voice and SMS callbacks, branded published sites, review requests, campaigns, referral credits, marketing planning and request-to-quote drafting. |
| Data, integrations and administration | All 25 built-in report datasets, scoped CSV downloads and emailed snapshots, custom report access rechecks, scoped OAuth and MCP, support consent, and CSV/vCard/PDF portability. |

The acceptance tests exercise the application services with isolated tenants and real PostgreSQL transactions. External side effects use local adapters in these runs. Evidence also includes focused browser checks and provider transports exercised against controlled responses.

## Verification at handoff

- Both supplied sources reconciled to 448 distinct IDs across 29 areas. All 474 blueprint checks passed. The physical schema and tenant policies passed on PostgreSQL 16.9 with PostGIS 3.5.2 and pgvector 0.8.1.

- All 12 end-to-end scenarios passed together on the packaged 105-migration schema. The full runtime suite passed 166 tests across 77 files using seven disposable database batches. The initial shared database exhausted the loopback login allowance in six suites. Each batch now exercises the existing production login limits independently.

- All 19 policy tests passed. Core, staff web, Client Hub and mobile TypeScript checks passed.

- The PostgreSQL and Redis worker test passed on a fresh schema. Its fixture was updated to check immediate cancellation under a revoked grant, preservation of newly authorized work, replay after Redis loss, and a single consumer receipt. The worker test and TypeScript checks were rerun after that fixture change.

- Focused checks verified all 25 report datasets, CSV visibility after assignment changes, restricted support access, and per-member English and Spanish settings.

- Chromium checks verified supplier-line persistence in the staff quote editor, support consent and owner security, and the staff and Spanish Expo request-to-quote flows. Invoice attachment delivery and drawn invoice consent passed at the HTTP and database boundary.

- Staff preview and send, mobile-width customer confirmation, satisfaction score and comment, and saved contact preferences passed in Chromium using local delivery adapters.

- A fresh Chromium session verified franchise switching, permissions on the original business, per-location seats, and Spanish preference persistence across sign-out and sign-in. Names entered by customers kept their original spelling, and the other location retained its own language.

## Benchmark scenarios

| Scenario | Workflow exercised | Test |
| --- | --- | --- |
| E2E-01 | Lead intake and booking | [Test](tests/runtime/e2e-01.test.ts) |
| E2E-02 | Proposal options, price, deposit and signatures | [Test](tests/runtime/e2e-02.test.ts) |
| E2E-03 | Progress billing, deposit allocation and revision | [Test](tests/runtime/e2e-03.test.ts) |
| E2E-04 | Recurring service and billing, charge decline and recovery | [Test](tests/runtime/e2e-04.test.ts) |
| E2E-05 | Dispatch changes, route optimization and crew reassignment | [Test](tests/runtime/e2e-05.test.ts) |
| E2E-06 | Offline field day and reconnect | [Test](tests/runtime/e2e-06.test.ts) |
| E2E-07 | Profitability, overtime and payroll lock | [Test](tests/runtime/e2e-07.test.ts) |
| E2E-08 | Accounting sync and reconciliation | [Test](tests/runtime/e2e-08.test.ts) |
| E2E-09 | After-hours receptionist, booking and escalation | [Test](tests/runtime/e2e-09.test.ts) |
| E2E-10 | Review request, campaign and referral credit | [Test](tests/runtime/e2e-10.test.ts) |
| E2E-11 | Member, AI and MCP scopes and app revocation | [Test](tests/runtime/e2e-11.test.ts) |
| E2E-12 | Franchise royalties and data export | [Test](tests/runtime/e2e-12.test.ts) |

## Coverage by functional area

The final column lists every ID with no recorded behavioral pass. IDs with tests may still have additional benchmark requirements to verify.

| Area | Feature IDs | IDs with runtime evidence | IDs with design coverage only |
| --- | ---: | ---: | --- |
| 01 · Customer records | 21 | 21 | — |
| 02 · Intake and online booking | 15 | 15 | — |
| 03 · Client portal | 8 | 8 | — |
| 04 · Quoting and sales | 28 | 28 | — |
| 05 · Sales pipeline | 7 | 7 | — |
| 06 · Scheduling and dispatch | 17 | 17 | — |
| 07 · Jobs and visits | 9 | 9 | — |
| 08 · Mobile and documentation | 18 | 18 | — |
| 09 · Checklists and specialist work | 10 | 10 | — |
| 10 · Time and workforce | 15 | 15 | — |
| 11 · Expenses and profitability | 15 | 14 | OPS100 |
| 12 · Invoicing and receivables | 26 | 21 | FIN-030, FIN-035, FIN-049, OPS-SUP11, GAP-006 |
| 13 · Payments | 24 | 16 | FIN-053, FIN-057, FIN-058, FIN-066, FIN-067, FIN-069, FIN-070, FIN-071 |
| 14 · Customer communications | 18 | 17 | AP-105 |
| 15 · Automation | 4 | 4 | — |
| 16 · Websites | 10 | 10 | — |
| 17 · Marketing | 48 | 48 | — |
| 18 · AI Receptionist | 15 | 11 | AP-067, AP-068, AP-070, AP-071 |
| 19 · AI tools | 14 | 11 | AP-082, AP-084, AP-086 |
| 20 · Reporting | 25 | 25 | — |
| 21 · Team administration | 7 | 7 | — |
| 22 · Accounting integrations | 9 | 8 | FIN-087 |
| 23 · Managed bookkeeping | 12 | 12 | — |
| 24 · Financial services | 7 | 7 | — |
| 25 · Integrations | 32 | 16 | AP-112, AP-116, AP-117, AP-118, AP-119, AP-123, AP-124, AP-128, AP-129, AP-130, AP-131, AP-132, AP-133, AP-136, GAP-003, GAP-004 |
| 26 · Developer platform | 5 | 3 | AP-139, AP-140 |
| 27 · Security and account controls | 4 | 4 | — |
| 28 · Support and onboarding | 7 | 7 | — |
| 29 · Franchises and multiple locations | 18 | 18 | — |

## Remaining work

Complete and exercise the following source-defined capabilities through their normal application entry points. Their database, route, policy and intended test mappings are in the root manifest.

- **Expenses and profitability** — OPS100 Expense reporting.

- **Invoicing and receivables** — FIN-030 Editable payment terms and client defaults. FIN-035 Invoice email/SMS and client-hub delivery. FIN-049 Automated overdue invoice follow-ups. OPS-SUP11 Invoice related-work media suggestions. GAP-006 Tax rates, groups and property/document overrides.

- **Payments** — FIN-053 Saved payment methods and later charges. FIN-057 Bank login or manual bank details. FIN-058 ACH check-scan entry (experimental Lab). FIN-066 Offline/external payment recording. FIN-067 Digital payment receipts. FIN-069 Refund balance and batch-payment handling. FIN-070 Standard payout tracking. FIN-071 Instant payouts.

- **Customer communications** — AP-105 Inbound call routing for native SMS number.

- **AI Receptionist** — AP-067 AI text answering. AP-068 Receptionist knowledge setup. AP-070 Voice and call behavior controls. AP-071 Existing-number call forwarding.

- **AI tools** — AP-082 AI business coaching and content. AP-084 AI contextual business insights. AP-086 AI support voice for field staff.

- **Accounting integrations** — FIN-087 Legacy QuickBooks sync behavior.

- **Integrations** — AP-112 Zapier integration. AP-116 Quo call sync. AP-117 Quo click-to-call. AP-118 CompanyCam integration. AP-119 Eagleview measurement integration. AP-123 Mailchimp audience sync. AP-124 ResponsiBid quoting and CrewCal. AP-128 Hatch communication integration. AP-129 LoyalAs referral integration. AP-130 Broadly review integration. AP-131 SendJim direct-mail integration. AP-132 NiceJob Reviews and Referrals. AP-133 NiceJob Sites/Convert integration. AP-136 Scheduled report email delivery. GAP-003 Recurring service agreements through DocuSign. GAP-004 Change-order signatures through DocuSign.

- **Developer platform** — AP-139 API versioning and developer testing. AP-140 Private integrations and marketplace publishing.

## External and device verification

The direct private contracts for Wisetack, Deep Lawn, Home Depot and Ply remain unverified. Vendor specifications and onboarding documents were unavailable at handoff. Local financing, measurement, material lookup and inventory tests establish the local workflow boundaries. Public Stripe, accounting, communications and other provider transport tests do not exercise live merchant, payroll or lender accounts. See [private vendor requirements](architecture/private-provider-contracts.json), [financial services](architecture/financial-services.md) and [marketplace providers](architecture/marketplace-providers.md).

Physical iOS and Android devices, reader hardware, Tap to Pay entitlement, CarPlay / Android Auto certification, carrier deliverability and live bank settlement still need provider or device acceptance. Simulator and browser results identify the workflows already exercised.

Feature-specific work in progress and verification limits are recorded below.

- Finish customer-specific payment terms, individual invoice delivery, overdue follow-ups and tax configuration. Verify related-work suggestions, cross-tier attachment access, staff upload through the customer browser, and on-device invoice signature capture.

- Extend Spanish coverage beyond the verified settings, navigation, directories and arrival-window controls. Confirm team activity in both staff web and mobile and complete the GraphiQL browser checks.

- Implement scheduled report email delivery under AP-136 and finish the marketplace workflows listed above, including SendJim and NiceJob. Verify developer private-app publishing and review criteria through the full application flow.

- Run the complete web and mobile UI matrix against the packaged revision. Focused browser and Expo runs cover the specific interactions named in the evidence register.

- Complete the remaining per-feature acceptance criteria for IDs with partial proofs, and exercise each production adapter using its vendor sandbox or approved account.

## Reproduce the checks

Use Node 24, pnpm 11.25, Python 3.12 and a running Docker daemon. Install FFmpeg with the flite speech filter, Tesseract with English language data, and Poppler utilities for the voice and OCR tests. From the repository root run the following commands.

```sh
python3 -m venv .venv
. .venv/bin/activate
python -m pip install -r tools/requirements.txt
pnpm install --frozen-lockfile
pnpm run check:architecture
pnpm run test:scenarios
pnpm run check:core
```

Start the local applications with `pnpm dev:workspace`. The README gives the field app and browser test commands. Local test credentials and provider secrets are excluded from the archive.

[Feature manifest](parity-manifest.json) · [Architecture](architecture/system.md) · [Schema](db) · [Physical ERD](architecture/relations.mmd) · [Policy rules](architecture/authorization.json) · [Ambiguity resolutions](architecture/resolutions.json) · [Acceptance register](tests/scenarios/acceptance.json) · [Run instructions](README.md)
