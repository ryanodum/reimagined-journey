# Functional parity repair register

This register follows the 39 grouped findings from the audit of revision `cb525a1`. The numbers preserve their order. It also covers the two extension operations identified in the audit. The tests named below exercise the affected workflows. The feature manifest carries the implementation references and the scope of each feature’s proof.

## Office access and everyday operations

| Finding | Implemented behavior | Regression coverage |
| --- | --- | --- |
| 01 · Calendar access | Staff with schedule access receive their timezone and first weekday through dispatch. The calendar opens without permission to configure the account. | `core-http.test.ts`, `dispatch.py` |
| 02 · Quote deposits | A verified customer can pay an approved quote’s deposit through its enabled card or bank rail. Replayed provider events produce one deposit and one ledger posting. | `e2e-02.test.ts`, `invoice-rail.test.ts`, `quote_approval.py` |
| 03 · Recurring batch billing | Due manual periodic work appears in the batch queue. Issuance consumes its cycle and advances the billing date independently of visits. | `e2e-03.test.ts`, `e2e-04.test.ts` |
| 04 · Urgent receptionist alerts | A qualifying escalation queues an SMS to its designated staff recipient. Callback tasks remain available as a distinct action. | `e2e-09.test.ts`, `receptionist.py` |
| 05 · Staff text inbox | Office and phone open the newest messages, page back through older messages, search, manage read state, archive, restore and remove conversations. Reassignment rechecks the recipient. All-plan history shows authorized work links and recorded delivery states. | `communication-inbox.test.ts`, mobile `messages.py` |
| 06 · Local roster | Owners and permitted administrators manage a teammate’s role, explicit grants and activation from the roster. Deactivation retains the billed seat. | `team.test.ts`, `team_history.py` |
| 07 · Commercial administration | Owners can review and confirm changes to retail plans, term, billed seats and add-ons. Negotiated custom or bookkeeping prices require a current offer for the account. Concurrent updates detect superseded terms. | `team.test.ts`, `team_history.py` |
| 08 · Postal billing address | CRM stores a distinct billing address, preserves it through edits and renders it on financial correspondence. | `crm-history.test.ts`, `staff-browser.py` |
| 09 · SMS service actions | Receptionist can take an inquiry, book, and verify a customer before rescheduling or cancelling their work over SMS. New customers can confirm a numbered street-address match without supplying map coordinates. An out-of-area address can create an assigned callback. Repeated inbound callbacks retain the original action. | `e2e-09.test.ts` |

## Sales and finance

| Finding | Implemented behavior | Regression coverage |
| --- | --- | --- |
| 10 · Client financial context | Authorized staff see masked saved methods and separate currency balances on a client’s record. | `crm-history.test.ts`, `staff-browser.py` |
| 11 · Discount authoring | Quote, job and invoice pricing preserve percentage and fixed discounts and signed adjustment lines. The calculation follows tax-region discount order and reconciles stage totals and tax. | `e2e-02.test.ts`, `e2e-03.test.ts` |
| 12 · Proposal media | Staff can select an existing authorized client file for a web or phone proposal gallery. The customer receives only the media approved for the proposal. | `quote-media-access.test.ts`, `quote-mobile.py` |
| 13 · Mobile salesperson | Phone quote authoring exposes eligible salespeople and persists the selection. | `e2e-02.test.ts`, `quote-mobile.py` |
| 14 · Flexible booking | An unpinned customer slot can use any eligible available worker at final booking. Explicit worker selections remain binding. The property step waits for the selected address to resolve before advancing. | `e2e-01.test.ts` |
| 15 · Proposed installments | Staff can propose installments before approval. Customers can review them before signing, and conversion carries the signed terms into progress billing. | `e2e-02.test.ts`, `e2e-03.test.ts`, `quote_editor.py` |
| 16 · Draft invoices | The ordinary staff invoice directory includes draft invoices. Receivables and collection totals continue to use posted activity. | `billing-projection.test.ts` |
| 17 · Automatic bookkeeping | Eligible high-confidence bank classifications post once. Exceptions and low-confidence cases enter specialist review. Specialists can trace the original classification. | `bookkeeping.test.ts`, `book-rails.test.ts` |

