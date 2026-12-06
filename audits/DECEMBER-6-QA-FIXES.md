# December 6 end-to-end QA fixes

The December 6 audit exercised revision `9ff2ba4`. The identifiers below match its six functional bugs, ten workflow issues and three polish issues. The original observations describe the baseline. This register describes the changed behavior and the regression that exercises it.

| ID | Corrected behavior | Regression |
| --- | --- | --- |
| QA-01 | Office billing retains the command ID for an unacknowledged operation across same-tab reloads. The field app retains unresolved external payments in device storage scoped to the tenant, staff member and invoice. Acknowledged transfers and deliveries show success even when a subsequent balance refresh fails. An intentional new payment remains possible. | `tests/browser/billing_retry.py`, `tests/browser/financial_services.py`, `apps/mobile/tests/payment_retry.py` |
| QA-02 | The field editor validates note length offline. A previously queued invalid note can be repaired on-device, keeping its attachments and allowing later work for the same visit to replay. | `tests/runtime/field-device-state.test.ts`, `apps/mobile/tests/field-day.py` |
| QA-03 | Editing a resolved service address invalidates its coordinates. The customer resolves the new address or places a fresh pin before the service-area check can proceed. | `tests/browser/public_booking.py` |
| QA-04 | An empty appointment date has a valid search start, and the picker can finish searching for the next available date. | `tests/browser/public_booking.py` |
| QA-05 | Regional settings save changed fields with their expected previous values. Concurrent changes to different fields merge. A conflicting change to the same field prompts review. A stale finance or Regional settings form rejects a write if another tab has switched the active workspace or member. | `tests/runtime/core-http.test.ts`, `tests/browser/billing_retry.py`, `tests/browser/billing_workspace_switch.py` |
| QA-06 | Each batch email for a Hub-enabled recipient carries its own tenant and invoice. Its customer can sign in from a new browser context and open that invoice. A billing-only contact receives the invoice summary, the selected PDF and instructions for arranging payment. The Hub checks the recipient's access when issuing the link and again when serving the document. | `tests/runtime/e2e-03.test.ts`, `tests/runtime/client-hub.test.ts`, `tests/browser/invoice_checkout.py` |
| QA-07 | The public booking form restores its draft and the submitted receipt after reload. It retains the same request identity if a submission's acknowledgement is lost. Duplicated tabs can edit their own photos independently. | `tests/browser/public_booking.py` |
| QA-08 | Customers who open a consumed verification link get a replacement-link path. Verification tokens remain single use. Expired-session renewal preserves an authorized invoice destination. | `tests/browser/client_hub.py`, `tests/runtime/client-hub.test.ts` |
| QA-09 | The Hub records section navigation in the URL and restores it on reload and browser Back. A history load that encounters a signed-out session clears the prior customer's details. An initial session check preserves an email address the customer has started typing. | `tests/browser/client_hub.py` |
| QA-10 | When a connected refresh fails, the field app identifies the cached schedule as out of date and offers a retry. Actions requiring current server authority wait for revalidation. | `apps/mobile/tests/field-day.py` |
| QA-11 | Downloads, emailed CSVs and pagination use the last successfully applied report selection, including columns. Editing pending filters does not change what gets exported. | `tests/browser/reports.py` |
| QA-12 | Report navigation reflects the available tools. A dispatcher can reach the postal revenue report. Restricted custom reports, schedules and insights explain their access requirement on a direct visit. | `tests/browser/office_role_access.py`, `tests/runtime/workspace-home.test.ts` |
| QA-13 | Direct staff links to New Quote, Clients, Billing or Workspace Exports show the relevant restriction before loading data or presenting actions. | `tests/browser/office_role_access.py`, `tests/runtime/workspace-home.test.ts` |
| QA-14 | The security settings route handles a non-admin as a permission denial and preserves the administrator's access. | `tests/browser/office_role_access.py`, `tests/runtime/core-http.test.ts` |
| QA-15 | Central navigation and direct routes agree about financial, management and combined permissions. Restricted pages explain the requirement and link back to Overview. | `tests/browser/central.py` |
| QA-16 | Batch delivery identifies an invoice without an eligible billing email before submission and links to the client's Contacts section. It identifies recipients with email-only access before delivery. A mixed batch retains the invoices that still need a billing contact. Staff can still print invoices without email recipients. | `tests/browser/billing_pagination.py`, `tests/runtime/e2e-03.test.ts` |
| QA-17 | Billing sections and applied report selections use the URL, so reload and browser Back restore the working view. | `tests/browser/reports.py` |
| QA-18 | Deletion history displays the responsible member's name, distinguishes automated events and retains the underlying audit identifier. | `tests/runtime/e2e-11.test.ts`, `tests/browser/team_history.py` |
| QA-19 | The Office, Hub, Sites, Central, Backoffice and Expo web apps serve Fieldwork tab icons. | `tests/browser/app_icons.py`, `apps/mobile/tools/test-workspace.py` |

## Cross-role handoffs

A dispatcher can open the created job directly from the converted quote. The one-off visit form identifies the job's scheduling time zone. Field wrap-up explains when the office must issue an invoice, and offers payment collection only for eligible invoices. Field status, ETA messaging and timers follow the permissions and operations available on the visit.

The linked journey in `tests/browser/service_lifecycle.py` uses one new customer and four separate browser contexts. It follows the public request, staff quote, customer approval, assignment, field note and photo, visit completion, invoice delivery, customer payment and office reconciliation. Run `npm run test:service-lifecycle` to build the four participating apps, seed the dedicated roles and exercise the workflow against local email and payment simulators.

## Verification results

| Area | Observed result |
| --- | --- |
| Browser workflows | All 63 registered browser scripts passed across the test runs, including reruns after fixes. The separate cross-role lifecycle also passed. |
| Cross-role reconciliation | The customer approved and paid a $125 invoice. Office reconciliation found one allocation, a zero outstanding balance and matching $125 debit and credit entries. The four browser sessions recorded zero uncaught page errors. |
| Retry and concurrency | On a $120 invoice, a lost response and device restart left one $35 payment and an $85 balance. A concurrent tab and a stale open form added no payments. Deliberately recording a second $35 payment left $50. A form opened before a workspace switch received a conflict and neither workspace balance changed. |
| Domain, policy and worker | 273 runtime checks passed, including E2E-01 through E2E-12. All 19 policy tests and all 7 worker tests passed. |
| Schema and feature inventory | 475 blueprint tests passed. The manifest reconciled 448 features across 29 areas. The schema and migrations ran against a clean PostgreSQL 16 instance with PostGIS and pgvector. |
| Release builds | The five Next.js apps built. The Expo app exported for web, iOS and Android, and its 22 focused storage and language checks passed. |

Browser verification used Chromium, isolated test databases and local provider simulators. Physical handsets, live payment or messaging providers, and a production deployment were outside this run.

## Deployment

Apply `db/233-hub-invoice-return.sql` through `npm run db:migrate` before serving the updated API. It adds an optional invoice reference to passwordless grants. Existing grants continue to work. Historical invoices, payments and credits retain their original entries. Any duplicate transactions created before the fix require review against the original payment records.
