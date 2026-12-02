# Audit remediation

The two December 1 audits describe behavior at revision `2a9f005`. This register records the repair for each original finding and its permanent regression. The code and journey IDs stay separate where they describe the same issue. [Code audit](CODE-AUDIT.md) · [User journey audit](USER-JOURNEY-AUDIT.md) · [State transitions](../STATE-MACHINES.md#december-1-remediation-transitions)

## Code findings


### CRM, booking and quotes

| Finding | Repaired behavior | Regression |
| --- | --- | --- |
| SALES-01 | The committed booking rechecks the selected services under lock. Withdrawing a service removes it from the available choices and blocks an old selection. | [booking.test.ts](../tests/runtime/booking.test.ts) · [e2e-01.test.ts](../tests/runtime/e2e-01.test.ts) |
| SALES-02 | A quote uses the assembly’s component-derived selling price. Save, reload, preview and a later description edit preserve it. | [e2e-02.test.ts](../tests/runtime/e2e-02.test.ts) · [pricebook.py](../tests/browser/pricebook.py) |
| SALES-03 | Every item update checks its expected catalog revision in the write. A stale editor receives a conflict and the newer service price survives. | [quote-pricing.test.ts](../tests/runtime/quote-pricing.test.ts) |
| SALES-04 | The editor sends only the fields its member may change. A text-only line edit preserves restricted prices and costs. | [pricebook.py](../tests/browser/pricebook.py) · [quotes.test.ts](../tests/runtime/quotes.test.ts) |
| SALES-05 | Passwordless sign-in matches the eligible Hub contact’s effective email. Another contact’s secondary address cannot suppress that match. | [client-hub.test.ts](../tests/runtime/client-hub.test.ts) |
| SALES-06 | A directly booked job gives its won opportunity the booked selection’s value. Historical direct jobs can use their priced lines without changing the original close date. | [e2e-01.test.ts](../tests/runtime/e2e-01.test.ts) · [pipeline.test.ts](../tests/runtime/pipeline.test.ts) |

### Billing and bookkeeping

| Finding | Repaired behavior | Regression |
| --- | --- | --- |
| FIN-01 | A principal refund on a written-off invoice posts a supplemental write-off linked to the original. Reopening reverses both, keeping receivables consistent with the invoice. | [payment-servicing.test.ts](../tests/runtime/payment-servicing.test.ts) |
| FIN-02 | Voiding an installment makes the same stage eligible for a replacement invoice. The replacement records its predecessor and leaves the approved project total intact. | [e2e-03.test.ts](../tests/runtime/e2e-03.test.ts) |
| FIN-03 | A dated recurring invoice is identified from its own billing history. Editing today’s schedule cannot reclassify an earlier visit invoice as additional revenue. | [e2e-07.test.ts](../tests/runtime/e2e-07.test.ts) |
| FIN-04 | Voiding a synced invoice queues a revision against the mapped external invoice. An outstanding original export is allowed to finish before the void. | [e2e-08.test.ts](../tests/runtime/e2e-08.test.ts) · [accounting-connectors.test.ts](../tests/runtime/accounting-connectors.test.ts) |
| FIN-05 | Deposit application and release export as separate journals with their own signed amounts, posting dates and identifiers. | [e2e-08.test.ts](../tests/runtime/e2e-08.test.ts) |
| FIN-06 | A refund of unused deposit credit debits deposit liability in the accounting export. Allocation refunds still affect receivables. | [e2e-08.test.ts](../tests/runtime/e2e-08.test.ts) |
| FIN-07 | Removing an unposted bank item resolves its linked question with a recorded reason. A posted removal still requires review. | [bookkeeping.test.ts](../tests/runtime/bookkeeping.test.ts) · [bookkeeping.py](../tests/browser/bookkeeping.py) |
| FIN-08 | Review can release an old match and bind a corrected journal line in one transaction. The prior match remains in history and the replacement must agree with the bank record. | [bookkeeping.test.ts](../tests/runtime/bookkeeping.test.ts) |
| FIN-09 | A restored institution record clears the removal flag. Review uses the latest amount and date before proposing a correction or reversal. | [bookkeeping.test.ts](../tests/runtime/bookkeeping.test.ts) |
| FIN-10 | Each invoice has its own cash-entry draft. Duplicate clicks and retries reuse the command identity, and acknowledgment clears the completed slip. | [billing.py](../tests/browser/billing.py) |

### Support, reporting and staff drafts

| Finding | Repaired behavior | Regression |
| --- | --- | --- |
| OPS-01 | Assigned support cases page past the newest 500. A specialist can also open an older authorized case directly. | [support-security.test.ts](../tests/runtime/support-security.test.ts) |
| OPS-02 | Client creation falls on its local reporting date in the tenant’s timezone, including timestamps near midnight. | [reports.test.ts](../tests/runtime/reports.test.ts) |
| UI-01 | Leaving an edited quote offers a save, discard or stay choice. Campaign edits survive section changes, Back and reload within the authorized member’s browser session. | [quote_editor_recovery.py](../tests/browser/quote_editor_recovery.py) · [retention.py](../tests/browser/retention.py) |
| UI-02 | Changing dates or locations invalidates the displayed royalty statement. The new result identifies its calculated scope. | [central.py](../tests/browser/central.py) · [e2e-12.test.ts](../tests/runtime/e2e-12.test.ts) |

### Field app

| Finding | Repaired behavior | Regression |
| --- | --- | --- |
| FIELD-01 | The device saves unqueued visit notes and attachments by member, workspace and visit. Queueing consumes that draft atomically. | [field-device-state.test.ts](../tests/runtime/field-device-state.test.ts) · [field-day.py](../apps/mobile/tests/field-day.py) |
| FIELD-02 | The authorized day snapshot includes existing visit notes and checklist media references. The device stores bounded previews for disconnected viewing and clears inaccessible records. | [e2e-06.test.ts](../tests/runtime/e2e-06.test.ts) · [field-device-state.test.ts](../tests/runtime/field-device-state.test.ts) |
| FIELD-03 | Compaction bounds settled command history and removes unreferenced remote-photo mappings while preserving pending operations and locally required state. | [field-device-state.test.ts](../tests/runtime/field-device-state.test.ts) |
| FIELD-04 | Offline Quotes explains its connection requirement, hides unavailable creation and offers a path back to cached work. | [field-day.py](../apps/mobile/tests/field-day.py) |
| FIELD-05 | The field workspace restores the scoped client search and active Timesheet view across navigation and reload. | [field-day.py](../apps/mobile/tests/field-day.py) · [field-device-state.test.ts](../tests/runtime/field-device-state.test.ts) |
| FIELD-06 | The field web proxy cancels interrupted streams and handles upstream deadlines per request. Subsequent requests can still use the same process. | [field-proxy-state.test.ts](../tests/runtime/field-proxy-state.test.ts) |

### Engagement and publishing

| Finding | Repaired behavior | Regression |
| --- | --- | --- |
| ENG-A01 | Activation excludes earlier job closures. The first eligible review ask reserves the client’s six-month window at dispatch, including when older jobs are queued together. | [e2e-10.test.ts](../tests/runtime/e2e-10.test.ts) · [engagement-upgrade.sql](../tests/fixtures/engagement-upgrade.sql) |
| ENG-A02 | Allowance cycles use the original subscription anniversary and clip it to each month’s last day. A short February does not shift March’s renewal. | [receptionist-cycle.test.ts](../tests/runtime/receptionist-cycle.test.ts) |
| ENG-A03 | The worker commits the delivery claim before sending. A timeout or interrupted acknowledgment leaves an uncertain delivery for a signed callback to resolve under the original message ID. | [e2e-10.test.ts](../tests/runtime/e2e-10.test.ts) · [engagement-upgrade.sql](../tests/fixtures/engagement-upgrade.sql) |
| ENG-A04 | Delivery and reminders check that the originating job closure is current. Reopening cancels the obsolete ask and leaves a later closure eligible. | [e2e-10.test.ts](../tests/runtime/e2e-10.test.ts) |
| ENG-A05 | A permanent moderation error, or exhaustion of four transient attempts, ends the pending release with actionable feedback. The live release stays published and staff can submit a new draft. | [websites.test.ts](../tests/runtime/websites.test.ts) · [engagement-upgrade.sql](../tests/fixtures/engagement-upgrade.sql) |

### Developer API, workers and connectors

| Finding | Repaired behavior | Regression |
| --- | --- | --- |
| PLAT-01 | Customer change requests, staff archives and an authorized automation archive emit the documented quote events. Command replay preserves one delivery per transition. | [e2e-02.test.ts](../tests/runtime/e2e-02.test.ts) · [automations.test.ts](../tests/runtime/automations.test.ts) |
| PLAT-02 | Malformed accounting acknowledgments enter the provider retry path, allowing later work and callbacks for the tenant to proceed. | [platform-reliability.test.ts](../tests/runtime/platform-reliability.test.ts) · [e2e-08.test.ts](../tests/runtime/e2e-08.test.ts) |
| PLAT-03 | Both HTTP database pools handle retired idle connections and establish fresh connections on subsequent requests. | [api-pools.test.ts](../tests/runtime/api-pools.test.ts) |
| PLAT-04 | Queue downtime backs off valid events without exhausting the invalid-event budget. The upgrade reopens eligible unconsumed historical events, preserving existing receipts. | [delivery.test.ts](../tests/worker/delivery.test.ts) · [outbox-upgrade.sql](../tests/fixtures/outbox-upgrade.sql) |
| PLAT-05 | Disabling a webhook preserves its history and frees the topic and address for a new active subscription. | [e2e-11.test.ts](../tests/runtime/e2e-11.test.ts) |
| PLAT-06 | The cost calculation uses the selected operation, resolved list limits and export fragments. The response headers reflect the requested page size. | [platform-reliability.test.ts](../tests/runtime/platform-reliability.test.ts) · [e2e-11.test.ts](../tests/runtime/e2e-11.test.ts) |
| PLAT-07 | A developer query takes a shared workspace lock. Normal readers can proceed together while writes retain their serialization boundary. | [e2e-11.test.ts](../tests/runtime/e2e-11.test.ts) |
| PLAT-08 | A rotated provider credential commits independently before downstream payroll work. Retrying a failed Gusto operation uses the replacement token. | [platform-reliability.test.ts](../tests/runtime/platform-reliability.test.ts) |
| PLAT-09 | The launcher and relay accept the same tenant assignment list. The worker checks each UUID and the interactive login selects one tenant. | [delivery.test.ts](../tests/worker/delivery.test.ts) |
| PLAT-10 | Developer HTTP routes preserve input and authorization errors and return safe service errors for unexpected upstream or database failures. | [platform-reliability.test.ts](../tests/runtime/platform-reliability.test.ts) |
| PLAT-11 | Replayed accounting acknowledgments return the original stored receipt decision even after the document’s current version changes. | [e2e-08.test.ts](../tests/runtime/e2e-08.test.ts) |

### Identity, seats and Central

| Finding | Repaired behavior | Regression |
| --- | --- | --- |
| PC-01 | Central excludes unused-credit refunds from invoice allocations. Paid-invoice royalties reverse only for the applicable invoice principal. | [e2e-12.test.ts](../tests/runtime/e2e-12.test.ts) |
| PC-02 | A revised royalty rule closes overlapping assignments only for its selected units. Other units keep their effective rules. | [e2e-12.test.ts](../tests/runtime/e2e-12.test.ts) |
| PC-03 | The earliest eligible active or invited peer manages a shared seat. A former owner’s reactivation retains the successor’s priority. | [e2e-12.test.ts](../tests/runtime/e2e-12.test.ts) |
| PC-04 | Invites and reactivations must fit the already contracted future seat capacity as well as the current band. Billed seats remain independent of member deactivation. | [central-seats.test.ts](../tests/runtime/central-seats.test.ts) |
| PC-05 | An owner can verify a replacement phone. Lost-phone recovery requires the password, a preissued single-use backup and verification of the new number. Rotation invalidates prior trust. | [support-security.test.ts](../tests/runtime/support-security.test.ts) |
| PC-06 | Network results are bound to the submitted filter selection. Editing filters clears old results and prevents a late response from replacing the current view. | [central.py](../tests/browser/central.py) · [e2e-12.test.ts](../tests/runtime/e2e-12.test.ts) |
| PC-07 | Central obtains the default reporting interval from the account timezone. The UI and API use the same local calendar boundaries. | [e2e-12.test.ts](../tests/runtime/e2e-12.test.ts) · [central.py](../tests/browser/central.py) |
| PC-08 | Quote and invoice reports page by location and document while retaining full-scope summaries. CSV export reads bounded batches and stores download parts under live authorization. | [e2e-12.test.ts](../tests/runtime/e2e-12.test.ts) |
| PC-09 | Enrollment and login distinguish invalid input, throttling, denied verification and SMS delivery failures, so the caller can respond to the actual condition. | [support-security.test.ts](../tests/runtime/support-security.test.ts) |

## User-journey findings


### Public booking and staff sales

| Finding | Repaired behavior | Regression |
| --- | --- | --- |
| BOOK-J1 | A customer can find the next available date from an empty day without re-entering the chosen services. | [public_booking.py](../tests/browser/public_booking.py) · [booking.test.ts](../tests/runtime/booking.test.ts) |
| BOOK-J2 | The booking receipt repeats the selected services, quantities, duration and displayed price alongside the appointment. | [public_booking.py](../tests/browser/public_booking.py) |
| OFFICE-J1 | The assembly’s displayed $100 selling price now survives the estimator’s save, reload and customer preview. | [pricebook.py](../tests/browser/pricebook.py) · [e2e-02.test.ts](../tests/runtime/e2e-02.test.ts) |
| OFFICE-J2 | Booked work contributes its frozen commercial value to the Won board and salesperson outcomes. | [e2e-01.test.ts](../tests/runtime/e2e-01.test.ts) · [pipeline.test.ts](../tests/runtime/pipeline.test.ts) |
| OFFICE-J3 | An estimator leaving an edited quote receives a choice to save, stay or discard, including when using the breadcrumb or browser history. | [quote_editor_recovery.py](../tests/browser/quote_editor_recovery.py) |
| OFFICE-J4 | A stale quote editor shows the saved revision and the local changes. The estimator can reconcile concurrent changes and apply an explicit choice for a conflict. | [quote_editor_recovery.py](../tests/browser/quote_editor_recovery.py) · [quote-draft-reconciliation.test.ts](../tests/runtime/quote-draft-reconciliation.test.ts) |
| OFFICE-J5 | Changing the customer search clears the prior customer and property selection. Creating a draft requires a valid new selection. | [quote_editor_recovery.py](../tests/browser/quote_editor_recovery.py) |
| OFFICE-J6 | Assembly component groups and removal buttons have accessible names containing the component and its ordinal. | [pricebook.py](../tests/browser/pricebook.py) |

### Staff billing and managed bookkeeping

| Finding | Repaired behavior | Regression |
| --- | --- | --- |
| CASH-J1 | Successful cash entry clears the slip and disables resubmission. Repeating the command after a lost response retrieves the same receipt. | [billing.py](../tests/browser/billing.py) |
| CASH-J2 | Selecting a different invoice opens a separate cash draft. Returning to the first invoice restores its own pending slip. | [billing.py](../tests/browser/billing.py) |
| CASH-J3 | A partly paid invoice displays its collection status and linked payment receipts while retaining its issued lifecycle state. | [billing.py](../tests/browser/billing.py) |
| BOOKS-J1 | The workbench links an answered bank question to the item review. A removed unposted item records why its question was resolved and no longer blocks close. | [bookkeeping.py](../tests/browser/bookkeeping.py) · [bookkeeping.test.ts](../tests/runtime/bookkeeping.test.ts) |
| BOOKS-J2 | Reopening a period shows each account’s saved statement balance, ledger balance and reconciliation status. Close requires each current account reconciliation. | [bookkeeping.py](../tests/browser/bookkeeping.py) · [bookkeeping.test.ts](../tests/runtime/bookkeeping.test.ts) |

### Marketing and communications

| Finding | Repaired behavior | Regression |
| --- | --- | --- |
| MKT-J1 | A campaign’s unsaved name, subject and content survive switching to Reviews and returning, including browser Back and reload. | [retention.py](../tests/browser/retention.py) |
| MKT-J2 | At phone width, campaign metrics scroll inside a labeled region. The page remains within the viewport. | [retention.py](../tests/browser/retention.py) |
| MKT-J3 | An empty social composer explains the missing publishing destination and links to the provider connection controls. | [marketing_studio.py](../tests/browser/marketing_studio.py) |
| MKT-J4 | A Marketing section has its own URL state. Reload restores the calendar and Back returns to the previous section. | [marketing_studio.py](../tests/browser/marketing_studio.py) |
| COMMS-J1 | The disabled Receptionist test-call button identifies the missing dedicated number and links to its setup. Configuring the number enables a simulated call. | [receptionist.py](../tests/browser/receptionist.py) |

### Reports, Central and compact layout

| Finding | Repaired behavior | Regression |
| --- | --- | --- |
| REPORT-J1 | Status filters normalize casing, so the same status returns the same cohort in the staff view and API. | [reports.test.ts](../tests/runtime/reports.test.ts) · [reports.py](../tests/browser/reports.py) |
| REPORT-J2 | Financial detail cells and KPI totals display the amount in its currency. CSV columns retain explicitly labeled minor units. | [reports.py](../tests/browser/reports.py) · [reports.test.ts](../tests/runtime/reports.test.ts) |
| REPORT-J3 | An empty account comparison explains that the date range contains no account records. | [reports.py](../tests/browser/reports.py) |
| CENTRAL-J1 | Editing the statement period or unit clears the prior statement. Recalculation displays the dates and location used. | [central.py](../tests/browser/central.py) · [e2e-12.test.ts](../tests/runtime/e2e-12.test.ts) |
| CENTRAL-J2 | A royalty line can open its authorized source detail, and staff can export the displayed statement’s lines. | [central.py](../tests/browser/central.py) · [e2e-12.test.ts](../tests/runtime/e2e-12.test.ts) |
| LAYOUT-J1 | The Brand Center upload control fits its form at 390 pixels, keeping the document within the phone viewport. | [marketing_studio.py](../tests/browser/marketing_studio.py) |

### Field mobile

| Finding | Repaired behavior | Regression |
| --- | --- | --- |
| MOBILE-J1 | Returning to the assigned visit restores the unsent handoff, including after restart while disconnected. | [field-day.py](../apps/mobile/tests/field-day.py) · [field-device-state.test.ts](../tests/runtime/field-device-state.test.ts) |
| MOBILE-J2 | Offline Quotes directs the worker to cached work and suppresses actions that require a connection. | [field-day.py](../apps/mobile/tests/field-day.py) |
| MOBILE-J3 | Clients restores the search and Timesheet restores its selected view when the worker returns. | [field-day.py](../apps/mobile/tests/field-day.py) · [field-device-state.test.ts](../tests/runtime/field-device-state.test.ts) |
| MOBILE-J4 | A cut-off or timed-out upstream stream ends only that request. The Expo web proxy continues serving the field workspace. | [field-proxy-state.test.ts](../tests/runtime/field-proxy-state.test.ts) |

## Existing records after upgrade

- **Bookings and quotes.** The migration restores missing won values on directly booked opportunities from the saved service selection, falling back to priced job lines for older jobs without a selection. The existing card and close date survive. A legacy quote retains its saved price through an unrelated edit. For a quote that already went out at the wrong price, the sent or signed document shows what the customer received. Establish the intended amount from the original estimate before issuing a correction. An edit discarded before it was saved has no stored draft to restore. [Opportunity upgrade test](../tests/runtime/e2e-01.test.ts) · [Legacy quote test](../tests/runtime/e2e-02.test.ts)
- **Money and bank records.** An affected invoice that is still written off receives a linked adjustment in an open period. Accounting corrections for previously exported documents enter the sync queue. Questions linked to removed, unposted bank items are resolved with a recorded reason. Two existing cash receipts can represent two real collections. Compare both receipts with the original slip and cash records before authorizing any ledger correction. [Write-off migration](../db/201-b-invoice-integrity.sql) · [Accounting sync migration](../db/201-b-accounting-revisions.sql) · [Bank review migration](../db/201-b-bookkeeping.sql) · [Cash-entry regression](../tests/browser/billing.py)
- **Messages and queued work.** Existing review asks keep their delivery history. The latest qualifying initial send establishes the client’s six-month cooldown, including older sends whose acceptance is uncertain. Previously delivered messages cannot be recalled. A signed callback can establish the outcome of an uncertain delivery. Replaying it without provider evidence risks a second message. The outbox migration reopens eligible member-deactivation events stopped by infrastructure failures only when the consumer has no receipt. [Review-message upgrade rehearsal](../tests/fixtures/engagement-upgrade.sql) · [Outbox upgrade rehearsal](../tests/fixtures/outbox-upgrade.sql)
- **Seats and owner recovery.** The seat migration checks existing occupancy against present and future contracted bands. If a workspace already exceeds a band, its operator must reconcile occupancy or the contract before applying the migration. Owners enrolled before backup codes were introduced can generate a backup code by verifying their current phone. [Seat migration](../db/201-f-central-seats.sql) · [Owner recovery](../packages/domains/src/account-security.ts)

## Verification scope

The combined run passed 226 runtime tests, including all 12 acceptance scenarios, along with 59 desktop Chromium journeys and 11 Expo phone journeys. Five production web builds, the iOS and Android JavaScript bundle exports, and an empty-database migration run passed. [Verification results by workflow](evidence/remediation-verification.json)

Provider-facing regressions exercise local simulators and captured wire contracts. Mobile browser regressions exercise the Expo web build. These checks establish the listed behavior in those environments. Live provider certification and physical-device testing have separate evidence.