## Dispatch, field work and regional settings

| Finding | Implemented behavior | Regression coverage |
| --- | --- | --- |
| 18 · Entire-team routes | A dispatcher can optimize eligible anytime routes for the entire team in one action and still select one worker. | `e2e-05.test.ts`, `dispatch.py` |
| 19 · Assessment labor | A time entry can reference an assessment and retain its attribution through clock-out and approval. | `e2e-07.test.ts` |
| 20 · Phone timesheet | Field staff can choose an entitled activity or timed unpaid break and receive a local reminder. | `e2e-07.test.ts`, `field-day.py` |
| 21 · Photo markup | Phone markup supports work records, quote photos, request photos and expense receipts. Source media is preserved and competing edits check revision. | `field-records.test.ts`, `field-day.py` |
| 22 · Checklist photo compatibility | Mobile capture prepares supported image bytes before upload and the server validates the actual format. | `field-records.test.ts`, `field-day.py` |
| 23 · Background mentions | A mention targets an authorized enrolled recipient device. Delivery checks current permissions and registration, tracks its receipt, and suppresses revoked subscriptions. | `field-records.test.ts` |
| 24 · Calendar week start | Regional settings control the first day in both the week and month grids. | `core-http.test.ts`, `team_history.py` |

## Reporting, AI, Marketplace and Central

| Finding | Implemented behavior | Regression coverage |
| --- | --- | --- |
| 25 · Reportable custom fields | Eligible custom definitions appear as selectable report columns for their applicable records and respect staff access. | `reports.test.ts` |
| 26 · Invoice and quote reports | The report datasets include the missing delivery, recipient, view and deposit information where applicable. Actual customer Hub views are recorded once. | `reports.test.ts`, `client-hub.test.ts` |
| 27 · Employee productivity | Employees with the same name keep separate totals. A reassigned visit preserves the original worker’s hours and share of revenue. An assessment contributes hours without adding a completed visit or revenue. | `reports.test.ts` |
| 28 · Cash tax and client balances | The reports expose their financial measures from recorded activity and keep currency and date meaning intact. | `reports.test.ts` |
| 29 · CSV report delivery | All 25 built-in reports can be requested as emailed CSVs. The worker enforces current report access and column visibility. | `reports.test.ts` |
| 30 · Mobile AI actions | A member can preview and confirm client and property edits and authorized human SMS. Execution rechecks consent and replay produces one effect. | `communication-inbox.test.ts`, `e2e-11.test.ts`, `assistant.py` |
| 31 · Developer app discovery | Approved developer listings appear in Marketplace with their metadata and authorization path. | `e2e-11.test.ts` |
| 32 · Central staff | Authorized head-office managers can inspect location membership and manage deactivation or reactivation within their scope. | `e2e-12.test.ts` |
| 33 · Operating profit flags | An eligible one-off job uses one valuation and threshold precedence across the job, Today, the report and the daily alert. Activity visibility follows cost permissions. | `e2e-07.test.ts`, `custom-reports.test.ts` |

## Marketing and AI

| Finding | Implemented behavior | Regression coverage |
| --- | --- | --- |
| 34 · Automated campaign duplication | The copy retains trigger and delay and starts as an inactive draft. | `marketing-campaign.test.ts` |
| 35 · Campaign rewrites | Staff can regenerate subject, body and CTA from an existing draft, select tone and length, and keep the audience and destination. A stale draft cannot overwrite a newer change. | `marketing-campaign.test.ts` |
| 36 · Website service pages | A business story can supply service names for individual pages. Explicit names take precedence. | `websites.test.ts` |
| 37 · Showcase scheduling | A calendar activity can use an existing approved showcase and its authorized media. Withdrawal cancels pending publication. | `marketing-studio.test.ts`, `marketing_studio.py` |
| 38 · Employee lookup | Admin business chat on web and mobile can look up authorized employees. The public MCP catalog keeps its existing scope. | `e2e-11.test.ts`, `assistant.py` |
| 39 · Receptionist history | The staff conversation view includes a summary alongside its outcome and transcript. | `e2e-09.test.ts`, `receptionist.py` |

