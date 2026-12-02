# Fieldwork user journey audit

For the repair and regression test for each finding, see the [remediation register](REMEDIATION.md).

**Audited revision** `2a9f00558110d92f4a05dccddf8238643628b2fa` · December 1, 2026. The walkthrough used the staff office, public booking and sites, passwordless Client Hub, franchise Central, bookkeeping and support Backoffice, and the Expo field application in phone-sized Chromium. All participants, payments and messages were local test fixtures. [Code findings](CODE-AUDIT.md) · [Desktop browser results by workflow](evidence/browser-runs.json).

**Inventory.** The walkthrough identified 28 distinct bugs, interruptions and friction points. Each carries an ID for follow-up. Some also appear in the code audit because both the implementation and the rendered workflow established the issue.

## What users encountered

A customer received a valid booking confirmation for a $90 service. Staff saw the resulting job count as a win worth $0. An estimator chose a $100 assembly and saved a $72 quote. A billing clerk recorded a single $7.50 cash slip twice by clicking the still-filled form again after it reported success. A field worker lost a typed note by returning to the visit list. These are separate failures with different repair and test requirements.

## Public booking and confirmation

I selected the $90, 60-minute Lawn care service in the customer browser, entered a synthetic name and email, chose the suggested 1 Main Street address and opened the appointment selector. December 1 displayed no openings. I changed to December 3, selected 10 a.m. Eastern and booked. The receipt showed the expected date, time, address and a request reference. Staff then located the same customer’s visit and opportunity. The automated journey separately exercised an out-of-area address and two browsers competing for the last selected slot.

| ID | Priority | Observation | Suggested change |
|---|---|---|---|
| BOOK-J1 | P2 friction | On a day without slots, the page said “There are no openings on this date. Choose another day.” The customer had to guess a date and request availability again. | Offer the next available day, or indicate available days in the date picker. Keep the selected address and services. |
| BOOK-J2 | P3 friction | The confirmation showed address, time and a UUID reference. It omitted the selected service, duration and displayed price. Someone booking more than one service has no on-screen summary to check. | Repeat the service selection and estimated cost/duration on the receipt. Keep the reference available for staff lookup. |

## Staff sales and estimating

| Priority | Journey and observed result | Suggested change and regression |
| --- | --- | --- |
| OFFICE-J1 · P1 | **Pricebook → quote.** Two $20 materials at 100% markup plus one $20 labor unit at 0% give a $60 cost and $100 selling price. The assembly default was 20%. The quote editor showed $100 in the customer preview and $40 internal profit. Pressing Save showed “Quote saved.” and immediately changed the customer total to $72 and profit to $12. A reload retained $72. | Preserve the component-derived selling price when the estimator inserts the assembly. Exercise ordinary staff save, reload, unrelated edits and customer delivery against the same quote total. [Pricebook setup](evidence/office/pricebook-assembly.png) · [Before saving](evidence/office/quote-assembly-before-save.png) · [After saving](evidence/office/quote-assembly-after-save.png) |
| OFFICE-J2 · P2 | **Booked work → pipeline outcomes.** The Won board contained one “Lawn care” opportunity for the fixture customer. Searching that customer in Outcomes returned one Win, 100% win rate and USD $0.00 won value. Job #2 for the same customer shows quantity 1 at $90.00. | Value a direct booking from its frozen job/service lines and preserve the reporting currency. Assert one win worth $90 after direct booking and subsequent refresh. [Job](evidence/office/pipeline-booked-job.png) · [Filtered outcomes](evidence/office/pipeline-booked-outcome.png) |
| OFFICE-J3 · P2 | **Leaving an edited quote.** Changing an item name and clicking Customer preview showed “Save changes before opening the customer preview.” Clicking the Quotes breadcrumb immediately opened the list. Browser Back restored the saved item name and discarded the local edit without any dialog. | Apply the dirty-draft check to breadcrumb and workspace navigation. Give the estimator Save and leave, Discard, and Continue editing choices. Verify that canceling preserves focus and the typed field. [Dirty draft](evidence/office/quote-unsaved-preview-warning.png) |
| OFFICE-J4 · P2 | **Two estimators edit a quote.** The first tab saved a line-name change. The second tab displayed “The quote has changed or this transition is unavailable.” It kept its local text and enabled Save again. Retrying produced the same message. Refreshing showed the first tab’s saved value and dropped the second tab’s text. | Distinguish a newer revision from a closed workflow. Offer Compare with latest and retain the typed draft for reapplication. Test a second save only after the staff member has reconciled the changed line. [Conflict](evidence/office/quote-stale-edit.png) |
| OFFICE-J5 · P3 | **Change the customer on a new quote.** After choosing an existing customer and their Home property, an unmatched replacement search displayed “Select a customer” but retained “Home · Burlington” and left Create draft enabled. Clicking Create draft focused the required select with “Please select an item in the list.” An unmatched first search also gave no result count or recovery action in the form. Browser validation prevented creation for the old customer. | Clear the selected customer and property together when the selected identity drops out. Announce “No customers found,” disable draft creation, and give authorized staff a Create customer route that returns to the draft. [First search](evidence/office/quote-customer-no-match.png) · [After changing selection](evidence/office/quote-mismatched-customer-property.png) |
| OFFICE-J6 · P3 | **Navigate assembly components by accessible name.** Chromium’s accessibility tree contained two buttons named exactly “Remove” for two components. Their row containers supplied no accessible group name. A user navigating buttons by name cannot identify which component will be removed. | Use a grouped component name and label the action “Remove [component name]”. Test unique button names after reordering or changing the selected material. [Assembly editor](evidence/office/pricebook-assembly.png) |

