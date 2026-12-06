# Fieldwork reliability journeys

This register follows the overnight timer defect and the 18 additional journeys identified at revision `87b5207`. The tests used synthetic tenants, customers and money. Each row names the outcome a user can rely on and the test that exercises it.

## Field time and evidence

| Journey | Outcome checked | Regression |
| --- | --- | --- |
| Overnight visit timer | A technician can stop their own running visit timer offline after the date changes. Yesterday's cached visit stays closed to new work. Reopening SQLite and replaying twice produced one closed interval. Payroll assigned 15 minutes to each date for the ordinary 23:45–00:15 shift. Two separate daylight-saving tests checked actual elapsed seconds. | `tests/runtime/workforce-state.test.ts`, `apps/mobile/tests/field_recovery.py` |
| Dispatch reassigns work while the phone is offline | Reassignment prevents a queued note, photo or completion from changing the other technician’s visit. The original technician can review or discard the conflict. Work on an unaffected visit still synchronizes once. | `tests/runtime/e2e-06.test.ts` |
| Device storage fills during photo capture | The encrypted writer handles an interrupted chunk and recovers after abrupt process termination. Previously saved work survives. Reopening the filesystem and SQLite queue clears partial data. A retry produces one complete attachment. | `tests/runtime/mobile-photo-storage.test.ts` |
| Spanish offline recovery | From capture through offline relaunch, correction, retry and sync, the queue explains the outcome in Spanish. The technician’s text survives verbatim. The test also opens the overnight stop-only controls from Today and Timesheet. | `apps/mobile/tests/field_recovery.py` |

## Money and accounting

| Journey | Outcome checked | Regression |
| --- | --- | --- |
| Tap to Pay and Hub checkout compete for the final $45 | Whichever channel reserves the balance first wins. The competing channel cannot collect it a second time. Replayed callbacks leave one capture, payment, allocation and receipt and release the reservation. | `tests/runtime/field-terminal-callback.test.ts` |
| Three recurring periods are due at once | Two workers resume across leap February and a daylight-saving change. Staff see three distinct $120 invoices, newest first. Both billing contacts can open each paid invoice in the Hub. The contact who opted into receipts receives three emails with matching PDFs. The other receives zero. Worker restarts preserve those counts. Withdrawing payment authority stops automatic collection, closure prevents later issuance, and visits keep their own schedule. | `tests/runtime/e2e-04.test.ts` |
| The same processor payout arrives in the bank feed | An assigned bookkeeper can match the payout before closing. The fixture includes a separate $20 deposit and $67 net payout from $80 principal, $10 tip, $3 fee and $20 refund. Checking increases by $87, processor clearing returns to zero, $20 remains receivable and the $10 tip liability is preserved. Replayed notifications add no journals. | `tests/runtime/e2e-08.test.ts`, `tests/fixtures/payout-book-close.ts` |
| Xero accepts only part of a refund | The worker handles a rejected cash payment after a successful credit note, and a cash payment whose response was lost. The worker reads Xero’s durable credit-note and payment references after the provider key expires. A conflicting provider record requires accountant review. The stateful transport counted one credit note and one linked cash refund. | `tests/runtime/e2e-08.test.ts`, `tests/fixtures/xero-refund-recovery.ts` |

## Sales, access and communications

| Journey | Outcome checked | Regression |
| --- | --- | --- |
| Customer and field technician sign competing versions of the same proposal | Both requests target the same issued revision with different optional items. Testing both arrival orders produces one signed acceptance and one PDF. Retrying the winner preserves the deposit basis, total and lines used to create the job. | `tests/runtime/e2e-02.test.ts` |
| Customer merge with an open Hub session and unused invitation | A real default card on the secondary customer no longer blocks the merge. The existing session loses access on revalidation, the unused link fails, and a freshly invited copied contact cannot use the secondary wallet. Staff retain historical invoices. | `tests/browser/customer_handoffs.py`, `tests/runtime/crm-merge.test.ts` |
| Customer confirms after dispatch changes the time | A stale customer action cannot confirm the rescheduled visit. After refresh, the revised time needs its own confirmation and replay records that confirmation once. | `tests/browser/customer_handoffs.py` |
| Access changes with an invoice, report or prepared Central export open | Normal writes and downloads recheck current permissions. A disconnected branch disappears from authorized downloads, including files prepared before disconnection. Other authorized work remains available. | `tests/browser/office_live_access.py`, `tests/runtime/e2e-12.test.ts` |
| A franchise location changes owners | The current owner verifies their password and a short-lived emailed code bound to the session, location and intended successor. A successful transfer makes the former owner an administrator of that location. Retried confirmations produce one transfer and audit entry. Other locations retain their owners. | `tests/runtime/location-ownership.test.ts`, `tests/browser/office_live_access.py` |
| A person answers the Receptionist transfer | A repeated provider completion leaves a single answered handoff and usage record. The missed-call task and recovery message are suppressed. | `tests/runtime/e2e-09.test.ts` |
| Quote approval or unsubscribe while a campaign email is waiting | Both marketing consent and the original quote’s status are checked at delivery. A customer who approved after matching is skipped. A customer who unsubscribed is skipped. An eligible customer receives a single message after repeated drains. | `tests/runtime/engagement-followups.test.ts` |
| Paid-invoice follow-up | A payment through Hub checkout schedules the matching rule. The original recipient receives one follow-up on the original channel at 8 a.m. New York time seven local days later. The tag is applied once, with unpaid and nonmatching control invoices. | `tests/runtime/engagement-followups.test.ts` |