Equipment service history now accepts a completed job or visit. A due, active maintenance membership advances its renewal date and emits one event per scheduled renewal. Retry and concurrency use a durable receipt. [Implementation](../packages/domains/src/service-extensions.ts) · [Renewal tests](../tests/runtime/membership-renewal.test.ts)

## Regression checks discovered during the repair

- Reassigning a scheduled visit preserved its original time entry but dropped that employee from productivity results. The report now attributes recorded hours and earned revenue to the worker who performed the visit. Assessment time contributes to total hours without creating revenue.
- The mobile Assistant retained an earlier CRM filter when switching to employee lookup. A spoken support request could also outrun enrollment. The production Expo journey now checks successive edits, employee lookup and enrolled support voice.
- The initial low-margin dashboard query evaluated all 255 active jobs in a 256-job test even with no enabled threshold. Selecting applicable and authorized jobs first reduced cost evaluations to zero in that account and to one with a single job-specific rule. The account-wide case still evaluated every eligible job. Queries that omit the flag list keep their previous GraphQL cost and skip its valuation entirely. [SQL plan regression](../tests/runtime/profit-flags-scope.test.ts)
- Connecting a new phone line could leave the previous line selected for routing. The settings screen now selects the ID returned by the connection operation. The browser regression configures the new line and checks the previous one.
- Billing delivery could advance the old invoice cursor during the search debounce. Changing the customer search now suspends the old rows and paging controls until the filtered page arrives. Existing selections across pages are preserved.
- A concurrent rebuild could truncate the feature manifest while an API or worker was opening it. The generator now publishes a complete replacement atomically. A reader that already opened the old file keeps that generation. [Publication regression](../tests/blueprint/test_manifest_publish.py)

## Verification

All 12 benchmark scenarios passed within the 270 runtime and domain checks. The release also passed 7 worker checks, 19 policy checks and 475 blueprint checks. The PostgreSQL suite passed all nine invariant scripts on both a fresh cluster and an upgraded database. The regenerated ERD matched the fresh database catalog, and the isolated simulator accepted a repeated seed.

Chromium passed all 60 registered desktop browser journeys and 12 phone workflows on production Expo web bundles. All five Next.js applications built successfully. Expo produced iOS, Android and web bundles. The final Office production build repeated the five billing journeys and the multi-number routing regression. [Verification inventory](evidence/functional-parity-revisions.json)

## Upgrade and operational scope

An installation at `cb525a1` has 14 additional SQL migration files. Run the repository migration command before starting the updated API and workers. The runner uses the complete filename to order migrations with the same numeric prefix and checks their digests. Manual periodic schedules receive due reminders, existing quotes keep the default card deposit setting and an empty installment proposal, and old messaging history receives a stable recorded time. Existing issued invoices and signed quote snapshots keep their original monetary values. The bookkeeping migration can enqueue eligible uncategorized history for classification. [Migration runner](../tools/migrate.ts) · [Bookkeeping changes](../architecture/managed-bookkeeping.md)

A populated upgrade rehearsal started with two signed PDFs and invoiced recurring work produced by the prior release. Both PDFs and their approval digests remained byte-identical. The old recurring period kept its original invoice. Concurrent preparation created one $92.50 draft for a separate due period. Running the migrations a second time applied zero changes. [Populated upgrade probe](../tests/fixtures/finance-parity-upgrade.ts)

Negotiated subscriptions use a tenant-bound offer issued from a signed commercial agreement. The operator command records the agreed terms. Customer-facing subscription administration accepts those terms. [Commercial offer command](../tools/issue-commercial-offer.ts)

The checks use PostgreSQL, Redis, local provider simulators, Chromium, and Expo. Live settlement, carrier delivery, native notification delivery, and physical device behavior require their respective environments.