## Staff billing and bookkeeping

One cash slip can produce two receipts. The same form also carries an unfinished entry from one customer's invoice to another. Both behaviors appeared during ordinary staff use in Chromium on the disposable workspace.

| Priority | Task and visible outcome | Suggested change and acceptance check |
| --- | --- | --- |
| CASH-J1 · P1 | **Record a received payment.** The clerk entered $7.50 and one reference against a $75 invoice. “Payment recorded.” appeared and outstanding fell to $67.50. The amount and reference remained filled and the submit button remained enabled. A second click after the first had completed, with no edits, reduced outstanding to $60, created a second $7.50 receipt and raised payments received to $15. This doubles the cash recorded and understates the balance by $7.50. [Two receipts](evidence/finance/billing-duplicate-receipts.png) | Consume the completed entry and clear its amount and reference. Keep its idempotency key stable across retries. Require a deliberate new entry before recording another identical payment. Test rapid double clicks, a lost response and a second click after the success message. [Payment submission](../apps/web/components/billing/Billing.tsx#L275) |
| CASH-J2 · P1 | **Select a different invoice while entering a payment.** On North's INV-000001 the clerk entered $12.50 and “North counter slip 17.” Selecting South's INV-000002 changed the form heading and the selected customer. Both original inputs carried over, and “Record payment” remained enabled for South. The test returned to North before submitting. The confirmed issue is the ability to retarget a filled entry in one click. [Prepared entry under the other invoice](evidence/finance/billing-payment-switch.png) | Bind a draft to the invoice and customer on which it began. Restore that draft when returning to the invoice, or warn before discarding it. Include the customer in the recording heading. Test that switching invoices cannot submit the prior customer's slip. [Invoice selection](../apps/web/components/billing/Billing.tsx#L211) |
| CASH-J3 · P3 | **Determine whether an invoice has been partly paid.** A $12.50 payment against a $50 invoice left its status as “issued,” identical to the untouched $75 invoice. Its history still had only the “Issued invoice” row. The table correctly showed $50 total and $37.50 outstanding, while a separate section showed the receipt. A clerk looking at status or history alone cannot distinguish those two cases. [Invoice list after the first payment](evidence/finance/billing-partial-payment.png) | Show “Partially paid” as a presentation state when funds have been applied and a balance remains. Show the payment, amount and date in the invoice activity history or link directly to the receipts. |

**Verified ordinary flow.** The clerk issued both synthetic invoices with 30-day terms. North's first payment left $37.50. A distinct $37.50 cash receipt changed its status to paid and left $0 outstanding. The customer statement listed the original $50 charge and both payments in order. Its running balance agreed at each step, its PDF downloaded, and the trial-balance control returned equal USD debits and credits. [Customer statement](evidence/finance/billing-statement.png)

**Filtered and mobile states.** Filtering to paid invoices returned North's invoice and $50 of payments received. Keeping that status and typing South's name returned zero rows, zero on all three summary cards and “No invoices match the current filters.” At 390 × 844 the empty-state card began at 660 px and the document stayed 390 px wide. The eight billing links and tabs wrapped over three rows, and the entire explanation remained above the bottom navigation. At 1440 × 900 the “New invoice” shortcut moved the form heading from 539 px to 108 px from the top. [Phone empty state](evidence/finance/billing-empty-phone.png)

**Scope.** Chromium used production-built staff pages in a local office fixture. Two synthetic clients were prepared through the staff API. Invoices, cash recordings, filters, statements and exports were exercised through the visible controls. No card was charged or notification sent. The statement download started with the PDF file signature. No uncaught page error or framework overlay appeared.

**Progress and batch billing.** A second Chromium pass used the repository's existing billing scenario. It recorded a $200 deposit, created a $300 installment, revised a $1,000 job to $1,200 and issued the $700 completion installment. The customer statement showed $1,000 after the deposit. The clerk then combined two new jobs into a draft and downloaded both invoices and mailing labels as PDFs. The only browser console error identified in the standalone invoice flow was a missing favicon. [Canonical staged billing scenario](../tests/browser/billing.py)

## Backoffice month-end walkthrough

An assigned bookkeeper could categorize a receipt, obtain a subscriber’s answer, reconcile both statements and export a balanced trial balance. November could still not close after the institution removed the transaction behind the customer question.

The walkthrough used desktop Chromium at 1440 × 950. A new Harbor Bookkeeping Trial tenant, an owner and an assigned bookkeeper followed the repository’s bookkeeping fixture pattern on the existing local disposable service. Each person used a separate browser context. The operator used Backoffice on port 3495 and the subscriber used the office on port 3490, backed by API port 4490. All transactions came through the UI’s local financial institution option. No live bank, external recipient or existing business case was used.

| Step | What the person saw |
|---|---|
| Sign in and set up | The new operator’s single assigned business opened directly. **Set up books** confirmed “Chart of accounts saved.” The subscriber separately approved read-only access to one checking account and one card account. |
| Import and review | The subscriber added a $100.00 service receipt and an unidentified $46.25 checking debit dated November 20, 2026. After refreshing the feed, the bookkeeper categorized the receipt as service income and requested clarification on the debit. |
| Answer and revisit | The subscriber removed the debit through the local bank simulator, refreshed the feed and answered the bookkeeper. After a page reload, the operator saw the answer on Overview. Transactions showed one row, the posted $100.00 receipt. The removed debit had disappeared. [Answered task](evidence/finance/backoffice-answered-task.png) |
| Reconcile and close | Checking reconciled to $100.00 and the card reconciled to $0.00. Both actions confirmed “Statement balance reconciled.” **Confirm close** returned HTTP 409 and displayed “Resolve open tasks and uncategorized bank entries before closing.” November remained *reconciling*. [Close result](evidence/finance/backoffice-month-close.png) |
| Check and export | November’s grouped trial balance showed $100.00 of asset debits and $100.00 of income credits. A real CSV download contained debit and credit columns, and signing out returned the operator to Bookkeeper sign in. [Trial balance](evidence/finance/backoffice-trial-balance.png) |

**BOOKS-J1 · P1 · An answered question blocks close after its bank transaction disappears.** The operator could read the answer on Overview, but that row provided no control to resolve it. The removed transaction was absent from Bank feeds, taking away the normal categorization path. The closing error identified neither the blocking task nor a route to finish it. Cancel or resolve tasks when an unposted transaction is removed, retain the audit history, and link any remaining close blockers to their workbench actions. [Task UI](../packages/ui/src/books/Books.tsx#L139) · [Feed removal](../packages/domains/src/bookkeeping-banks.ts#L258) · [Close query](../packages/domains/src/bookkeeping-cases.ts#L399)

**BOOKS-J2 · P3 · The close screen does not show a saved reconciliation for each account.** Each success notice confirmed the latest submission. Revisiting November showed a bank selector, an amount field and the aggregate *reconciling* state. It did not list the two saved statement balances or their review status. The “Month” selector above the row showed December 2026 for opening a new month. The attempted close belonged to the separate November row. Showing the reviewed amount beside each feed would help a bookkeeper distinguish a missing reconciliation from a task blocker. [Close screen](../packages/ui/src/books/Panes.tsx#L331)

The application’s configured numeric loopback host was used for the completed walkthrough. The alternate localhost hostname displayed the Backoffice login and returned “Origin rejected.” The three screenshots were taken after sign-in and checked for fixture credentials.

## Marketing and websites

The campaign editor reopened a saved winter-service draft with its name, subject and message intact. The website editor saved the original draft, opened its preview and showed the same company and service copy at desktop and phone widths. The website draft stayed unpublished. The walkthrough also created one extra unpublished local draft. [Saved campaign](evidence/engagement/campaign-draft-saved-desktop.png) · [Website editor](evidence/engagement/website-draft-desktop.png) · [Phone preview](evidence/engagement/website-preview-phone.png).

| ID | Priority | Observation | Suggested change |
|---|---|---|---|
| MKT-J1 | P2 | A marketer typed a new campaign name, subject and body, switched to Reviews, then returned to Campaigns. All three unsaved fields were empty, with no warning. | Autosave the draft or ask before switching sections with pending edits. [Campaign editor](evidence/engagement/campaigns-desktop.png) |
| MKT-J2 | P2 | A saved campaign expanded the entire document to 539 pixels on a 390-pixel phone. Failures and Unsubscribes were clipped by the right edge. | Keep the page within the viewport and put overflow inside a labeled, scrollable metrics table. [Phone campaign metrics](evidence/engagement/campaign-phone.png) |
| MKT-J3 | P3 | With no social destination connected, the page offered provider buttons and post filters, with neither a composer nor guidance on starting the first draft. | Explain the destination requirement beside the empty posts area and link to the required action. [Empty social publishing](evidence/engagement/social-empty-desktop.png) |
| MKT-J4 | P3 | Refreshing the Marketing calendar returned the marketer to Brand Center. | Preserve the selected section in the URL so refresh and browser history restore the calendar. |
| COMMS-J1 | P3 | On the empty Receptionist activity page, Test local call was disabled with no inline explanation. | Display the missing setup step beside the disabled action and link to its configuration. |

## Built-in reports

**25/25 reports ran from the staff Reports selector.** All 25 also ran with January 1 through December 31, 2026, the added ID column and the account-benchmark checkbox enabled. Each resulting table had the chosen header and the expected number of displayed data rows. 13 initial tables contained records and 12 showed zero matching rows. Empty datasets verify rendering and filter behavior. Their business arithmetic requires a populated fixture.

| Report | Initial rows | Filtered rows | Date basis used | Rendered KPI or benchmark |
| --- | ---: | ---: | --- | --- |
| One Off Jobs | 2 | 1 | scheduled | Filtered total USD 90.00, Account benchmark 1 row USD 90.00 |
| Recurring Jobs | 0 | 0 | scheduled | Row count only |
| Visits | 5 | 5 | date | Filtered total USD 0.00, Account benchmark 5 rows USD 0.00 |
| Requests | 1 | 1 | date | Account benchmark 1 row |
| Clients | 10 | 7 | converted | Filtered total USD 1325.00, Account benchmark 7 rows USD 1325.00 |
| Lead Sources | 1 | 1 | converted | Filtered total USD 425.00, Account benchmark 1 row USD 425.00 |
| Reengagement | 7 | 7 | date | Account benchmark 7 rows |
| Checklist Responses | 0 | 0 | date | Row count only |
| Timesheets | 0 | 0 | date | Row count only |
| Waypoints | 0 | 0 | date | Row count only |
| Quote Conversion | 0 | 0 | created | Row count only |
| Invoices | 5 | 5 | created | Filtered total USD 1325.00, Account benchmark 5 rows USD 1325.00 |
| Aged Receivables | 2 | 2 | date | Filtered total USD 1120.00, Account benchmark 2 rows USD 1120.00 |
| Projected Income | 1 | 2 | date | Filtered total USD 1120.00, Account benchmark 2 rows USD 1120.00 |
| Accrual Taxation | 0 | 0 | date | Row count only |
| Cash Taxation | 0 | 0 | date | Row count only |
| Products Services | 5 | 5 | date | Filtered total USD 1415.00, Account benchmark 5 rows USD 1415.00 |
| Client Balances | 3 | 3 | date | Filtered total USD 1060.00, Account benchmark 3 rows USD 1060.00 |
| Communications | 0 | 0 | date | Row count only |
| Team Productivity | 1 | 1 | date | Filtered total USD 0.00, Account benchmark 1 row USD 0.00 |
| Job Followups | 0 | 0 | date | Row count only |
| Expenses | 0 | 0 | date | Row count only |
| Payment Transactions | 5 | 5 | date | Filtered total USD 265.00, Account benchmark 5 rows USD 265.00 |
| Payouts | 0 | 0 | date | Row count only |
| Deletions | 0 | 0 | date | Row count only |

**Populated comparison.** The Clients report initially showed 10 records. Selecting the original date basis and entering the actual lifecycle value “lead” yielded 3 matching records. Every displayed status was lead. Filtered total showed USD 0.00, Account benchmark showed 10 rows USD 1325.00. The separately labeled account number remained visible while the filtered count changed.

| ID | Priority | Observation | Suggested change |
|---|---|---|---|
| REPORT-J1 | P2 | The free-text Status filter returned three records for `lead` and zero for `Lead` with the same date and customer scope. | Provide dataset-specific status options or normalize casing. [Filtered clients](evidence/reports/clients-filter.png) |
| REPORT-J2 | P3 | Monetary detail cells showed minor units while the adjacent KPI showed dollars. Comparing an invoice row to its summary required dividing by 100. | Format both as currency, and label raw minor units on explicit exports. |
| REPORT-J3 | P3 | An empty report showed a header-only table and “0 matching rows”. When the account data was empty, the benchmark checkbox remained checked without a benchmark value. | Explain that no account records are available for comparison. [Empty report](evidence/reports/empty-table.png) |

All 25 report runs used the selector exposed to the disposable owner on the normal production-built staff UI. The desktop session ran in Chromium 156 at 1440 × 1000 on December 1, 2026. During the initial run, ancillary requests returned HTTP 429. After the ordinary five-minute recovery, the remaining 21 walkthroughs completed. These checks exercised interactive display and filters only. Scheduled delivery and emailed files were outside this run.

## Franchise Central

Two location owners accepted invitations. Staff API calls seeded taxable branch invoices and payments. The head-office user selected the unit and dates in Chromium, calculated the royalty, changed filters and downloaded the CSV. Two independent runs agreed. November’s issued pre-tax amounts of $200 and $80 earned $14 at 5%. Receipts of $100 and $80 earned $3.60 at 2%. The fully paid $80 invoice earned another $1.20 at 1.5%. The five lines totaled **$18.80**. The other unit’s $1,000 appeared in the all-location overview and disappeared when the first location was selected. The CSV matched counts, pretax amounts and tax for all three bases. [Royalty statement](evidence/central/royalty-statement.png) · [Financial overview](evidence/central/financial-overview.png) · [Downloaded CSV](evidence/central/location-financials.csv).

| ID | Priority | Observation | Suggested change |
|---|---|---|---|
| CENTRAL-J1 | P2 | Changing the dates to December left November’s $18.80 beneath the new dates. Pressing Calculate statement correctly returned $0.00 because the rules had expired. | Label the result with its actual calculated period and location. Mark it stale or clear it when the user changes either. [Code finding UI-02](CODE-AUDIT.md#staff-drafts-and-franchise-statements) |
| CENTRAL-J2 | P3 | The statement displayed five royalty lines without links to the originating documents or a direct statement export. The finance export supplied aggregated basis values. | Provide a source-document link on each line and allow export of the displayed statement for reconciliation. [Network invoices](evidence/central/network-invoices.png) |

## Small-screen staff layout

I checked nine office destinations at 390, 768 and 1280 CSS pixels. At 390 pixels, the Brand Center’s business-logo file control pushed the document width to 416 pixels. Today, Schedule, Automations, Receptionist, Website, Reports, Support and Team invitations fitted the same viewport. Each of the nine fitted at 768 and 1280 pixels. **LAYOUT-J1 · P3.** Constrain the file input to its container and keep the horizontal scroll confined to data tables. [Brand Center at 390 pixels](evidence/layout/390-marketing.png).

## Field mobile

The phone walkthrough used a real Expo Web build backed by persistent SQLite in Chromium. It covered 28 exploratory states at 320–430 pixels. The field-day flow included disconnecting, reloading, completing a checklist, queuing work and reconnecting. The persistent queue correctly showed which work still needed to send. The screenshots use synthetic client and visit records.

| ID | Priority | What happened | Suggested change and evidence |
|---|---|---|---|
| MOBILE-J1 | P1 | A technician typed a visit handoff, left the visit and reopened it. The note was blank, with no discard warning. | Persist the draft locally or prompt before leaving. Verify draft recovery while offline. [Visit after returning](evidence/mobile/visit-note-after-return.png) |
| MOBILE-J2 | P2 | Offline Quotes offered New quote, “Failed to fetch” and Try again. On the same disconnected device, Timesheet explained what still worked and visit wrap-up disabled collection. | Explain the connection requirement at entry and retain a path back to cached work. [Offline Quotes](evidence/mobile/offline-quote-directory.png) · [Offline Timesheet](evidence/mobile/offline-timesheet.png) |
| MOBILE-J3 | P3 | Switching away from a client search and returning cleared the search. Refreshing Timesheet reopened Today. | Preserve the active view and query on return. [Client lookup](evidence/mobile/client-search-empty.png) |
| MOBILE-J4 | P2 availability | After offline/reconnect exploration, the standalone Expo web proxy exited with an unhandled Readable timeout. Further browser requests failed until it restarted. The particular triggering request was undetermined. | Handle stream errors and keep the proxy serving subsequent users. Verify interruption and recovery. [Code finding FIELD-06](CODE-AUDIT.md#dispatch-jobs-workforce-and-field-app) |

### Mobile workflow evidence

Five of eleven named mobile scenarios passed unchanged. Six needed scoped or interactive follow-ups because an original driver’s selector, route, login handoff or timing assumption failed. The result column identifies the follow-up that established each outcome.

| Mobile scenario | Persona and action | Verified outcome |
|---|---|---|
| `field-day.py` normal | Owner with assigned visits worked in English and Spanish. Opened route, visit, directions, personal time and crew controls. Switched offline, restarted, recorded checklist, photo, note and timer, wrapped up and reconnected. Confirmed online simulator collection and rejected offline collection. Reviewed a dispatch conflict from a second session. | Passed unchanged. Confirmed recovery after disconnected capture and reload. [Sync queue](evidence/mobile/sync-queue.png) |
| `field-day.py --legacy-timer` | Owner opened a previously completed visit with a historical running clock, stopped it offline, observed one queued operation, reconnected, saw zero pending and confirmed the personal Timesheet allowed a new clock-in. | Passed unchanged. The historical running clock stopped offline and synchronized once. |
| `assistant.py` | Privileged member enrolled a field device and used a simulated speech transcript to preview a business command; confirmed the write and observed the created client. Product support was available. | Passed unchanged. Confirmed the preview before applying the authorized mobile voice action. |
| `support-voice.py` | Restricted field crew asked for schedule help using simulated speech, received spoken product support and stopped playback. The business-command and execute controls were absent. | Passed unchanged. The restricted field user completed the support voice flow. |
| `request-ai.py` | Signed-in owner used the Spanish interface to select an intake request and draft an editable quote. Checked source linkage through the real API. | Passed unchanged. The Spanish request-to-quote flow reached the expected draft. |
| `quote-mobile.py` | Mobile and office users edited the same quote with optional/preselected lines, an image, text, gallery, margin, deposit and a reusable template. Office changed its terms while mobile preview was open. Mobile rejected stale approval, reloaded, required renewed consent, collected a drawn signature and converted the approved quote to a job. | Follow-up scoped the ambiguous preview heading and opened Item details. Stale revision was rejected, consent renewed, signature captured and quote converted. [Editor](evidence/mobile/quote-editor.png) · [Approval](evidence/mobile/quote-approval.png) |
| `invoice-signature.py` | Owner issued a fixture invoice through the application, opened it on the phone, entered the customer’s name, drew a stroke and verified signing was disabled before consent. Staff fetched the resulting invoice-note PDF and extracted customer, invoice, signature history and amount from it. | Follow-up corrected fixture initialization and verified the drawn signature on the invoice PDF. |
| `recorded-payments.py` | Owner recorded simulated Venmo on mobile, staff recorded Zelle for the balance, emailed a receipt, confirmed paid invoice, then settled a simulated instant payout and verified the fee. | Follow-up used Today after sign-in and the current navigation. Mobile and staff receipts and the remaining balance were verified. |
| `expenses.py` | Owner submitted an actual receipt image from the mobile chooser. Local OCR extracted River Supply and USD 32.64. Owner approved and saw the resulting expense on mobile. | The original reached mobile posting and stopped at outdated office navigation. Follow-up verified staff correction and mobile readback. [Mobile expense](evidence/mobile/receipt-posted.png) |
| `staff-invite.py` | Owner sent a locally delivered Spanish staff invitation. The recipient accepted, created a password, received an authenticated staff session, opened the field app in Spanish, chose English and reloaded the setting. Staff saw the recipient active. | The original stopped after recipient acceptance at a cookie assertion. The follow-up scoped the cookie to its actual local host and validated Spanish onboarding and language persistence. |
| `location-switch.py` | Home owner switched into an independent branch admin session on mobile, checked the destination identity, then returned home. On staff web, changed a specific crew capability at the branch, confirmed home customers were absent there, restored the home view and changed the persisted office locale. | The original raced the workspace remount. The follow-up waited for the destination workspace and verified branch identity, customer scope and capability changes. [Switcher](evidence/mobile/location-switch.png) |

## Desktop workflow execution

The headings below group real browser tasks by the repository runner. Some scripts use an API or SQL fixture to create prerequisites or advance a simulated event, then verify the result in the browser. The checks cover representative user paths in all 29 areas. A passed assertion certifies its specific outcome. See [suite results](evidence/browser-runs.json).

| Workflow group | Completed browser scripts | Tasks and outcomes |
|---|---|---|
| customers | 7/7 | Staff sign in, see Today/setup, search and edit a customer/property/contact, send a Hub invite, preview read-only access, approve a request and convert it to a quote. Publish and revise a multipage booking form while retaining the link. Desktop and phone browsers compete for a slot, and the losing form removes it. The customer uses mailbox verification and Hub appointment controls. Document defaults, record history and account activity persist. |
| sales | 5/5 | Author a quote with media and pricing, preview and deliver it, and let the recipient change an option and sign through the Hub. Configure pipeline stages and inspect opportunities/outcomes. Inspect seller conversion with scoped access. Create a service assembly and reverse a historical quote import. |
| dispatch | 4/4 | Move and resize work, apply bulk dispatch edits, page and reorder the backlog, and arrange a master route. Persist display preferences, use a revocable public iCal feed and download a day sheet. Compare team calendar and linked job/quote/billing/workforce context at wide and compact widths. |
| field | 5/5 | Create recurring visits, preserve the separate billing cadence, dispatch a service round and import jobs. Approve time, prepare a payroll period and mark it paid. Upload and mark up a photo, pin a note and read a mention, publish a checklist and save a chemical record. Configure/revoke an approved terminal and search/download a media-library asset. These scripts use staff web. |
| billing | 4/4 | Issue staged billing against a deposit and a revised scope, and inspect the trial balance. A Hub customer retries a declined charge, pays partially and then in full, and reads a receipt with correct PDF amounts. Publish client attachments and related work, check recipient access to their links, import and reverse historical invoices. |
| money | 1/1 | A reauthenticated owner checks local Capital offers, requests a Treasury transfer, freezes a spend card, persists its daily limit and requests an additional physical card. The issuer/lender rail is local. |
| reporting | 6/6 | Select from the 25 reports, filter invoice detail, choose columns and inspect CSV; save a goal and open geographic revenue. Create, revise, publish and refresh a custom report. Inspect taxes and expense exports. Schedule a CSV and inspect delivery, then pause/revoke. Check visible filtered totals, request inbox pagination and desktop/phone settings and directory routes. |
| developer | 3/3 | Staff use scoped assistant insights and coaching; a crew user sees product support. Register a private app, authorize scoped access, inspect the actual MCP tool listing, complete independent publication review and query the isolated GraphiQL sandbox. Tool listing and some provider checks use API calls alongside browser consent. |
| engagement | 4/4 | Save an automation with local delay, condition and ordered actions and reopen the revision. Provision/test a receptionist line, read a transcript, publish tenant knowledge, change voice/forwarding and verify phone possession through the local rail. Preview a consented campaign audience, schedule a campaign, connect a local verified review listing and save referral rewards. |
| central | 1/1 | The head office invites a branch, the branch accepts in a separate session, and the head office assigns a 5% issued-invoice rule, generates a **zero-dollar** statement, exports the financial CSV and queues a scoped review comparison. |
| backoffice | 2/2 | Bookkeeper and subscriber use separate sessions to set up accounts, consent to a read-only local bank feed and exchange messages. The subscriber reads a financial statement and downloads an annual tax packet. Customer approval, bounded specialist preview, support chat, SMS owner verification, trusted login and recovery use staff/operator surfaces. |
| accounting | 3/3 | A customer authorizes and later withdraws a recurring wallet mandate, and staff see a worker-settled invoice. Configure and reopen local QBO/Xero settings, inspect differences in supported import/backfill, and opt a legacy QBO connection into the newer workflow. |
| servicing | 3/3 | Issue and customize invoice delivery, enable both overdue reminders, verify a US bank from a synthetic check image and settle a Hub invoice through saved methods. Change one member's language, create a recurring job and use translated billing/import screens while preserving user-entered content. |
| marketplace | 3/3 | Install and configure local partner accounts, sync a marketing audience, and import two actual images via signed simulated project-photo events. Order and download a property measurement PDF, transfer selected bid services to a job, configure third-party mail/review rules and submit a request through a partner website embed. |
| customer-integrations | 3/3 | Configure customer marketing partners, reconcile a simulated inbound SMS/referral and appointment settings, receive an authenticated lead callback and open its actual intake record. Refresh supplier catalog/stock, draft and issue a purchase order, receive material and insert a supplier item into a quote. |
| marketing-tools | 3/3 | Save brand guidelines, social consent and draft, generate quarterly suggestions, verify a simulated local listing and generate a campaign. Produce a reviewable quote from intake and set opt-in drafting. Edit/publish a site, compare draft with published metadata/content and ask the published site's chat a tenant-specific question. |
| customer-notices | 1/1 | Configure routing/reminders, send a visit notice, confirm the appointment from a locally delivered recipient link, submit a job survey from its recipient link and persist a contact's reminder opt-out. |

## Coverage across the 29 benchmark areas

The fractions count feature IDs whose manifest entries specifically cite one of the 58 registered desktop browser files. They describe traceability. Some genuinely exercised workflows cite only a runtime test in the manifest. The map accounts for 179 explicitly cited IDs out of 448.

| Area | Explicit references / IDs | Browser groups and representative surfaces |
|---|---:|---|
| 01 Customer records | 7/21 | customers, reporting and developer use staff `/clients`, `/clients/:id`, `/properties/:id/intelligence` and `/settings/custom-fields`; customer records are also inputs to multiple downstream flows. |
| 02 Intake and online booking | 9/15 | customers, reporting and marketing-tools use staff `/forms`, `/requests`, `/requests/:id`, `/requests/ai`, Sites `/book/:token` and a published/embedded form; plus Hub's request panel. |
| 03 Client portal | 6/8 | customers, sales, billing, servicing and accounting exercise Portal `/?tenant=…`, `/#verify=…`, delegated preview, `/?kind=quote\|invoice&document=…`, wallet and `/recurring`. |
| 04 Quoting and sales | 11/28 | sales, dispatch and marketing-tools use staff `/quotes/new`, `/quotes/:id`, `/quotes/:id/preview`, `/pricebook`, seller report and Hub quote view. Expo editor is a separate suite. |
| 05 Sales pipeline | 7/7 | sales uses staff `/pipeline`, `/pipeline/stages`, opportunity detail/brief and `/pipeline/outcomes`. |
| 06 Scheduling and dispatch | 5/17 | dispatch uses staff `/schedule` with day/team date queries, backlog and routing panels, `/schedule/preferences`, `/schedule/calendar-feeds` and `/schedule/day-sheet`. |
| 07 Jobs and visits | 6/9 | field and dispatch use staff `/jobs/new`, `/jobs/:id`, its visits/billing panels, `/jobs/rounds` and `/jobs/import`. |
| 08 Mobile and documentation | 10/18 | field, servicing and customers use staff `/field-records`, client media, notes/mentions, `/settings/language` and record history. Field offline/device flows have a separate mobile runner. |
| 09 Checklists and specialist work | 2/10 | field uses staff `/field-records` for checklist templates and chemical records. Customer-integrations uses supplier inventory and purchase workflows. |
| 10 Time and workforce | 4/15 | field and dispatch use staff `/workforce` for time approval, payroll and week context. |
| 11 Expenses and profitability | 2/15 | field and reporting use staff `/workforce` profitability/expense settings and `/reports/expenses`. Mobile expenses and OCR have a separate test. |
| 12 Invoicing and receivables | 11/26 | billing, servicing, reporting and accounting use staff `/billing`, `/invoice-content`, `/invoice-delivery`, `/invoices/:id/tax`, `/settings/imports/invoices`, and Portal invoice/attachments. |
| 13 Payments | 11/24 | billing, servicing, accounting and field use Hub checkout/wallet/mandates and staff `/jobs/:id/automatic-payments` and `/settings/field-terminals`. |
| 14 Customer communications | 5/18 | customer-notices, engagement and servicing use staff `/communications`, `/settings/reminders`, `/schedule/:id/notices`, `/jobs/:id/follow-up`, contact preferences, and Portal `/appointment/:token` and `/feedback/:token`. |
| 15 Automation | 0/4 | engagement opens staff `/automations` and persists an authored rule, its local time and ordered actions. |
| 16 Websites | 0/10 | marketing-tools and marketplace use staff `/website`, Sites `/site/:host/:slug`, published chat and a partner booking embed. |
| 17 Marketing | 17/48 | engagement, marketing-tools, marketplace and customer-integrations use `/marketing`, `/marketing/retention` and partner settings. |
| 18 AI Receptionist | 6/15 | engagement uses staff `/receptionist/settings`, `/receptionist/knowledge`, `/receptionist/conversations`, `/receptionist/forwarding` and `/settings/phone/routing`. |
| 19 AI tools | 10/14 | developer and marketing-tools use staff `/ai`, directory insights, `/requests/ai`, scoped developer consent and an MCP tool-list call. |
| 20 Reporting | 3/25 | reporting and sales use staff `/reports`, custom reports, business insights, expense and seller reports, and scheduled email downloads. |
| 21 Team administration | 2/7 | customers and developer use staff `/activity`, `/history/request/:id` and role-specific interfaces. These are narrower than a complete admin ACL editor journey. |
| 22 Accounting integrations | 7/9 | accounting uses staff `/settings/accounting`, its local consent/callback, provider settings and legacy QBO migration. |
| 23 Managed bookkeeping | 5/12 | backoffice uses Backoffice `/` and staff `/bookkeeping` for separate operator/subscriber sessions. |
| 24 Financial services | 3/7 | money uses staff `/financial-services` for local Capital, Treasury and issuing. |
| 25 Integrations | 18/32 | marketplace, customer-integrations, developer and reporting use staff `/marketplace`, `/integrations/:provider`, `/marketplace/responsibid`, `/properties/:id/measurements`, quote/job materials and scheduler screens. |
| 26 Developer platform | 2/5 | developer uses staff `/developers`, `/developers/graphiql` and `/developers/consent`. |
| 27 Security and account controls | 1/4 | backoffice uses owner verification, trusted login and `/account/recover`; all staff journeys enter through sign-in. |
| 28 Support and onboarding | 2/7 | backoffice uses staff `/support` and Backoffice `/support`; developer uses crew support chat and customers uses Today/setup. |
| 29 Franchises and multiple locations | 7/18 | central uses Central `/locations/invitations`, `/join#…`, `/royalties/rules`, `/royalties/statements`, `/financials`, `/exports` and review comparison. |

## Verification boundaries

- The browser runs used local rails for accounting consent, payouts, settlement, SMS, voice, social posts and document workflows, and exercised published local site hosts. Production vendor authentication, carrier delivery, domain propagation, real payments and private partner APIs require separate verification.
- Expo Web exercised local persistence, file upload, signature drawing and a simulated location. Physical iOS/Android background geofencing, NFC, Bluetooth readers, external cameras, CarPlay, Android Auto and native OS permission prompts need device testing.
- Some lifecycle steps have no user control. The twelve benchmark runtime scenarios cover worker clocks, ledgers, callback recovery and authorization. Browser configuration, an empty-state table or a CSV filename alone gives limited evidence about downstream arithmetic or delivery.
- Four first-pass desktop journeys encountered audit fixture setup errors. The original cloned fixture had lost global provider registrations, and a bank-enrollment setup explicitly targeted a different database. The isolated fixtures were rebuilt and these journeys rerun. The execution table uses the recovered runs. The product code and canonical desktop assertions were unchanged.