## Recovery and accessibility

| Journey | Outcome checked | Regression |
| --- | --- | --- |
| Restore after the processor accepted money | Restore a physical PostgreSQL backup to a named WAL point, replace Redis with an empty private instance, and reconcile the retained provider callback. The restored system processes one $37.50 payment and receipt, balanced entries and one outbox consumer receipt. Tenant boundaries and signed document checksums survive. | `tests/operations/recovery-drill.py`, `tests/operations/README.md` |
| An upgrade fails on populated historical data | The prior release still authenticates after the unsuccessful migration. Correcting the historical seat data and launching two waiting migration runners applies each pending migration once. A further run changes nothing. Two signed document checksums and a $120 payment survive. | `tests/operations/recovery-drill.py` |
| Keyboard and assistive technology | Keyboard dispatch edits assignment, time and duration and restores focus to the saved visit. In WebKitGTK at 207.36% native zoom, the customer can correct validation, reopen a booking receipt, give typed approval and open the signed PDF. Orca with eSpeak announced “Select a service to continue,” “Your appointment has been scheduled,” and “Your approval has been sent.” | `tests/browser/dispatch.py`, `tests/browser/customer_keyboard_webkit.py` |

## Verification results

The overnight timer and all 18 additional journeys passed. Different parts of a journey are tested where their outcomes can be observed. The phone test exercises the technician’s controls after an offline relaunch. The SQLite-to-payroll regression uses longer, controlled shifts to check each day’s allocation and actual elapsed time across both daylight-saving changes.

| Suite | Result |
| --- | --- |
| Runtime and domain | 285 distinct cases passed across 116 files, including all 12 benchmark scenarios. The initial full run covered 284 cases. Focused final runs covered the added legacy refund case and revised database error diagnostics. |
| Policy and durable workers | 19 policy tests and 7 PostgreSQL/Redis worker tests passed. |
| Browser workflows | All 65 registered Chromium scripts passed across the main applications. The separate four-role service lifecycle and keyboard-only WebKit journey also passed. |
| Field app | All 12 existing Expo web workflows and the new Spanish offline recovery workflow passed in Chromium. Expo exported for web, iOS and Android. |
| Schema and architecture | 475 blueprint tests passed. The manifest reconciled 448 IDs across 29 areas. Fresh PostgreSQL migration and schema assertions, core and field typechecks, and the architecture typecheck passed. |

The four-role lifecycle used the production application builds. The customer downloaded the PDF for a $125 payment. Its SHA-256 matched the receipt stored against the payment. The invoice had zero remaining due, one allocation and a two-line journal with $125 on each side. The browser reported zero page errors.

Two mobile workflows initially returned an unexpected HTTP 500, one during staff sign-in and one during the schedule read. Both passed on isolated reruns. A separate replay through two API processes with four concurrent clients produced 24 successful sign-ins and 192 successful schedule reads, with zero retries. The original failures predated the added diagnostics, and their cause remains unconfirmed. The API now identifies which database admission step failed without recording credentials or request contents. In the desktop sweep, a Playwright connection reset and a run served by an intermediate Office build both passed when repeated against the final build.

To repeat the four-role browser test, run `npm run test:service-lifecycle`. The WebKit regression documents its WebDriver, local TLS, display and Orca settings in `tests/browser/customer_keyboard_webkit.py`. For the database drills, follow `tests/operations/README.md` from a clone with the historical Git revision available.

## Deploying these changes

Run `npm run db:migrate` before starting the revised API and workers. The five migrations after the December 6 QA release add ownership verification, a bank-matching index, campaign source tracking, local simulator delivery evidence and a cutover for legacy Xero refunds. Migration 237 sends unresolved, unmapped production Xero refund exports from the old implementation to accountant review. For those records, confirm what already exists in Xero before booking an outstanding amount.

The restore drill started at historical revision `2a9f005` with 132 migrations. Two blocked migration runners advanced it to 170. One applied the remaining 38 and the other applied zero. A third invocation applied zero. In the separately restored local fixture, PostgreSQL became available after 6.64 seconds and the business reconciliation finished after 21.19 seconds. A deliberate post-cutoff commit was excluded. These are measurements on the synthetic fixture.

Browser interactions used Chromium and WebKitGTK. Physical phones were outside this run. The storage fault regression executed the production encrypted writer with file-backed SQLite and a Node filesystem adapter. Payment and messaging used local simulators, and Xero recovery used controlled HTTP responses.
