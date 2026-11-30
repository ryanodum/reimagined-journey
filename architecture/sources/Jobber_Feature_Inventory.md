# Jobber feature and functionality benchmark

**Complete reference: 448 feature entries · 29 functional areas · 219 source URLs · 53 verification items.**

The accompanying workbook provides the same detailed inventory as a filterable table, with editable competitor-coverage and review-outcome fields. This reference preserves the full behavior, entitlement, prerequisite, limitation, and evidence notes for every feature.

**Navigation:** [Interpretation and workflow guide](#how-to-read-the-inventory) · [Commercial tables](#commercial-tables) · [Full feature inventory](#full-feature-inventory) · [Verification register](#verification-register) · [Source directory](#source-directory)

**Reference date: November 29, 2026. Commercial baseline: United States; prices in USD unless explicitly identified otherwise.**

This inventory is a benchmark for assessing a competing field service management product. It covers the customer journey from lead capture and booking through estimating, dispatch, field execution, billing, payment, retention, and management reporting. It also covers administration, integrations, developer capabilities, managed services, and franchise arrangements. The detailed matrix separates individual capabilities so that a broad label such as “automation,” “payments,” or “AI” does not hide different entitlements or operating constraints.

The evidence comes from Jobber’s public pricing, product pages, Help Center, developer documentation, and selected statements by identified Jobber staff. Current public retail plans are **Core, Connect, Grow, and Plus**. Some older documentation still references other offerings or historical seat allocations; those references do not establish current retail availability. The benchmark follows the [current pricing structure](https://www.getjobber.com/pricing/) and preserves material conflicts or unresolved eligibility in the notes.

This is a research-based inventory, not a certification from testing every feature in every account. Some granular functions inherit the documented entitlement of their parent workflow; others have an explicit plan designation. Regional restrictions, account rollout, permissions, device support, partner subscriptions, and transaction eligibility can narrow what a nominally included feature delivers. These distinctions are part of the benchmark.

## How to read the inventory

| Status | Meaning |
|---|---|
| **Included** | Available within the stated plan, subject to ordinary configuration and permissions. Consult the confidence field for explicit versus inherited entitlement. |
| **Conditional** | The plan provides access, but a material prerequisite applies, such as processor activation, partner service, geography, legacy account experience, or rollout eligibility. |
| **Add-on** | Requires a separately purchased Jobber product or identified external service. The prerequisite column explains which. |
| **Not included** | The documented plan boundary excludes the capability from that tier. |
| **Unconfirmed** | The capability exists or is discussed, but the reviewed evidence does not establish the exact entitlement. This does not mean the feature is absent. |
| **Custom arrangement** | Requires a separately agreed group, franchise, or commercial arrangement rather than an established retail-tier entitlement. |

Read the tier columns together with the prerequisite, limitation, confidence, and source columns. An integration marked included can still require a paid partner subscription. An add-on may unlock a specific feature on Core without upgrading the rest of Core’s functionality. Treat experimental access separately from generally available functionality: [Jobber Labs](https://help.getjobber.com/en/articles/jobber-labs/) can have limited enrollment, change during testing, and receive different eventual commercial packaging.

## The main tier boundaries

**Core provides the central service-business workflow.** It covers clients and properties, requests, online booking, scheduling, one-off and recurring jobs, quotes, invoices, and customer self-service. It also provides a starting point for websites and administrative AI assistance. Core therefore represents a substantial baseline for a competitor. Basic quote templates and staged billing should not be assumed to require the advanced quoting tier. Sources: [Core](https://help.getjobber.com/en/articles/the-core-plan/), [quote templates](https://help.getjobber.com/en/articles/quote-templates/), [progress invoicing](https://help.getjobber.com/en/articles/progress-invoicing/).

**Connect adds operating controls and repeatable administration.** Important boundaries include custom fields, checklists, time tracking, base expense tracking, route optimization, arrival windows, automated quote and invoice follow-ups, recurring automatic payments, and eligible accounting integrations. A competitor matching Connect should test the complete administrative loop, including employee permissions, approval, exceptions, and export. Sources: [Connect](https://help.getjobber.com/en/articles/the-connect-plan/), [automations](https://help.getjobber.com/en/articles/automations/), [automatic payments](https://help.getjobber.com/en/articles/automatic-payments/).

**Grow adds richer sales presentation and operational automation.** Distinguishing capabilities include optional quote items, images and advanced quote customization, cost and margin controls, job costing, a shared two-way text inbox, location-based timers, internal scheduling suggestions, and custom automations. These capabilities have different limits: a custom automation builder is broader than a preset follow-up, and a location timer is different from live vehicle tracking. Sources: [Grow](https://help.getjobber.com/en/articles/the-grow-plan/), [custom automation builder](https://help.getjobber.com/en/articles/custom-automation-builder/), [location timers](https://help.getjobber.com/en/articles/location-timers-in-the-jobber-app/).

**Plus adds management depth and bundles several separately sold products.** It includes named crews, richer time categories and break timers, team mentions, profit alerts, revenue goals, AI-generated custom reports, and enhanced onboarding and support. It also includes Marketing Suite, Sales Pipeline, and Receptionist. These bundled products should remain separate comparison categories, because competitors may package them differently. Sources: [Plus](https://help.getjobber.com/en/articles/the-plus-plan/), [crew scheduling](https://help.getjobber.com/en/articles/crew-scheduling/), [custom reports](https://help.getjobber.com/en/articles/create-a-custom-report-with-jobber-ai/).

User capacity is a separate commercial dimension. Compare the applicable seat band and billing commitment rather than assuming one fixed employee count per tier. Current seat documentation permits one additional purchased Core seat; removing a user does not itself cancel the billed seat. Sources: [pricing](https://www.getjobber.com/pricing/), [seats](https://help.getjobber.com/en/articles/manage-team-members-and-seats/).

## Add-ons and costs beyond the base plan

The following are the principal packaging distinctions; the commercial tables provide the full price breakdown.

| Product | Current commercial treatment |
|---|---|
| **Marketing Suite** | $99/month separately on Core, Connect, and Grow; included with Plus. Covers the documented marketing bundle rather than a verified current à-la-carte price for each individual tool. |
| **Sales Pipeline** | $49/month separately on Core, Connect, and Grow; included with Plus. |
| **Receptionist** | $99/month separately, including 100 conversations per billing cycle, then $0.79 per additional conversation. Plus includes unlimited conversations. |
| **Jobber Bookkeeping** | A separate subscription on every eligible plan, **including Plus**. An official comparison page quotes a starting price of $149/month; final pricing depends on business revenue and the service quote. |

Sources: [current pricing](https://www.getjobber.com/pricing/), [add-on guide](https://help.getjobber.com/en/articles/add-on-features-to-your-jobber-plan-subscription/), [Receptionist usage rules](https://help.getjobber.com/en/articles/receptionistpowered-by-jobber-ai/), [Bookkeeping pricing description](https://www.getjobber.com/features/bookkeeping/), [published Bookkeeping starting price](https://www.getjobber.com/comparison/jobber-vs-quickbooks/).

Bookkeeping combines financial account feeds, transaction categorization, a dedicated bookkeeper, reconciliation, and financial statements. It is restricted to eligible paying US accounts and excludes trial, franchise, and distribution-channel accounts. Catch-up work is separately scoped; tax filing is not included. Receipt and supplier-invoice extraction can be available through **Plus or Bookkeeping**, but owning Plus does not include the managed bookkeeping service. Sources: [Bookkeeping](https://help.getjobber.com/en/articles/jobber-bookkeeping/), [service scope](https://www.getjobber.com/features/bookkeeping/), [supplier invoice scanning](https://help.getjobber.com/en/articles/supplier-invoice-scanning/).

Payment processing, financing, purchased leads, partner software, hardware, and domain registration can create additional costs independently of the Jobber subscription. Evaluate a representative monthly workload, including staff seats, transaction mix, Receptionist usage, and connected services. Sources: [Jobber Payments](https://help.getjobber.com/en/articles/jobber-payments-basics/), [App Marketplace](https://help.getjobber.com/en/articles/app-marketplace/).

## Workflow coverage and distinctions that matter

**Customer records and intake.** Jobber connects client records, multiple service properties, contacts, lead sources, request forms, assessments, and direct bookings. Booking tests should distinguish customer-facing slot availability from internal scheduling assistance, and verify geographic eligibility, staff availability, and approval rules. A recurring customer can have several properties and separate work records, so a benchmark should follow identity and property information across the workflow. Sources: [clients](https://help.getjobber.com/en/articles/client-basics/), [request and booking settings](https://help.getjobber.com/en/articles/requests-and-bookings-settings/), [online booking](https://help.getjobber.com/en/articles/online-booking/).

**Scheduling and field execution.** Calendar views, assignments, visits, recurrence, maps, mobile instructions, notes, photos, checklists, and time entries form the operating layer. Important distinctions include multiple people assigned to a visit versus a reusable named crew; action-based GPS waypoints versus continuous fleet telemetry; and cached mobile work versus full offline operation. The current and legacy schedule experiences also differ. Sources: [New Schedule](https://help.getjobber.com/en/articles/new-schedule/), [crew scheduling](https://help.getjobber.com/en/articles/crew-scheduling/), [GPS waypoints](https://help.getjobber.com/en/articles/gps-waypoint-tracking/), [offline operation](https://help.getjobber.com/en/articles/use-the-jobber-app-offline/).

**Selling, billing, and collecting.** The inventory separates quote preparation, customer choices, approval and signatures, deposits, conversion, invoice generation, progress billing, recurring billing, collections, refunds, and reconciliation. Grow’s richer proposal tools should be assessed independently of the base quote workflow. Embedding Google reviews additionally depends on review-tool access. Customer-entered partial online payment is different from a staged payment schedule and is unavailable on progress invoices. Sources: [advanced quotes](https://help.getjobber.com/en/articles/advanced-quote-customization/), [progress invoicing](https://help.getjobber.com/en/articles/progress-invoicing/), [payment collection](https://help.getjobber.com/en/articles/how-to-collect-payment-on-an-invoice/).

**Payments and financing.** Online cards, eligible bank payments, saved payment methods, in-person acceptance, tips, refunds, and payouts have their own requirements. Tap to Pay requires compatible equipment and connectivity; a physical reader is a separate hardware route. Consumer financing and business capital involve eligibility, underwriting, and distinct fees. They should not be scored as universally available subscription benefits. Sources: [Tap to Pay](https://help.getjobber.com/en/articles/tap-to-pay/), [ACH](https://help.getjobber.com/en/articles/bank-payments-ach/), [Wisetack](https://help.getjobber.com/en/articles/jobber-and-wisetack-consumer-financing-integration/), [Capital](https://help.getjobber.com/en/articles/jobber-capital/).

**Marketing and AI.** The marketing scope extends beyond email to reviews, referrals, social publishing, showcases, a planning calendar, brand assets, and attribution. Administrative AI chat, mobile voice actions, automated quote drafting, Receptionist, external AI-assistant access, and AI custom reports are separate capabilities. Role permissions and supported actions differ between them; the existence of an AI connection does not establish unrestricted record editing. Sources: [marketing plan](https://help.getjobber.com/en/articles/marketing-plan-marketing-tools/), [Jobber AI](https://help.getjobber.com/en/articles/jobber-ai-voice-and-chat-beta/), [external AI assistants](https://help.getjobber.com/en/articles/connect-jobber-to-ai-assistants/).

**Finance, reporting, and organization.** Operational reports, job costing, payroll preparation, accounting sync, and managed bookkeeping answer different questions. Preparing approved timesheets does not establish native payroll processing. Franchise accounts retain separate operating records and subscriptions; Jobber Central adds group visibility and royalty reporting through a custom arrangement, with no established automatic Plus entitlement. Sources: [pay periods](https://help.getjobber.com/en/articles/set-up-and-approve-pay-periods/), [franchise accounts](https://help.getjobber.com/en/articles/franchising-adding-another-account/), [Jobber Central](https://help.getjobber.com/en/articles/jobber-central-basics-jobber-central/).

## Integration boundaries and unresolved areas

QuickBooks Online and Xero start at **Connect**; Bookkeeping on Core does not grant a QuickBooks connection. Bookkeeping can coexist with an otherwise eligible existing integration. The new QuickBooks integration uses an optional initial import followed by one-way synchronization from Jobber; paid status does not flow back from QuickBooks. Legacy behavior must be assessed separately. Xero likewise has documented directionality and reconciliation exceptions. Sources: [QuickBooks eligibility](https://help.getjobber.com/en/articles/how-to-connect-jobber-and-quickbooks-online-new-quickbooks-integration/), [new sync behavior](https://help.getjobber.com/en/articles/how-items-sync-between-jobber-and-quickbooks-online-new-quickbooks-integration/), [Xero](https://help.getjobber.com/en/articles/jobber-and-xero-integration/).

Partner coverage should retain the partner’s identity. For example, Ply supplies inventory-related integration, FleetSharp supplies live tracking, and DocuSign supplies contract workflows including change-order signatures. Custom fields, recurring jobs, and signed documents do not by themselves establish dedicated native equipment histories, membership benefit accounting, procurement, or a versioned change-order ledger. These areas remain explicit demonstration questions where the reviewed evidence is incomplete. Sources: [Ply announcement](https://productupdates.getjobber.com/79867-simplify-inventory-tracking-with-instant-access-to-materials-in-jobber-with-ply), [FleetSharp](https://help.getjobber.com/en/articles/fleetsharp-tracker-devices/), [DocuSign](https://help.getjobber.com/en/articles/jobber-and-docusign-integration/), [custom fields](https://help.getjobber.com/en/articles/custom-fields/).

Other open issues include exact lower-tier API entitlement, website-chat packaging, several mobile-versus-web quotation differences, and rollout-dependent property enrichment. Pricebook has been described by Jobber’s Product Team as a Lab with a waitlist, rather than an unrestricted retail feature. Record/report exports are documented, but a complete account backup and restore mechanism is not established by those exports. Sources: [developer documentation](https://developer.getjobber.com/docs/), [website tools](https://help.getjobber.com/en/articles/website-marketing-tools/), [property enrichment](https://help.getjobber.com/en/articles/view-property-enrichment-data/), [Pricebook statement](https://community.getjobber.com/discussions/jobber-now-2026-qa/welcome-to-the-jobber-now-2026-qa-board/16813/replies/16827), [exports](https://help.getjobber.com/en/articles/export-your-data-from-jobber/).

## Acceptance scenarios for competitor benchmarking

Use a common test dataset and record the minimum plan, add-ons, setup effort, supported devices, manual interventions, and recurring cost for each scenario. The following are proposed benchmark tests, not claims that every desired behavior is supported by Jobber. Preserve exceptions as results instead of collapsing each scenario into a single checkbox.

1. **Lead to scheduled work.** Submit a branded request with property details and photos; book an eligible assessment or service; approve it where necessary; convert the record into work. Check duplicate-client handling, attribution, service-area rejection, staff availability, and information carried forward. Reference: [request and booking settings](https://help.getjobber.com/en/articles/requests-and-bookings-settings/).

2. **Quote with customer choices.** Reuse a template, add optional services, show relevant images, set a deposit, and collect approval. Verify customer-selected totals, retained signatures, quote-to-job conversion, margin visibility, and whether reviews require additional entitlement. Repeat on web and mobile. References: [Grow quoting](https://help.getjobber.com/en/articles/quoting-on-the-grow-plan/), [advanced quotes](https://help.getjobber.com/en/articles/advanced-quote-customization/).

3. **Staged project billing.** Create a one-off project with a deposit and several percentage or fixed-amount invoices. Change the job total, issue later stages, record payments, and inspect the remaining balance. Check customer visibility and distinguish progress invoices from ordinary partial-payment collection. Reference: [progress invoicing](https://help.getjobber.com/en/articles/progress-invoicing/).

4. **Recurring service and automatic collection.** Schedule weekly visits with a different billing cadence, save an authorized payment method, and trigger collection. Test a failed payment, schedule changes, cancellation, and reconciliation. Document any manual intervention and avoid assuming this demonstrates a full membership-benefits system. References: [recurring jobs](https://help.getjobber.com/en/articles/create-a-recurring-job/), [automatic payments](https://help.getjobber.com/en/articles/automatic-payments/).

5. **Dispatch disruption.** Mix fixed appointments and flexible visits, optimize routes, remove a worker, and reschedule affected work. Compare multiple-person assignments with named crews and inspect propagation of crew changes. Confirm which work is eligible for optimization and which changes require the web application. References: [route optimization](https://help.getjobber.com/en/articles/route-optimization-new-schedule/), [crews](https://help.getjobber.com/en/articles/crew-scheduling/).

6. **Field work without connectivity.** Open the day’s schedule online, disconnect, complete a checklist, add a photo and note, record time, and finish a visit. Reconnect and inspect synchronization and resulting history. Attempt an uncached visit and payment collection to establish the actual offline boundary. Reference: [offline operation](https://help.getjobber.com/en/articles/use-the-jobber-app-offline/).

7. **Profitability and labor administration.** Combine billable work, labor, materials, reimbursable expenses, breaks, and overtime. Inspect job profit, time approval, and payroll export; test changed labor rates and recurring work. Check for double-counted costs and distinguish payroll preparation from employee payment. References: [job costing](https://help.getjobber.com/en/articles/job-costing/), [overtime rules](https://help.getjobber.com/en/articles/set-up-overtime-rules/).

8. **Accounting and cash reconciliation.** Sync a client, invoice, deposit, card payment, tip, refund, and processor payout. Test an update made only in the accounting system, a historical import, and a sync error. Record directionality, duplicate prevention, timing, and manual reconciliation. Reference: [QuickBooks synchronization](https://help.getjobber.com/en/articles/how-items-sync-between-jobber-and-quickbooks-online-new-quickbooks-integration/).

9. **Missed-call recovery and AI intake.** Route an after-hours caller through Receptionist, create a request, book an eligible appointment, and escalate to a person. Inspect the transcript and outcome. Test the 100-conversation allowance, pause-versus-overage behavior, and the separate Plus treatment. Reference: [Receptionist](https://help.getjobber.com/en/articles/receptionistpowered-by-jobber-ai/).

10. **Retention and attributable growth.** Complete a job, trigger an eligible review request, send a segmented campaign, and follow a referral through credit application. Check suppression, scheduling, approvals, and attribution windows. A successful send alone does not establish revenue attribution or correct reward accounting. References: [campaigns](https://help.getjobber.com/en/articles/campaigns-marketing-tools/), [reviews](https://help.getjobber.com/en/articles/reviews-marketing-tools/).

11. **Roles, AI, and integration permissions.** Compare owner, dispatcher, and field-worker access to prices, customer details, messages, and reports. Run equivalent requests through native AI and an external assistant. Record read/write limits and what happens when an integration’s authorizing user is deactivated. References: [permissions](https://help.getjobber.com/en/articles/user-permissions/), [external assistants](https://help.getjobber.com/en/articles/connect-jobber-to-ai-assistants/), [Marketplace](https://help.getjobber.com/en/articles/app-marketplace/).

12. **Scale and data portability.** Add a location, share a user, inspect seat counting and consolidated results, then export clients, jobs, invoices, and supporting evidence. Test whether the exported information can reconstruct useful records elsewhere. Separate demonstrated portability from an assumed full restore or continued access after cancellation. References: [franchising](https://help.getjobber.com/en/articles/franchising-adding-another-account/), [exports](https://help.getjobber.com/en/articles/export-your-data-from-jobber/), [cancellation](https://help.getjobber.com/en/articles/cancel-your-jobber-subscription/).

## Commercial tables

### Regular subscription prices

All figures below are USD per month. The annual column is a monthly equivalent billed annually in advance. A monthly payment with a 12-month term is a different contract from month-to-month billing. Use regular rates for a stable competitor benchmark and evaluate introductory offers separately.

| Plan | Included users | Month-to-month | Monthly, 12-month commitment | Annual prepaid: monthly equivalent | Annual prepayment |
| --- | --- | --- | --- | --- | --- |
| Core | 1 | $49 | $39 | $29 | $348 |
| Connect | 1 | $139 | $119 | $99 | $1,188 |
| Connect | 5 | $199 | $169 | $149 | $1,788 |
| Connect | 10 | $299 | $259 | $229 | $2,748 |
| Connect | 15 | $399 | $339 | $299 | $3,588 |
| Grow | 1 | $199 | $169 | $149 | $1,788 |
| Grow | 5 | $299 | $259 | $229 | $2,748 |
| Grow | 10 | $399 | $349 | $299 | $3,588 |
| Grow | 15 | $499 | $429 | $399 | $4,788 |
| Plus | 5 | $499 | $439 | $399 | $4,788 |
| Plus | 10 | $599 | $499 | $449 | $5,388 |
| Plus | 15 | $699 | $599 | $529 | $6,348 |

Source: [S217](https://www.getjobber.com/pricing/).

**Seat and billing nuances.** Public pricing offers different seat bands within Connect, Grow, and Plus; 16 or more users require a custom quote. Core starts with one user and permits one purchased extra seat. A $29 monthly extra-user rate appears on first-party comparison pages, but the latest seat-management article directs users to their in-account purchase flow without publishing the rate. Treat $29 as a reference requiring checkout confirmation. Removing or deactivating a person does not cancel a purchased seat. Older plan descriptions with one fixed seat allowance per tier do not override the current pricing grid. Applicable taxes, partner fees, transaction charges, and separately purchased modules are additional. Sources: [S217](https://www.getjobber.com/pricing/), [S134](https://help.getjobber.com/en/articles/manage-team-members-and-seats/), [S213](https://www.getjobber.com/comparison/jobber-vs-housecall-pro/), [S074](https://help.getjobber.com/en/articles/how-to-subscribe/).

### Introductory offer snapshot — separate from regular rates

The page reviewed November 29, 2026 advertised an offer ending November 30. The monthly and monthly-with-commitment figures below apply to the first three months; the annual monthly equivalent applies to the first year. These are time-limited acquisition prices, not ongoing benchmark rates. Eligibility and checkout terms should be confirmed.

| Plan | Users | Month-to-month: first 3 months | 12-month term: first 3 months | First year: annual monthly equivalent | First-year prepayment |
| --- | --- | --- | --- | --- | --- |
| Core | 1 | $30 | $20 | $21 | $252 |
| Connect | 1 | $84 | $60 | $70 | $840 |
| Connect | 5 | $120 | $85 | $105 | $1,260 |
| Connect | 10 | $180 | $130 | $161 | $1,932 |
| Connect | 15 | $240 | $170 | $210 | $2,520 |
| Grow | 1 | $120 | $85 | $105 | $1,260 |
| Grow | 5 | $180 | $130 | $161 | $1,932 |
| Grow | 10 | $240 | $175 | $210 | $2,520 |
| Grow | 15 | $300 | $215 | $280 | $3,360 |
| Plus | 5 | $300 | $220 | $280 | $3,360 |
| Plus | 10 | $360 | $250 | $315 | $3,780 |
| Plus | 15 | $420 | $300 | $371 | $4,452 |

Source: [S217](https://www.getjobber.com/pricing/).

### Add-ons, managed services, and other commercial arrangements

A separately sold module, a managed service, a transaction fee, and a partner subscription are different cost categories. The following table preserves those distinctions. Marketing Suite, Sales Pipeline, and Receptionist are bundled in Plus; Bookkeeping is separately charged on Plus.

| Product or service | Published price / basis | Eligible plans | Plus treatment | Limits / commercial notes | Sources |
| --- | --- | --- | --- | --- | --- |
| Marketing Suite | USD 99/month; Monthly add-on; no annual add-on subscription | Core, Connect, Grow | Yes | US/Canada/UK. Bundles Campaigns, Reviews, Referrals, Job Showcase, Social Posting, Marketing Plan; also Brand Center, Marketing Focus, Files and Media. No current separate a-la-carte prices verified. | [S217](https://www.getjobber.com/pricing/), [S010](https://help.getjobber.com/en/articles/add-on-features-to-your-jobber-plan-subscription/), [S138](https://help.getjobber.com/en/articles/marketing-performance-marketing-tools/) |
| Receptionist | USD 99/month + USD 0.79/additional conversation; 100 included conversations per billing cycle; excess billed next monthly renewal | Core, Connect, Grow | Yes; unlimited conversations | US/Canada/UK; dedicated number; paid plan. Spam/no-conversation calls excluded; SMS session up to24h. Can pause at allowance instead of overage. Website-only chat entitlement ambiguous. | [S217](https://www.getjobber.com/pricing/), [S162](https://help.getjobber.com/en/articles/receptionistpowered-by-jobber-ai/) |
| Sales Pipeline | USD 49/month; Separate add-on subscription | Core, Connect, Grow | Yes | Admin or Pipeline permissions; 25 custom stages; custom stages do not trigger automations; desktop-only opportunity tasks. | [S217](https://www.getjobber.com/pricing/), [S176](https://help.getjobber.com/en/articles/sales-pipeline/) |
| Custom domain | Partner-specific purchase/renewal; not publicly fixed; Registrar billing | All paid plans with published Jobber website | Website connection available; domain cost not bundled | IONOS new purchase; existing domains through Entri/manual DNS. | [S184](https://help.getjobber.com/en/articles/set-up-a-custom-domain-for-your-website-marketing-tools/) |
| Third-party extensions | Varies by partner; hardware, usage and subscription fees may apply; Partner terms | Integration-specific | Connector access does not include partner subscription | Do not treat marketplace availability as all integrations available on Core. | [S014](https://help.getjobber.com/en/articles/app-marketplace/) |
| Jobber Bookkeeping | From $149/month on official comparison page; revenue-based quote; Separate monthly subscription | Core, Connect, Grow, Plus | No | US paying accounts only; not trials/franchise/DC. Exact revenue bands not public. | [S214](https://www.getjobber.com/comparison/jobber-vs-quickbooks/), [S216](https://www.getjobber.com/features/bookkeeping/), [S117](https://help.getjobber.com/en/articles/jobber-bookkeeping/) |
| Catch-up bookkeeping | Custom quote; Separately scoped historical cleanup | Bookkeeping-eligible accounts | No | Up to 24 months of historical books. | [S216](https://www.getjobber.com/features/bookkeeping/) |
| Additional user seats | $29/month per user published on comparison pages; verify in account; Purchased seats in addition to plan's base allocation | Core allows one extra seat; higher tiers allow add-ons; 16+ sales quote | Base seat band only | Unassigning a person does not cancel the billed seat. Franchise seats count per account. | [S213](https://www.getjobber.com/comparison/jobber-vs-housecall-pro/), [S134](https://help.getjobber.com/en/articles/manage-team-members-and-seats/) |
| Jobber Central / franchise arrangement | Custom pricing / arrangement; Per-account subscriptions plus agreed group arrangement | Eligible linked paid accounts; no public flat tier mapping | Not established | Individual accounts remain separate. Central availability is a group/admin entitlement. | [S120](https://help.getjobber.com/en/articles/jobber-central-basics-jobber-central/), [S063](https://help.getjobber.com/en/articles/franchising-adding-another-account/), [S217](https://www.getjobber.com/pricing/) |
| Physical card reader | Current hardware price not publicly verified; Optional hardware purchase plus processing | All eligible Jobber Payments plans | No hardware inclusion established | US only; internet connection required. | [S119](https://help.getjobber.com/en/articles/jobber-card-reader/) |
| Jobber Capital | Individual financing offer; fixed fee / terms; Separate financing agreement | Payment-history and underwriting eligibility | No automatic financing entitlement | Not a subscription feature or guaranteed credit line. | [S118](https://help.getjobber.com/en/articles/jobber-capital/) |

**Advertised values are not verified selling prices.** Dollar amounts attached to Plus onboarding, support, an API tour, or import assistance describe advertised value. They do not establish a separately purchasable add-on price. Likewise, this review did not establish current standalone à-la-carte prices for Campaigns, Reviews, and Referrals outside Marketing Suite. Source: [S217](https://www.getjobber.com/pricing/).

### Transaction and usage charges

The card and bank-payment figures are a US benchmark. Supported regions, negotiated rates, underwriting, card/device eligibility, and account-specific limits may change the effective fee. A subscription entitlement does not waive processing charges.

| Charge | Published benchmark fee | Basis / eligibility | Notes | Source |
| --- | --- | --- | --- | --- |
| Online card payment | 2.9% + $0.30 | Per transaction; Eligible Jobber Payments account | US benchmark rate. Regional and negotiated account rates can differ. | [S217](https://www.getjobber.com/pricing/) |
| Tap to Pay | 2.7% + $0.30 | Per transaction; Supported mobile device; US/Canada | No extra reader required. | [S191](https://help.getjobber.com/en/articles/tap-to-pay/) |
| ACH bank payment | 1% | Per transaction; US Jobber Payments account | Account-specific transaction and rolling limits apply. | [S021](https://help.getjobber.com/en/articles/bank-payments-ach/) |
| Instant payout | 1% | Additional payout fee; Eligible US/Canada account | Extra charge on top of payment processing; availability/limits apply. | [S080](https://help.getjobber.com/en/articles/instant-payouts/) |
| Wisetack financing | 3.9% | Merchant financing fee; Approved US businesses and customers | Eligible residential one-off jobs $500–$65,000; financing is a partner service. | [S113](https://help.getjobber.com/en/articles/jobber-and-wisetack-consumer-financing-integration/) |
| Receptionist overage | $0.79 | Per conversation over allowance; Standalone Receptionist add-on | 100 conversations included; Plus unlimited. Spam/no-conversation calls excluded. | [S162](https://help.getjobber.com/en/articles/receptionistpowered-by-jobber-ai/) |

## Full feature inventory

The availability tables make plan comparisons explicit. Each table is followed by the complete behavior and boundary notes for its rows. IDs are stable across this reference and the workbook. An Included row may inherit its plan mapping from the parent workflow; the evidence note identifies inferred or unresolved mapping. A partner connector may be included while the partner product is separately paid.

**Do not use raw feature counts as a weighted parity score.** Rows intentionally distinguish parent workflows, subfunctions, and edge cases. A competitor assessment should weight the workflows relevant to its target customer and test end-to-end outcomes.

| Area | Entries | Jump to section |
| --- | --- | --- |
| Customer records | 21 | [Customer records](#01-customer-records) |
| Intake and online booking | 15 | [Intake and online booking](#02-intake-and-online-booking) |
| Client portal | 8 | [Client portal](#03-client-portal) |
| Quoting and sales | 28 | [Quoting and sales](#04-quoting-and-sales) |
| Sales pipeline | 7 | [Sales pipeline](#05-sales-pipeline) |
| Scheduling and dispatch | 17 | [Scheduling and dispatch](#06-scheduling-and-dispatch) |
| Jobs and visits | 9 | [Jobs and visits](#07-jobs-and-visits) |
| Mobile and documentation | 18 | [Mobile and documentation](#08-mobile-and-documentation) |
| Checklists and specialist work | 10 | [Checklists and specialist work](#09-checklists-and-specialist-work) |
| Time and workforce | 15 | [Time and workforce](#10-time-and-workforce) |
| Expenses and profitability | 15 | [Expenses and profitability](#11-expenses-and-profitability) |
| Invoicing and receivables | 26 | [Invoicing and receivables](#12-invoicing-and-receivables) |
| Payments | 24 | [Payments](#13-payments) |
| Customer communications | 18 | [Customer communications](#14-customer-communications) |
| Automation | 4 | [Automation](#15-automation) |
| Websites | 10 | [Websites](#16-websites) |
| Marketing | 48 | [Marketing](#17-marketing) |
| AI Receptionist | 15 | [AI Receptionist](#18-ai-receptionist) |
| AI tools | 14 | [AI tools](#19-ai-tools) |
| Reporting | 25 | [Reporting](#20-reporting) |
| Team administration | 7 | [Team administration](#21-team-administration) |
| Accounting integrations | 9 | [Accounting integrations](#22-accounting-integrations) |
| Managed bookkeeping | 12 | [Managed bookkeeping](#23-managed-bookkeeping) |
| Financial services | 7 | [Financial services](#24-financial-services) |
| Integrations | 32 | [Integrations](#25-integrations) |
| Developer platform | 5 | [Developer platform](#26-developer-platform) |
| Security and account controls | 4 | [Security and account controls](#27-security-and-account-controls) |
| Support and onboarding | 7 | [Support and onboarding](#28-support-and-onboarding) |
| Franchises and multiple locations | 18 | [Franchises and multiple locations](#29-franchises-and-multiple-locations) |

### 01. Customer records

| ID | Capability | Core | Connect | Grow | Plus |
| --- | --- | --- | --- | --- | --- |
| OPS001 | Client records and searchable directory | Included | Included | Included | Included |
| OPS002 | Multiple contact methods | Included | Included | Included | Included |
| OPS003 | Additional client contacts | Included | Included | Included | Included |
| OPS004 | Client work and billing timeline | Included | Included | Included | Included |
| OPS005 | Client communication history | Included | Included | Included | Included |
| OPS006 | Multiple service properties | Included | Included | Included | Included |
| OPS007 | Property-specific contacts | Included | Included | Included | Included |
| OPS008 | Address autocomplete and map pins | Included | Included | Included | Included |
| OPS009 | Property merge | Included | Included | Included | Included |
| OPS010 | Lead/client lifecycle labels | Included | Included | Included | Included |
| OPS011 | Custom lead-source taxonomy | Included | Included | Included | Included |
| OPS012 | UTM lead attribution | Included | Included | Included | Included |
| OPS013 | Client tags and filters | Included | Included | Included | Included |
| OPS014 | Archive and restore client visibility | Included | Included | Included | Included |
| OPS015 | Merge duplicate clients | Included | Included | Included | Included |
| OPS016 | Client bulk import and updates | Included | Included | Included | Included |
| OPS017 | Client CSV/vCard export | Included | Included | Included | Included |
| OPS018 | Custom fields across records | Not included | Included | Included | Included |
| OPS019 | Transferable/client-facing custom fields | Not included | Included | Included | Included |
| OPS020 | Public property enrichment | Add-on | Add-on | Add-on | Conditional |
| OPS021 | Property-aware AI research | Add-on | Add-on | Add-on | Conditional |

#### Behavior, prerequisites, and limits

**OPS001 — Client records and searchable directory.** Store people or companies with phone, email, address and linked work history. **Delivery:** Native product. **Evidence basis:** High. **Sources:** [S034](https://help.getjobber.com/en/articles/client-basics/), [S196](https://help.getjobber.com/en/articles/the-core-plan/).

**OPS002 — Multiple contact methods.** Keep several labeled emails and phone numbers; designate a primary contact method. **Delivery:** Native product. **Evidence basis:** High. **Sources:** [S034](https://help.getjobber.com/en/articles/client-basics/).

**OPS003 — Additional client contacts.** Add people with roles and per-contact communication choices; designate billing contacts. **Delivery:** Native product. **Limits:** Additional client contacts can access the client's hub. **Evidence basis:** High. **Sources:** [S034](https://help.getjobber.com/en/articles/client-basics/).

**OPS004 — Client work and billing timeline.** Review requests, quotes, jobs, invoices, balances, payment methods and scheduled visits from the client profile. **Delivery:** Native product. **Evidence basis:** High. **Sources:** [S034](https://help.getjobber.com/en/articles/client-basics/).

**OPS005 — Client communication history.** Client-level communication tab consolidates email and text history. **Delivery:** Native product. **Limits:** Sending two-way SMS retains Grow/Plus gate. **Evidence basis:** High. **Sources:** [S034](https://help.getjobber.com/en/articles/client-basics/).

**OPS006 — Multiple service properties.** One client can own many service locations while retaining a separate billing address. **Delivery:** Native product. **Limits:** Each property must belong to one client. **Evidence basis:** Inferred/conditional: base-workflow inference; no separate tier box. **Sources:** [S154](https://help.getjobber.com/en/articles/properties/).

**OPS007 — Property-specific contacts.** Associate contacts and billing roles with one or multiple properties. **Delivery:** Native product. **Limits:** Creation/editing from client-create or property-edit screens. **Evidence basis:** Inferred/conditional: base-workflow inference; no separate tier box. **Sources:** [S154](https://help.getjobber.com/en/articles/properties/).

**OPS008 — Address autocomplete and map pins.** Use Google address suggestions or manual addresses and adjust an inaccurate property map pin. **Delivery:** Native product. **Limits:** No native notes field on properties; use client/job notes or custom fields. **Evidence basis:** Inferred/conditional: base-workflow inference; no separate tier box. **Sources:** [S154](https://help.getjobber.com/en/articles/properties/).

**OPS009 — Property merge.** Combine duplicate properties within a client's record. **Delivery:** Native product. **Limits:** Workflow documented; separately verify merge consequences in pilot. **Evidence basis:** Inferred/conditional: base-workflow inference; no separate tier box. **Sources:** [S154](https://help.getjobber.com/en/articles/properties/).

**OPS010 — Lead/client lifecycle labels.** Lead converts to client when a quote is approved, job created or invoice sent. **Delivery:** Native product. **Limits:** Lead status cannot be restored after conversion; imported contacts enter as clients. **Evidence basis:** High. **Sources:** [S128](https://help.getjobber.com/en/articles/lead-management/).

**OPS011 — Custom lead-source taxonomy.** Track acquisition channel using default or custom choices. **Delivery:** Native product. **Limits:** Maximum 100 sources including defaults. **Evidence basis:** High. **Sources:** [S128](https://help.getjobber.com/en/articles/lead-management/).

**OPS012 — UTM lead attribution.** Capture UTM source, medium, campaign, term and content from request/booking links. **Delivery:** Native product. **Limits:** Some integrations lock source values; QuickBooks/Zapier do not auto-populate integration source. **Evidence basis:** High. **Sources:** [S128](https://help.getjobber.com/en/articles/lead-management/).

**OPS013 — Client tags and filters.** Segment clients by region, service or other tags; filter and bulk edit tags. **Delivery:** Native product. **Limits:** Web only; tags do not appear in app. Maximum 10,500 tag additions in a bulk operation. **Evidence basis:** Inferred/conditional: base-workflow inference; no separate tier box. **Sources:** [S190](https://help.getjobber.com/en/articles/tags/).

**OPS014 — Archive and restore client visibility.** Retain past work and billing records while removing inactive clients from the active list. **Delivery:** Native product. **Limits:** Archived clients retain Client Hub access. **Evidence basis:** Inferred/conditional: base-workflow inference; no separate tier box. **Sources:** [S034](https://help.getjobber.com/en/articles/client-basics/).

**OPS015 — Merge duplicate clients.** Combine work, contacts and communication into a designated primary client. **Delivery:** Native product. **Limits:** Web only; permanent; one pair at a time. Secondary saved payment methods/ACH consent do not transfer; external apps require separate cleanup. **Evidence basis:** High. **Sources:** [S141](https://help.getjobber.com/en/articles/merge-duplicate-clients/).

**OPS016 — Client bulk import and updates.** Map CSV, TSV or PSV client data, multiple properties, tags and balances; update existing clients via import. **Delivery:** Native product. **Limits:** Admin only; under 2.5 MB per import, approximately 5,000 rows; custom lead-source names cannot be imported. **Evidence basis:** Inferred/conditional: base-workflow inference; no separate tier box. **Sources:** [S075](https://help.getjobber.com/en/articles/import-clients/).

**OPS017 — Client CSV/vCard export.** Export all clients or filter by tags, including contacts, properties and custom fields. **Delivery:** Native product. **Limits:** Admin/account owner only; larger CSV exports split around 1,499 client rows per file. **Evidence basis:** High. **Sources:** [S059](https://help.getjobber.com/en/articles/export-client-information/).

**OPS018 — Custom fields across records.** Define fields on clients, properties, quotes, jobs, invoices and team members. **Delivery:** Native product. **Limits:** Text, numeric, area, dropdown and boolean types; >50 fields may impair performance. **Evidence basis:** High. **Sources:** [S049](https://help.getjobber.com/en/articles/custom-fields/).

**OPS019 — Transferable/client-facing custom fields.** Carry values forward through workflow; choose fields to display to clients and in reports. **Delivery:** Native product. **Limits:** Forward-only transfer; a transferable field cannot later become non-transferable. **Evidence basis:** High. **Sources:** [S049](https://help.getjobber.com/en/articles/custom-fields/).

**OPS020 — Public property enrichment.** Display estimated home value, construction year and lot size. **Delivery:** Native product. **Prerequisite:** Plus or Sales Pipeline add-on. **Limits:** US business and US properties only; gradual rollout; web only; cannot opt out. **Evidence basis:** High. **Sources:** [S208](https://help.getjobber.com/en/articles/view-property-enrichment-data/).

**OPS021 — Property-aware AI research.** Ask Jobber AI for further context using the property's enrichment data. **Delivery:** Native product. **Prerequisite:** Plus or Sales Pipeline add-on. **Limits:** Web only; same US and rollout restrictions. **Evidence basis:** High. **Sources:** [S208](https://help.getjobber.com/en/articles/view-property-enrichment-data/).

### 02. Intake and online booking

| ID | Capability | Core | Connect | Grow | Plus |
| --- | --- | --- | --- | --- | --- |
| OPS022 | Manual request intake | Included | Included | Included | Included |
| OPS023 | Reusable request form builder | Included | Included | Included | Included |
| OPS024 | Typed intake questions | Included | Included | Included | Included |
| OPS025 | Form branding and multi-page flow | Included | Included | Included | Included |
| OPS026 | Embedded and linked forms | Included | Included | Included | Included |
| OPS027 | Assessment bookings with approval | Included | Included | Included | Included |
| OPS028 | Direct service/job booking | Included | Included | Included | Included |
| OPS029 | Bookable service catalog | Included | Included | Included | Included |
| OPS030 | Booking lead time and intervals | Included | Included | Included | Included |
| OPS031 | Geographic booking eligibility | Included | Included | Included | Included |
| OPS032 | Employee booking availability | Included | Included | Included | Included |
| OPS033 | Efficient online-booking slots | Included | Included | Included | Included |
| OPS034 | Request-to-work conversion | Included | Included | Included | Included |
| OPS035 | Manual assessment scheduling | Included | Included | Included | Included |
| OPS036 | Booking notifications and client details | Included | Included | Included | Included |

#### Behavior, prerequisites, and limits

**OPS022 — Manual request intake.** Capture telephone, email or in-person inquiries as requests and track their status. **Delivery:** Native product. **Evidence basis:** High. **Sources:** [S169](https://help.getjobber.com/en/articles/request-basics/).

**OPS023 — Reusable request form builder.** Create multiple branded forms with sections, required fields and different service-intake purposes. **Delivery:** Native product. **Limits:** Web admin setup; one booking type per form. **Evidence basis:** High. **Sources:** [S170](https://help.getjobber.com/en/articles/requests-and-bookings-settings/).

**OPS024 — Typed intake questions.** Support text, number, area, dates, yes/no, single/multiple choice and image uploads. **Delivery:** Native product. **Limits:** Request image upload: up to 10 JPEG/PNG/HEIC files per form; each under 10 MB. **Evidence basis:** High. **Sources:** [S170](https://help.getjobber.com/en/articles/requests-and-bookings-settings/).

**OPS025 — Form branding and multi-page flow.** Apply logo/brand colors; sections become form pages. **Delivery:** Native product. **Evidence basis:** High. **Sources:** [S170](https://help.getjobber.com/en/articles/requests-and-bookings-settings/).

**OPS026 — Embedded and linked forms.** Share through website, social, Client Hub or direct links; designate a default form. **Delivery:** Native product. **Evidence basis:** High. **Sources:** [S011](https://help.getjobber.com/en/articles/add-your-request-and-booking-forms-to-your-website-and-social-media/).

**OPS027 — Assessment bookings with approval.** Customers select an appointment for evaluation; staff can accept, schedule or decline. **Delivery:** Native product. **Limits:** New assessment forms require approval by default, configurable. **Evidence basis:** High. **Sources:** [S169](https://help.getjobber.com/en/articles/request-basics/).

**OPS028 — Direct service/job booking.** Book service into available time; automatically create request and scheduled one-off job. **Delivery:** Native product. **Evidence basis:** High. **Sources:** [S147](https://help.getjobber.com/en/articles/online-booking/).

**OPS029 — Bookable service catalog.** Expose services with descriptions, prices, durations and quantity controls. **Delivery:** Native product. **Limits:** Up to 100 services; durations 15 minutes–12 hours; quantity scales price and duration. **Evidence basis:** High. **Sources:** [S147](https://help.getjobber.com/en/articles/online-booking/).

**OPS030 — Booking lead time and intervals.** Set earliest availability and selectable time-slot increments. **Delivery:** Native product. **Evidence basis:** High. **Sources:** [S147](https://help.getjobber.com/en/articles/online-booking/).

**OPS031 — Geographic booking eligibility.** Restrict online booking by configured service area. **Delivery:** Native product. **Limits:** Outside-area users are directed to contact the business. **Evidence basis:** High. **Sources:** [S170](https://help.getjobber.com/en/articles/requests-and-bookings-settings/).

**OPS032 — Employee booking availability.** Choose staff working days/hours and prevent overlap with timed work. **Delivery:** Native product. **Limits:** If multiple staff are available, assignment is random. Events do not block bookings; timed tasks/visits do. **Evidence basis:** High. **Sources:** [S147](https://help.getjobber.com/en/articles/online-booking/).

**OPS033 — Efficient online-booking slots.** Offer slots near existing work using address and estimated driving time. **Delivery:** Native product. **Limits:** Separate from internal Find a Time feature, which starts at Grow. **Evidence basis:** High. **Sources:** [S147](https://help.getjobber.com/en/articles/online-booking/).

**OPS034 — Request-to-work conversion.** Convert request to quote or job while retaining intake context. **Delivery:** Native product. **Evidence basis:** High. **Sources:** [S169](https://help.getjobber.com/en/articles/request-basics/), [S178](https://help.getjobber.com/en/articles/schedule-an-assessment/).

**OPS035 — Manual assessment scheduling.** Schedule, assign and complete an assessment before deciding whether work proceeds. **Delivery:** Native product. **Evidence basis:** High. **Sources:** [S178](https://help.getjobber.com/en/articles/schedule-an-assessment/).

**OPS036 — Booking notifications and client details.** Notify admins of online bookings; provide customer confirmation and appointment detail in Client Hub. **Delivery:** Native product. **Evidence basis:** High. **Sources:** [S147](https://help.getjobber.com/en/articles/online-booking/).

### 03. Client portal

| ID | Capability | Core | Connect | Grow | Plus |
| --- | --- | --- | --- | --- | --- |
| CC-001 | Branded, mobile-friendly customer portal | Included | Included | Included | Included |
| CC-002 | Passwordless portal access and invitations | Included | Included | Included | Included |
| CC-003 | Document/history visibility controls | Included | Included | Included | Included |
| CC-004 | Appointment history, assigned staff and confirmation | Included | Included | Included | Included |
| CC-005 | Request work and retain submitted requests | Included | Included | Included | Included |
| CC-006 | Wallet payment-method self-service | Conditional | Conditional | Conditional | Conditional |
| CC-007 | Delegate preview of customer portal | Included | Included | Included | Included |
| CC-019 | Basic Client Hub referral sharing and attribution | Included | Included | Included | Included |

#### Behavior, prerequisites, and limits

**CC-001 — Branded, mobile-friendly customer portal.** Company logo/contact details; requests, quotes, appointments, invoices and receipts in one self-service portal. Customers download or print PDFs. **Delivery:** Native product. **Evidence basis:** High. **Sources:** [S038](https://help.getjobber.com/en/articles/client-hub-settings/), [S008](https://help.getjobber.com/en/articles/a-guide-for-your-clients-how-to-navigate-client-hub/).

**CC-002 — Passwordless portal access and invitations.** Email/SMS document links or website login button; after 14 days, email or last four phone digits may be requested. **Delivery:** Native product. **Limits:** Link holders share access; links cannot be reset/deactivated. Login invitation is email-only, with fixed wording. **Evidence basis:** High. **Sources:** [S008](https://help.getjobber.com/en/articles/a-guide-for-your-clients-how-to-navigate-client-hub/), [S211](https://help.getjobber.com/en/articles/what-do-your-clients-see-in-client-hub/).

**CC-003 — Document/history visibility controls.** Hide quote/invoice navigation while retaining direct document-link access. Draft/archived quotes and draft/bad-debt invoices are hidden. **Delivery:** Native product. **Limits:** Menu hiding does not revoke previously shared direct links. **Evidence basis:** High. **Sources:** [S038](https://help.getjobber.com/en/articles/client-hub-settings/), [S211](https://help.getjobber.com/en/articles/what-do-your-clients-see-in-client-hub/).

**CC-004 — Appointment history, assigned staff and confirmation.** Shows prior appointments and next five upcoming within five years; date, property, assigned team members' first names/photos and optional scheduled time or arrival window. Clients confirm appointments. **Delivery:** Native product. **Limits:** Past visits paginate five at a time. Receptionist setting caveat is unresolved; see ambiguities. **Evidence basis:** High. **Sources:** [S211](https://help.getjobber.com/en/articles/what-do-your-clients-see-in-client-hub/), [S024](https://help.getjobber.com/en/articles/booking-confirmation/), [S038](https://help.getjobber.com/en/articles/client-hub-settings/).

**CC-005 — Request work and retain submitted requests.** Customers submit requests and revisit their submitted request history. Requests created internally are not displayed. **Delivery:** Native product. **Prerequisite:** Request form visibility must be enabled. **Evidence basis:** High. **Sources:** [S211](https://help.getjobber.com/en/articles/what-do-your-clients-see-in-client-hub/), [S038](https://help.getjobber.com/en/articles/client-hub-settings/).

**CC-006 — Wallet payment-method self-service.** Customers add/remove cards and select a default. A sole card supporting automatic payments cannot be deleted without provider assistance. **Delivery:** Native product. **Prerequisite:** Jobber Payments; regional/payment eligibility applies. **Limits:** Request/booking forms accept credit-card capture only. **Evidence basis:** High. **Sources:** [S211](https://help.getjobber.com/en/articles/what-do-your-clients-see-in-client-hub/).

**CC-007 — Delegate preview of customer portal.** Staff can log in as the client to inspect their portal experience. **Delivery:** Native product. **Limits:** Delegate cannot submit requests or make payments. **Evidence basis:** High. **Sources:** [S038](https://help.getjobber.com/en/articles/client-hub-settings/).

**CC-019 — Basic Client Hub referral sharing and attribution.** Enable Refer a Friend navigation and banner, a customizable sharing message, and a personalized link to the default request form. New referred requests identify the referring client. **Delivery:** Native product. **Prerequisite:** Request form must be shared. Rewarded referral credits and marketing dashboards have separate Marketing Suite entitlement. **Limits:** Always points to the default request form; sharing options vary by operating system. This is the basic portal referral feature, distinct from the paid rewards program. **Evidence basis:** High — explicit all-plan availability in dedicated current help article.. **Sources:** [S164](https://help.getjobber.com/en/articles/referrals-in-client-hub/), [S038](https://help.getjobber.com/en/articles/client-hub-settings/).

### 04. Quoting and sales

| ID | Capability | Core | Connect | Grow | Plus |
| --- | --- | --- | --- | --- | --- |
| FIN-001 | Quote creation and workflow conversion | Included | Included | Included | Included |
| FIN-002 | Reusable products/services and custom quote items | Included | Included | Included | Included |
| FIN-003 | Quote templates | Included | Included | Included | Included |
| FIN-004 | Document branding and PDF styling | Included | Included | Included | Included |
| FIN-005 | Customer-visible price detail controls | Included | Included | Included | Included |
| FIN-006 | Quote/estimate terminology | Included | Included | Included | Included |
| FIN-007 | Per-document terms and disclaimers | Included | Included | Included | Included |
| FIN-008 | Email and SMS quote delivery | Included | Included | Included | Included |
| FIN-009 | Online quote approval and electronic signature | Included | Included | Included | Included |
| FIN-010 | Customer change requests | Included | Included | Included | Included |
| FIN-011 | On-site signature and quote approval | Included | Included | Included | Included |
| FIN-012 | Quote status lifecycle and loss reasons | Included | Included | Included | Included |
| FIN-013 | Customer-preview mode | Included | Included | Included | Included |
| FIN-014 | Internal quote follow-up reminders | Included | Included | Included | Included |
| FIN-015 | Automated customer quote follow-ups | Not included | Included | Included | Included |
| FIN-016 | Optional quote items and customer package choice | Not included | Not included | Included | Included |
| FIN-017 | Recommended/preselected quote options | Not included | Not included | Included | Included |
| FIN-018 | Line-item images | Not included | Not included | Included | Included |
| FIN-019 | Internal cost, markup and margin calculator | Not included | Not included | Included | Included |
| FIN-020 | Reusable catalog costs and markups | Not included | Not included | Included | Included |
| FIN-021 | Text-only quote sections | Unconfirmed | Unconfirmed | Included | Included |
| FIN-022 | Advanced quote introduction and branding | Not included | Not included | Included | Included |
| FIN-023 | Proposal attachments and photo gallery | Not included | Not included | Included | Included |
| FIN-024 | Google reviews embedded in quotes | Not included | Not included | Add-on | Conditional |
| FIN-025 | Salesperson attribution | Not included | Included | Included | Included |
| FIN-026 | Salesperson conversion reporting | Not included | Included | Included | Included |
| FIN-027 | CSV quote import and rollback | Unconfirmed | Unconfirmed | Unconfirmed | Unconfirmed |
| GAP-001 | Pricebook service assemblies (Jobber Lab) | Unconfirmed | Unconfirmed | Unconfirmed | Unconfirmed |

#### Behavior, prerequisites, and limits

**FIN-001 — Quote creation and workflow conversion.** Create itemized estimates linked to clients; convert accepted quotes into jobs and subsequent invoices. **Delivery:** Native product. **Limits:** Up to 100 line items per quote. **Evidence basis:** Verified capability; tier inherited from base quoting/invoicing entitlement. **Sources:** [S156](https://help.getjobber.com/en/articles/quote-basics/), [S217](https://www.getjobber.com/pricing/).

**FIN-002 — Reusable products/services and custom quote items.** Build quotes from saved catalog items or one-time lines with names, descriptions, quantities and prices. **Delivery:** Native product. **Evidence basis:** Verified capability; tier inherited from base quoting/invoicing entitlement. **Sources:** [S156](https://help.getjobber.com/en/articles/quote-basics/).

**FIN-003 — Quote templates.** Reuse line items, prices, deposit, client message and terms; maintain up to 30 templates. **Delivery:** Native product. **Limits:** Admins create/edit templates on web; permitted users can apply templates in mobile app. **Evidence basis:** Explicit all-plan entitlement. **Sources:** [S157](https://help.getjobber.com/en/articles/quote-templates/).

**FIN-004 — Document branding and PDF styling.** Customize logo, header color/layout, contact fields and footer appearance for customer-facing documents. **Delivery:** Native product. **Limits:** Includes envelope-friendly layouts; newly generated PDFs use changed settings. **Evidence basis:** Verified capability; tier inherited from base quoting/invoicing entitlement. **Sources:** [S037](https://help.getjobber.com/en/articles/client-document-settings/).

**FIN-005 — Customer-visible price detail controls.** Choose whether customers see quantity, unit price, line totals and document total. **Delivery:** Native product. **Evidence basis:** Verified capability; tier inherited from base quoting/invoicing entitlement. **Sources:** [S156](https://help.getjobber.com/en/articles/quote-basics/), [S037](https://help.getjobber.com/en/articles/client-document-settings/).

**FIN-006 — Quote/estimate terminology.** Replace the customer-facing label Quote with Estimate across supported documents and communications. **Delivery:** Native product. **Evidence basis:** Verified capability; tier inherited from base quoting/invoicing entitlement. **Sources:** [S037](https://help.getjobber.com/en/articles/client-document-settings/).

**FIN-007 — Per-document terms and disclaimers.** Set standard quote contract/disclaimer text and override it for an individual quote. **Delivery:** Native product. **Evidence basis:** Verified capability; tier inherited from base quoting/invoicing entitlement. **Sources:** [S156](https://help.getjobber.com/en/articles/quote-basics/), [S037](https://help.getjobber.com/en/articles/client-document-settings/).

**FIN-008 — Email and SMS quote delivery.** Send a client-hub quote link; email can also carry attachments and a PDF. **Delivery:** Native product. **Limits:** SMS geographic/consent limitations apply; two-way conversations are separately gated. **Evidence basis:** Verified capability; tier inherited from base quoting/invoicing entitlement. **Sources:** [S155](https://help.getjobber.com/en/articles/quote-approvals/).

**FIN-009 — Online quote approval and electronic signature.** Customers approve by drawing or typing a signature; approval is recorded and staff are notified. **Delivery:** Native product. **Limits:** Signature requirement is configurable; manual approval is also supported. **Evidence basis:** Verified capability; tier inherited from base quoting/invoicing entitlement. **Sources:** [S155](https://help.getjobber.com/en/articles/quote-approvals/).

**FIN-010 — Customer change requests.** Clients request quote changes through client hub; staff revise and resend the estimate. **Delivery:** Native product. **Evidence basis:** Verified capability; tier inherited from base quoting/invoicing entitlement. **Sources:** [S155](https://help.getjobber.com/en/articles/quote-approvals/), [S159](https://help.getjobber.com/en/articles/quotes-in-the-jobber-app/).

**FIN-011 — On-site signature and quote approval.** Capture a customer signature in the mobile app before converting or collecting a quote deposit. **Delivery:** Native product. **Limits:** Signed quote PDF is retained in notes; signature may be skipped when not required. **Evidence basis:** Verified capability; tier inherited from base quoting/invoicing entitlement. **Sources:** [S053](https://help.getjobber.com/en/articles/deposits-on-quotes/).

**FIN-012 — Quote status lifecycle and loss reasons.** Track draft, awaiting response, changes requested, approved, converted and archived quotes; optionally record an archive reason. **Delivery:** Native product. **Limits:** Archive reasons include price, competitor, postponement, no response and scope mismatch. **Evidence basis:** Verified capability; tier inherited from base quoting/invoicing entitlement. **Sources:** [S159](https://help.getjobber.com/en/articles/quotes-in-the-jobber-app/).

**FIN-013 — Customer-preview mode.** Preview the client-hub quote before delivery, including choices, images, approval and deposit experience. **Delivery:** Native product. **Limits:** Available on web and mobile; preview respects entitled advanced features. **Evidence basis:** Verified capability; tier inherited from base quoting/invoicing entitlement. **Sources:** [S159](https://help.getjobber.com/en/articles/quotes-in-the-jobber-app/).

**FIN-014 — Internal quote follow-up reminders.** Automatically place internal reminders on the schedule after an unanswered quote. **Delivery:** Native product. **Limits:** These prompt staff; they do not send a customer message. **Evidence basis:** Verified capability; tier inherited from base quoting/invoicing entitlement. **Sources:** [S166](https://help.getjobber.com/en/articles/reminders-on-the-schedule/).

**FIN-015 — Automated customer quote follow-ups.** Send up to two built-in reminders for unanswered quotes, using the original delivery channel. **Delivery:** Native product. **Limits:** Maximum 90-day delay; sent at original quote time; customer communication preferences respected. **Evidence basis:** Explicit Connect/Grow/Plus entitlement. **Sources:** [S019](https://help.getjobber.com/en/articles/automations/).

**FIN-016 — Optional quote items and customer package choice.** Offer optional products/services or packages that customers select; totals update with their choices. **Delivery:** Native product. **Limits:** Optional choices are part of quoting, not a separately purchased Jobber add-on. **Evidence basis:** Explicit Grow/Plus entitlement. **Sources:** [S148](https://help.getjobber.com/en/articles/optional-line-items-on-quotes/).

**FIN-017 — Recommended/preselected quote options.** Preselect recommended extras while allowing the customer to remove them before acceptance. **Delivery:** Native product. **Limits:** Selected options become regular job items; unselected options do not. **Evidence basis:** Explicit Grow/Plus entitlement. **Sources:** [S148](https://help.getjobber.com/en/articles/optional-line-items-on-quotes/).

**FIN-018 — Line-item images.** Attach one image to each quote line, including reusable catalog images. **Delivery:** Native product. **Limits:** Up to 100MB each; shown in client hub, not quote PDF; job/visit copies are read-only. **Evidence basis:** Explicit Grow/Plus entitlement. **Sources:** [S132](https://help.getjobber.com/en/articles/line-item-images-on-quotes/).

**FIN-019 — Internal cost, markup and margin calculator.** Enter costs and percentage markups; view estimated quote margin while customers see only selling prices. **Delivery:** Native product. **Limits:** Admin-only; marked-up prices carry into the job. **Evidence basis:** Explicit Grow/Plus entitlement. **Sources:** [S140](https://help.getjobber.com/en/articles/markups-on-quotes/).

**FIN-020 — Reusable catalog costs and markups.** Save a custom quoted item with default unit cost, markup, price and image for future use. **Delivery:** Native product. **Evidence basis:** Explicit Grow/Plus entitlement. **Sources:** [S140](https://help.getjobber.com/en/articles/markups-on-quotes/).

**FIN-021 — Text-only quote sections.** Insert explanatory text without customer-facing quantity or price fields; reorder sections. **Delivery:** Native product. **Limits:** Grow guide lists it as an advanced feature; standalone article does not clearly state lower-tier entitlement. Web authoring; text becomes a $0 line when converted. **Evidence basis:** Capability verified; lower-tier gate unresolved. **Sources:** [S012](https://help.getjobber.com/en/articles/adding-text-to-quotes/), [S161](https://help.getjobber.com/en/articles/quoting-on-the-grow-plan/).

**FIN-022 — Advanced quote introduction and branding.** Add a branded header image and project introduction; reuse advanced sections in templates. **Delivery:** Native product. **Limits:** Full editing on web; mobile parity documentation conflicts. **Evidence basis:** Explicit Grow/Plus entitlement. **Sources:** [S013](https://help.getjobber.com/en/articles/advanced-quote-customization/), [S157](https://help.getjobber.com/en/articles/quote-templates/).

**FIN-023 — Proposal attachments and photo gallery.** Include files and a gallery inside the quote for customer access in client hub. **Delivery:** Native product. **Limits:** Gallery limit: 10 images, under 25MB each; new uploads or existing client media. **Evidence basis:** Explicit Grow/Plus entitlement. **Sources:** [S013](https://help.getjobber.com/en/articles/advanced-quote-customization/).

**FIN-024 — Google reviews embedded in quotes.** Display up to three Google customer reviews in an advanced quote. **Delivery:** Native product. **Prerequisite:** Jobber Reviews/Marketing Suite; Plus bundle includes marketing. **Limits:** Requires advanced quote customization plus Reviews entitlement. **Evidence basis:** Explicit advanced quote gate and Reviews dependency. **Sources:** [S013](https://help.getjobber.com/en/articles/advanced-quote-customization/), [S217](https://www.getjobber.com/pricing/).

**FIN-025 — Salesperson attribution.** Associate a salesperson with quotes, jobs and invoices; mobile assignment supported on quotes. **Delivery:** Native product. **Evidence basis:** Explicit Connect/Grow/Plus entitlement. **Sources:** [S177](https://help.getjobber.com/en/articles/salesperson-performance/).

**FIN-026 — Salesperson conversion reporting.** Compare each seller’s sent quotes, converted quotes and conversion rate. **Delivery:** Native product. **Evidence basis:** Explicit Connect/Grow/Plus entitlement. **Sources:** [S177](https://help.getjobber.com/en/articles/salesperson-performance/).

**FIN-027 — CSV quote import and rollback.** Bulk-create historical quotes with client matching, validation, import history and cancel/revert controls. **Delivery:** Native product. **Limits:** 5,000 rows/file; 100 line items/quote; creates only; no quote custom fields. **Evidence basis:** Capability verified; article states no plan gate. **Sources:** [S078](https://help.getjobber.com/en/articles/import-quotes/).

**GAP-001 — Pricebook service assemblies (Jobber Lab).** Combine materials, labor costs and markups into one customer-facing service price while retaining internal cost breakdowns. **Delivery:** Restricted beta or Lab. **Prerequisite:** Subscribed account and Pricebook Lab access. **Limits:** Product-team statement confirms experimental Lab/waitlist and says it is not Plus-only; exact eligible cohort/tier matrix unpublished. **Evidence basis:** Product team primary statement; beta availability, not general plan entitlement. **Sources:** [S004](https://community.getjobber.com/discussions/jobber-now-2026-qa/welcome-to-the-jobber-now-2026-qa-board/16813/replies/16825), [S005](https://community.getjobber.com/discussions/jobber-now-2026-qa/welcome-to-the-jobber-now-2026-qa-board/16813/replies/16827), [S121](https://help.getjobber.com/en/articles/jobber-labs/).

### 05. Sales pipeline

| ID | Capability | Core | Connect | Grow | Plus |
| --- | --- | --- | --- | --- | --- |
| AP-059 | Opportunity Kanban board | Add-on | Add-on | Add-on | Included |
| AP-060 | Custom pipeline stages | Add-on | Add-on | Add-on | Included |
| AP-061 | Workflow-driven stage movement | Add-on | Add-on | Add-on | Included |
| AP-062 | Salesperson ownership | Add-on | Add-on | Add-on | Included |
| AP-063 | Opportunity brief and follow-up tasks | Add-on | Add-on | Add-on | Included |
| AP-064 | Pipeline freshness, filters and search | Add-on | Add-on | Add-on | Included |
| AP-065 | Won/lost tracking and outcomes reporting | Add-on | Add-on | Add-on | Included |

#### Behavior, prerequisites, and limits

**AP-059 — Opportunity Kanban board.** Automatically populate cards from requests and quotes. **Delivery:** Jobber add-on or Plus bundle. **Prerequisite:** Sales Pipeline ($49/month standalone; included Plus) **Limits:** Requires admin or Pipeline permission. Non-admin Pipeline access also requires editing everyone's schedule, viewing/creating/editing requests and quotes, pricing visibility, and Reports. **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S176](https://help.getjobber.com/en/articles/sales-pipeline/).

**AP-060 — Custom pipeline stages.** Add, reorder and rename up to 25 custom stages. **Delivery:** Jobber add-on or Plus bundle. **Prerequisite:** Sales Pipeline ($49/month standalone; included Plus) **Limits:** First system stages fixed; custom stages do not trigger automations. Requires admin or Pipeline permission. Non-admin Pipeline access also requires editing everyone's schedule, viewing/creating/editing requests and quotes, pricing visibility, and Reports. **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S176](https://help.getjobber.com/en/articles/sales-pipeline/).

**AP-061 — Workflow-driven stage movement.** Advance stages automatically or drag cards to trigger actions. **Delivery:** Jobber add-on or Plus bundle. **Prerequisite:** Sales Pipeline ($49/month standalone; included Plus) **Limits:** Backward system-stage moves unsupported. Requires admin or Pipeline permission. Non-admin Pipeline access also requires editing everyone's schedule, viewing/creating/editing requests and quotes, pricing visibility, and Reports. **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S176](https://help.getjobber.com/en/articles/sales-pipeline/).

**AP-062 — Salesperson ownership.** Assign one salesperson per opportunity or leave unassigned. **Delivery:** Jobber add-on or Plus bundle. **Prerequisite:** Sales Pipeline ($49/month standalone; included Plus) **Limits:** Requires admin or Pipeline permission. Non-admin Pipeline access also requires editing everyone's schedule, viewing/creating/editing requests and quotes, pricing visibility, and Reports. **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S176](https://help.getjobber.com/en/articles/sales-pipeline/).

**AP-063 — Opportunity brief and follow-up tasks.** Open contextual details and manage task owners/due dates. **Delivery:** Jobber add-on or Plus bundle. **Prerequisite:** Sales Pipeline ($49/month standalone; included Plus) **Limits:** Desktop only; five open and five completed tasks per opportunity. Requires admin or Pipeline permission. Non-admin Pipeline access also requires editing everyone's schedule, viewing/creating/editing requests and quotes, pricing visibility, and Reports. **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S176](https://help.getjobber.com/en/articles/sales-pipeline/).

**AP-064 — Pipeline freshness, filters and search.** Prioritize age/value; filter salesperson/date; search opportunities. **Delivery:** Jobber add-on or Plus bundle. **Prerequisite:** Sales Pipeline ($49/month standalone; included Plus) **Limits:** Search excludes custom-field values. Requires admin or Pipeline permission. Non-admin Pipeline access also requires editing everyone's schedule, viewing/creating/editing requests and quotes, pricing visibility, and Reports. **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S176](https://help.getjobber.com/en/articles/sales-pipeline/).

**AP-065 — Won/lost tracking and outcomes reporting.** Track closed counts, values, win rate and loss trends. **Delivery:** Jobber add-on or Plus bundle. **Prerequisite:** Sales Pipeline ($49/month standalone; included Plus) **Limits:** Requires admin or Pipeline permission. Non-admin Pipeline access also requires editing everyone's schedule, viewing/creating/editing requests and quotes, pricing visibility, and Reports. **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S176](https://help.getjobber.com/en/articles/sales-pipeline/).

### 06. Scheduling and dispatch

| ID | Capability | Core | Connect | Grow | Plus |
| --- | --- | --- | --- | --- | --- |
| OPS037 | Calendar views and item types | Included | Included | Included | Included |
| OPS038 | Drag scheduling and resizing | Included | Included | Included | Included |
| OPS039 | Unscheduled-work backlog | Included | Included | Included | Included |
| OPS040 | Supplemental map view | Included | Included | Included | Included |
| OPS041 | Calendar customization | Included | Included | Included | Included |
| OPS042 | Bulk reschedule and reassign | Included | Included | Included | Included |
| OPS043 | Assign multiple staff to a visit | Included | Included | Included | Included |
| OPS044 | Recurring schedule patterns | Included | Included | Included | Included |
| OPS045 | Arrival-window communication | Not included | Included | Included | Included |
| OPS046 | Find a Time suggestions | Not included | Not included | Included | Included |
| OPS047 | Daily/weekly route optimization | Not included | Included | Included | Included |
| OPS048 | Route endpoint control | Not included | Included | Included | Included |
| OPS049 | Legacy master-route maintenance | Not included | Conditional | Conditional | Conditional |
| OPS050 | Named crew scheduling | Not included | Not included | Not included | Included |
| OPS051 | Crew-membership propagation | Not included | Not included | Not included | Included |
| OPS052 | External calendar subscription | Included | Included | Included | Included |
| OPS053 | Printable day sheets | Conditional | Conditional | Conditional | Conditional |

#### Behavior, prerequisites, and limits

**OPS037 — Calendar views and item types.** Month/week/day schedule for visits, tasks, events, assessments and reminders. **Delivery:** Native product. **Evidence basis:** High. **Sources:** [S142](https://help.getjobber.com/en/articles/new-schedule/), [S180](https://help.getjobber.com/en/articles/schedule-overview-new-schedule/).

**OPS038 — Drag scheduling and resizing.** Move appointments and adjust timing from schedule views. **Delivery:** Native product. **Limits:** New and Legacy Schedule experiences coexist. **Evidence basis:** Inferred/conditional: base-workflow inference; no separate tier box. **Sources:** [S180](https://help.getjobber.com/en/articles/schedule-overview-new-schedule/).

**OPS039 — Unscheduled-work backlog.** Maintain visits without time/date; sort by client, date, value or manual order. **Delivery:** Native product. **Evidence basis:** High. **Sources:** [S180](https://help.getjobber.com/en/articles/schedule-overview-new-schedule/).

**OPS040 — Supplemental map view.** Plot scheduled and unscheduled appointments and highlight corresponding calendar items. **Delivery:** Native product. **Evidence basis:** High. **Sources:** [S180](https://help.getjobber.com/en/articles/schedule-overview-new-schedule/).

**OPS041 — Calendar customization.** Filter by team and work type; use calendar color rules and adjustable layouts. **Delivery:** Native product. **Limits:** Higher-tier features retain their own permissions/gates. **Evidence basis:** Inferred/conditional: base-workflow inference; no separate tier box. **Sources:** [S180](https://help.getjobber.com/en/articles/schedule-overview-new-schedule/).

**OPS042 — Bulk reschedule and reassign.** Move or reassign multiple appointments without opening each record. **Delivery:** Native product. **Limits:** Base scheduling entitlement inferred; route optimization itself is Connect+. **Evidence basis:** Inferred/conditional: base-workflow inference; no separate tier box. **Sources:** [S174](https://help.getjobber.com/en/articles/route-optimization-new-schedule/), [S142](https://help.getjobber.com/en/articles/new-schedule/).

**OPS043 — Assign multiple staff to a visit.** Manually choose workers for each visit and reflect the assignment on schedules. **Delivery:** Native product. **Limits:** Requires enough paid seats; reusable named crews are a separate Plus feature. **Evidence basis:** Inferred/conditional: base-workflow inference; no separate tier box. **Sources:** [S046](https://help.getjobber.com/en/articles/create-a-recurring-job/), [S180](https://help.getjobber.com/en/articles/schedule-overview-new-schedule/).

**OPS044 — Recurring schedule patterns.** Create repeating visits with specified start/end or anytime schedules. **Delivery:** Native product. **Limits:** Separate visit schedule and billing schedule. **Evidence basis:** Inferred/conditional: base-workflow inference; no separate tier box. **Sources:** [S046](https://help.getjobber.com/en/articles/create-a-recurring-job/).

**OPS045 — Arrival-window communication.** Display arrival range in confirmations, reminders and Client Hub; override defaults per job. **Delivery:** Native product. **Limits:** 15 min–4 h; job-level, not per visit; unavailable for assessments. Editing an existing window requires web. **Evidence basis:** High. **Sources:** [S016](https://help.getjobber.com/en/articles/arrival-windows/).

**OPS046 — Find a Time suggestions.** Find gaps matching employee availability, appointment duration and driving time. **Delivery:** Native product. **Limits:** New Schedule; supports combined availability of selected workers. **Evidence basis:** High. **Sources:** [S180](https://help.getjobber.com/en/articles/schedule-overview-new-schedule/).

**OPS047 — Daily/weekly route optimization.** Reorder anytime visits using actual driving distance for selected staff or entire team. **Delivery:** Native product. **Limits:** Web admins only; up to 7 days; only visits lacking fixed start/end times. **Evidence basis:** High. **Sources:** [S174](https://help.getjobber.com/en/articles/route-optimization-new-schedule/).

**OPS048 — Route endpoint control.** Preserve first/last visit while optimizing and visualize route direction. **Delivery:** Native product. **Limits:** Office start/end requires an office-location anytime visit. **Evidence basis:** High. **Sources:** [S174](https://help.getjobber.com/en/articles/route-optimization-new-schedule/).

**OPS049 — Legacy master-route maintenance.** Maintain a master property order and recalculate remaining route after a mid-day change. **Delivery:** Native product. **Limits:** Legacy Schedule only; accounts created from Nov 12, 2025 use New Schedule. **Evidence basis:** High. **Sources:** [S073](https://help.getjobber.com/en/articles/how-to-route/).

**OPS050 — Named crew scheduling.** Create crews, assign whole crew and filter/view calendar by crew. **Delivery:** Native product. **Limits:** Web only; one crew per person; unlimited crews; no designated crew-lead function. **Evidence basis:** High. **Sources:** [S047](https://help.getjobber.com/en/articles/crew-scheduling/).

**OPS051 — Crew-membership propagation.** Moving a worker updates their upcoming visits across old/new crews. **Delivery:** Native product. **Limits:** No future-dated changes; single account only; deleting a crew retains existing visit assignments. **Evidence basis:** High. **Sources:** [S047](https://help.getjobber.com/en/articles/crew-scheduling/).

**OPS052 — External calendar subscription.** Publish selected appointment types to Google/Apple/Outlook and other subscribed calendars. **Delivery:** Native product. **Limits:** One-way; 2 weeks back/20 forward; external refresh delays. Google ~12 h, 1,111-item limit. **Evidence basis:** Inferred/conditional: base-workflow inference; no separate tier box. **Sources:** [S026](https://help.getjobber.com/en/articles/calendar-syncing/).

**OPS053 — Printable day sheets.** Print daily schedules and permitted job details for field reference. **Delivery:** Native product. **Limits:** Legacy Schedule feature; retired in New Schedule. **Evidence basis:** Inferred/conditional: base-workflow inference; no separate tier box. **Sources:** [S050](https://help.getjobber.com/en/articles/day-sheets/), [S142](https://help.getjobber.com/en/articles/new-schedule/).

### 07. Jobs and visits

| ID | Capability | Core | Connect | Grow | Plus |
| --- | --- | --- | --- | --- | --- |
| OPS054 | Unlimited jobs/quotes/invoices | Included | Included | Included | Included |
| OPS055 | Multi-visit one-off jobs | Included | Included | Included | Included |
| OPS056 | Recurring/as-needed contracts | Included | Included | Included | Included |
| OPS057 | Independent visit and billing schedules | Included | Included | Included | Included |
| OPS058 | Visit-specific job instructions | Included | Included | Included | Included |
| OPS059 | Job state and follow-up queues | Included | Included | Included | Included |
| OPS060 | Job details and incremental editing | Included | Included | Included | Included |
| OPS061 | Bulk job import | Included | Included | Included | Included |
| OPS062 | On-demand multi-job visit creation | Included | Included | Included | Included |

#### Behavior, prerequisites, and limits

**OPS054 — Unlimited jobs/quotes/invoices.** Core explicitly permits unlimited work records; higher plans inherit. **Delivery:** Native product. **Evidence basis:** High. **Sources:** [S196](https://help.getjobber.com/en/articles/the-core-plan/).

**OPS055 — Multi-visit one-off jobs.** Manage nonrecurring work across up to 20 visits on consecutive or separate dates. **Delivery:** Native product. **Limits:** Cannot change job type later or merge jobs. **Evidence basis:** Inferred/conditional: base-workflow inference; no separate tier box. **Sources:** [S086](https://help.getjobber.com/en/articles/job-basics/).

**OPS056 — Recurring/as-needed contracts.** Repeat weekly, monthly, annually or custom; alternatively create visits as needed. **Delivery:** Native product. **Limits:** Long multi-year schedules can slow edits; can extend end date. **Evidence basis:** Inferred/conditional: base-workflow inference; no separate tier box. **Sources:** [S046](https://help.getjobber.com/en/articles/create-a-recurring-job/).

**OPS057 — Independent visit and billing schedules.** Support per-visit or fixed periodic charges and separate billing cadence. **Delivery:** Native product. **Limits:** Automatic charging remains Connect+. **Evidence basis:** Inferred/conditional: base-workflow inference; no separate tier box. **Sources:** [S046](https://help.getjobber.com/en/articles/create-a-recurring-job/).

**OPS058 — Visit-specific job instructions.** Carry job instructions to visits; override for individual visits. **Delivery:** Native product. **Limits:** Instructions are internal. **Evidence basis:** Inferred/conditional: base-workflow inference; no separate tier box. **Sources:** [S046](https://help.getjobber.com/en/articles/create-a-recurring-job/).

**OPS059 — Job state and follow-up queues.** Track active work, work needing action/invoicing, late work and soon-ending recurring jobs. **Delivery:** Native product. **Limits:** Base workflow inference. **Evidence basis:** Inferred/conditional: base-workflow inference; no separate tier box. **Sources:** [S086](https://help.getjobber.com/en/articles/job-basics/).

**OPS060 — Job details and incremental editing.** Maintain property, line items, dates, assignees and internal numerical job number. **Delivery:** Native product. **Limits:** Job numbers cannot contain letters/symbols. **Evidence basis:** Inferred/conditional: base-workflow inference; no separate tier box. **Sources:** [S086](https://help.getjobber.com/en/articles/job-basics/).

**OPS061 — Bulk job import.** Import one-off/recurring CSV jobs with matching or newly created clients/properties. **Delivery:** Native product. **Limits:** Admin; 1,000 jobs/import; past start within 10 years. **Evidence basis:** Inferred/conditional: base-workflow inference; no separate tier box. **Sources:** [S077](https://help.getjobber.com/en/articles/import-jobs/).

**OPS062 — On-demand multi-job visit creation.** Create a service round for recurring contracts, useful for snow events and seasonal work. **Delivery:** Native product. **Limits:** New Schedule replaces older snow-removal flow. **Evidence basis:** Inferred/conditional: base-workflow inference; no separate tier box. **Sources:** [S180](https://help.getjobber.com/en/articles/schedule-overview-new-schedule/).

### 08. Mobile and documentation

| ID | Capability | Core | Connect | Grow | Plus |
| --- | --- | --- | --- | --- | --- |
| OPS063 | iOS/Android field workspace | Included | Included | Included | Included |
| OPS064 | Mobile schedule and navigation | Included | Included | Included | Included |
| OPS065 | Offline current-day schedule | Included | Included | Included | Included |
| OPS066 | Offline notes/photos/visit completion | Included | Included | Included | Included |
| OPS067 | Sync-status queue | Included | Included | Included | Included |
| OPS068 | Internal notes and attachments | Included | Included | Included | Included |
| OPS069 | Linked and pinned notes | Included | Included | Included | Included |
| OPS070 | Team @mentions | Not included | Not included | Not included | Included |
| OPS071 | Mention read receipts | Not included | Not included | Not included | Included |
| AP-106 | Consolidated client media library | Add-on | Add-on | Add-on | Included |
| AP-107 | Semantic photo search | Add-on | Add-on | Add-on | Included |
| AP-108 | Media filters and reuse | Add-on | Add-on | Add-on | Included |
| AP-109 | Media provenance and downloads | Add-on | Add-on | Add-on | Included |
| EXT-007 | Apple CarPlay and Android Auto | Included | Included | Included | Included |
| EXT-008 | In-car customer calling and On My Way | Unconfirmed | Included | Included | Included |
| EXT-009 | Spanish web experience | Included | Included | Included | Included |
| EXT-010 | Spanish mobile experience and invitations | Included | Included | Included | Included |
| OPS-SUP12 | Photo drawings, shapes and text annotations | Unconfirmed | Unconfirmed | Unconfirmed | Included |

#### Behavior, prerequisites, and limits

**OPS063 — iOS/Android field workspace.** Mobile schedule, client/work search, job execution and permitted quoting/invoicing actions. **Delivery:** Native product. **Limits:** Capabilities follow plan and user permissions. **Evidence basis:** Inferred/conditional: base-workflow inference; no separate tier box. **Sources:** [S116](https://help.getjobber.com/en/articles/jobber-app-basics/).

**OPS064 — Mobile schedule and navigation.** Review visits, map locations, client details, instructions and actions on a phone. **Delivery:** Native product. **Limits:** Routing optimization configured on web; app receives order. **Evidence basis:** Inferred/conditional: base-workflow inference; no separate tier box. **Sources:** [S179](https://help.getjobber.com/en/articles/schedule-in-the-jobber-app/).

**OPS065 — Offline current-day schedule.** Cache today's schedule after opening the app online. **Delivery:** Native product. **Limits:** Only visits present at the last online open are cached. **Evidence basis:** Inferred/conditional: base-workflow inference; no separate tier box. **Sources:** [S205](https://help.getjobber.com/en/articles/use-the-jobber-app-offline/).

**OPS066 — Offline notes/photos/visit completion.** Create notes/media and mark visits done without connection; sync later. **Delivery:** Native product. **Limits:** Cannot edit existing notes or view prior media offline; invoice prompt unavailable. **Evidence basis:** Inferred/conditional: base-workflow inference; no separate tier box. **Sources:** [S205](https://help.getjobber.com/en/articles/use-the-jobber-app-offline/).

**OPS067 — Sync-status queue.** Inspect pending/failed synchronization after offline work. **Delivery:** Native product. **Limits:** Open app online to complete sync. **Evidence basis:** Inferred/conditional: base-workflow inference; no separate tier box. **Sources:** [S205](https://help.getjobber.com/en/articles/use-the-jobber-app-offline/).

**OPS068 — Internal notes and attachments.** Attach operational notes/photos/documents across clients and work. **Delivery:** Native product. **Limits:** 500 MB/file; emailing attachments limited to 10 MB total. **Evidence basis:** Inferred/conditional: base-workflow inference; no separate tier box. **Sources:** [S144](https://help.getjobber.com/en/articles/notes-and-attachments/).

**OPS069 — Linked and pinned notes.** Carry notes to related workflow records and pin important information. **Delivery:** Native product. **Limits:** Only 100 most recent notes visible per record; no property notes field. **Evidence basis:** Inferred/conditional: base-workflow inference; no separate tier box. **Sources:** [S144](https://help.getjobber.com/en/articles/notes-and-attachments/).

**OPS070 — Team @mentions.** Tag specific colleagues, all admins or visit assignees; send mobile/feed notifications. **Delivery:** Native product. **Limits:** Only colleagues with access to the underlying object can be tagged. **Evidence basis:** High. **Sources:** [S143](https://help.getjobber.com/en/articles/notes-and-attachments-in-the-jobber-app/).

**OPS071 — Mention read receipts.** See which mentioned users read a note and use a personal mentions feed. **Delivery:** Native product. **Limits:** Web can display complete reader list. **Evidence basis:** High. **Sources:** [S143](https://help.getjobber.com/en/articles/notes-and-attachments-in-the-jobber-app/).

**AP-106 — Consolidated client media library.** Browse files from notes/checklists across workflow records on web/mobile. **Delivery:** Native product. **Prerequisite:** Marketing Suite provides lower-tier access; included Plus **Limits:** Requires admin or Files and media permission. **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S061](https://help.getjobber.com/en/articles/files-and-media-library/).

**AP-107 — Semantic photo search.** Search images by depicted content, or names/job/quote titles/authors. **Delivery:** Native product. **Prerequisite:** Marketing Suite provides lower-tier access; included Plus **Limits:** Image indexing takes minutes; invoice title not searched. Requires admin or Files and media permission. **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S061](https://help.getjobber.com/en/articles/files-and-media-library/).

**AP-108 — Media filters and reuse.** Filter property, source, date/type and reuse existing files. **Delivery:** Native product. **Prerequisite:** Marketing Suite provides lower-tier access; included Plus **Limits:** Requires admin or Files and media permission. **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S061](https://help.getjobber.com/en/articles/files-and-media-library/).

**AP-109 — Media provenance and downloads.** Inspect originating records/author/date and download files. **Delivery:** Native product. **Prerequisite:** Marketing Suite provides lower-tier access; included Plus **Limits:** Requires admin or Files and media permission. **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S061](https://help.getjobber.com/en/articles/files-and-media-library/).

**EXT-007 — Apple CarPlay and Android Auto.** Display today's visits, appointment address and title, and navigate via the phone's default maps. **Delivery:** Native product. **Prerequisite:** Jobber mobile app 6.87+ and compatible vehicle. **Limits:** Additional in-car navigation preferences not available. **Evidence basis:** Explicit first-party feature and entitlement. **Sources:** [S204](https://help.getjobber.com/en/articles/use-jobber-with-apple-carplay-and-android-auto/).

**EXT-008 — In-car customer calling and On My Way.** Call the client or send the arrival message from the vehicle display. **Delivery:** Native product. **Prerequisite:** Compatible vehicle and mobile app. **Limits:** CarPlay article says all plans; standard mobile On My Way is Connect+. Verify Core exception. **Evidence basis:** Feature explicit; Core messaging entitlement conflicts with separate article. **Sources:** [S204](https://help.getjobber.com/en/articles/use-jobber-with-apple-carplay-and-android-auto/).

**EXT-009 — Spanish web experience.** Each user can select Spanish independently, including owners and admins. **Delivery:** Native product. **Prerequisite:** Per-user web language setting. **Limits:** Translation coverage is still expanding; user-entered English is not automatically translated. **Evidence basis:** Explicit first-party feature and entitlement. **Sources:** [S188](https://help.getjobber.com/en/articles/spanish-language-in-jobber-faq/).

**EXT-010 — Spanish mobile experience and invitations.** Non-admins receive Spanish mobile UI from device language and can receive Spanish invitations. **Delivery:** Native product. **Prerequisite:** Non-admin mobile user; device language Spanish. **Limits:** Promoting the person to admin returns mobile UI to English; web language remains independent. **Evidence basis:** Explicit first-party feature and entitlement. **Sources:** [S188](https://help.getjobber.com/en/articles/spanish-language-in-jobber-faq/).

**OPS-SUP12 — Photo drawings, shapes and text annotations.** In-app image markup adds drawings, shapes and text to photos on notes, quotes, requests, checklists/job forms and expenses. Tap an image while editing, then markup controls. **Delivery:** Native product. **Limits:** Plus plan article explicitly advertises markup. Checklist help also describes markup within its Connect+ workflow without a subfeature gate; do not assert Plus exclusivity until Jobber confirms lower-tier availability. **Evidence basis:** Inferred/conditional: Plus inclusion clear; lower-plan entitlement inconsistent/unclear. **Sources:** [S197](https://help.getjobber.com/en/articles/the-plus-plan/), [S031](https://help.getjobber.com/en/articles/checklists/).

### 09. Checklists and specialist work

| ID | Capability | Core | Connect | Grow | Plus |
| --- | --- | --- | --- | --- | --- |
| OPS072 | Configurable checklists | Not included | Included | Included | Included |
| OPS073 | Checklist signatures and photos | Not included | Included | Included | Included |
| OPS074 | Automatic/visit-specific checklist assignment | Not included | Included | Included | Included |
| OPS075 | Checklist completion controls | Not included | Included | Included | Included |
| OPS076 | Offline checklist completion | Not included | Included | Included | Included |
| OPS077 | Checklist sharing and export | Not included | Included | Included | Included |
| OPS078 | Chemical/pesticide catalog and licensing | Not included | Included | Included | Included |
| OPS079 | Chemical application logs | Not included | Included | Included | Included |
| OPS080 | Chemical treatment reporting | Not included | Included | Included | Included |
| OPS081 | Manual property measurement workflow | Not included | Included | Included | Included |

#### Behavior, prerequisites, and limits

**OPS072 — Configurable checklists.** Create reusable service/inspection forms with sections and required questions. **Delivery:** Native product. **Limits:** Maximum 100 checklists. **Evidence basis:** High. **Sources:** [S031](https://help.getjobber.com/en/articles/checklists/).

**OPS073 — Checklist signatures and photos.** Capture signatures, text, selections, dates, numbers and image evidence. **Delivery:** Native product. **Limits:** Up to 10 images/form; each <50 MB; JPEG/PNG/HEIC. **Evidence basis:** High. **Sources:** [S031](https://help.getjobber.com/en/articles/checklists/).

**OPS074 — Automatic/visit-specific checklist assignment.** Attach to new jobs/assessments, entire jobs or individual visits. **Delivery:** Native product. **Limits:** Existing past visits not updated; individual-visit setup requires web. **Evidence basis:** High. **Sources:** [S031](https://help.getjobber.com/en/articles/checklists/).

**OPS075 — Checklist completion controls.** Show required-field progress and warn of missing responses at visit completion. **Delivery:** Native product. **Limits:** Reminder and activity notification; documentation allows completion with unanswered required fields. **Evidence basis:** High. **Sources:** [S031](https://help.getjobber.com/en/articles/checklists/).

**OPS076 — Offline checklist completion.** Fill forms and capture photos offline; sync on reconnection. **Delivery:** Native product. **Evidence basis:** High. **Sources:** [S205](https://help.getjobber.com/en/articles/use-the-jobber-app-offline/).

**OPS077 — Checklist sharing and export.** Email completed documentation to client or download records. **Delivery:** Native product. **Limits:** Saved responses required before email/download. **Evidence basis:** High. **Sources:** [S031](https://help.getjobber.com/en/articles/checklists/).

**OPS078 — Chemical/pesticide catalog and licensing.** Maintain products, concentrations, tank mixtures and applicator/company license details. **Delivery:** Native product. **Limits:** Native chemical module is web only. **Evidence basis:** High. **Sources:** [S032](https://help.getjobber.com/en/articles/chemical-tracking/), [S056](https://help.getjobber.com/en/articles/emails-and-text-messages-settings/).

**OPS079 — Chemical application logs.** Record address, job, applicator, date/time, application details and weather. **Delivery:** Native product. **Limits:** Mobile alternative is a generic checklist; not equivalent to native treatment entry. **Evidence basis:** High. **Sources:** [S032](https://help.getjobber.com/en/articles/chemical-tracking/), [S056](https://help.getjobber.com/en/articles/emails-and-text-messages-settings/).

**OPS080 — Chemical treatment reporting.** Review/sort application records, export CSV and send client treatment email. **Delivery:** Native product. **Evidence basis:** High. **Sources:** [S032](https://help.getjobber.com/en/articles/chemical-tracking/), [S056](https://help.getjobber.com/en/articles/emails-and-text-messages-settings/).

**OPS081 — Manual property measurement workflow.** Measure distance/area in external Google Maps and save it in property custom fields. **Delivery:** Native product. **Prerequisite:** Google Maps; automated measurement is separate Deep Lawn integration. **Limits:** Not a native measurement engine; custom fields require Connect+. **Evidence basis:** High. **Sources:** [S072](https://help.getjobber.com/en/articles/how-to-measure-property-distance-and-size/), [S049](https://help.getjobber.com/en/articles/custom-fields/).

### 10. Time and workforce

| ID | Capability | Core | Connect | Grow | Plus |
| --- | --- | --- | --- | --- | --- |
| OPS082 | Manual timesheets | Not included | Included | Included | Included |
| OPS083 | Visit and general timers | Not included | Included | Included | Included |
| OPS084 | Offline manual timers | Not included | Included | Included | Included |
| OPS085 | Timesheet review/approval | Not included | Included | Included | Included |
| OPS086 | Pay-period preparation | Not included | Included | Included | Included |
| OPS087 | Tip and reimbursement attribution | Not included | Included | Included | Included |
| OPS088 | Payroll-paid confirmation | Not included | Included | Included | Included |
| OPS089 | Location-based automatic timers | Not included | Not included | Included | Included |
| OPS090 | Location timer mode control | Not included | Not included | Included | Included |
| OPS091 | GPS action waypoints | Not included | Included | Included | Included |
| OPS092 | Activity-specific timers | Not included | Not included | Not included | Included |
| OPS093 | Unpaid-break timer | Not included | Not included | Not included | Included |
| OPS094 | Custom time categories | Not included | Not included | Not included | Included |
| OPS095 | Overtime classification | Not included | Conditional | Conditional | Included |
| OPS-SUP08 | Crew clock-in/out and visit timer control | Not included | Not included | Not included | Included |

#### Behavior, prerequisites, and limits

**OPS082 — Manual timesheets.** Enter/edit/delete time on web and review entries by worker/date. **Delivery:** Native product. **Evidence basis:** High. **Sources:** [S199](https://help.getjobber.com/en/articles/timesheets/).

**OPS083 — Visit and general timers.** Clock in/out, track job/assessment time and non-job time from mobile. **Delivery:** Native product. **Limits:** Feature behavior and available entry edits differ between web/mobile. **Evidence basis:** High. **Sources:** [S198](https://help.getjobber.com/en/articles/timers-and-timesheets-in-the-jobber-app/).

**OPS084 — Offline manual timers.** Store timer events locally and synchronize after reconnection. **Delivery:** Native product. **Limits:** Automatic location timers require connectivity. **Evidence basis:** High. **Sources:** [S198](https://help.getjobber.com/en/articles/timers-and-timesheets-in-the-jobber-app/).

**OPS085 — Timesheet review/approval.** Review and approve logged hours before payroll synchronization. **Delivery:** Native product. **Limits:** Permission-controlled; approval triggers eligible payroll integrations. **Evidence basis:** High. **Sources:** [S015](https://help.getjobber.com/en/articles/approving-timesheets/).

**OPS086 — Pay-period preparation.** Group hours, breaks, tips and reimbursements; approve a pay period. **Delivery:** Native product. **Limits:** Weekly/biweekly repeat; monthly/semi-monthly require manual periods. No wage calculation or employee payment. **Evidence basis:** High. **Sources:** [S185](https://help.getjobber.com/en/articles/set-up-and-approve-pay-periods/).

**OPS087 — Tip and reimbursement attribution.** Include additional pay alongside time; split invoice tips across assigned workers. **Delivery:** Native product. **Limits:** Overlapping pay periods can show a tip more than once; review unmatched tips. **Evidence basis:** High. **Sources:** [S185](https://help.getjobber.com/en/articles/set-up-and-approve-pay-periods/).

**OPS088 — Payroll-paid confirmation.** Mark hours and reimbursable expenses as paid for recordkeeping. **Delivery:** Native product. **Limits:** Not payroll processing; confirmation cannot be undone without recreating time entries. **Evidence basis:** High. **Sources:** [S042](https://help.getjobber.com/en/articles/confirm-payroll/).

**OPS089 — Location-based automatic timers.** Start/stop visit time or prompt staff when entering/leaving property geofence. **Delivery:** Native product. **Limits:** Needs active internet, device location permission and relevant schedule/time access. **Evidence basis:** High. **Sources:** [S133](https://help.getjobber.com/en/articles/location-timers-in-the-jobber-app/).

**OPS090 — Location timer mode control.** Choose automatic mode or arrival/departure reminder mode account-wide. **Delivery:** Native product. **Limits:** Not continuous live employee tracking; nearby visits may favor reminder mode. **Evidence basis:** High. **Sources:** [S133](https://help.getjobber.com/en/articles/location-timers-in-the-jobber-app/).

**OPS091 — GPS action waypoints.** Plot timestamped locations when staff perform supported app actions. **Delivery:** Native product. **Limits:** Location services required; event-based pins, not live fleet telemetry. **Evidence basis:** High. **Sources:** [S064](https://help.getjobber.com/en/articles/gps-waypoint-tracking/).

**OPS092 — Activity-specific timers.** Classify Driving, Office and Supplies time separately. **Delivery:** Native product. **Limits:** Visit/General remain available; optional categories can be disabled. **Evidence basis:** High. **Sources:** [S201](https://help.getjobber.com/en/articles/track-time-categories-and-breaks/).

**OPS093 — Unpaid-break timer.** Separate break time from payable totals with end-of-break reminders. **Delivery:** Native product. **Limits:** Manual break-entry/review entitlement below Plus is less explicit than Plus-only timer gate. **Evidence basis:** High. **Sources:** [S201](https://help.getjobber.com/en/articles/track-time-categories-and-breaks/).

**OPS094 — Custom time categories.** Add up to six named activity labels and rename selected defaults. **Delivery:** Native product. **Limits:** Historical entries retain original labels; custom labels do not sync to Gusto/QuickBooks. **Evidence basis:** High. **Sources:** [S201](https://help.getjobber.com/en/articles/track-time-categories-and-breaks/).

**OPS095 — Overtime classification.** Calculate daily/weekly overtime, daily double time and seventh-day overtime hour buckets. **Delivery:** Native product. **Prerequisite:** Gusto subscription/integration for lower-plan exception. **Limits:** Plus or Gusto exception; Gusto itself requires Connect+ and US. No holiday/weekend/time-of-day premiums; job costing unaffected. **Evidence basis:** High. **Sources:** [S186](https://help.getjobber.com/en/articles/set-up-overtime-rules/).

**OPS-SUP08 — Crew clock-in/out and visit timer control.** Authorized team member clocks a selected set of workers in/out or starts/stops selected visit assignees together. Each worker receives an individual time entry; other workers can remain running. **Delivery:** Native product. **Prerequisite:** Plus; permission to view/edit everyone’s time; Crew control setting enabled (on by default for eligible accounts). **Limits:** Mobile; internet required. Does not require Scheduling Crews or a designated crew-lead role. **Evidence basis:** Explicit: explicit Plus entitlement. **Sources:** [S198](https://help.getjobber.com/en/articles/timers-and-timesheets-in-the-jobber-app/), [S199](https://help.getjobber.com/en/articles/timesheets/).

### 11. Expenses and profitability

| ID | Capability | Core | Connect | Grow | Plus |
| --- | --- | --- | --- | --- | --- |
| OPS096 | Manual expense tracking | Add-on | Included | Included | Included |
| OPS097 | Expense accounting categories | Add-on | Included | Included | Included |
| OPS098 | Mobile expense capture and search | Add-on | Included | Included | Included |
| OPS099 | Employee expense reimbursement status | Not included | Included | Included | Included |
| OPS100 | Expense reporting | Add-on | Included | Included | Included |
| OPS101 | Job profit and margin | Not included | Not included | Included | Included |
| OPS102 | Per-worker labor cost | Not included | Not included | Included | Included |
| OPS103 | Profit-threshold alerts | Not included | Not included | Not included | Included |
| OPS104 | Daily profitability digest | Not included | Not included | Not included | Included |
| EXT-001 | Supplier invoice OCR upload | Add-on | Add-on | Add-on | Included |
| EXT-002 | Supplier invoice email ingestion | Add-on | Add-on | Add-on | Included |
| EXT-003 | Automatic expense-to-job matching | Add-on | Add-on | Add-on | Included |
| EXT-004 | Draft expense review and approval | Add-on | Add-on | Add-on | Included |
| EXT-005 | Mobile receipt recognition | Add-on | Add-on | Add-on | Included |
| EXT-006 | Upload receipt directly from a job | Add-on | Add-on | Add-on | Included |

#### Behavior, prerequisites, and limits

**OPS096 — Manual expense tracking.** Record job-linked business costs, receipt attachments and reimbursements. **Delivery:** Native product. **Prerequisite:** Core requires Jobber Bookkeeping; Connect and higher include the underlying expense tools. **Limits:** Native base expense access Connect+; Bookkeeping adds automated capture on lower tiers. **Evidence basis:** High. **Sources:** [S058](https://help.getjobber.com/en/articles/expenses/), [S117](https://help.getjobber.com/en/articles/jobber-bookkeeping/).

**OPS097 — Expense accounting categories.** Define codes to classify expenses; allow negative amounts for credits/refunds. **Delivery:** Native product. **Prerequisite:** Core requires Jobber Bookkeeping; Connect and higher include the underlying expense tools. **Evidence basis:** High. **Sources:** [S058](https://help.getjobber.com/en/articles/expenses/), [S117](https://help.getjobber.com/en/articles/jobber-bookkeeping/).

**OPS098 — Mobile expense capture and search.** Create/edit expenses in field, attach supporting files and search suppliers/titles. **Delivery:** Native product. **Prerequisite:** Core requires Jobber Bookkeeping; Connect and higher include the underlying expense tools. **Limits:** AI auto-fill requires Plus or Bookkeeping add-on. **Evidence basis:** High. **Sources:** [S057](https://help.getjobber.com/en/articles/expenses-in-the-jobber-app/), [S117](https://help.getjobber.com/en/articles/jobber-bookkeeping/).

**OPS099 — Employee expense reimbursement status.** Track owed reimbursements and mark them paid with payroll preparation. **Delivery:** Native product. **Limits:** Marking paid also approves unapproved timesheets; confirmation irreversible. Core Bookkeeping expense access does not by itself establish access to Timesheets payroll-confirmation screens. **Evidence basis:** High. **Sources:** [S058](https://help.getjobber.com/en/articles/expenses/).

**OPS100 — Expense reporting.** Filter/export costs with worker, client, job and accounting-code detail. **Delivery:** Native product. **Prerequisite:** Core requires Jobber Bookkeeping; Connect and higher include the underlying expense tools. **Evidence basis:** High. **Sources:** [S058](https://help.getjobber.com/en/articles/expenses/), [S057](https://help.getjobber.com/en/articles/expenses-in-the-jobber-app/), [S117](https://help.getjobber.com/en/articles/jobber-bookkeeping/).

**OPS101 — Job profit and margin.** Calculate one-off and recurring job margin from revenue, line-item costs, labor and expenses. **Delivery:** Native product. **Limits:** No recurring-cost report; avoid recording same materials in both line-item costs and expenses. **Evidence basis:** High. **Sources:** [S087](https://help.getjobber.com/en/articles/job-costing/).

**OPS102 — Per-worker labor cost.** Assign hourly costs and derive job labor cost from stopped time entries. **Delivery:** Native product. **Limits:** New hourly rates preserve historic time-entry costing; running timer not costed until stopped. **Evidence basis:** High. **Sources:** [S087](https://help.getjobber.com/en/articles/job-costing/).

**OPS103 — Profit-threshold alerts.** Flag low-margin one-off jobs in job detail, dashboard, report and activity feed. **Delivery:** Native product. **Limits:** Help says account-wide threshold; recurring excluded. Pricing's per-job/job-type wording conflicts. **Evidence basis:** High. **Sources:** [S087](https://help.getjobber.com/en/articles/job-costing/).

**OPS104 — Daily profitability digest.** Email admins a daily summary of one-off jobs below threshold. **Delivery:** Native product. **Limits:** No separate email opt-out; disabling profit alert stops digest; web workflow. **Evidence basis:** High. **Sources:** [S087](https://help.getjobber.com/en/articles/job-costing/).

**EXT-001 — Supplier invoice OCR upload.** Extract supplier, invoice number, date and amount into a draft expense. **Delivery:** Native product. **Prerequisite:** Plus or Bookkeeping subscription on lower tiers. **Limits:** Web upload supports 25 documents/batch. Automated extraction requires PDF; other uploads need manual entry. **Evidence basis:** Explicit first-party feature and entitlement. **Sources:** [S189](https://help.getjobber.com/en/articles/supplier-invoice-scanning/).

**EXT-002 — Supplier invoice email ingestion.** Use a unique forwarding address for manual forwards, direct supplier delivery or mailbox rules. **Delivery:** Native product. **Prerequisite:** Plus or Bookkeeping subscription; forwarding enabled in Expense Tracking. **Limits:** Forwarded documents enter the review queue. **Evidence basis:** Explicit first-party feature and entitlement. **Sources:** [S189](https://help.getjobber.com/en/articles/supplier-invoice-scanning/).

**EXT-003 — Automatic expense-to-job matching.** Find a job number in PO/reference/memo text and propose its job match for approval. **Delivery:** Native product. **Prerequisite:** Plus or Bookkeeping; expense permissions. **Limits:** A PO number is a matching input, not proof of native purchase-order creation. Missing matches require selection. **Evidence basis:** Explicit first-party feature and entitlement. **Sources:** [S189](https://help.getjobber.com/en/articles/supplier-invoice-scanning/).

**EXT-004 — Draft expense review and approval.** Review each extracted expense and correct or choose its job before adding costs. **Delivery:** Native product. **Prerequisite:** Plus or Bookkeeping; expense permissions. **Limits:** A match to another job overrides the job from which a document was uploaded, subject to review. **Evidence basis:** Explicit first-party feature and entitlement. **Sources:** [S189](https://help.getjobber.com/en/articles/supplier-invoice-scanning/).

**EXT-005 — Mobile receipt recognition.** Photograph or select receipts; review extracted values and save a linked expense. **Delivery:** Native product. **Prerequisite:** Plus or Bookkeeping subscription. **Limits:** Up to five photos per submission; mobile review remains required. **Evidence basis:** Explicit first-party feature and entitlement. **Sources:** [S057](https://help.getjobber.com/en/articles/expenses-in-the-jobber-app/).

**EXT-006 — Upload receipt directly from a job.** Start expense capture inside a job and return the approved receipt/expense to its work context. **Delivery:** Native product. **Prerequisite:** Plus or Bookkeeping for Auto-fill. **Limits:** Manual entry remains separately available on plans with expenses. **Evidence basis:** Explicit first-party feature and entitlement. **Sources:** [S058](https://help.getjobber.com/en/articles/expenses/).

### 12. Invoicing and receivables

| ID | Capability | Core | Connect | Grow | Plus |
| --- | --- | --- | --- | --- | --- |
| FIN-028 | Create invoices from jobs or independently | Included | Included | Included | Included |
| FIN-029 | Consolidated invoicing across jobs | Included | Included | Included | Included |
| FIN-030 | Editable payment terms and client defaults | Included | Included | Included | Included |
| FIN-031 | Invoice creation reminders | Included | Included | Included | Included |
| FIN-032 | Batch invoice creation | Included | Included | Included | Included |
| FIN-033 | Batch invoice email delivery | Included | Included | Included | Included |
| FIN-034 | Bulk print and mailing-label preparation | Included | Included | Included | Included |
| FIN-035 | Invoice email/SMS and client-hub delivery | Included | Included | Included | Included |
| FIN-036 | Invoice signature capture in mobile | Included | Included | Included | Included |
| FIN-037 | Invoice lifecycle, search and audit history | Included | Included | Included | Included |
| FIN-038 | Void an erroneous invoice | Included | Included | Included | Included |
| FIN-039 | Bad-debt write-off and reopening | Included | Included | Included | Included |
| FIN-040 | Quote deposits | Included | Included | Included | Included |
| FIN-041 | Progress invoicing/payment schedules | Included | Included | Included | Included |
| FIN-042 | Progress billing status and schedule adjustment | Included | Included | Included | Included |
| FIN-043 | Global and line-item discounts | Included | Included | Included | Included |
| FIN-044 | Taxable/non-taxable discount calculation | Included | Included | Included | Included |
| FIN-045 | Customer billing ledger and starting balances | Included | Included | Included | Included |
| FIN-046 | Customer statements | Included | Included | Included | Included |
| FIN-047 | Account deposits/credits and later application | Included | Included | Included | Included |
| FIN-048 | Bulk payment across invoices | Included | Included | Included | Included |
| FIN-049 | Automated overdue invoice follow-ups | Not included | Included | Included | Included |
| FIN-050 | CSV invoice import and rollback | Unconfirmed | Unconfirmed | Unconfirmed | Unconfirmed |
| OPS-SUP10 | Client-facing invoice photos and attachments | Add-on | Add-on | Included | Included |
| OPS-SUP11 | Invoice related-work media suggestions | Not included | Not included | Not included | Included |
| GAP-006 | Tax rates, groups and property/document overrides | Included | Included | Included | Included |

#### Behavior, prerequisites, and limits

**FIN-028 — Create invoices from jobs or independently.** Generate invoices from a job/client or create a standalone charge without a job. **Delivery:** Native product. **Limits:** Standalone invoices do not automatically include service-property details. **Evidence basis:** Verified capability; tier inherited from base quoting/invoicing entitlement. **Sources:** [S081](https://help.getjobber.com/en/articles/invoice-basics/).

**FIN-029 — Consolidated invoicing across jobs.** Combine ready-to-bill jobs for a client into one invoice. **Delivery:** Native product. **Limits:** Jobs with different property tax rates require separate invoices. **Evidence basis:** Verified capability; tier inherited from base quoting/invoicing entitlement. **Sources:** [S081](https://help.getjobber.com/en/articles/invoice-basics/).

**FIN-030 — Editable payment terms and client defaults.** Configure net terms and separate residential/commercial defaults, with client and invoice overrides. **Delivery:** Native product. **Limits:** Includes due on receipt, net 7/15/30/45/60 and month-end terms; custom day counts supported. **Evidence basis:** Verified capability; tier inherited from base quoting/invoicing entitlement. **Sources:** [S183](https://help.getjobber.com/en/articles/set-invoice-payment-terms/).

**FIN-031 — Invoice creation reminders.** Generate internal reminders when one-off work closes or a recurring billing date arrives. **Delivery:** Native product. **Limits:** Drives Requires Invoicing status; distinct from customer overdue reminders. **Evidence basis:** Verified capability; tier inherited from base quoting/invoicing entitlement. **Sources:** [S166](https://help.getjobber.com/en/articles/reminders-on-the-schedule/).

**FIN-032 — Batch invoice creation.** Create draft invoices for selected clients, jobs and visits in one operation. **Delivery:** Native product. **Limits:** Requires due invoice reminders; selecting incomplete visits marks them complete. **Evidence basis:** Verified capability; tier inherited from base quoting/invoicing entitlement. **Sources:** [S022](https://help.getjobber.com/en/articles/batch-create-invoices/).

**FIN-033 — Batch invoice email delivery.** Email many draft/unpaid invoices, including billing contacts and optional invoice PDFs. **Delivery:** Native product. **Limits:** Draft, awaiting-payment and past-due statuses are eligible. **Evidence basis:** Verified capability; tier inherited from base quoting/invoicing entitlement. **Sources:** [S023](https://help.getjobber.com/en/articles/batch-deliver-invoices/).

**FIN-034 — Bulk print and mailing-label preparation.** Generate printable invoice PDFs and address labels for postal delivery. **Delivery:** Native product. **Limits:** Jobber prepares documents; user sends mail. Paid invoice PDFs require individual downloads. **Evidence basis:** Verified capability; tier inherited from base quoting/invoicing entitlement. **Sources:** [S023](https://help.getjobber.com/en/articles/batch-deliver-invoices/).

**FIN-035 — Invoice email/SMS and client-hub delivery.** Send customer invoices with online payment links and customizable customer messages. **Delivery:** Native product. **Limits:** SMS geography and consent rules apply; payment gateway activation is separate. **Evidence basis:** Verified capability; tier inherited from base quoting/invoicing entitlement. **Sources:** [S081](https://help.getjobber.com/en/articles/invoice-basics/).

**FIN-036 — Invoice signature capture in mobile.** Capture a customer’s drawn signature and save the signed invoice PDF as a note. **Delivery:** Native product. **Evidence basis:** Verified capability; tier inherited from base quoting/invoicing entitlement. **Sources:** [S083](https://help.getjobber.com/en/articles/invoices-in-the-jobber-app/).

**FIN-037 — Invoice lifecycle, search and audit history.** Track drafts, unpaid/past-due, paid, bad-debt and voided invoices with history and list filtering. **Delivery:** Native product. **Evidence basis:** Verified capability; tier inherited from base quoting/invoicing entitlement. **Sources:** [S084](https://help.getjobber.com/en/articles/invoices-list-page-and-key-metrics/), [S081](https://help.getjobber.com/en/articles/invoice-basics/).

**FIN-038 — Void an erroneous invoice.** Cancel an unpaid invoice while retaining its record; release attached deposit and notify the customer. **Delivery:** Native product. **Limits:** Voided invoices cannot be edited, sent or paid; financed invoices have separate restrictions. **Evidence basis:** Verified capability; tier inherited from base quoting/invoicing entitlement. **Sources:** [S081](https://help.getjobber.com/en/articles/invoice-basics/).

**FIN-039 — Bad-debt write-off and reopening.** Write off the uncollectible remaining balance, and reopen if payment subsequently becomes possible. **Delivery:** Native product. **Limits:** Bad-debt invoices disappear from client hub; different from voiding an incorrect invoice. **Evidence basis:** Verified capability; tier inherited from base quoting/invoicing entitlement. **Sources:** [S020](https://help.getjobber.com/en/articles/bad-debt/).

**FIN-040 — Quote deposits.** Request upfront deposits and apply them toward later invoice balances. **Delivery:** Native product. **Limits:** Fixed amount or percentage; online collection requires a supported payment integration. **Evidence basis:** Verified capability; tier inherited from base quoting/invoicing entitlement. **Sources:** [S053](https://help.getjobber.com/en/articles/deposits-on-quotes/), [S152](https://help.getjobber.com/en/articles/progress-invoicing/).

**FIN-041 — Progress invoicing/payment schedules.** Split one-off job charges into staged invoices by percentage or fixed amount, with an optional initial deposit. **Delivery:** Native product. **Limits:** Create from quote or directly from job; installments must total the job value. **Evidence basis:** Explicit all-plan entitlement. **Sources:** [S152](https://help.getjobber.com/en/articles/progress-invoicing/).

**FIN-042 — Progress billing status and schedule adjustment.** Track installment payment status and update future installments when scope or pricing changes. **Delivery:** Native product. **Limits:** Change underlying job/pricing and schedule rather than progress-invoice line amounts. **Evidence basis:** Explicit all-plan entitlement. **Sources:** [S152](https://help.getjobber.com/en/articles/progress-invoicing/).

**FIN-043 — Global and line-item discounts.** Apply percentage/fixed discounts or multiple negative-price lines to quotes, jobs and invoices. **Delivery:** Native product. **Limits:** Quote discounts carry into jobs and future invoices; prior invoices are not retroactively changed. **Evidence basis:** Verified capability; tier inherited from base quoting/invoicing entitlement. **Sources:** [S055](https://help.getjobber.com/en/articles/discounts/).

**FIN-044 — Taxable/non-taxable discount calculation.** Calculate discounted tax totals with separate taxable and exempt items. **Delivery:** Native product. **Limits:** Discount applies to non-taxable amounts first; Xero can differ for mixed-tax discounts. **Evidence basis:** Verified capability; tier inherited from base quoting/invoicing entitlement. **Sources:** [S055](https://help.getjobber.com/en/articles/discounts/).

**FIN-045 — Customer billing ledger and starting balances.** View invoices, payments, deposits/refunds and net balance; add balances migrated from prior systems. **Delivery:** Native product. **Limits:** A negative balance represents prepayment/credit; tips do not change the customer balance. **Evidence basis:** Verified capability; tier inherited from base quoting/invoicing entitlement. **Sources:** [S035](https://help.getjobber.com/en/articles/client-billing-history/).

**FIN-046 — Customer statements.** Generate account statements showing invoice activity, payments, deposits and outstanding balance. **Delivery:** Native product. **Evidence basis:** Verified capability; tier inherited from base quoting/invoicing entitlement. **Sources:** [S035](https://help.getjobber.com/en/articles/client-billing-history/).

**FIN-047 — Account deposits/credits and later application.** Record prepaid amounts or overpayments for future invoices. **Delivery:** Native product. **Limits:** Recording a credit is not native gift-card issuance; billing-profile deposits cannot directly charge Jobber Payments. **Evidence basis:** Verified capability; tier inherited from base quoting/invoicing entitlement. **Sources:** [S035](https://help.getjobber.com/en/articles/client-billing-history/).

**FIN-048 — Bulk payment across invoices.** Take one payment allocated across multiple customer invoices, with configurable amounts per invoice. **Delivery:** Native product. **Limits:** Payment is kept as a lump sum in billing history; processor or offline recording requirements apply. **Evidence basis:** Verified capability; tier inherited from base quoting/invoicing entitlement. **Sources:** [S035](https://help.getjobber.com/en/articles/client-billing-history/).

**FIN-049 — Automated overdue invoice follow-ups.** Send up to two built-in reminders with a payment link after the due date. **Delivery:** Native product. **Limits:** Maximum 90-day delay; sends shortly after 8am local time via original channel. **Evidence basis:** Explicit Connect/Grow/Plus entitlement. **Sources:** [S019](https://help.getjobber.com/en/articles/automations/).

**FIN-050 — CSV invoice import and rollback.** Bulk-create historical invoices with validation, client matching and revert controls. **Delivery:** Native product. **Limits:** 5,000 rows/file; up to 100 items/invoice; creates only, no custom fields; import uses total line price. **Evidence basis:** Capability verified; article states no plan gate. **Sources:** [S076](https://help.getjobber.com/en/articles/import-invoices/).

**OPS-SUP10 — Client-facing invoice photos and attachments.** Add images/files as invoice sections, such as proof of work, warranties and inspection documents; upload new media or select existing library content. Named attachment links appear in invoice PDF and link to client hub. **Delivery:** Native product. **Prerequisite:** Grow/Plus included; explicit Marketing Suite add-on bypass for lower plans in invoice-basics. **Limits:** Created on Jobber.com, not mobile. These are customer-visible invoice content, distinct from internal note attachments and email-only attachments. **Evidence basis:** Explicit: explicit Grow/Plus or Marketing Suite. **Sources:** [S081](https://help.getjobber.com/en/articles/invoice-basics/), [S144](https://help.getjobber.com/en/articles/notes-and-attachments/).

**OPS-SUP11 — Invoice related-work media suggestions.** Plus invoice media picker includes files from related quotes, jobs and invoices; offers associated-file suggestions and auto-opens image/attachment sections for first three invoice edit views. **Delivery:** Native product. **Prerequisite:** Plus related-work tab is explicitly specified; Marketing Suite bypass is explicit for invoice attachments generally but not this Plus subfeature. **Limits:** Web. Suggestions continue when associated files exist after the first three views; user still selects what to share. **Evidence basis:** Explicit: explicit Plus subfeature. **Sources:** [S081](https://help.getjobber.com/en/articles/invoice-basics/), [S144](https://help.getjobber.com/en/articles/notes-and-attachments/).

**GAP-006 — Tax rates, groups and property/document overrides.** Create named tax rates and combined groups; select defaults and override taxes through property, quote, job and invoice stages. **Delivery:** Native product. **Limits:** One default rate/group; group sums component rates. Existing jobs/invoices retain tax unless edited; Show pricing permission controls job tax edits. **Evidence basis:** Documented base invoicing/account capability; no separate plan gate stated. **Sources:** [S192](https://help.getjobber.com/en/articles/tax-settings/).

### 13. Payments

| ID | Capability | Core | Connect | Grow | Plus |
| --- | --- | --- | --- | --- | --- |
| FIN-051 | Integrated online card payment processing | Conditional | Conditional | Conditional | Conditional |
| FIN-052 | Apple Pay and Google Pay online | Conditional | Conditional | Conditional | Conditional |
| FIN-053 | Saved payment methods and later charges | Conditional | Conditional | Conditional | Conditional |
| FIN-054 | Recurring automatic invoice creation and charging | Not included | Conditional | Conditional | Conditional |
| FIN-055 | Request a payment method for automatic billing | Not included | Conditional | Conditional | Conditional |
| FIN-056 | ACH bank payments | Conditional | Conditional | Conditional | Conditional |
| FIN-057 | Bank login or manual bank details | Conditional | Conditional | Conditional | Conditional |
| FIN-058 | ACH check-scan entry (experimental Lab) | Unconfirmed | Unconfirmed | Unconfirmed | Unconfirmed |
| FIN-059 | Payment-method controls per invoice/quote | Conditional | Conditional | Conditional | Conditional |
| FIN-060 | Customer partial payments | Conditional | Conditional | Conditional | Conditional |
| FIN-061 | Staff-collected partial payments | Included | Included | Included | Included |
| FIN-062 | Tap to Pay on iPhone and Android | Conditional | Conditional | Conditional | Conditional |
| FIN-063 | Tap to Pay device/network constraints | Conditional | Conditional | Conditional | Conditional |
| FIN-064 | Optional physical card reader | Add-on | Add-on | Add-on | Add-on |
| FIN-065 | Online and field tip collection | Conditional | Conditional | Conditional | Conditional |
| FIN-066 | Offline/external payment recording | Included | Included | Included | Included |
| FIN-067 | Digital payment receipts | Included | Included | Included | Included |
| FIN-068 | Full/partial payment refunds | Conditional | Conditional | Conditional | Conditional |
| FIN-069 | Refund balance and batch-payment handling | Conditional | Conditional | Conditional | Conditional |
| FIN-070 | Standard payout tracking | Conditional | Conditional | Conditional | Conditional |
| FIN-071 | Instant payouts | Conditional | Conditional | Conditional | Conditional |
| FIN-072 | Payment and payout ledger/reports | Included | Included | Included | Included |
| FIN-073 | Payment disputes workflow | Conditional | Conditional | Conditional | Conditional |
| FIN-074 | Alternative payment gateway integrations | Conditional | Conditional | Conditional | Conditional |

#### Behavior, prerequisites, and limits

**FIN-051 — Integrated online card payment processing.** Accept supported debit/credit cards and collect online invoice or quote-deposit payments. **Delivery:** Native product. **Prerequisite:** Activate Jobber Payments; transaction fees apply. **Limits:** US, Canada and UK; public pricing lists 2.9% + $0.30, subject to account/region rates. **Evidence basis:** Explicit all-plan payment capability. **Sources:** [S123](https://help.getjobber.com/en/articles/jobber-payments-basics/), [S217](https://www.getjobber.com/pricing/).

**FIN-052 — Apple Pay and Google Pay online.** Let clients use supported digital wallets in client hub. **Delivery:** Native product. **Prerequisite:** Jobber Payments; standard processing fees. **Limits:** Requires supported customer device/browser and gateway country. **Evidence basis:** Explicit payment capability; inherited all-plan entitlement. **Sources:** [S123](https://help.getjobber.com/en/articles/jobber-payments-basics/).

**FIN-053 — Saved payment methods and later charges.** Securely retain customer cards for future invoices and recurring billing. **Delivery:** Native product. **Prerequisite:** Jobber Payments; processing fees. **Limits:** UK customers must save their own methods; retaining a method does not include automatic billing on Core. **Evidence basis:** Explicit payment capability; inherited all-plan entitlement. **Sources:** [S123](https://help.getjobber.com/en/articles/jobber-payments-basics/).

**FIN-054 — Recurring automatic invoice creation and charging.** Automatically invoice recurring jobs and charge their saved card or eligible ACH method. **Delivery:** Native product. **Prerequisite:** Jobber Payments; saved customer method; processing fees. **Limits:** Recurring jobs only; US/Canada and subscribed UK accounts; ACH remains US-only. **Evidence basis:** Explicit Connect/Grow/Plus entitlement. **Sources:** [S018](https://help.getjobber.com/en/articles/automatic-payments/).

**FIN-055 — Request a payment method for automatic billing.** Send email/SMS asking the customer to save payment details; activate automatic payments after receipt. **Delivery:** Native product. **Prerequisite:** Jobber Payments; client authorization. **Limits:** Tied to recurring automatic-payment setup. **Evidence basis:** Explicit automatic-payment workflow. **Sources:** [S018](https://help.getjobber.com/en/articles/automatic-payments/).

**FIN-056 — ACH bank payments.** Accept customer bank payments through client hub and save eligible bank details for later charging. **Delivery:** Native product. **Prerequisite:** Jobber Payments with ACH enabled. **Limits:** US only; 1% fee; per-transaction, daily and rolling 30-day limits vary by account. **Evidence basis:** Explicit all-plan entitlement. **Sources:** [S021](https://help.getjobber.com/en/articles/bank-payments-ach/).

**FIN-057 — Bank login or manual bank details.** Customers connect through Plaid or enter banking details when paying by ACH. **Delivery:** Native product. **Prerequisite:** Jobber Payments with ACH enabled. **Limits:** US only; normal ACH settlement and risk controls. **Evidence basis:** Verified ACH workflow; inherited all-plan entitlement. **Sources:** [S131](https://help.getjobber.com/en/articles/let-clients-pay-by-scanning-a-check/), [S021](https://help.getjobber.com/en/articles/bank-payments-ach/).

**FIN-058 — ACH check-scan entry (experimental Lab).** Read routing/account details from a check using the client’s camera, then authorize electronic ACH payment. **Delivery:** Restricted beta or Lab. **Prerequisite:** Check Scan for Bank Payments Lab and ACH; standard 1% fee. **Limits:** US; limited enrolled accounts; does not cash/deposit a check or store its image. **Evidence basis:** Experimental capability verified; no separate plan gate stated. **Sources:** [S131](https://help.getjobber.com/en/articles/let-clients-pay-by-scanning-a-check/).

**FIN-059 — Payment-method controls per invoice/quote.** Enable or disable card and bank payment options for a particular bill/deposit. **Delivery:** Native product. **Prerequisite:** Jobber Payments. **Limits:** ACH US-only; method availability also depends on account limits. **Evidence basis:** Verified payment workflow; inherited all-plan entitlement. **Sources:** [S021](https://help.getjobber.com/en/articles/bank-payments-ach/).

**FIN-060 — Customer partial payments.** Optionally let a client pay part of an invoice in client hub. **Delivery:** Native product. **Prerequisite:** Online payment integration. **Limits:** Off by default; enabled per invoice; unavailable for progress invoices. **Evidence basis:** Verified payment workflow; inherited all-plan entitlement. **Sources:** [S069](https://help.getjobber.com/en/articles/how-to-collect-payment-on-an-invoice/).

**FIN-061 — Staff-collected partial payments.** Record or collect an amount below the outstanding invoice balance. **Delivery:** Native product. **Limits:** Supports offline records and eligible Jobber Payments charges. **Evidence basis:** Verified capability; tier inherited from base quoting/invoicing entitlement. **Sources:** [S069](https://help.getjobber.com/en/articles/how-to-collect-payment-on-an-invoice/), [S083](https://help.getjobber.com/en/articles/invoices-in-the-jobber-app/).

**FIN-062 — Tap to Pay on iPhone and Android.** Use a compatible phone as the contactless terminal for cards and digital wallets. **Delivery:** Native product. **Prerequisite:** Jobber Payments; compatible phone and app. **Limits:** US/Canada; 2.7% + $0.30; internet required; no card-on-file capture from tap. **Evidence basis:** Explicit all-plan entitlement. **Sources:** [S191](https://help.getjobber.com/en/articles/tap-to-pay/).

**FIN-063 — Tap to Pay device/network constraints.** Accept Visa/Mastercard/Amex and wallets; Discover is iPhone-only and Canadian Interac is excluded. **Delivery:** Native product. **Prerequisite:** Same Tap to Pay eligibility. **Limits:** iPhone XS+; Android 11+; no iPad NFC; Canada >$250 may hit issuer limits. **Evidence basis:** Explicit capability and constraints. **Sources:** [S191](https://help.getjobber.com/en/articles/tap-to-pay/).

**FIN-064 — Optional physical card reader.** Collect deposits/invoices using swipe, chip or tap with the paired mobile app. **Delivery:** Native product. **Prerequisite:** Separate hardware purchase; Jobber Payments transaction fees. **Limits:** US only; shared device permitted; internet required; hardware price not public in article. **Evidence basis:** Verified hardware option; all-plan payment prerequisite. **Sources:** [S119](https://help.getjobber.com/en/articles/jobber-card-reader/).

**FIN-065 — Online and field tip collection.** Offer an optional tip while the customer pays online or in the mobile payment flow. **Delivery:** Native product. **Prerequisite:** Jobber Payments; processing fees apply to tip. **Limits:** Public pricing lists US/Canada/UK; available payment flow determines geography. **Evidence basis:** Pricing table plus feature documentation. **Sources:** [S200](https://help.getjobber.com/en/articles/tip-collection-with-jobber-payments/), [S191](https://help.getjobber.com/en/articles/tap-to-pay/), [S217](https://www.getjobber.com/pricing/).

**FIN-066 — Offline/external payment recording.** Record cash, check, bank transfer, external card and other externally collected payments. **Delivery:** Native product. **Limits:** Includes named methods such as Venmo/Zelle/PayPal; recording does not process those payments. **Evidence basis:** Verified capability; tier inherited from base quoting/invoicing entitlement. **Sources:** [S083](https://help.getjobber.com/en/articles/invoices-in-the-jobber-app/).

**FIN-067 — Digital payment receipts.** Issue receipt PDFs and emails; configured automatic receipts cover collected payments. **Delivery:** Native product. **Limits:** Refund receipts must be sent manually. **Evidence basis:** Verified capability; tier inherited from base quoting/invoicing entitlement. **Sources:** [S035](https://help.getjobber.com/en/articles/client-billing-history/), [S191](https://help.getjobber.com/en/articles/tap-to-pay/).

**FIN-068 — Full/partial payment refunds.** Return all or part of a Jobber Payments transaction, optionally including or isolating its tip. **Delivery:** Native product. **Prerequisite:** Jobber Payments transaction; sufficient balance. **Limits:** Web only; original payment method; current guide says processing fees are refunded. **Evidence basis:** Verified payment workflow; inherited all-plan entitlement. **Sources:** [S125](https://help.getjobber.com/en/articles/jobber-payments-refunds/).

**FIN-069 — Refund balance and batch-payment handling.** Refund constituent invoices individually when a customer made a bulk payment. **Delivery:** Native product. **Prerequisite:** Jobber Payments; ACH refunds wait until payout reaches the merchant. **Limits:** At roughly -$1,000 balance further refunds pause; typical card refund 5–10 business days. **Evidence basis:** Verified payment workflow; inherited all-plan entitlement. **Sources:** [S125](https://help.getjobber.com/en/articles/jobber-payments-refunds/).

**FIN-070 — Standard payout tracking.** Track payouts and transaction settlement from payment collection to bank deposit. **Delivery:** Native product. **Prerequisite:** Jobber Payments. **Limits:** US/Canada initial card window 5 business days (sometimes 4); later 2; UK/ACH differ. **Evidence basis:** Verified payment workflow; inherited all-plan entitlement. **Sources:** [S123](https://help.getjobber.com/en/articles/jobber-payments-basics/).

**FIN-071 — Instant payouts.** Transfer eligible pending funds to a linked debit card outside ordinary payout cycles. **Delivery:** Native product. **Prerequisite:** Jobber Payments and eligible debit card. **Limits:** US/Canada; eligibility and amount limits apply; additional 1% fee. **Evidence basis:** Explicit all-plan entitlement. **Sources:** [S080](https://help.getjobber.com/en/articles/instant-payouts/).

**FIN-072 — Payment and payout ledger/reports.** Review online/offline payments, statuses, fee breakdowns, refunds, tips and payout composition. **Delivery:** Native product. **Limits:** New payments-list page limited to eligible accounts; owners/admins only. Payout data needs Jobber Payments. **Evidence basis:** Verified capability; tier inherited from base quoting/invoicing entitlement. **Sources:** [S150](https://help.getjobber.com/en/articles/payments-list-page-and-key-metrics/), [S126](https://help.getjobber.com/en/articles/jobber-payments-reports/).

**FIN-073 — Payment disputes workflow.** View disputed charges and submit supporting evidence through the documented dispute process. **Delivery:** Native product. **Prerequisite:** Jobber Payments. **Limits:** Bank/card-network outcomes and dispute fees apply; no universal fee amount verified. **Evidence basis:** Verified payment workflow; inherited all-plan entitlement. **Sources:** [S124](https://help.getjobber.com/en/articles/jobber-payments-disputes/).

**FIN-074 — Alternative payment gateway integrations.** Use Square, Authorize.net, PayPal Express or Stripe for supported online customer payments. **Delivery:** Partner integration. **Prerequisite:** External gateway account/fees; fewer native functions than Jobber Payments. **Limits:** US/Canada/Australia; USD/CAD/AUD; support-assisted activation; one gateway at a time. **Evidence basis:** Explicit all-plan entitlement. **Sources:** [S149](https://help.getjobber.com/en/articles/payment-integrations/).

### 14. Customer communications

| ID | Capability | Core | Connect | Grow | Plus |
| --- | --- | --- | --- | --- | --- |
| AP-099 | Shared two-way customer SMS inbox | Not included | Not included | Included | Included |
| AP-100 | Text inbox search and unread controls | Not included | Not included | Included | Included |
| AP-101 | Conversation identity and management | Not included | Not included | Included | Included |
| AP-102 | Text attachments and MMS | Not included | Not included | Included | Included |
| AP-103 | Messaging access controls | Not included | Not included | Included | Included |
| AP-104 | Dedicated number for native staff SMS | Not included | Not included | Included | Included |
| AP-105 | Inbound call routing for native SMS number | Not included | Not included | Included | Included |
| CC-008 | Suppress portal links in appointment notices | Included | Included | Included | Included |
| CC-009 | Booking confirmation by email or SMS | Included | Included | Included | Included |
| CC-010 | Automated and manual assessment/visit reminders | Not included | Included | Included | Included |
| CC-011 | Rescheduling notices and reminder recalculation | Unconfirmed | Included | Included | Included |
| CC-012 | On My Way arrival texts | Not included | Included | Included | Included |
| CC-013 | Job completion follow-ups and satisfaction survey | Not included | Included | Included | Included |
| CC-014 | Message templates, variables and general email | Included | Included | Included | Included |
| CC-015 | Email reply and notification routing | Included | Included | Included | Included |
| CC-016 | Per-client/contact preferences and billing recipients | Conditional | Conditional | Conditional | Conditional |
| CC-017 | Read-only Comms inbox and client communication history | Conditional | Conditional | Conditional | Conditional |
| CC-018 | Communication delivery and open reporting | Included | Included | Included | Included |

#### Behavior, prerequisites, and limits

**AP-099 — Shared two-way customer SMS inbox.** Send/receive texts on web/mobile with staff attribution. **Delivery:** Native product. **Prerequisite:** Dedicated phone number; paid plan **Limits:** US, Canada, UK; No additional message fee; account-country numbers only. **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S203](https://help.getjobber.com/en/articles/two-way-text-messaging/).

**AP-100 — Text inbox search and unread controls.** Search names/numbers and filter unread messages. **Delivery:** Native product. **Prerequisite:** Dedicated phone number; paid plan **Limits:** US, Canada, UK; Read/unread state shared account-wide. **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S203](https://help.getjobber.com/en/articles/two-way-text-messaging/).

**AP-101 — Conversation identity and management.** Link unknown numbers, reassign client, delete or mark unread. **Delivery:** Native product. **Prerequisite:** Dedicated phone number; paid plan **Limits:** US, Canada, UK **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S203](https://help.getjobber.com/en/articles/two-way-text-messaging/).

**AP-102 — Text attachments and MMS.** Exchange photos and media. **Delivery:** Native product. **Prerequisite:** Dedicated phone number; paid plan **Limits:** US, Canada, UK; Up to 10 images,1600 characters,5 MB; receiving MMS unsupported UK. **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S203](https://help.getjobber.com/en/articles/two-way-text-messaging/).

**AP-103 — Messaging access controls.** Limit non-admin outbound visibility to authorized features. **Delivery:** Native product. **Prerequisite:** Dedicated phone number; paid plan **Limits:** US, Canada, UK **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S203](https://help.getjobber.com/en/articles/two-way-text-messaging/).

**AP-104 — Dedicated number for native staff SMS.** Use one local number for automated and staff texts. **Delivery:** Native product. **Limits:** US, Canada, UK; Registration required; cannot change once selected; no trial. This row describes the Grow+ native staff-messaging entitlement. Receptionist can provide dedicated-number access on Core/Connect under its own subscription; that does not establish full staff two-way SMS access. See Receptionist rows and verification queue. **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S051](https://help.getjobber.com/en/articles/dedicated-phone-number/), [S162](https://help.getjobber.com/en/articles/receptionistpowered-by-jobber-ai/).

**AP-105 — Inbound call routing for native SMS number.** Route calls to business number or Receptionist. **Delivery:** Native product. **Limits:** US, Canada, UK; Receptionist separately entitled. This row describes the Grow+ native staff-messaging entitlement. Receptionist can provide dedicated-number access on Core/Connect under its own subscription; that does not establish full staff two-way SMS access. See Receptionist rows and verification queue. **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S051](https://help.getjobber.com/en/articles/dedicated-phone-number/), [S162](https://help.getjobber.com/en/articles/receptionistpowered-by-jobber-ai/).

**CC-008 — Suppress portal links in appointment notices.** Account-wide switch removes portal links from booking, reminder, rescheduling and On My Way notices. Quote/invoice links remain. **Delivery:** Native product. **Limits:** Not configurable per client. SMS Yes/C confirmation remains; email confirmation is lost without link. **Evidence basis:** High. **Sources:** [S056](https://help.getjobber.com/en/articles/emails-and-text-messages-settings/).

**CC-009 — Booking confirmation by email or SMS.** Manual confirmation for scheduled jobs/assessments; preview/edit and Save-and-Send from record or schedule. Assessment booking approvals can trigger confirmation automatically. **Delivery:** Native product. **Limits:** Requires scheduled appointment. SMS US/Canada/UK, same-country numbers; email worldwide. **Evidence basis:** High. **Sources:** [S024](https://help.getjobber.com/en/articles/booking-confirmation/).

**CC-010 — Automated and manual assessment/visit reminders.** Two schedules per reminder type, email/SMS mix, relative or fixed time; individual opt-outs and manually sent extras. Confirmation flows into job/client/activity views. **Delivery:** Native product. **Limits:** SMS US/Canada/UK, local-country numbers; anytime visits need explicit SMS send time. SMS template 160 characters; no emoji/URLs. **Evidence basis:** High. **Sources:** [S017](https://help.getjobber.com/en/articles/assessment-and-visit-reminders/).

**CC-011 — Rescheduling notices and reminder recalculation.** After visit change, send/skip email/SMS notice with review. Cancel obsolete reminders and schedule replacements; recurring notification affects changed visit only. **Delivery:** Native product. **Limits:** Visits only, not assessments. **Evidence basis:** Medium — Connect+ explicit article scope; separate Core rescheduling entitlement not stated.. **Sources:** [S017](https://help.getjobber.com/en/articles/assessment-and-visit-reminders/), [S056](https://help.getjobber.com/en/articles/emails-and-text-messages-settings/).

**CC-012 — On My Way arrival texts.** Mobile visit action sends chosen 5–60-minute ETA to selected client contact; previews callback number. Profile phone takes precedence over office number. **Delivery:** Native product. **Limits:** US/Canada/UK; same-country mobile recipients. Last ETA retained; full conversational replies require two-way SMS. **Evidence basis:** High. **Sources:** [S145](https://help.getjobber.com/en/articles/on-my-way-text-messages-in-the-jobber-app/), [S196](https://help.getjobber.com/en/articles/the-core-plan/), [S195](https://help.getjobber.com/en/articles/the-connect-plan/).

**CC-013 — Job completion follow-ups and satisfaction survey.** Automatic email on job closure or manual send; optional numeric rating and hosted written-feedback form. Report tracks survey recipients, scores and comments. **Delivery:** Native product. **Limits:** Email only; per-contact opt-outs. Survey report includes jobs whose survey was enabled. Article inconsistently says 1–10 versus 0–10. **Evidence basis:** High. **Sources:** [S088](https://help.getjobber.com/en/articles/job-follow-ups/).

**CC-014 — Message templates, variables and general email.** Admin-maintained templates for each notice with personalized variables; branded ad hoc email supports recipients, CC/BCC and attachments. **Delivery:** Native product. **Limits:** Each automated notice retains its tier gate. SMS US/Canada/UK. Per-message SMS editing varies by message type; see ambiguity. **Evidence basis:** High. **Sources:** [S056](https://help.getjobber.com/en/articles/emails-and-text-messages-settings/), [S182](https://help.getjobber.com/en/articles/send-a-general-email/).

**CC-015 — Email reply and notification routing.** Assign one eligible recipient per work type or company email; sender default; per-email override. Designated user also receives related work notifications. **Delivery:** Native product. **Limits:** General emails reply to company email. Eligibility follows work permissions; deactivation resets reply recipient. **Evidence basis:** High. **Sources:** [S056](https://help.getjobber.com/en/articles/emails-and-text-messages-settings/), [S182](https://help.getjobber.com/en/articles/send-a-general-email/).

**CC-016 — Per-client/contact preferences and billing recipients.** Separate automated-message preferences per client/contact; billing contacts prepopulate quote/invoice recipients and can receive receipts. Additional contacts share client-hub access. **Delivery:** Native product. **Prerequisite:** Messages themselves retain tier/add-on gates. **Limits:** Quote/invoice follow-ups use original recipient plus enabled preference. Reminder/follow-up recipients follow contact preferences. **Evidence basis:** High. **Sources:** [S034](https://help.getjobber.com/en/articles/client-basics/).

**CC-017 — Read-only Comms inbox and client communication history.** All-plan web/mobile inbox groups outgoing email/SMS by client/lead; previews, attachments, related work links, email opens/bounces. Client Communication tab also available all plans. **Delivery:** Native product. **Limits:** Comms replaced by Message Center when two-way SMS/DPN configured. Cannot reply in Comms; respects client/work permissions and masks private portal links. **Evidence basis:** High. **Sources:** [S207](https://help.getjobber.com/en/articles/view-client-messages-in-comms/), [S034](https://help.getjobber.com/en/articles/client-basics/).

**CC-018 — Communication delivery and open reporting.** Sent/pending/bounced/opened statuses, latest email-open date, date filters, customizable columns, Excel export, message/attachment preview and sent-version PDF snapshots. **Delivery:** Native product. **Limits:** Web Reports permission needed; no SMS read/open tracking. Marketing campaign sends are excluded; use Campaigns reporting. **Evidence basis:** Medium — all-plan reporting framework and no separate communications-report gate published.. **Sources:** [S036](https://help.getjobber.com/en/articles/client-communications-report/), [S168](https://help.getjobber.com/en/articles/reports-basics/).

### 15. Automation

| ID | Capability | Core | Connect | Grow | Plus |
| --- | --- | --- | --- | --- | --- |
| AP-095 | Custom trigger-condition-action builder | Not included | Not included | Included | Included |
| AP-096 | Date-based automation scheduling | Not included | Not included | Included | Included |
| AP-097 | Automation filters | Not included | Not included | Included | Included |
| AP-098 | Automation actions | Not included | Not included | Included | Included |

#### Behavior, prerequisites, and limits

**AP-095 — Custom trigger-condition-action builder.** Build automations around quote/invoice events. **Delivery:** Native product. **Limits:** Automation configuration is admin-only; downstream recipients need not be admins. **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S048](https://help.getjobber.com/en/articles/custom-automation-builder/).

**AP-096 — Date-based automation scheduling.** Trigger after elapsed days or morning/evening event dates. **Delivery:** Native product. **Limits:** Maximum 90 days; morning 8AM/evening 7PM local. Automation configuration is admin-only; downstream recipients need not be admins. **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S048](https://help.getjobber.com/en/articles/custom-automation-builder/).

**AP-097 — Automation filters.** Combine status, client-tag and line-item conditions. **Delivery:** Native product. **Limits:** Maximum six conditions. Automation configuration is admin-only; downstream recipients need not be admins. **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S048](https://help.getjobber.com/en/articles/custom-automation-builder/).

**AP-098 — Automation actions.** Send communication, add client tag or archive quote. **Delivery:** Native product. **Limits:** Notification channel follows original document; archive action quote-only. Automation configuration is admin-only; downstream recipients need not be admins. **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S048](https://help.getjobber.com/en/articles/custom-automation-builder/).

### 16. Websites

| ID | Capability | Core | Connect | Grow | Plus |
| --- | --- | --- | --- | --- | --- |
| AP-001 | AI-generated business website | Included | Included | Included | Included |
| AP-002 | Multipage website and navigation | Included | Included | Included | Included |
| AP-003 | Section-based website editor | Included | Included | Included | Included |
| AP-004 | Responsive previews and branding | Included | Included | Included | Included |
| AP-005 | Website lead forms and reviews | Included | Included | Included | Included |
| AP-006 | Website publishing and hosting | Included | Included | Included | Included |
| AP-007 | Website SEO metadata | Included | Included | Included | Included |
| AP-008 | Website Receptionist chat | Unconfirmed | Unconfirmed | Unconfirmed | Conditional |
| AP-009 | Bring an existing domain | Included | Included | Included | Included |
| AP-010 | Purchase a website domain | Conditional | Conditional | Conditional | Conditional |

#### Behavior, prerequisites, and limits

**AP-001 — AI-generated business website.** Generate site content and service pages from a business description. **Delivery:** Native product. **Limits:** Business story limited to 1,000 characters. **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S210](https://help.getjobber.com/en/articles/website-marketing-tools/).

**AP-002 — Multipage website and navigation.** Add service pages and organize nested navigation groups. **Delivery:** Native product. **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S210](https://help.getjobber.com/en/articles/website-marketing-tools/).

**AP-003 — Section-based website editor.** Reorder reusable hero, cards, text, galleries, FAQs, banners, testimonials and form sections. **Delivery:** Native product. **Limits:** Custom HTML and external-URL buttons unsupported. **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S210](https://help.getjobber.com/en/articles/website-marketing-tools/).

**AP-004 — Responsive previews and branding.** Preview desktop/mobile layouts and customize appearance. **Delivery:** Native product. **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S210](https://help.getjobber.com/en/articles/website-marketing-tools/).

**AP-005 — Website lead forms and reviews.** Embed Jobber intake forms and display Google reviews. **Delivery:** Native product. **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S210](https://help.getjobber.com/en/articles/website-marketing-tools/).

**AP-006 — Website publishing and hosting.** Publish to a Jobber subdomain while subscription remains active. **Delivery:** Native product. **Limits:** Generate during trial; paid plan to publish; review can take three business days. **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S210](https://help.getjobber.com/en/articles/website-marketing-tools/).

**AP-007 — Website SEO metadata.** Generated metadata with editable page title and description. **Delivery:** Native product. **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S210](https://help.getjobber.com/en/articles/website-marketing-tools/).

**AP-008 — Website Receptionist chat.** Customer chat answers questions, submits requests and books eligible services. **Delivery:** Native product. **Limits:** Article says website chat is included on all plans, but also shows paid Receptionist entitlement; confirm activation and usage rules. **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S210](https://help.getjobber.com/en/articles/website-marketing-tools/).

**AP-009 — Bring an existing domain.** Connect with assisted provider setup or manual DNS. **Delivery:** Native product. **Prerequisite:** Domain registrar payment where applicable **Limits:** Publish website first. **Evidence basis:** High — website all plans; custom domain inherited from website workflow. **Sources:** [S184](https://help.getjobber.com/en/articles/set-up-a-custom-domain-for-your-website-marketing-tools/), [S210](https://help.getjobber.com/en/articles/website-marketing-tools/).

**AP-010 — Purchase a website domain.** Buy through integrated IONOS flow. **Delivery:** Native product. **Prerequisite:** Domain registrar payment where applicable **Limits:** Domain purchase and renewal are separate partner charges. **Evidence basis:** High — website all plans; custom domain inherited from website workflow. **Sources:** [S184](https://help.getjobber.com/en/articles/set-up-a-custom-domain-for-your-website-marketing-tools/), [S210](https://help.getjobber.com/en/articles/website-marketing-tools/).

### 17. Marketing

| ID | Capability | Core | Connect | Grow | Plus |
| --- | --- | --- | --- | --- | --- |
| AP-011 | One-off email campaigns | Add-on | Add-on | Add-on | Included |
| AP-012 | Automated email campaigns | Add-on | Add-on | Add-on | Included |
| AP-013 | Campaign templates and duplication | Add-on | Add-on | Add-on | Included |
| AP-014 | AI campaign generation | Add-on | Add-on | Add-on | Included |
| AP-015 | CRM audience segmentation | Add-on | Add-on | Add-on | Included |
| AP-016 | Campaign recipient exceptions | Add-on | Add-on | Add-on | Included |
| AP-017 | Campaign personalization and rich content | Add-on | Add-on | Add-on | Included |
| AP-018 | Campaign preview and sender verification | Add-on | Add-on | Add-on | Included |
| AP-019 | Campaign engagement and unsubscribe tracking | Add-on | Add-on | Add-on | Included |
| AP-020 | Automated Google review requests | Add-on | Add-on | Add-on | Included |
| AP-021 | Review request customization and followups | Add-on | Add-on | Add-on | Included |
| AP-022 | Google review inbox and replies | Add-on | Add-on | Add-on | Included |
| AP-023 | AI-generated review replies | Add-on | Add-on | Add-on | Included |
| AP-024 | Competitor review benchmarking | Add-on | Add-on | Add-on | Included |
| AP-025 | AI competitor insights | Add-on | Add-on | Add-on | Included |
| AP-026 | Rewarded referral program | Add-on | Add-on | Add-on | Included |
| AP-027 | Personalized links for rewarded referral program | Add-on | Add-on | Add-on | Included |
| AP-028 | Referral email campaigns | Add-on | Add-on | Add-on | Included |
| AP-029 | Referrer records for rewarded referral program | Add-on | Add-on | Add-on | Included |
| AP-030 | Referral credit tracking and application | Add-on | Add-on | Add-on | Included |
| AP-031 | Referral performance dashboard | Add-on | Add-on | Add-on | Included |
| AP-032 | Native social account connections | Add-on | Add-on | Add-on | Included |
| AP-033 | AI multichannel social drafts | Add-on | Add-on | Add-on | Included |
| AP-034 | Manual social post creation | Add-on | Add-on | Add-on | Included |
| AP-035 | Social scheduling and immediate publishing | Add-on | Add-on | Add-on | Included |
| AP-036 | Social content management | Add-on | Add-on | Add-on | Included |
| AP-037 | Review Showcase | Add-on | Add-on | Add-on | Included |
| AP-038 | Completed-job marketing assets | Add-on | Add-on | Add-on | Included |
| AP-039 | AI showcase recommendations | Add-on | Add-on | Add-on | Included |
| AP-040 | Showcase management and calendar | Add-on | Add-on | Add-on | Included |
| AP-041 | AI marketing calendar | Add-on | Add-on | Add-on | Included |
| AP-042 | Generate calendar content from prompts | Add-on | Add-on | Add-on | Included |
| AP-043 | Marketing approval workflow | Add-on | Add-on | Add-on | Included |
| AP-044 | Marketing calendar editing | Add-on | Add-on | Add-on | Included |
| AP-045 | Business-line marketing priorities | Add-on | Add-on | Add-on | Included |
| AP-046 | Marketing frequency controls | Add-on | Add-on | Add-on | Included |
| AP-047 | Central brand assets | Add-on | Add-on | Add-on | Included |
| AP-048 | AI brand voice and emoji rules | Add-on | Add-on | Add-on | Included |
| AP-049 | Refresh drafts after brand changes | Add-on | Add-on | Add-on | Included |
| AP-050 | Google profile connection and creation | Included | Included | Included | Included |
| AP-051 | Google profile optimization | Included | Included | Included | Included |
| AP-052 | Google booking form connection | Included | Included | Included | Included |
| AP-053 | AI-selected Google photo publishing | Add-on | Add-on | Add-on | Included |
| AP-054 | Marketing performance dashboard | Included | Included | Included | Included |
| AP-055 | Website visitor and request analytics | Included | Included | Included | Included |
| AP-056 | Lead-source revenue reporting | Included | Included | Included | Included |
| AP-057 | Campaign jobs and revenue attribution | Add-on | Add-on | Add-on | Included |
| AP-058 | Recommended marketing actions dashboard | Included | Included | Included | Included |

#### Behavior, prerequisites, and limits

**AP-011 — One-off email campaigns.** Send immediately or schedule broadcast emails. **Delivery:** Jobber add-on or Plus bundle. **Prerequisite:** Marketing Suite ($99/month standalone; included Plus) **Limits:** Marketing Suite: US, Canada, UK; No documented cap on scheduled campaigns. Campaigns dashboard requires admin or Marketing Suite permission. **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S028](https://help.getjobber.com/en/articles/campaigns-marketing-tools/).

**AP-012 — Automated email campaigns.** Re-engage inactive clients, lost leads and pending quotes. **Delivery:** Jobber add-on or Plus bundle. **Prerequisite:** Marketing Suite ($99/month standalone; included Plus) **Limits:** Marketing Suite: US, Canada, UK; Only future trigger matches; no retrospective sends. Campaigns dashboard requires admin or Marketing Suite permission. **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S028](https://help.getjobber.com/en/articles/campaigns-marketing-tools/).

**AP-013 — Campaign templates and duplication.** Edit templates or start blank; duplicate existing content and settings. **Delivery:** Jobber add-on or Plus bundle. **Prerequisite:** Marketing Suite ($99/month standalone; included Plus) **Limits:** Marketing Suite: US, Canada, UK Campaigns dashboard requires admin or Marketing Suite permission. **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S028](https://help.getjobber.com/en/articles/campaigns-marketing-tools/).

**AP-014 — AI campaign generation.** Generate subject, body and CTA; rewrite tone and length. **Delivery:** Jobber add-on or Plus bundle. **Prerequisite:** Marketing Suite ($99/month standalone; included Plus) **Limits:** Marketing Suite: US, Canada, UK Campaigns dashboard requires admin or Marketing Suite permission. **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S028](https://help.getjobber.com/en/articles/campaigns-marketing-tools/).

**AP-015 — CRM audience segmentation.** Filter tags, city, status, services, work history, job type and upcoming visits. **Delivery:** Jobber add-on or Plus bundle. **Prerequisite:** Marketing Suite ($99/month standalone; included Plus) **Limits:** Marketing Suite: US, Canada, UK; Combined filters use AND; maximum 15,000 recipients. Campaigns dashboard requires admin or Marketing Suite permission. **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S028](https://help.getjobber.com/en/articles/campaigns-marketing-tools/).

**AP-016 — Campaign recipient exceptions.** Include or exclude specific clients and preview recipients. **Delivery:** Jobber add-on or Plus bundle. **Prerequisite:** Marketing Suite ($99/month standalone; included Plus) **Limits:** Marketing Suite: US, Canada, UK; Primary client email only. Campaigns dashboard requires admin or Marketing Suite permission. **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S028](https://help.getjobber.com/en/articles/campaigns-marketing-tools/).

**AP-017 — Campaign personalization and rich content.** Insert recipient variables, formatted text, images and CTA. **Delivery:** Jobber add-on or Plus bundle. **Prerequisite:** Marketing Suite ($99/month standalone; included Plus) **Limits:** Marketing Suite: US, Canada, UK; One CTA button; each image under 5 MB. Campaigns dashboard requires admin or Marketing Suite permission. **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S028](https://help.getjobber.com/en/articles/campaigns-marketing-tools/).

**AP-018 — Campaign preview and sender verification.** Send test emails and verify company sender address. **Delivery:** Jobber add-on or Plus bundle. **Prerequisite:** Marketing Suite ($99/month standalone; included Plus) **Limits:** Marketing Suite: US, Canada, UK Campaigns dashboard requires admin or Marketing Suite permission. **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S028](https://help.getjobber.com/en/articles/campaigns-marketing-tools/).

**AP-019 — Campaign engagement and unsubscribe tracking.** Track delivery, opens, clicks and unsubscribes per recipient. **Delivery:** Jobber add-on or Plus bundle. **Prerequisite:** Marketing Suite ($99/month standalone; included Plus) **Limits:** Marketing Suite: US, Canada, UK; Campaigns excluded from client communications report. Campaigns dashboard requires admin or Marketing Suite permission. **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S028](https://help.getjobber.com/en/articles/campaigns-marketing-tools/).

**AP-020 — Automated Google review requests.** Trigger email/text after completed visits, closed jobs or fully paid invoices. **Delivery:** Jobber add-on or Plus bundle. **Prerequisite:** Marketing Suite **Limits:** US, Canada, UK; One initial ask per client per six months; after-hours visit/job triggers use email. **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S173](https://help.getjobber.com/en/articles/reviews-marketing-tools/).

**AP-021 — Review request customization and followups.** Edit timing/messages and send two follow-up reminders. **Delivery:** Jobber add-on or Plus bundle. **Prerequisite:** Marketing Suite **Limits:** US, Canada, UK; Custom SMS template requires dedicated number. **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S173](https://help.getjobber.com/en/articles/reviews-marketing-tools/).

**AP-022 — Google review inbox and replies.** Read reviews and post responses from Jobber. **Delivery:** Jobber add-on or Plus bundle. **Prerequisite:** Marketing Suite **Limits:** US, Canada, UK; Requires verified Google Business Profile. **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S173](https://help.getjobber.com/en/articles/reviews-marketing-tools/).

**AP-023 — AI-generated review replies.** Edit suggested responses or rewrite tone. **Delivery:** Jobber add-on or Plus bundle. **Prerequisite:** Marketing Suite **Limits:** US, Canada, UK; Response limit 1,024 characters. **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S173](https://help.getjobber.com/en/articles/reviews-marketing-tools/).

**AP-024 — Competitor review benchmarking.** Compare ratings and counts for up to 10 local competitors. **Delivery:** Jobber add-on or Plus bundle. **Prerequisite:** Marketing Suite **Limits:** US, Canada, UK **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S173](https://help.getjobber.com/en/articles/reviews-marketing-tools/).

**AP-025 — AI competitor insights.** Review comparative strengths, weaknesses and suggested actions. **Delivery:** Jobber add-on or Plus bundle. **Prerequisite:** Marketing Suite **Limits:** US, Canada, UK **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S173](https://help.getjobber.com/en/articles/reviews-marketing-tools/).

**AP-026 — Rewarded referral program.** Configure a fixed or percentage discount for successful referrals. **Delivery:** Jobber add-on or Plus bundle. **Prerequisite:** Marketing Suite **Limits:** US, Canada, UK **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S165](https://help.getjobber.com/en/articles/referrals-marketing-tools/).

**AP-027 — Personalized links for rewarded referral program.** Give each existing client a trackable sharing link. **Delivery:** Jobber add-on or Plus bundle. **Prerequisite:** Marketing Suite **Limits:** US, Canada, UK Basic Client Hub referral sharing and request attribution are included on all plans; see CC-019. **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S165](https://help.getjobber.com/en/articles/referrals-marketing-tools/).

**AP-028 — Referral email campaigns.** Launch one-off or automated referral requests. **Delivery:** Jobber add-on or Plus bundle. **Prerequisite:** Marketing Suite **Limits:** US, Canada, UK **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S165](https://help.getjobber.com/en/articles/referrals-marketing-tools/).

**AP-029 — Referrer records for rewarded referral program.** Link referred clients to their referrer automatically or manually. **Delivery:** Jobber add-on or Plus bundle. **Prerequisite:** Marketing Suite **Limits:** US, Canada, UK Basic Client Hub referral sharing and request attribution are included on all plans; see CC-019. **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S165](https://help.getjobber.com/en/articles/referrals-marketing-tools/).

**AP-030 — Referral credit tracking and application.** Track earned credits and apply/remove them on invoices. **Delivery:** Jobber add-on or Plus bundle. **Prerequisite:** Marketing Suite **Limits:** US, Canada, UK; Removing a credit restores availability; pending referrals excluded from earned count. One credit per invoice; credits cannot be split. Oldest unused credit applies automatically to eligible manually generated invoices. Automatic-payment, batch, Wisetack and blank mobile invoices require manual application; mobile changes are draft-only. **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S165](https://help.getjobber.com/en/articles/referrals-marketing-tools/).

**AP-031 — Referral performance dashboard.** Track referred leads, jobs, earned credits and revenue. **Delivery:** Jobber add-on or Plus bundle. **Prerequisite:** Marketing Suite **Limits:** US, Canada, UK **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S165](https://help.getjobber.com/en/articles/referrals-marketing-tools/).

**AP-032 — Native social account connections.** Connect Facebook pages, Instagram and Google Business Profile. **Delivery:** Jobber add-on or Plus bundle. **Prerequisite:** Marketing Suite **Limits:** US, Canada, UK **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S187](https://help.getjobber.com/en/articles/social-posting-marketing-tools/).

**AP-033 — AI multichannel social drafts.** Turn one prompt into channel-specific drafts; optionally create email draft. **Delivery:** Jobber add-on or Plus bundle. **Prerequisite:** Marketing Suite **Limits:** US, Canada, UK **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S187](https://help.getjobber.com/en/articles/social-posting-marketing-tools/).

**AP-034 — Manual social post creation.** Write content from scratch and attach photos. **Delivery:** Jobber add-on or Plus bundle. **Prerequisite:** Marketing Suite **Limits:** US, Canada, UK **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S187](https://help.getjobber.com/en/articles/social-posting-marketing-tools/).

**AP-035 — Social scheduling and immediate publishing.** Schedule each channel or publish now; edit/cancel before publication. **Delivery:** Jobber add-on or Plus bundle. **Prerequisite:** Marketing Suite **Limits:** US, Canada, UK **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S187](https://help.getjobber.com/en/articles/social-posting-marketing-tools/).

**AP-036 — Social content management.** Search and filter drafts, scheduled, sent and missed posts. **Delivery:** Jobber add-on or Plus bundle. **Prerequisite:** Marketing Suite **Limits:** US, Canada, UK **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S187](https://help.getjobber.com/en/articles/social-posting-marketing-tools/).

**AP-037 — Review Showcase.** Turn five-star Google reviews into social posts. **Delivery:** Jobber add-on or Plus bundle. **Prerequisite:** Marketing Suite **Limits:** US, Canada, UK; Desktop only; long reviews shortened. **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S187](https://help.getjobber.com/en/articles/social-posting-marketing-tools/).

**AP-038 — Completed-job marketing assets.** Turn job details/photos into website, email and social content. **Delivery:** Jobber add-on or Plus bundle. **Prerequisite:** Marketing Suite **Limits:** US, Canada, UK **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S089](https://help.getjobber.com/en/articles/job-showcase-marketing-tools/).

**AP-039 — AI showcase recommendations.** Suggest jobs with suitable photos and descriptions for approval. **Delivery:** Jobber add-on or Plus bundle. **Prerequisite:** Marketing Suite **Limits:** US, Canada, UK **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S089](https://help.getjobber.com/en/articles/job-showcase-marketing-tools/).

**AP-040 — Showcase management and calendar.** Track statuses, filter by author/channel, and schedule showcases in marketing plan. **Delivery:** Jobber add-on or Plus bundle. **Prerequisite:** Marketing Suite **Limits:** US, Canada, UK **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S089](https://help.getjobber.com/en/articles/job-showcase-marketing-tools/).

**AP-041 — AI marketing calendar.** Recommend quarterly activities using services, jobs, clients, location and seasonality. **Delivery:** Jobber add-on or Plus bundle. **Prerequisite:** Marketing Suite **Limits:** US, Canada, UK **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S139](https://help.getjobber.com/en/articles/marketing-plan-marketing-tools/).

**AP-042 — Generate calendar content from prompts.** Fill calendar automatically or request content for a specific idea. **Delivery:** Jobber add-on or Plus bundle. **Prerequisite:** Marketing Suite **Limits:** US, Canada, UK **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S139](https://help.getjobber.com/en/articles/marketing-plan-marketing-tools/).

**AP-043 — Marketing approval workflow.** Review, edit, approve or decline content before publication. **Delivery:** Jobber add-on or Plus bundle. **Prerequisite:** Marketing Suite **Limits:** US, Canada, UK **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S139](https://help.getjobber.com/en/articles/marketing-plan-marketing-tools/).

**AP-044 — Marketing calendar editing.** Add, drag-reschedule or remove activities; track publication statuses. **Delivery:** Jobber add-on or Plus bundle. **Prerequisite:** Marketing Suite **Limits:** US, Canada, UK **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S139](https://help.getjobber.com/en/articles/marketing-plan-marketing-tools/).

**AP-045 — Business-line marketing priorities.** Set up to three priority services independently per line of business. **Delivery:** Jobber add-on or Plus bundle. **Prerequisite:** Marketing Suite **Limits:** US, Canada, UK **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S137](https://help.getjobber.com/en/articles/marketing-focus-marketing-tools/).

**AP-046 — Marketing frequency controls.** Choose increased, steady or reduced posting/email volume. **Delivery:** Jobber add-on or Plus bundle. **Prerequisite:** Marketing Suite **Limits:** US, Canada, UK **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S137](https://help.getjobber.com/en/articles/marketing-focus-marketing-tools/).

**AP-047 — Central brand assets.** Maintain logo, primary/accent colors across marketing, quotes and client hub. **Delivery:** Jobber add-on or Plus bundle. **Prerequisite:** Marketing Suite **Limits:** US, Canada, UK **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S025](https://help.getjobber.com/en/articles/brand-center-marketing-tools/).

**AP-048 — AI brand voice and emoji rules.** Preview three voice styles; control emojis by channel. **Delivery:** Jobber add-on or Plus bundle. **Prerequisite:** Marketing Suite **Limits:** US, Canada, UK **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S025](https://help.getjobber.com/en/articles/brand-center-marketing-tools/).

**AP-049 — Refresh drafts after brand changes.** Optionally update existing suggestions and drafts. **Delivery:** Jobber add-on or Plus bundle. **Prerequisite:** Marketing Suite **Limits:** US, Canada, UK; Already scheduled content remains unchanged. **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S025](https://help.getjobber.com/en/articles/brand-center-marketing-tools/).

**AP-050 — Google profile connection and creation.** Connect existing listing or generate a new profile from account details. **Delivery:** Native product. **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S135](https://help.getjobber.com/en/articles/manage-your-google-business-profile/).

**AP-051 — Google profile optimization.** Review and submit business details, categories, services and description. **Delivery:** Native product. **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S135](https://help.getjobber.com/en/articles/manage-your-google-business-profile/).

**AP-052 — Google booking form connection.** Attach an eligible Jobber form to the Google listing. **Delivery:** Native product. **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S135](https://help.getjobber.com/en/articles/manage-your-google-business-profile/).

**AP-053 — AI-selected Google photo publishing.** Approve recommended job photos for publication. **Delivery:** Jobber add-on or Plus bundle. **Limits:** Posting requires paid marketing entitlement. **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S135](https://help.getjobber.com/en/articles/manage-your-google-business-profile/).

**AP-054 — Marketing performance dashboard.** See marketing results supported by enabled account tools. **Delivery:** Native product. **Prerequisite:** Paid marketing reports require Marketing Suite; base tab free **Limits:** Tab available to all; paid-tool insights require those tools. **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S138](https://help.getjobber.com/en/articles/marketing-performance-marketing-tools/).

**AP-055 — Website visitor and request analytics.** Review website visits and submitted requests. **Delivery:** Native product. **Prerequisite:** Paid marketing reports require Marketing Suite; base tab free **Limits:** 90-day view. **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S138](https://help.getjobber.com/en/articles/marketing-performance-marketing-tools/).

**AP-056 — Lead-source revenue reporting.** Compare sources by leads and first-job revenue. **Delivery:** Native product. **Prerequisite:** Paid marketing reports require Marketing Suite; base tab free **Limits:** Source field required; differing 30/90-day windows. **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S138](https://help.getjobber.com/en/articles/marketing-performance-marketing-tools/).

**AP-057 — Campaign jobs and revenue attribution.** Attribute jobs booked within 30 days of campaign receipt. **Delivery:** Jobber add-on or Plus bundle. **Prerequisite:** Paid marketing reports require Marketing Suite; base tab free **Limits:** Last received campaign gets attribution; updates stop after 90 days. **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S138](https://help.getjobber.com/en/articles/marketing-performance-marketing-tools/).

**AP-058 — Recommended marketing actions dashboard.** Show next actions appropriate to enabled tools. **Delivery:** Native product. **Limits:** Without Suite, focuses on website and Google profile setup. **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S136](https://help.getjobber.com/en/articles/marketing-dashboard-marketing-tools/).

### 18. AI Receptionist

| ID | Capability | Core | Connect | Grow | Plus |
| --- | --- | --- | --- | --- | --- |
| AP-066 | AI phone answering | Add-on | Add-on | Add-on | Included |
| AP-067 | AI text answering | Add-on | Add-on | Add-on | Included |
| AP-068 | Receptionist knowledge setup | Add-on | Add-on | Add-on | Included |
| AP-069 | Personalized phone greetings and IVR | Add-on | Add-on | Add-on | Included |
| AP-070 | Voice and call behavior controls | Add-on | Add-on | Add-on | Included |
| AP-071 | Existing-number call forwarding | Add-on | Add-on | Add-on | Included |
| AP-072 | Caller identification | Add-on | Add-on | Add-on | Included |
| AP-073 | AI work request intake | Add-on | Add-on | Add-on | Included |
| AP-074 | AI appointment booking | Add-on | Add-on | Add-on | Included |
| AP-075 | AI appointment changes | Add-on | Add-on | Add-on | Included |
| AP-076 | Human escalation | Add-on | Add-on | Add-on | Included |
| AP-077 | Receptionist follow-up tasks | Add-on | Add-on | Add-on | Included |
| AP-078 | Missed-call SMS recovery | Add-on | Add-on | Add-on | Included |
| AP-079 | Receptionist activity records | Add-on | Add-on | Add-on | Included |
| AP-080 | Receptionist testing and pause controls | Add-on | Add-on | Add-on | Included |

#### Behavior, prerequisites, and limits

**AP-066 — AI phone answering.** Answer concurrent inbound calls around the clock. **Delivery:** Jobber add-on or Plus bundle. **Prerequisite:** Receptionist ($99/month standalone; included Plus) **Limits:** US, Canada, UK; paid plan, dedicated number, admin configuration **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S162](https://help.getjobber.com/en/articles/receptionistpowered-by-jobber-ai/).

**AP-067 — AI text answering.** Handle customer SMS conversations. **Delivery:** Jobber add-on or Plus bundle. **Prerequisite:** Receptionist ($99/month standalone; included Plus) **Limits:** US, Canada, UK; paid plan, dedicated number, admin configuration **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S162](https://help.getjobber.com/en/articles/receptionistpowered-by-jobber-ai/).

**AP-068 — Receptionist knowledge setup.** Use company details, business policies, services and website FAQs. **Delivery:** Jobber add-on or Plus bundle. **Prerequisite:** Receptionist ($99/month standalone; included Plus) **Limits:** US, Canada, UK; paid plan, dedicated number, admin configuration **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S162](https://help.getjobber.com/en/articles/receptionistpowered-by-jobber-ai/).

**AP-069 — Personalized phone greetings and IVR.** Set caller/time-aware greetings and keypad options. **Delivery:** Jobber add-on or Plus bundle. **Prerequisite:** Receptionist ($99/month standalone; included Plus) **Limits:** US, Canada, UK; paid plan, dedicated number, admin configuration **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S162](https://help.getjobber.com/en/articles/receptionistpowered-by-jobber-ai/).

**AP-070 — Voice and call behavior controls.** Select voice, background sound and answering delay. **Delivery:** Jobber add-on or Plus bundle. **Prerequisite:** Receptionist ($99/month standalone; included Plus) **Limits:** US, Canada, UK; paid plan, dedicated number, admin configuration **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S162](https://help.getjobber.com/en/articles/receptionistpowered-by-jobber-ai/).

**AP-071 — Existing-number call forwarding.** Route existing business/Google Voice calls to Jobber. **Delivery:** Jobber add-on or Plus bundle. **Prerequisite:** Receptionist ($99/month standalone; included Plus) **Limits:** US, Canada, UK; paid plan, dedicated number, admin configuration **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S162](https://help.getjobber.com/en/articles/receptionistpowered-by-jobber-ai/).

**AP-072 — Caller identification.** Match caller ID to existing clients. **Delivery:** Jobber add-on or Plus bundle. **Prerequisite:** Receptionist ($99/month standalone; included Plus) **Limits:** US, Canada, UK; paid plan, dedicated number, admin configuration **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S162](https://help.getjobber.com/en/articles/receptionistpowered-by-jobber-ai/).

**AP-073 — AI work request intake.** Create requests using configured intake form. **Delivery:** Jobber add-on or Plus bundle. **Prerequisite:** Receptionist ($99/month standalone; included Plus) **Limits:** US, Canada, UK; paid plan, dedicated number, admin configuration **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S162](https://help.getjobber.com/en/articles/receptionistpowered-by-jobber-ai/).

**AP-074 — AI appointment booking.** Book jobs through configured availability/services. **Delivery:** Jobber add-on or Plus bundle. **Prerequisite:** Receptionist ($99/month standalone; included Plus) **Limits:** US, Canada, UK; paid plan, dedicated number, admin configuration **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S162](https://help.getjobber.com/en/articles/receptionistpowered-by-jobber-ai/).

**AP-075 — AI appointment changes.** Cancel or reschedule eligible appointments. **Delivery:** Jobber add-on or Plus bundle. **Prerequisite:** Receptionist ($99/month standalone; included Plus) **Limits:** US, Canada, UK; paid plan, dedicated number, admin configuration; Rescheduling requires online booking. Rescheduling must be enabled. Cancellation clears scheduling details and leaves an unscheduled visit plus a cancellation note; it does not delete the visit. **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S162](https://help.getjobber.com/en/articles/receptionistpowered-by-jobber-ai/).

**AP-076 — Human escalation.** Trigger call transfer or staff SMS using keywords. **Delivery:** Jobber add-on or Plus bundle. **Prerequisite:** Receptionist ($99/month standalone; included Plus) **Limits:** US, Canada, UK; paid plan, dedicated number, admin configuration **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S162](https://help.getjobber.com/en/articles/receptionistpowered-by-jobber-ai/).

**AP-077 — Receptionist follow-up tasks.** Assign callback tasks and notify staff. **Delivery:** Jobber add-on or Plus bundle. **Prerequisite:** Receptionist ($99/month standalone; included Plus) **Limits:** US, Canada, UK; paid plan, dedicated number, admin configuration **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S162](https://help.getjobber.com/en/articles/receptionistpowered-by-jobber-ai/).

**AP-078 — Missed-call SMS recovery.** Text callers who disconnect before engagement. **Delivery:** Jobber add-on or Plus bundle. **Prerequisite:** Receptionist ($99/month standalone; included Plus) **Limits:** US, Canada, UK; paid plan, dedicated number, admin configuration; 24-hour send-back throttling and STOP suppression. **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S162](https://help.getjobber.com/en/articles/receptionistpowered-by-jobber-ai/).

**AP-079 — Receptionist activity records.** View outcomes, usage, summaries, recordings and transcripts. **Delivery:** Jobber add-on or Plus bundle. **Prerequisite:** Receptionist ($99/month standalone; included Plus) **Limits:** US, Canada, UK; paid plan, dedicated number, admin configuration Activity dashboard access is admin-only. **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S162](https://help.getjobber.com/en/articles/receptionistpowered-by-jobber-ai/).

**AP-080 — Receptionist testing and pause controls.** Test trusted numbers; disable channels/conversations; cap usage. **Delivery:** Jobber add-on or Plus bundle. **Prerequisite:** Receptionist ($99/month standalone; included Plus) **Limits:** US, Canada, UK; paid plan, dedicated number, admin configuration; 100 add-on conversations; $0.79 extra; Plus unlimited. **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S162](https://help.getjobber.com/en/articles/receptionistpowered-by-jobber-ai/).

### 19. AI tools

| ID | Capability | Core | Connect | Grow | Plus |
| --- | --- | --- | --- | --- | --- |
| AP-081 | AI business-data chat | Included | Included | Included | Included |
| AP-082 | AI business coaching and content | Included | Included | Included | Included |
| AP-083 | AI mobile voice actions | Included | Included | Included | Included |
| AP-084 | AI contextual business insights | Included | Included | Included | Included |
| AP-085 | AI product-support chat | Included | Included | Included | Included |
| AP-086 | AI support voice for field staff | Not included | Not included | Not included | Included |
| AP-087 | MCP assistant connection | Included | Included | Included | Included |
| AP-088 | MCP business record retrieval | Included | Included | Included | Included |
| AP-089 | MCP client/property/request writes | Included | Included | Included | Included |
| AP-090 | MCP quote creation | Included | Included | Included | Included |
| AP-091 | One-off AI quote drafting | Not included | Included | Included | Included |
| AP-092 | Automatic request-to-quote drafting | Not included | Included | Included | Included |
| AP-093 | High-value quote alerts | Not included | Included | Included | Included |
| AP-094 | Automatic request/quote cleanup | Not included | Included | Included | Included |

#### Behavior, prerequisites, and limits

**AP-081 — AI business-data chat.** Ask about clients, quotes, jobs, invoices and employees. **Delivery:** Native product. **Limits:** Admin only; web/mobile; beta. **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S090](https://help.getjobber.com/en/articles/jobber-ai-voice-and-chat-beta/).

**AP-082 — AI business coaching and content.** Generate advice and written marketing ideas. **Delivery:** Native product. **Limits:** Admin; written content through chat. **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S090](https://help.getjobber.com/en/articles/jobber-ai-voice-and-chat-beta/).

**AP-083 — AI mobile voice actions.** Create/edit operational records and communicate hands-free. **Delivery:** Native product. **Limits:** Admin; creation requires Voice, not typed app chat; underlying plan gates remain. **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S090](https://help.getjobber.com/en/articles/jobber-ai-voice-and-chat-beta/).

**AP-084 — AI contextual business insights.** Surface analysis and recommendations on list pages. **Delivery:** Native product. **Limits:** Admin access required for contextual business insights. **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S090](https://help.getjobber.com/en/articles/jobber-ai-voice-and-chat-beta/).

**AP-085 — AI product-support chat.** Ask product usage questions. **Delivery:** Native product. **Limits:** Non-admin access limited to product support. **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S090](https://help.getjobber.com/en/articles/jobber-ai-voice-and-chat-beta/).

**AP-086 — AI support voice for field staff.** Non-admin mobile voice access for product support. **Delivery:** Native product. **Limits:** Do not infer general record/action access for non-admins. **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S090](https://help.getjobber.com/en/articles/jobber-ai-voice-and-chat-beta/).

**AP-087 — MCP assistant connection.** Authorize Claude, ChatGPT or Grok with selected tools. **Delivery:** Native external-AI connection. **Limits:** Admin; external assistant account required. **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S043](https://help.getjobber.com/en/articles/connect-jobber-to-ai-assistants/).

**AP-088 — MCP business record retrieval.** Search clients, properties, requests, quotes, jobs and invoices. **Delivery:** Native external-AI connection. **Limits:** Only admins can authorize and use this external AI connection; the connected assistant may require its own subscription. **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S043](https://help.getjobber.com/en/articles/connect-jobber-to-ai-assistants/).

**AP-089 — MCP client/property/request writes.** Create or edit clients, properties and requests. **Delivery:** Native external-AI connection. **Limits:** Only admins can authorize and use this external AI connection; the connected assistant may require its own subscription. **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S043](https://help.getjobber.com/en/articles/connect-jobber-to-ai-assistants/).

**AP-090 — MCP quote creation.** Create quotes with total, deposit and discount. **Delivery:** Native external-AI connection. **Limits:** No later editing, unit costs or margins; no job/invoice/schedule writes; no archive/delete. Only admins can authorize and use this external AI connection; the connected assistant may require its own subscription. **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S043](https://help.getjobber.com/en/articles/connect-jobber-to-ai-assistants/).

**AP-091 — One-off AI quote drafting.** Draft quotes from request details and templates/history. **Delivery:** Native product. **Limits:** Request needs property; exact minimum tier inferred from Automations page. **Evidence basis:** Medium — Connect+ article entitlement; subfeature-specific entitlement not separately stated. **Sources:** [S019](https://help.getjobber.com/en/articles/automations/).

**AP-092 — Automatic request-to-quote drafting.** Create reviewable drafts whenever new requests arrive. **Delivery:** Native product. **Limits:** Enable automation; three sent Draft-for-me quotes precede suggestion. Automation configuration is admin-only; downstream recipients need not be admins. **Evidence basis:** Medium — Connect+ article entitlement; subfeature-specific entitlement not separately stated. **Sources:** [S019](https://help.getjobber.com/en/articles/automations/).

**AP-093 — High-value quote alerts.** Notify about auto-drafted quotes above configurable threshold. **Delivery:** Native product. **Limits:** Requires automatic drafting. Automation configuration is admin-only; downstream recipients need not be admins. **Evidence basis:** Medium — Connect+ article entitlement; subfeature-specific entitlement not separately stated. **Sources:** [S019](https://help.getjobber.com/en/articles/automations/).

**AP-094 — Automatic request/quote cleanup.** Archive stale unconverted requests and unanswered quotes. **Delivery:** Native product. **Limits:** Automation configuration is admin-only; downstream recipients need not be admins. **Evidence basis:** Medium — Connect+ article entitlement; subfeature-specific entitlement not separately stated. **Sources:** [S019](https://help.getjobber.com/en/articles/automations/).

### 20. Reporting

| ID | Capability | Core | Connect | Grow | Plus |
| --- | --- | --- | --- | --- | --- |
| OPS105 | Built-in reporting workspace | Included | Included | Included | Included |
| OPS106 | CSV/report/PDF export | Included | Included | Included | Included |
| OPS107 | One-off jobs report | Included | Included | Included | Included |
| OPS108 | Recurring jobs report | Included | Included | Included | Included |
| OPS109 | Visits report | Included | Included | Included | Included |
| OPS110 | Requests report | Included | Included | Included | Included |
| OPS111 | Clients/conversion report | Included | Included | Included | Included |
| OPS112 | Lead source report | Included | Included | Included | Included |
| OPS113 | Re-engagement report | Included | Included | Included | Included |
| OPS114 | Checklist response report | Not included | Included | Included | Included |
| OPS115 | Timesheet and GPS reporting | Not included | Included | Included | Included |
| OPS116 | Insights KPI dashboard | Included | Included | Included | Included |
| OPS117 | Geographic revenue heatmap | Included | Included | Included | Included |
| OPS118 | Annual revenue goals | Not included | Not included | Not included | Included |
| OPS119 | AI custom report generation | Not included | Not included | Not included | Included |
| OPS120 | Custom-report publishing and access | Not included | Not included | Not included | Included |
| OPS121 | Custom-report refresh | Not included | Not included | Not included | Included |
| OPS-SUP01 | Quote conversion and status report | Included | Included | Included | Included |
| OPS-SUP02 | Products and services utilization report | Included | Included | Included | Included |
| OPS-SUP03 | Invoices financial report | Included | Included | Included | Included |
| OPS-SUP04 | Cash and accrual taxation reports | Included | Included | Included | Included |
| OPS-SUP05 | Projected income and aged receivables reports | Included | Included | Included | Included |
| OPS-SUP06 | Client balance summary report | Included | Included | Included | Included |
| OPS-SUP07 | Client communications delivery report | Included | Included | Included | Included |
| OPS-SUP09 | Team productivity report | Unconfirmed | Conditional | Conditional | Included |

#### Behavior, prerequisites, and limits

**OPS105 — Built-in reporting workspace.** Access financial, work and client report families with filters/date ranges/column selection. **Delivery:** Native product. **Limits:** Web; role-scoped; higher-tier data/columns require corresponding feature. **Evidence basis:** High. **Sources:** [S168](https://help.getjobber.com/en/articles/reports-basics/).

**OPS106 — CSV/report/PDF export.** Export report data or individual quote/job/invoice PDFs. **Delivery:** Native product. **Limits:** CSV emailed; sorting not preserved. Taxation, Waypoints and Job Follow-ups reports cannot export. Team productivity also has no CSV export. **Evidence basis:** High. **Sources:** [S060](https://help.getjobber.com/en/articles/export-your-data-from-jobber/).

**OPS107 — One-off jobs report.** Filter by date/status/client and review job-level operational data. **Delivery:** Native product. **Limits:** Job-costing columns require Grow+. Summary charts may not follow all detail filters. **Evidence basis:** High. **Sources:** [S146](https://help.getjobber.com/en/articles/one-off-jobs-report/).

**OPS108 — Recurring jobs report.** Review contract schedules, billing and recurring-work details. **Delivery:** Native product. **Limits:** Does not supply recurring job-cost reporting. **Evidence basis:** High. **Sources:** [S163](https://help.getjobber.com/en/articles/recurring-jobs-report/).

**OPS109 — Visits report.** Review completion, assignees, duration, time and visit/job values. **Delivery:** Native product. **Limits:** Recurring fixed-price jobs excluded from totals; client filter does not affect aggregate totals. **Evidence basis:** Inferred/conditional: base-workflow inference; no separate tier box. **Sources:** [S209](https://help.getjobber.com/en/articles/visits-report/), [S168](https://help.getjobber.com/en/articles/reports-basics/).

**OPS110 — Requests report.** Track inquiry status, date, client and conversion into quote/job. **Delivery:** Native product. **Evidence basis:** High. **Sources:** [S169](https://help.getjobber.com/en/articles/request-basics/).

**OPS111 — Clients/conversion report.** Inspect acquisition details, UTM data, quotes, bookings, invoice values and conversion. **Delivery:** Native product. **Limits:** Underlying fields follow feature entitlement. **Evidence basis:** Inferred/conditional: base-workflow inference; no separate tier box. **Sources:** [S040](https://help.getjobber.com/en/articles/clients-report/), [S168](https://help.getjobber.com/en/articles/reports-basics/).

**OPS112 — Lead source report.** Compare sources by lead count and first-invoice value. **Delivery:** Native product. **Limits:** First invoice only, not lifetime customer revenue. **Evidence basis:** Inferred/conditional: base-workflow inference; no separate tier box. **Sources:** [S129](https://help.getjobber.com/en/articles/lead-source-report/), [S128](https://help.getjobber.com/en/articles/lead-management/).

**OPS113 — Re-engagement report.** Find clients without a closed job in the previous 12 months. **Delivery:** Native product. **Limits:** Open recurring contracts can make still-active clients appear dormant. **Evidence basis:** Inferred/conditional: base-workflow inference; no separate tier box. **Sources:** [S039](https://help.getjobber.com/en/articles/client-re-engagement-report/), [S168](https://help.getjobber.com/en/articles/reports-basics/).

**OPS114 — Checklist response report.** Review submitted form answers per visit and export selected fields. **Delivery:** Native product. **Limits:** One checklist per report; renamed fields can hide historical responses; duplicate field names cause export errors. **Evidence basis:** High. **Sources:** [S030](https://help.getjobber.com/en/articles/checklists-report/).

**OPS115 — Timesheet and GPS reporting.** Review worker/job time and location event history. **Delivery:** Native product. **Evidence basis:** High. **Sources:** [S199](https://help.getjobber.com/en/articles/timesheets/), [S064](https://help.getjobber.com/en/articles/gps-waypoint-tracking/).

**OPS116 — Insights KPI dashboard.** Review leads, requests, conversion, jobs, revenue and cashflow trends. **Delivery:** Native product. **Limits:** Revenue generally uses sent invoices net of discounts, before tax; job profit widgets require job costing. **Evidence basis:** High. **Sources:** [S079](https://help.getjobber.com/en/articles/insights-dashboard/).

**OPS117 — Geographic revenue heatmap.** Visualize invoiced revenue by service location. **Delivery:** Native product. **Limits:** US ZIP boundaries; Canada/UK grouped by first three postal characters. **Evidence basis:** High. **Sources:** [S079](https://help.getjobber.com/en/articles/insights-dashboard/).

**OPS118 — Annual revenue goals.** Set annual target and show progress/reference pacing in Insights. **Delivery:** Native product. **Limits:** One goal/year, current or next year; web admin editing; no on/off-track indicator. **Evidence basis:** High. **Sources:** [S171](https://help.getjobber.com/en/articles/revenue-goals/).

**OPS119 — AI custom report generation.** Describe a cross-entity report with filters, grouping, tables and charts. **Delivery:** Native product. **Limits:** Admin-only; unlimited reports; 5-minute build timeout. **Evidence basis:** High. **Sources:** [S045](https://help.getjobber.com/en/articles/create-a-custom-report-with-jobber-ai/).

**OPS120 — Custom-report publishing and access.** Iterate by prompt, preview and publish revisions; choose private or all-admin visibility. **Delivery:** Native product. **Limits:** Removing creator can orphan private reports; no automatic reassignment. **Evidence basis:** High. **Sources:** [S045](https://help.getjobber.com/en/articles/create-a-custom-report-with-jobber-ai/).

**OPS121 — Custom-report refresh.** Re-run saved reports against current Jobber records. **Delivery:** Native product. **Limits:** Snapshot persists until refresh; tables may paginate to 100 pages. **Evidence basis:** High. **Sources:** [S045](https://help.getjobber.com/en/articles/create-a-custom-report-with-jobber-ai/).

**OPS-SUP01 — Quote conversion and status report.** Itemized quotes with contacts, line items, status, sender and deposits; charts show sent/converted values and conversion rate; date/status filters and CSV export. **Delivery:** Native product. **Prerequisite:** Reports, view all quotes and show-pricing permissions. **Limits:** Web. Conversion may exceed 100% because sent and converted cohorts differ and unsent quotes may convert. Charts do not respond to every underlying date-type filter. **Evidence basis:** Inferred/conditional: base report entitlement inferred from all-plan reporting workspace; article has no separate plan box. **Sources:** [S160](https://help.getjobber.com/en/articles/quotes-report/), [S168](https://help.getjobber.com/en/articles/reports-basics/).

**OPS-SUP02 — Products and services utilization report.** Counts and dollar values of each product/service appearing on sent quotes, scheduled jobs and sent invoices; dates, selected columns and emailed spreadsheet export. **Delivery:** Native product. **Limits:** Web; quoted/scheduled/invoiced are different workflow populations. **Evidence basis:** Inferred/conditional: base report entitlement inferred from all-plan reporting workspace; article has no separate plan box. **Sources:** [S151](https://help.getjobber.com/en/articles/products-and-services-report/), [S168](https://help.getjobber.com/en/articles/reports-basics/).

**OPS-SUP03 — Invoices financial report.** Invoice-level balances, totals, contacts, visit assignees, days to paid, deposits, discounts, tax, tips and client-hub viewed flag; filters, financial charts and selected/all-column CSV export. **Delivery:** Native product. **Prerequisite:** Invoice, reports, client/property details and show-pricing permissions. **Limits:** Web. Help says overview totals respond to created-date range but not client/different date-type filters; interpret summary separately from filtered rows. **Evidence basis:** Inferred/conditional: base report entitlement inferred from all-plan reporting workspace; article has no separate plan box. **Sources:** [S085](https://help.getjobber.com/en/articles/invoices-report/), [S168](https://help.getjobber.com/en/articles/reports-basics/).

**OPS-SUP04 — Cash and accrual taxation reports.** Summarize taxable amounts and tax by tax rate; accrual includes sent invoices and separately bad debt; cash includes payments received during the period. **Delivery:** Native product. **Limits:** Unapplied payments and overpayments can appear as unallocated revenue because tax cannot be allocated without matching invoice amounts. **Evidence basis:** Inferred/conditional: base report entitlement inferred from all-plan reporting workspace; article has no separate plan box. **Sources:** [S193](https://help.getjobber.com/en/articles/taxation-report/), [S168](https://help.getjobber.com/en/articles/reports-basics/).

**OPS-SUP05 — Projected income and aged receivables reports.** Group awaiting-payment invoices by due-date horizon, including late invoices; jump to aged receivables; filter, sort, select columns and email spreadsheet copy. **Delivery:** Native product. **Limits:** Web. Projection is based on invoice due dates, not an independent predictive cash-flow model. **Evidence basis:** Inferred/conditional: base report entitlement inferred from all-plan reporting workspace; article has no separate plan box. **Sources:** [S153](https://help.getjobber.com/en/articles/projected-income-report/), [S168](https://help.getjobber.com/en/articles/reports-basics/).

**OPS-SUP06 — Client balance summary report.** Account-level owing balances and credits, paid-to-date and total invoiced values; date filters, selectable columns and emailed export. **Delivery:** Native product. **Limits:** All-time starts at account creation; use custom ranges for earlier invoices/deposits. Closing an invoice without payment can leave its client balance owing. **Evidence basis:** Inferred/conditional: base report entitlement inferred from all-plan reporting workspace; article has no separate plan box. **Sources:** [S033](https://help.getjobber.com/en/articles/client-balance-summary-report/), [S168](https://help.getjobber.com/en/articles/reports-basics/).

**OPS-SUP07 — Client communications delivery report.** Audit outgoing email/text, delivery failures, message previews, sent attachments, email opens and last-opened time; filter, select columns and export. **Delivery:** Native product. **Limits:** Text-message open/read status is not available. Distinct from two-way Message Center entitlement. **Evidence basis:** Inferred/conditional: base report entitlement inferred from all-plan reporting workspace; article has no separate plan box. **Sources:** [S036](https://help.getjobber.com/en/articles/client-communications-report/), [S168](https://help.getjobber.com/en/articles/reports-basics/).

**OPS-SUP09 — Team productivity report.** Per-person visits, attributed job revenue, job/general/total time, revenue per job-hour and revenue per total-hour. Revenue shares follow visit time proportions, or split equally when no time is recorded. **Delivery:** Native product. **Prerequisite:** Reports, show pricing, job access and view/record/edit everyone’s timesheets permissions. **Limits:** No CSV export. Manual job-level time earns no visit revenue share. Date basis differs for visit time versus general time. Core access and precise minimum plan are not explicitly stated in article; Connect/Grow mapping inferred from timesheet permissions. **Evidence basis:** Inferred/conditional: behavior verified; minimum plan not explicitly confirmed. **Sources:** [S194](https://help.getjobber.com/en/articles/team-productivity-report/).

### 21. Team administration

| ID | Capability | Core | Connect | Grow | Plus |
| --- | --- | --- | --- | --- | --- |
| OPS122 | Preset permission roles | Included | Included | Included | Included |
| OPS123 | Granular data/action permissions | Included | Included | Included | Included |
| OPS124 | Administrative configuration separation | Included | Included | Included | Included |
| OPS125 | Activity feed | Not included | Included | Included | Included |
| OPS126 | Per-record history | Included | Included | Included | Included |
| OPS127 | Deletion audit log | Included | Included | Included | Included |
| GAP-005 | Country-based document currency and regional settings | Included | Included | Included | Included |

#### Behavior, prerequisites, and limits

**OPS122 — Preset permission roles.** Field crew, senior field crew, crew lead and manager presets plus administrators. **Delivery:** Native product. **Limits:** Feature access also requires plan entitlement; named crew-lead role is distinct from crew scheduling. **Evidence basis:** High. **Sources:** [S206](https://help.getjobber.com/en/articles/user-permissions/).

**OPS123 — Granular data/action permissions.** Control own/all schedules, record create/edit/delete, pricing visibility, expenses, time and reports. **Delivery:** Native product. **Limits:** Only admins change access settings. **Evidence basis:** High. **Sources:** [S206](https://help.getjobber.com/en/articles/user-permissions/).

**OPS124 — Administrative configuration separation.** Reserve billing, user management and feature configuration for admins. **Delivery:** Native product. **Limits:** Non-admins may use configured features without settings access. **Evidence basis:** High. **Sources:** [S206](https://help.getjobber.com/en/articles/user-permissions/).

**OPS125 — Activity feed.** Show account events, actor and object; customize notification types. **Delivery:** Native product. **Limits:** Most recent 100 notifications shown; permissions filter visibility; active account retention differs from deletion log. **Evidence basis:** High. **Sources:** [S009](https://help.getjobber.com/en/articles/activity-feed/).

**OPS126 — Per-record history.** Track changes on requests, timesheets, quotes and invoices. **Delivery:** Native product. **Limits:** Timesheet history requires time-tracking plan. Exact history entitlement inferred from underlying records. **Evidence basis:** Inferred/conditional: base-workflow inference; no separate tier box. **Sources:** [S009](https://help.getjobber.com/en/articles/activity-feed/).

**OPS127 — Deletion audit log.** Record who deleted clients/properties/work/notes and when. **Delivery:** Native product. **Limits:** No retention limit stated; excludes tasks, events and payments. **Evidence basis:** Inferred/conditional: base-workflow inference; no separate tier box. **Sources:** [S052](https://help.getjobber.com/en/articles/delete-log-report/), [S168](https://help.getjobber.com/en/articles/reports-basics/).

**GAP-005 — Country-based document currency and regional settings.** Set country, account timezone, date/time formats and week start; country determines document currency. **Delivery:** Native product. **Limits:** Country-level setting does not establish simultaneous per-client/per-invoice multicurrency or exchange-rate conversion. **Evidence basis:** Documented account setting; all-plan base-setting inheritance. **Sources:** [S041](https://help.getjobber.com/en/articles/company-settings/).

### 22. Accounting integrations

| ID | Capability | Core | Connect | Grow | Plus |
| --- | --- | --- | --- | --- | --- |
| FIN-081 | QuickBooks Online integration | Not included | Conditional | Conditional | Conditional |
| FIN-082 | One-time QuickBooks import and duplicate mapping | Not included | Conditional | Conditional | Conditional |
| FIN-083 | Automatic one-way QuickBooks synchronization | Not included | Conditional | Conditional | Conditional |
| FIN-084 | Configurable sync timing and historical backfill | Not included | Conditional | Conditional | Conditional |
| FIN-085 | Payments, fees, payouts, refunds and tips sync | Not included | Conditional | Conditional | Conditional |
| FIN-086 | Approved timesheet export to QuickBooks Payroll | Not included | Conditional | Conditional | Conditional |
| FIN-087 | Legacy QuickBooks sync behavior | Not included | Conditional | Conditional | Conditional |
| FIN-088 | Xero accounting integration | Not included | Conditional | Conditional | Conditional |
| FIN-089 | Xero refund and sync status handling | Not included | Conditional | Conditional | Conditional |

#### Behavior, prerequisites, and limits

**FIN-081 — QuickBooks Online integration.** Connect eligible accounts to QuickBooks Online for operational-to-accounting data transfer. **Delivery:** Partner integration. **Prerequisite:** Separate QuickBooks subscription. **Limits:** New integration: US/Canada; rollout and legacy accounts coexist. **Evidence basis:** Explicit Connect/Grow/Plus entitlement. **Sources:** [S070](https://help.getjobber.com/en/articles/how-to-connect-jobber-and-quickbooks-online-new-quickbooks-integration/).

**FIN-082 — One-time QuickBooks import and duplicate mapping.** Optionally import clients and products/services from QuickBooks during initial setup. **Delivery:** Partner integration. **Prerequisite:** QuickBooks Online integration. **Limits:** Initial import is separate from ongoing sync; duplicate clients can be mapped. **Evidence basis:** Explicit integration capability. **Sources:** [S070](https://help.getjobber.com/en/articles/how-to-connect-jobber-and-quickbooks-online-new-quickbooks-integration/), [S066](https://help.getjobber.com/en/articles/how-items-sync-between-jobber-and-quickbooks-online-new-quickbooks-integration/).

**FIN-083 — Automatic one-way QuickBooks synchronization.** Send clients, catalog items, invoices and payments from Jobber to QuickBooks. **Delivery:** Partner integration. **Prerequisite:** QuickBooks Online integration. **Limits:** New integration is one-way; invoice paid status no longer returns from QuickBooks. **Evidence basis:** Explicit integration capability. **Sources:** [S066](https://help.getjobber.com/en/articles/how-items-sync-between-jobber-and-quickbooks-online-new-quickbooks-integration/).

**FIN-084 — Configurable sync timing and historical backfill.** Choose creation/sent triggers and backdate eligible invoices, payments, payouts and timesheets. **Delivery:** Partner integration. **Prerequisite:** New QuickBooks Online integration. **Limits:** Sync dashboard identifies errors/warnings. **Evidence basis:** Explicit integration capability. **Sources:** [S066](https://help.getjobber.com/en/articles/how-items-sync-between-jobber-and-quickbooks-online-new-quickbooks-integration/).

**FIN-085 — Payments, fees, payouts, refunds and tips sync.** Map Jobber Payments accounting activity into QuickBooks reconciliation accounts. **Delivery:** Partner integration. **Prerequisite:** QuickBooks Online plus Jobber Payments for processor data. **Limits:** Includes distinct tip, fee and loan-related account treatment. **Evidence basis:** Explicit integration capability. **Sources:** [S068](https://help.getjobber.com/en/articles/how-jobber-payments-fees-and-payouts-sync-to-quickbooks-online/).

**FIN-086 — Approved timesheet export to QuickBooks Payroll.** Approved Jobber hours sync for payroll; timesheet notes accompany entries. **Delivery:** Partner integration. **Prerequisite:** Separate QuickBooks Payroll feature/subscription. **Limits:** QuickBooks Payroll required; employee names must match; overnight entries must be split. **Evidence basis:** Explicit integration capability. **Sources:** [S066](https://help.getjobber.com/en/articles/how-items-sync-between-jobber-and-quickbooks-online-new-quickbooks-integration/).

**FIN-087 — Legacy QuickBooks sync behavior.** Existing legacy accounts retain older mapping/sync workflows until migration. **Delivery:** Partner integration. **Prerequisite:** Existing legacy connection only. **Limits:** Legacy documentation covers US/global including UK; new setup follows new integration. **Evidence basis:** Verified legacy behavior; do not sell as new-account feature. **Sources:** [S067](https://help.getjobber.com/en/articles/how-items-sync-between-jobber-and-quickbooks-online/).

**FIN-088 — Xero accounting integration.** Automatically send clients, catalog items, invoices and payments to Xero. **Delivery:** Partner integration. **Prerequisite:** Separate Xero subscription. **Limits:** US/Canada/UK/Australia/New Zealand; one-way; no initial sync or historical backdating. **Evidence basis:** Explicit Connect/Grow/Plus entitlement. **Sources:** [S114](https://help.getjobber.com/en/articles/jobber-and-xero-integration/).

**FIN-089 — Xero refund and sync status handling.** Sync full/partial refunds and show linked records, sync status, warnings and last-update details. **Delivery:** Partner integration. **Prerequisite:** Xero integration. **Limits:** Tips and excess overpayments need manual reconciliation; negative lines/invoices do not sync. **Evidence basis:** Explicit integration capability. **Sources:** [S114](https://help.getjobber.com/en/articles/jobber-and-xero-integration/).

### 23. Managed bookkeeping

| ID | Capability | Core | Connect | Grow | Plus |
| --- | --- | --- | --- | --- | --- |
| BK-01 | Dedicated bookkeeper and setup | Add-on | Add-on | Add-on | Add-on |
| BK-02 | Bank and credit-card connections | Add-on | Add-on | Add-on | Add-on |
| BK-03 | Transaction categorization and escalation | Add-on | Add-on | Add-on | Add-on |
| BK-04 | Monthly reconciliation and close | Add-on | Add-on | Add-on | Add-on |
| BK-05 | Books status and open tasks | Add-on | Add-on | Add-on | Add-on |
| BK-06 | Financial overview | Add-on | Add-on | Add-on | Add-on |
| BK-07 | Financial statements | Add-on | Add-on | Add-on | Add-on |
| BK-08 | Financial statement controls and download | Add-on | Add-on | Add-on | Add-on |
| BK-09 | Direct bookkeeper communication | Add-on | Add-on | Add-on | Add-on |
| BK-10 | Annual tax packet | Add-on | Add-on | Add-on | Add-on |
| BK-11 | Catch-up bookkeeping | Add-on | Add-on | Add-on | Add-on |
| BK-12 | Keep existing QuickBooks connection | Not included | Add-on | Add-on | Add-on |

#### Behavior, prerequisites, and limits

**BK-01 — Dedicated bookkeeper and setup.** Assigned human bookkeeper establishes the books and chart of accounts. **Delivery:** Separate managed service. **Prerequisite:** Jobber Bookkeeping subscription; separately charged even on Plus. **Limits:** United States paid accounts; excludes trials, franchise and distribution-channel accounts. **Evidence basis:** Explicit feature; conditional commercial eligibility. **Sources:** [S216](https://www.getjobber.com/features/bookkeeping/), [S117](https://help.getjobber.com/en/articles/jobber-bookkeeping/).

**BK-02 — Bank and credit-card connections.** Connect multiple supported financial accounts through read-only feeds; balances and transactions appear in Jobber. **Delivery:** Separate managed service. **Prerequisite:** Jobber Bookkeeping subscription; separately charged even on Plus. **Limits:** Supported institutions only; connection cannot move money. **Evidence basis:** Explicit feature; conditional commercial eligibility. **Sources:** [S117](https://help.getjobber.com/en/articles/jobber-bookkeeping/), [S214](https://www.getjobber.com/comparison/jobber-vs-quickbooks/).

**BK-03 — Transaction categorization and escalation.** Transactions are categorized automatically; uncertain items go to the bookkeeper and then to customer tasks if unresolved. **Delivery:** Separate managed service. **Prerequisite:** Jobber Bookkeeping subscription; separately charged even on Plus. **Limits:** United States paid accounts; excludes trials, franchise and distribution-channel accounts. **Evidence basis:** Explicit feature; conditional commercial eligibility. **Sources:** [S117](https://help.getjobber.com/en/articles/jobber-bookkeeping/).

**BK-04 — Monthly reconciliation and close.** Bookkeeper reconciles accounts and closes books; product page promises completion within five days of month-end. **Delivery:** Separate managed service. **Prerequisite:** Jobber Bookkeeping subscription; separately charged even on Plus. **Limits:** Managed service commitment; onboarding and completeness of records matter. **Evidence basis:** Explicit feature; conditional commercial eligibility. **Sources:** [S216](https://www.getjobber.com/features/bookkeeping/).

**BK-05 — Books status and open tasks.** Monthly status and unresolved bookkeeper tasks remain visible in the bookkeeping workspace. **Delivery:** Separate managed service. **Prerequisite:** Jobber Bookkeeping subscription; separately charged even on Plus. **Limits:** United States paid accounts; excludes trials, franchise and distribution-channel accounts. **Evidence basis:** Explicit feature; conditional commercial eligibility. **Sources:** [S117](https://help.getjobber.com/en/articles/jobber-bookkeeping/).

**BK-06 — Financial overview.** Profit-and-loss summary, monthly revenue/expense/profit trends and category breakdowns. **Delivery:** Separate managed service. **Prerequisite:** Jobber Bookkeeping subscription; separately charged even on Plus. **Limits:** Initial values can be incomplete until onboarding review. **Evidence basis:** Explicit feature; conditional commercial eligibility. **Sources:** [S117](https://help.getjobber.com/en/articles/jobber-bookkeeping/).

**BK-07 — Financial statements.** Profit and loss, balance sheet, cash flow and trial balance, plus income and expense reports. **Delivery:** Separate managed service. **Prerequisite:** Jobber Bookkeeping subscription; separately charged even on Plus. **Limits:** United States paid accounts; excludes trials, franchise and distribution-channel accounts. **Evidence basis:** Explicit feature; conditional commercial eligibility. **Sources:** [S117](https://help.getjobber.com/en/articles/jobber-bookkeeping/).

**BK-08 — Financial statement controls and download.** Annual, quarterly, monthly or custom periods, grouping, collapsed views and statement downloads. **Delivery:** Separate managed service. **Prerequisite:** Jobber Bookkeeping subscription; separately charged even on Plus. **Limits:** United States paid accounts; excludes trials, franchise and distribution-channel accounts. **Evidence basis:** Explicit feature; conditional commercial eligibility. **Sources:** [S117](https://help.getjobber.com/en/articles/jobber-bookkeeping/).

**BK-09 — Direct bookkeeper communication.** Contact assigned bookkeeper by email/text and discuss business results in a review. **Delivery:** Separate managed service. **Prerequisite:** Jobber Bookkeeping subscription; separately charged even on Plus. **Limits:** Kickoff call establishes the relationship. **Evidence basis:** Explicit feature; conditional commercial eligibility. **Sources:** [S216](https://www.getjobber.com/features/bookkeeping/), [S117](https://help.getjobber.com/en/articles/jobber-bookkeeping/).

**BK-10 — Annual tax packet.** Provides financial materials for the customer's accountant. **Delivery:** Separate managed service. **Prerequisite:** Jobber Bookkeeping subscription; separately charged even on Plus. **Limits:** Tax preparation and tax filing are not included. **Evidence basis:** Explicit feature; conditional commercial eligibility. **Sources:** [S216](https://www.getjobber.com/features/bookkeeping/).

**BK-11 — Catch-up bookkeeping.** Reconstruct and categorize up to 24 months of historical books. **Delivery:** Separate managed service. **Prerequisite:** Separately scoped catch-up service in addition to recurring Bookkeeping. **Limits:** Price requires quote; short-term promotions may apply. **Evidence basis:** Explicit feature; conditional commercial eligibility. **Sources:** [S216](https://www.getjobber.com/features/bookkeeping/).

**BK-12 — Keep existing QuickBooks connection.** Bookkeeping can coexist with an existing QuickBooks Online sync; disconnecting it is a separate decision. **Delivery:** Separate managed service. **Prerequisite:** Jobber Bookkeeping subscription; separately charged even on Plus. **Limits:** Does not automatically deactivate an accounting integration. Native QuickBooks sync requires Connect or higher; Bookkeeping alone does not unlock it on Core. **Evidence basis:** Explicit feature; conditional commercial eligibility. **Sources:** [S117](https://help.getjobber.com/en/articles/jobber-bookkeeping/), [S070](https://help.getjobber.com/en/articles/how-to-connect-jobber-and-quickbooks-online-new-quickbooks-integration/).

### 24. Financial services

| ID | Capability | Core | Connect | Grow | Plus |
| --- | --- | --- | --- | --- | --- |
| FIN-075 | Wisetack consumer financing | Conditional | Conditional | Conditional | Conditional |
| FIN-076 | Financing payout and reporting | Conditional | Conditional | Conditional | Conditional |
| FIN-077 | Jobber Capital offers and repayment dashboard | Conditional | Conditional | Conditional | Conditional |
| FIN-078 | Jobber Capital automated repayment | Conditional | Conditional | Conditional | Conditional |
| FIN-079 | Jobber Money business account (closed beta) | Unconfirmed | Unconfirmed | Unconfirmed | Unconfirmed |
| FIN-080 | Jobber Money team spend cards (closed beta) | Unconfirmed | Unconfirmed | Unconfirmed | Unconfirmed |
| FIN-090 | Fundbox business financing integration | Unconfirmed | Unconfirmed | Unconfirmed | Unconfirmed |

#### Behavior, prerequisites, and limits

**FIN-075 — Wisetack consumer financing.** Show eligible customers installment-financing options and track their financing status. **Delivery:** Eligibility-based financial service. **Prerequisite:** Wisetack approval; merchant fee 3.9%; customer credit approval. **Limits:** US approved businesses; residential one-off work $500–$65,000, completed within 90 days. **Evidence basis:** Explicit all-plan entitlement. **Sources:** [S113](https://help.getjobber.com/en/articles/jobber-and-wisetack-consumer-financing-integration/).

**FIN-076 — Financing payout and reporting.** Track loan-offer status and mark the automatically created invoice paid after customer completion confirmation. **Delivery:** Eligibility-based financial service. **Prerequisite:** Wisetack; customer terms vary. **Limits:** Funding generally 1–3 business days after completed work; some industries excluded. **Evidence basis:** Explicit financing integration capability. **Sources:** [S113](https://help.getjobber.com/en/articles/jobber-and-wisetack-consumer-financing-integration/).

**FIN-077 — Jobber Capital offers and repayment dashboard.** Receive eligibility-based business funding offers; inspect balance and payment history within Jobber. **Delivery:** Eligibility-based financial service. **Prerequisite:** Separate loan/advance from Stripe/Parafin partners, not included borrowing. **Limits:** At least 3 months using Jobber plus Jobber Payments; financing approval and individual terms apply. **Evidence basis:** Capability verified; no subscription-tier gate stated. **Sources:** [S118](https://help.getjobber.com/en/articles/jobber-capital/).

**FIN-078 — Jobber Capital automated repayment.** Support offer-dependent fixed biweekly or sales-linked repayments and voluntary early payments. **Delivery:** Eligibility-based financial service. **Prerequisite:** Approved Jobber Capital financing; repayment/fees per offer. **Limits:** Payment structure and minimums vary by lender/offer. **Evidence basis:** Capability verified; no subscription-tier gate stated. **Sources:** [S118](https://help.getjobber.com/en/articles/jobber-capital/).

**FIN-079 — Jobber Money business account (closed beta).** Existing participants receive accelerated payouts and manage business balance and bank transfers in mobile. **Delivery:** Restricted beta or Lab. **Prerequisite:** Existing beta enrollment only; transaction-specific fees apply. **Limits:** US Jobber Payments closed beta; not accepting new participants; no monthly fee/minimum in preview. **Evidence basis:** Closed-beta existence verified; not a purchasable plan entitlement. **Sources:** [S122](https://help.getjobber.com/en/articles/jobber-money/).

**FIN-080 — Jobber Money team spend cards (closed beta).** Issue physical cards and manage amount/category limits, freezing and ATM permissions. **Delivery:** Restricted beta or Lab. **Prerequisite:** Jobber Money closed-beta account. **Limits:** Existing beta only; maximums include $10k/day and $50k/month/card; ATM up to $300/day. **Evidence basis:** Closed-beta existence verified; not a purchasable plan entitlement. **Sources:** [S122](https://help.getjobber.com/en/articles/jobber-money/).

**FIN-090 — Fundbox business financing integration.** Connect Jobber invoices to Fundbox for separately underwritten short-term business funding. **Delivery:** Eligibility-based financial service. **Prerequisite:** Separate Fundbox account, approval and financing charges. **Limits:** Official setup article remains published but was last updated June 2025; current plan/regional eligibility not specified. **Evidence basis:** Integration documented; current commercial entitlement unconfirmed. **Sources:** [S100](https://help.getjobber.com/en/articles/jobber-and-fundbox-integration/).

### 25. Integrations

| ID | Capability | Core | Connect | Grow | Plus |
| --- | --- | --- | --- | --- | --- |
| AP-110 | App Marketplace management | Included | Included | Included | Included |
| AP-111 | Scoped partner authorization | Included | Included | Included | Included |
| AP-112 | Zapier integration | Not included | Conditional | Conditional | Conditional |
| AP-113 | DocuSign integration | Not included | Conditional | Conditional | Conditional |
| AP-114 | Gusto payroll integration | Not included | Conditional | Conditional | Conditional |
| AP-115 | CallRail integration | Not included | Conditional | Conditional | Conditional |
| AP-116 | Quo call sync | Conditional | Conditional | Conditional | Conditional |
| AP-117 | Quo click-to-call | Not included | Conditional | Conditional | Conditional |
| AP-118 | CompanyCam integration | Conditional | Conditional | Conditional | Conditional |
| AP-119 | Eagleview measurement integration | Not included | Conditional | Conditional | Conditional |
| AP-120 | FleetSharp live tracking | Not included | Conditional | Conditional | Conditional |
| AP-121 | Azuga fleet integration | Not included | Conditional | Conditional | Conditional |
| AP-122 | Force fleet integration | Not included | Conditional | Conditional | Conditional |
| AP-123 | Mailchimp audience sync | Not included | Not included | Conditional | Conditional |
| AP-124 | ResponsiBid quoting and CrewCal | Not included | Conditional | Conditional | Conditional |
| AP-125 | Thumbtack lead intake | Conditional | Conditional | Conditional | Conditional |
| AP-126 | Angi lead intake | Conditional | Conditional | Conditional | Conditional |
| AP-127 | Yelp lead intake | Conditional | Conditional | Conditional | Conditional |
| AP-128 | Hatch communication integration | Conditional | Conditional | Conditional | Conditional |
| AP-129 | LoyalAs referral integration | Conditional | Conditional | Conditional | Conditional |
| AP-130 | Broadly review integration | Unconfirmed | Unconfirmed | Unconfirmed | Unconfirmed |
| AP-131 | SendJim direct-mail integration | Unconfirmed | Unconfirmed | Unconfirmed | Unconfirmed |
| AP-132 | NiceJob Reviews and Referrals | Unconfirmed | Unconfirmed | Unconfirmed | Unconfirmed |
| AP-133 | NiceJob Sites/Convert integration | Unconfirmed | Unconfirmed | Unconfirmed | Unconfirmed |
| AP-134 | Home Depot material lookup | Conditional | Conditional | Conditional | Conditional |
| AP-135 | Home Depot availability and quote materials | Conditional | Conditional | Conditional | Conditional |
| AP-136 | Scheduled report email delivery | Unconfirmed | Unconfirmed | Unconfirmed | Unconfirmed |
| AP-149 | Deep Lawn property measurement | Conditional | Conditional | Conditional | Conditional |
| AP-150 | Google Local Services Ads bookings | Unconfirmed | Unconfirmed | Unconfirmed | Unconfirmed |
| GAP-002 | Ply inventory and material reservation integration | Add-on | Add-on | Add-on | Unconfirmed |
| GAP-003 | Recurring service agreements through DocuSign | Not included | Add-on | Add-on | Add-on |
| GAP-004 | Change-order signatures through DocuSign | Not included | Add-on | Add-on | Add-on |

#### Behavior, prerequisites, and limits

**AP-110 — App Marketplace management.** Discover, authorize, manage and disconnect integrations. **Delivery:** Native product. **Limits:** Individual apps have distinct Jobber tiers, regions and partner charges. Marketplace access and authorization require admin permissions. **Evidence basis:** High — pricing states Core marketplace; help documents operational behavior. **Sources:** [S014](https://help.getjobber.com/en/articles/app-marketplace/).

**AP-111 — Scoped partner authorization.** Review requested data access before connecting. **Delivery:** Native product. **Limits:** Deactivating authorizing user disconnects their apps. Marketplace access and authorization require admin permissions. **Evidence basis:** High — pricing states Core marketplace; help documents operational behavior. **Sources:** [S014](https://help.getjobber.com/en/articles/app-marketplace/).

**AP-112 — Zapier integration.** Use supported triggers, searches and actions to automate external apps. **Delivery:** Partner integration. **Prerequisite:** Separate partner account/subscription **Limits:** Create Request/Quote/Job uses client first property; Zapier usage limits separate. **Evidence basis:** High — explicit official entitlement. **Sources:** [S115](https://help.getjobber.com/en/articles/jobber-and-zapier-integration/).

**AP-113 — DocuSign integration.** Draft agreements at quote/job milestones and track signature status. **Delivery:** Partner integration. **Prerequisite:** Separate partner account/subscription **Limits:** Business Pro+ in DocuSign needed for property/quote/job fields; basic client fields broader. **Evidence basis:** High — explicit official entitlement. **Sources:** [S096](https://help.getjobber.com/en/articles/jobber-and-docusign-integration/).

**AP-114 — Gusto payroll integration.** Sync approved time and reimbursable expenses to payroll. **Delivery:** Partner integration. **Prerequisite:** Separate partner account/subscription **Limits:** US **Evidence basis:** High — explicit official entitlement. **Sources:** [S102](https://help.getjobber.com/en/articles/jobber-and-gusto-integration/).

**AP-115 — CallRail integration.** Capture call leads, source/campaign/keyword data, summaries and recording links. **Delivery:** Partner integration. **Prerequisite:** Separate partner account/subscription **Limits:** US, Canada, UK, Australia; Calls only; SMS and form submissions not synced. **Evidence basis:** High — explicit official entitlement. **Sources:** [S094](https://help.getjobber.com/en/articles/jobber-and-callrail-integration/).

**AP-116 — Quo call sync.** Create clients/requests and log AI call summaries/transcripts. **Delivery:** Partner integration. **Prerequisite:** Quo Business or Scale subscription **Limits:** Formerly OpenPhone; click-to-call has separate Connect+ gate. **Evidence basis:** High — explicit official entitlement. **Sources:** [S108](https://help.getjobber.com/en/articles/jobber-and-quo-integration/).

**AP-117 — Quo click-to-call.** Call a client from Jobber using your Quo number. **Delivery:** Partner integration. **Prerequisite:** Quo Business or Scale subscription **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S108](https://help.getjobber.com/en/articles/jobber-and-quo-integration/).

**AP-118 — CompanyCam integration.** Sync project photos with time/location/annotations to active Jobber records. **Delivery:** Partner integration. **Prerequisite:** CompanyCam Pro or Premium subscription **Limits:** Archived records do not receive photo sync until reopened. **Evidence basis:** High — explicit official entitlement. **Sources:** [S095](https://help.getjobber.com/en/articles/jobber-and-companycam-integration/).

**AP-119 — Eagleview measurement integration.** Order roof reports from property records and sync measurements. **Delivery:** Partner integration. **Prerequisite:** Active Eagleview account and report charges **Limits:** US, Canada **Evidence basis:** High — explicit official entitlement. **Sources:** [S097](https://help.getjobber.com/en/articles/jobber-and-eagleview-integration/).

**AP-120 — FleetSharp live tracking.** Show vehicle location/status and assigned teammates on schedule map. **Delivery:** Partner integration. **Prerequisite:** FleetSharp device and subscription **Limits:** US, Canada; New integration uses new schedule; detailed fleet reports remain in FleetSharp. **Evidence basis:** High — explicit official entitlement. **Sources:** [S098](https://help.getjobber.com/en/articles/jobber-and-fleetsharp-gps-tracking-integration/).

**AP-121 — Azuga fleet integration.** View live vehicles and fleet data for dispatch. **Delivery:** Partner integration. **Prerequisite:** Azuga hardware/subscription **Limits:** US, Canada **Evidence basis:** High — explicit official entitlement. **Sources:** [S092](https://help.getjobber.com/en/articles/jobber-and-azuga-fleet-integration/).

**AP-122 — Force fleet integration.** Track vehicles and send arrival links with live vehicle location. **Delivery:** Partner integration. **Prerequisite:** Force device and subscription **Limits:** US; Unavailable in trial; partner hardware/service separate. **Evidence basis:** High — explicit official entitlement. **Sources:** [S099](https://help.getjobber.com/en/articles/jobber-and-force-fleet-tracking/).

**AP-123 — Mailchimp audience sync.** Sync client contacts/tags into marketing audiences. **Delivery:** Partner integration. **Prerequisite:** Separate partner account/subscription **Limits:** Jobber Grow+ gate; Mailchimp billing separate. **Evidence basis:** High — explicit official entitlement. **Sources:** [S105](https://help.getjobber.com/en/articles/jobber-and-mailchimp-integration/).

**AP-124 — ResponsiBid quoting and CrewCal.** Transfer quoted line items into jobs and synchronize contact data. **Delivery:** Partner integration. **Prerequisite:** Separate partner account/subscription **Limits:** US, Canada, UK, Australia **Evidence basis:** High — explicit official entitlement. **Sources:** [S109](https://help.getjobber.com/en/articles/jobber-and-responsibid-integration/).

**AP-125 — Thumbtack lead intake.** Import direct leads as clients/requests. **Delivery:** Partner integration. **Prerequisite:** Thumbtack account and lead purchases **Limits:** US; Lead exact street address not supplied initially. **Evidence basis:** High — explicit official entitlement. **Sources:** [S112](https://help.getjobber.com/en/articles/jobber-and-thumbtack-integration/).

**AP-126 — Angi lead intake.** Create/update clients and requests with source attribution. **Delivery:** Partner integration. **Prerequisite:** Angi account and lead purchases **Limits:** US **Evidence basis:** High — explicit official entitlement. **Sources:** [S091](https://help.getjobber.com/en/articles/jobber-and-angi-leads-integration/).

**AP-127 — Yelp lead intake.** Import inquiries, match client phone numbers and create requests. **Delivery:** Partner integration. **Prerequisite:** Claimed Yelp business with Request a Quote enabled **Limits:** US, Canada **Evidence basis:** High — explicit official entitlement. **Sources:** [S044](https://help.getjobber.com/en/articles/connect-yelp-leads-to-jobber/).

**AP-128 — Hatch communication integration.** Sync contacts and log inbound/outbound SMS/email as Jobber notes. **Delivery:** Partner integration. **Prerequisite:** Separate partner account/subscription **Limits:** US, Canada **Evidence basis:** High — explicit official entitlement. **Sources:** [S103](https://help.getjobber.com/en/articles/jobber-and-hatch-integration/).

**AP-129 — LoyalAs referral integration.** Track partner referrals and bring referral information into Jobber. **Delivery:** Partner integration. **Prerequisite:** Separate partner account/subscription **Limits:** Official article names Core/Connect/Grow; Plus inherited from Grow. **Evidence basis:** Medium — Plus inherited; other tiers explicit. **Sources:** [S104](https://help.getjobber.com/en/articles/jobber-and-loyalas-integration/).

**AP-130 — Broadly review integration.** Trigger partner review requests from completed visits. **Delivery:** Partner integration. **Prerequisite:** Separate partner account/subscription **Limits:** Current official article documents integration, but does not specify Jobber plan gate. **Evidence basis:** Medium — existence verified; exact tier unconfirmed. **Sources:** [S093](https://help.getjobber.com/en/articles/jobber-and-broadly-integration/).

**AP-131 — SendJim direct-mail integration.** Sync contacts and trigger customer/neighbor mail from job or payment events. **Delivery:** Partner integration. **Prerequisite:** Separate partner account/subscription **Limits:** US; Current official article documents integration, but does not specify Jobber plan gate. **Evidence basis:** Medium — existence verified; exact tier unconfirmed. **Sources:** [S110](https://help.getjobber.com/en/articles/jobber-and-sendjim-integration/).

**AP-132 — NiceJob Reviews and Referrals.** Send closed-job clients to partner review campaigns. **Delivery:** Partner integration. **Prerequisite:** Separate partner account/subscription **Limits:** Current official article documents integration, but does not specify Jobber plan gate. **Evidence basis:** Medium — existence verified; exact tier unconfirmed. **Sources:** [S107](https://help.getjobber.com/en/articles/jobber-and-nicejob-reviews-and-referrals/).

**AP-133 — NiceJob Sites/Convert integration.** Turn partner website forms into Jobber requests. **Delivery:** Partner integration. **Prerequisite:** Separate partner account/subscription **Limits:** Current official article documents integration, but does not specify Jobber plan gate. **Evidence basis:** Medium — existence verified; exact tier unconfirmed. **Sources:** [S106](https://help.getjobber.com/en/articles/jobber-and-nicejob-convert-websites/).

**AP-134 — Home Depot material lookup.** Search product catalog with specifications and live local pricing. **Delivery:** Partner integration. **Limits:** US **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S111](https://help.getjobber.com/en/articles/jobber-and-the-home-depot-integration/).

**AP-135 — Home Depot availability and quote materials.** Add materials to quotes using in-store stock information. **Delivery:** Partner integration. **Limits:** US; Stores within 50 miles; unsupported with legacy QBO integration. **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S111](https://help.getjobber.com/en/articles/jobber-and-the-home-depot-integration/).

**AP-136 — Scheduled report email delivery.** Schedule CSV exports to selected recipients. **Delivery:** Native product. **Limits:** Only specified report types supported. **Evidence basis:** Medium — existence verified; exact tier not published. **Sources:** [S167](https://help.getjobber.com/en/articles/report-scheduler-app/).

**AP-149 — Deep Lawn property measurement.** Sync AI-estimated lawn, building, driveway and walkway areas into properties and quotes. **Delivery:** Partner integration. **Prerequisite:** Deep Lawn account; partner charges may apply **Limits:** US, Canada **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S072](https://help.getjobber.com/en/articles/how-to-measure-property-distance-and-size/).

**AP-150 — Google Local Services Ads bookings.** Let prospects book assessments or jobs from eligible ads. **Delivery:** Partner integration. **Prerequisite:** Google Local Services Ads account and ad spend **Limits:** Google eligibility/screening and paid leads; explicit Jobber tier not stated. **Evidence basis:** Medium — capability verified; plan gate not stated. **Sources:** [S101](https://help.getjobber.com/en/articles/jobber-and-googles-local-services-ads/).

**GAP-002 — Ply inventory and material reservation integration.** View stock, prices and material details in Jobber; reserve materials as a job is booked. **Delivery:** Partner integration. **Prerequisite:** Separate Ply service/account and commercial terms. **Limits:** January 2025 official release explicitly lists Core/Connect/Grow; Plus not yet listed in that source. Inventory/purchasing capabilities belong to Ply. **Evidence basis:** Official integration release; Plus inheritance needs current confirmation. **Sources:** [S212](https://productupdates.getjobber.com/79867-simplify-inventory-tracking-with-instant-access-to-materials-in-jobber-with-ply).

**GAP-003 — Recurring service agreements through DocuSign.** Automatically draft agreement envelopes at quote/job milestones; prefill Jobber fields and show agreement status. **Delivery:** Partner integration. **Prerequisite:** Separate DocuSign subscription. **Limits:** Basic client fields work with all DocuSign plans; property, quote and job fields require DocuSign Business Pro or higher. **Evidence basis:** Explicit Connect/Grow/Plus integration gate. **Sources:** [S096](https://help.getjobber.com/en/articles/jobber-and-docusign-integration/).

**GAP-004 — Change-order signatures through DocuSign.** Obtain customer signatures when project scope changes using a partner agreement workflow. **Delivery:** Partner integration. **Prerequisite:** Separate DocuSign subscription. **Limits:** Official use case; does not establish a native versioned change-order ledger with budget/approval linkage. **Evidence basis:** Explicit partner-supported use case; native change-order management unestablished. **Sources:** [S096](https://help.getjobber.com/en/articles/jobber-and-docusign-integration/).

### 26. Developer platform

| ID | Capability | Core | Connect | Grow | Plus |
| --- | --- | --- | --- | --- | --- |
| AP-137 | GraphQL read/write API | Unconfirmed | Unconfirmed | Unconfirmed | Conditional |
| AP-138 | Event webhooks | Unconfirmed | Unconfirmed | Unconfirmed | Conditional |
| AP-139 | API versioning and developer testing | Unconfirmed | Unconfirmed | Unconfirmed | Conditional |
| AP-140 | Private integrations and marketplace publishing | Unconfirmed | Unconfirmed | Unconfirmed | Conditional |
| AP-141 | API throttling and usage feedback | Unconfirmed | Unconfirmed | Unconfirmed | Conditional |

#### Behavior, prerequisites, and limits

**AP-137 — GraphQL read/write API.** Build custom integrations using documented queries/mutations and scoped OAuth. **Delivery:** Developer capability. **Prerequisite:** Developer account and authorized integration **Evidence basis:** Medium — capabilities verified; lower-tier API gate not stated; Plus explicitly includes API access/tour. **Sources:** [S054](https://help.getjobber.com/en/articles/developer-center/), [S006](https://developer.getjobber.com/docs/).

**AP-138 — Event webhooks.** Subscribe to real-time record events. **Delivery:** Developer capability. **Prerequisite:** Developer account and authorized integration **Evidence basis:** Medium — capabilities verified; lower-tier API gate not stated; Plus explicitly includes API access/tour. **Sources:** [S054](https://help.getjobber.com/en/articles/developer-center/), [S006](https://developer.getjobber.com/docs/).

**AP-139 — API versioning and developer testing.** Use date-versioned API, sandbox accounts and GraphiQL. **Delivery:** Developer capability. **Prerequisite:** Developer account and authorized integration **Evidence basis:** Medium — capabilities verified; lower-tier API gate not stated; Plus explicitly includes API access/tour. **Sources:** [S054](https://help.getjobber.com/en/articles/developer-center/), [S006](https://developer.getjobber.com/docs/).

**AP-140 — Private integrations and marketplace publishing.** Build private integrations or submit apps for marketplace review. **Delivery:** Developer capability. **Prerequisite:** Developer account and authorized integration **Limits:** Private apps beyond five paying accounts require review. **Evidence basis:** Medium — capabilities verified; lower-tier API gate not stated; Plus explicitly includes API access/tour. **Sources:** [S054](https://help.getjobber.com/en/articles/developer-center/), [S006](https://developer.getjobber.com/docs/).

**AP-141 — API throttling and usage feedback.** Expose request/query-cost limits and response diagnostics. **Delivery:** Developer capability. **Limits:** 2,500 requests per five minutes per app/account; separate cost bucket. **Evidence basis:** Medium — platform capability; tier mapping not explicit. **Sources:** [S007](https://developer.getjobber.com/docs/using_jobbers_api/api_rate_limits/).

### 27. Security and account controls

| ID | Capability | Core | Connect | Grow | Plus |
| --- | --- | --- | --- | --- | --- |
| AP-146 | Encrypted transport and hosted data protection | Included | Included | Included | Included |
| AP-147 | Password and account-access management | Included | Included | Included | Included |
| AP-148 | Owner payment-related two-step verification | Conditional | Conditional | Conditional | Conditional |
| GAP-007 | Data portability through CSV, vCard and PDF exports | Conditional | Conditional | Conditional | Conditional |

#### Behavior, prerequisites, and limits

**AP-146 — Encrypted transport and hosted data protection.** TLS connections, AWS hosting and periodic external security testing. **Delivery:** Native product. **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S181](https://help.getjobber.com/en/articles/security-passwords/), [S218](https://www.getjobber.com/security/).

**AP-147 — Password and account-access management.** Reset/change credentials and manage account access. **Delivery:** Native product. **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S181](https://help.getjobber.com/en/articles/security-passwords/), [S218](https://www.getjobber.com/security/).

**AP-148 — Owner payment-related two-step verification.** Require SMS verification for sensitive actions/unrecognized logins. **Delivery:** Native product. **Prerequisite:** Jobber Payments account owner **Limits:** Account owners only; no unsupported claim of universal MFA. **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S202](https://help.getjobber.com/en/articles/two-step-verification/).

**GAP-007 — Data portability through CSV, vCard and PDF exports.** Export customer lists, supported reports, catalog items and individual quote/job/invoice PDFs. **Delivery:** Native product. **Prerequisite:** Appropriate admin/report permissions. **Limits:** Web exports; some columns/reports need higher tiers. Taxation, Waypoints and Job Follow-ups cannot be exported by this route. **Evidence basis:** Explicit all-plan capability with report-specific limits. **Sources:** [S060](https://help.getjobber.com/en/articles/export-your-data-from-jobber/).

### 28. Support and onboarding

| ID | Capability | Core | Connect | Grow | Plus |
| --- | --- | --- | --- | --- | --- |
| AP-142 | Unlimited dedicated onboarding | Not included | Not included | Not included | Included |
| AP-143 | Assisted data import | Not included | Not included | Not included | Included |
| AP-144 | Premium support | Not included | Not included | Not included | Included |
| AP-145 | API specialist tour | Not included | Not included | Not included | Included |
| AP-151 | Standard human support and self-service help | Included | Included | Included | Included |
| AP-152 | Support access authorization | Included | Included | Included | Included |
| EXT-011 | Structured onboarding session allowance | Not included | Included | Included | Included |

#### Behavior, prerequisites, and limits

**AP-142 — Unlimited dedicated onboarding.** Work with specialist to configure and train team. **Delivery:** Native product. **Limits:** Unlimited onboarding stated in Plus overview. Limited Connect/Grow sessions are listed separately in EXT-011. **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S197](https://help.getjobber.com/en/articles/the-plus-plan/).

**AP-143 — Assisted data import.** Coordinate migration with onboarding team. **Delivery:** Native product. **Limits:** Data import terms apply. **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S197](https://help.getjobber.com/en/articles/the-plus-plan/).

**AP-144 — Premium support.** Use priority support route and dedicated number. **Delivery:** Native product. **Limits:** Article references coaching enrollment. **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S197](https://help.getjobber.com/en/articles/the-plus-plan/).

**AP-145 — API specialist tour.** Meet API specialist and connect testing sandbox. **Delivery:** Native product. **Limits:** Pricing labels $99 value, not a verified standalone purchase price. **Evidence basis:** High — explicit entitlement in current official documentation. **Sources:** [S197](https://help.getjobber.com/en/articles/the-plus-plan/).

**AP-151 — Standard human support and self-service help.** Access help articles/videos, chat, email and phone. **Delivery:** Native product. **Limits:** Live support Monday-Friday,7 AM–9:30 PM Eastern; priority service reserved for Plus. **Evidence basis:** Medium — general account support; no narrower tier gate documented. **Sources:** [S071](https://help.getjobber.com/en/articles/how-to-get-help/).

**AP-152 — Support access authorization.** Administrators approve Jobber staff access for troubleshooting. **Delivery:** Native product. **Evidence basis:** Medium — general account support; no narrower tier gate documented. **Sources:** [S071](https://help.getjobber.com/en/articles/how-to-get-help/).

**EXT-011 — Structured onboarding session allowance.** Pricing comparison lists Connect two sessions/up to two hours, Grow three/up to three hours, Plus unlimited. **Delivery:** Native product. **Prerequisite:** Standard support is available separately on all tiers. **Limits:** Session allocation follows current pricing column order; verify contract and onboarding offer. Dollar 'values' are not standalone fees. **Evidence basis:** Pricing comparison allocation; confirm at contracting. **Sources:** [S217](https://www.getjobber.com/pricing/).

### 29. Franchises and multiple locations

| ID | Capability | Core | Connect | Grow | Plus |
| --- | --- | --- | --- | --- | --- |
| FR-01 | Linked accounts with shared login | Custom arrangement | Custom arrangement | Custom arrangement | Custom arrangement |
| FR-02 | Per-location seats and permissions | Custom arrangement | Custom arrangement | Custom arrangement | Custom arrangement |
| FR-03 | Aggregated report export | Custom arrangement | Custom arrangement | Custom arrangement | Custom arrangement |
| FR-04 | Separate accounting relationships | Custom arrangement | Custom arrangement | Custom arrangement | Custom arrangement |
| JC-01 | Head-office workspace | Custom arrangement | Custom arrangement | Custom arrangement | Custom arrangement |
| JC-02 | Invite existing business units | Custom arrangement | Custom arrangement | Custom arrangement | Custom arrangement |
| JC-03 | Central user access management | Custom arrangement | Custom arrangement | Custom arrangement | Custom arrangement |
| JC-04 | Consolidated financial overview | Custom arrangement | Custom arrangement | Custom arrangement | Custom arrangement |
| JC-05 | Location performance comparison | Custom arrangement | Custom arrangement | Custom arrangement | Custom arrangement |
| JC-06 | Lead conversion funnel | Custom arrangement | Custom arrangement | Custom arrangement | Custom arrangement |
| JC-07 | Lead-source attribution | Custom arrangement | Custom arrangement | Custom arrangement | Custom arrangement |
| JC-08 | Source trends and export | Custom arrangement | Custom arrangement | Custom arrangement | Custom arrangement |
| JC-09 | Network quote tracking | Custom arrangement | Custom arrangement | Custom arrangement | Custom arrangement |
| JC-10 | Network invoice tracking | Custom arrangement | Custom arrangement | Custom arrangement | Custom arrangement |
| JC-11 | Network review monitoring | Custom arrangement | Custom arrangement | Custom arrangement | Custom arrangement |
| JC-12 | Network campaign analytics | Custom arrangement | Custom arrangement | Custom arrangement | Custom arrangement |
| JC-13 | Royalty calculation bases | Custom arrangement | Custom arrangement | Custom arrangement | Custom arrangement |
| JC-14 | Multiple royalty rules | Custom arrangement | Custom arrangement | Custom arrangement | Custom arrangement |

#### Behavior, prerequisites, and limits

**FR-01 — Linked accounts with shared login.** Switch between separately branded businesses in the web or mobile app. **Delivery:** Custom group arrangement. **Prerequisite:** Franchise setup by Jobber; each business has its own subscription. **Limits:** Separate schedules, clients, teams and financial records; Lite excluded. **Evidence basis:** Explicit feature; conditional commercial eligibility. **Sources:** [S063](https://help.getjobber.com/en/articles/franchising-adding-another-account/).

**FR-02 — Per-location seats and permissions.** A cross-location user occupies a seat in each account; shared-user permissions are managed from the original account. **Delivery:** Custom group arrangement. **Prerequisite:** Seats billed independently per location. **Limits:** Do not assume one network-wide user license. **Evidence basis:** Explicit feature; conditional commercial eligibility. **Sources:** [S063](https://help.getjobber.com/en/articles/franchising-adding-another-account/), [S134](https://help.getjobber.com/en/articles/manage-team-members-and-seats/).

**FR-03 — Aggregated report export.** Export the current account or linked-account aggregate data. **Delivery:** Custom group arrangement. **Prerequisite:** Linked franchise accounts. **Limits:** Legacy franchise aggregate export limited to 90 days per request. **Evidence basis:** Explicit feature; conditional commercial eligibility. **Sources:** [S063](https://help.getjobber.com/en/articles/franchising-adding-another-account/).

**FR-04 — Separate accounting relationships.** Each linked business can retain its own accounting connection. **Delivery:** Custom group arrangement. **Prerequisite:** Franchise setup plus qualifying accounting integration. **Limits:** Each QuickBooks account can connect to only one Jobber account at a time. **Evidence basis:** Explicit feature; conditional commercial eligibility. **Sources:** [S063](https://help.getjobber.com/en/articles/franchising-adding-another-account/).

**JC-01 — Head-office workspace.** Central workspace for a franchise or multi-location organization. **Delivery:** Custom group arrangement. **Prerequisite:** Jobber Central access through group/franchise arrangement. **Limits:** Web and admin users; retail-tier entitlement and price not published. **Evidence basis:** Explicit feature; conditional commercial eligibility. **Sources:** [S120](https://help.getjobber.com/en/articles/jobber-central-basics-jobber-central/).

**JC-02 — Invite existing business units.** Link existing paid Jobber accounts through account-owner invitations. **Delivery:** Custom group arrangement. **Prerequisite:** Jobber Central organization. **Limits:** Trial accounts cannot join. **Evidence basis:** Explicit feature; conditional commercial eligibility. **Sources:** [S120](https://help.getjobber.com/en/articles/jobber-central-basics-jobber-central/).

**JC-03 — Central user access management.** Invite existing users, review status/last login, and activate or deactivate access. **Delivery:** Custom group arrangement. **Prerequisite:** Jobber Central organization. **Limits:** Deactivation can unassign incomplete scheduled work. **Evidence basis:** Explicit feature; conditional commercial eligibility. **Sources:** [S120](https://help.getjobber.com/en/articles/jobber-central-basics-jobber-central/).

**JC-04 — Consolidated financial overview.** Total payments, issued invoices and projected/paid royalties across locations. **Delivery:** Custom group arrangement. **Prerequisite:** Jobber Central organization. **Limits:** Payment totals exclude tax/tips and include paid quote deposits. **Evidence basis:** Explicit feature; conditional commercial eligibility. **Sources:** [S120](https://help.getjobber.com/en/articles/jobber-central-basics-jobber-central/).

**JC-05 — Location performance comparison.** Compare issued value/trend, jobs closed and average job value, filtered by period and unit. **Delivery:** Custom group arrangement. **Prerequisite:** Jobber Central organization. **Limits:** Units remain independent operating accounts. **Evidence basis:** Explicit feature; conditional commercial eligibility. **Sources:** [S120](https://help.getjobber.com/en/articles/jobber-central-basics-jobber-central/).

**JC-06 — Lead conversion funnel.** Visualize lead-to-quote-to-job activity across locations. **Delivery:** Custom group arrangement. **Prerequisite:** Jobber Central organization. **Limits:** Funnel help describes a 90-day activity window. **Evidence basis:** Explicit feature; conditional commercial eligibility. **Sources:** [S127](https://help.getjobber.com/en/articles/lead-funnel-jobber-central/).

**JC-07 — Lead-source attribution.** Compare lead count, estimated value, conversion and revenue by source and location. **Delivery:** Custom group arrangement. **Prerequisite:** Jobber Central organization. **Limits:** Revenue attribution defined by first invoices; not universal multi-touch attribution. **Evidence basis:** Explicit feature; conditional commercial eligibility. **Sources:** [S130](https://help.getjobber.com/en/articles/lead-sources-jobber-central/).

**JC-08 — Source trends and export.** Show top-five source revenue trends; filter, total and export attribution data. **Delivery:** Custom group arrangement. **Prerequisite:** Jobber Central organization. **Limits:** Manual lead-source quality affects results. **Evidence basis:** Explicit feature; conditional commercial eligibility. **Sources:** [S130](https://help.getjobber.com/en/articles/lead-sources-jobber-central/).

**JC-09 — Network quote tracking.** Summary conversion and value by location plus detailed quote records, dates and statuses. **Delivery:** Custom group arrangement. **Prerequisite:** Jobber Central organization. **Limits:** Date/unit filtering and emailed CSV export. **Evidence basis:** Explicit feature; conditional commercial eligibility. **Sources:** [S158](https://help.getjobber.com/en/articles/quote-tracking-jobber-central/).

**JC-10 — Network invoice tracking.** Location summaries and invoice detail with status, taxes, balance, dates and assigned user. **Delivery:** Custom group arrangement. **Prerequisite:** Jobber Central organization. **Limits:** Date/unit filtering and emailed CSV export. **Evidence basis:** Explicit feature; conditional commercial eligibility. **Sources:** [S082](https://help.getjobber.com/en/articles/invoice-tracking-jobber-central/).

**JC-11 — Network review monitoring.** Compare review rating, response rate, response time and high/low performing locations. **Delivery:** Custom group arrangement. **Prerequisite:** Jobber Central organization; underlying review data. **Limits:** Filter by date/unit and export CSV. **Evidence basis:** Explicit feature; conditional commercial eligibility. **Sources:** [S172](https://help.getjobber.com/en/articles/reviews-jobber-central/).

**JC-12 — Network campaign analytics.** Aggregate sent/delivered/opened/clicked/converted funnel, attributed revenue and unit results. **Delivery:** Custom group arrangement. **Prerequisite:** Jobber Central organization; underlying Campaigns entitlement. **Limits:** Monitoring/reporting does not establish centralized campaign authoring. **Evidence basis:** Explicit feature; conditional commercial eligibility. **Sources:** [S027](https://help.getjobber.com/en/articles/campaigns-jobber-central/).

**JC-13 — Royalty calculation bases.** Calculate royalties on total payments, issued invoices or paid invoices. **Delivery:** Custom group arrangement. **Prerequisite:** Jobber Central organization. **Limits:** Changing the base changes historical reports; calculations are before tax. **Evidence basis:** Explicit feature; conditional commercial eligibility. **Sources:** [S175](https://help.getjobber.com/en/articles/royalty-management-jobber-central/).

**JC-14 — Multiple royalty rules.** Create named percentage rules, assign locations, compare amounts and export. **Delivery:** Custom group arrangement. **Prerequisite:** Jobber Central organization. **Limits:** Royalty calculation/reporting does not prove automatic collection or remittance. **Evidence basis:** Explicit feature; conditional commercial eligibility. **Sources:** [S175](https://help.getjobber.com/en/articles/royalty-management-jobber-central/).

## Verification register

These are specific conflicts, gaps, or rollout questions from the reviewed evidence. They are not 53 proven missing features. Use the workbook to record a written vendor response or observed account behavior and then update the affected rows.

| ID | Question / discrepancy | Evidence | Benchmark treatment | Sources |
| --- | --- | --- | --- | --- |
| V-001 | Profit alert configuration | Current pricing says per-job or job-type thresholds; Nov 26 help describes one account-wide threshold for one-off jobs only. | Use help implementation limits; validate actual tenant behavior. | [S217](https://www.getjobber.com/pricing/), [S087](https://help.getjobber.com/en/articles/job-costing/) |
| V-002 | Request vs online-booking attachment limits | Current unified request-form article specifies 10 images under 10 MB each; online-booking article retains older 4-file/40 MB aggregate guidance including PDFs. | Keep form-specific limits separate and flag legacy mixed documentation; trial-check current unified intake. | [S170](https://help.getjobber.com/en/articles/requests-and-bookings-settings/), [S147](https://help.getjobber.com/en/articles/online-booking/) |
| V-003 | New vs Legacy Schedule | New Schedule is described as opt-in rollout, while legacy routing says accounts created from Nov 12, 2025 are on new schedule. | Treat as account/rollout distinction; do not claim both UI models coexist in every account. Day sheets are legacy-only. | [S142](https://help.getjobber.com/en/articles/new-schedule/), [S073](https://help.getjobber.com/en/articles/how-to-route/), [S050](https://help.getjobber.com/en/articles/day-sheets/) |
| V-004 | Basic workflow plan gates | Some help articles specify functionality without a tier box. | Rows marked Medium use baseline parent-feature inference; verify exact gates in trial or vendor quote. | [S196](https://help.getjobber.com/en/articles/the-core-plan/), [S168](https://help.getjobber.com/en/articles/reports-basics/) |
| V-005 | Core manual expenses with Bookkeeping | Expenses overview is Connect+, but receipt upload explicitly states Bookkeeping on Core/Connect/Grow. | Separate base manual-expense entitlement from add-on capture; don't infer that all expense functions become base Core. | [S058](https://help.getjobber.com/en/articles/expenses/), [S057](https://help.getjobber.com/en/articles/expenses-in-the-jobber-app/) |
| V-006 | Break timer vs break entry availability | Time categories/breaks article labels overall feature Connect+, but reserves Break timer and additional labels to Plus. | Mark timer Plus-only; manual break-entry/review below Plus needs tenant confirmation. | [S201](https://help.getjobber.com/en/articles/track-time-categories-and-breaks/) |
| V-007 | Overtime lower-tier exception | Overtime article says any plan using Gusto; Gusto integration requires Connect+ and United States. | Connect/Grow conditional via Gusto; Core excluded unless seller explicitly authorizes exception. | [S186](https://help.getjobber.com/en/articles/set-up-overtime-rules/), [S102](https://help.getjobber.com/en/articles/jobber-and-gusto-integration/) |
| V-008 | Activity feed role access | Dedicated activity-feed article permits visibility based on client-menu/object permissions; user-permissions and mentions text sometimes call full feed admin-only. | Use feature-specific permission rule, flag exact non-admin feed behavior for trial confirmation. | [S009](https://help.getjobber.com/en/articles/activity-feed/), [S206](https://help.getjobber.com/en/articles/user-permissions/), [S144](https://help.getjobber.com/en/articles/notes-and-attachments/) |
| V-009 | Reporting calculations | Visits totals exclude recurring fixed-price revenue and ignore client filter; one-off report has mixed explanations of which date filters affect summary charts. | Do not assume aggregate cards always equal filtered rows; validate dashboard arithmetic for parity tests. | [S209](https://help.getjobber.com/en/articles/visits-report/), [S146](https://help.getjobber.com/en/articles/one-off-jobs-report/) |
| V-010 | Property enrichment availability | Explicit Plus/Sales Pipeline access is still gradually enabled and is US-only. | Label conditional/rollout access, not universal Plus entitlement. | [S208](https://help.getjobber.com/en/articles/view-property-enrichment-data/) |
| V-011 | Custom-field gate vs apps | Custom field creation is Connect+ while some integrations available on Core create their own app fields. | Separate user-defined custom-field entitlement from connector-managed fields. | [S049](https://help.getjobber.com/en/articles/custom-fields/), [S072](https://help.getjobber.com/en/articles/how-to-measure-property-distance-and-size/) |
| V-012 | Advanced quote mobile parity | Advanced quote article says partial iOS support near top, but its FAQ still says web-only. Nov27 mobile quote article documents galleries and reviews. Benchmark web as full experience and validate exact iOS/Android rollout in a test account. | Confirm the specific workflow and entitlement in a current account or written vendor response. | [S013](https://help.getjobber.com/en/articles/advanced-quote-customization/), [S159](https://help.getjobber.com/en/articles/quotes-in-the-jobber-app/) |
| V-013 | Text-only quote sections on Core/Connect | Grow-plan guide advertises text sections as advanced; generic text article no longer states a plan gate. Lower-tier status deliberately Unconfirmed. | Confirm the specific workflow and entitlement in a current account or written vendor response. | [S012](https://help.getjobber.com/en/articles/adding-text-to-quotes/), [S161](https://help.getjobber.com/en/articles/quoting-on-the-grow-plan/) |
| V-014 | CSV quote/invoice self-service import tier | Nov19 documents describe self-service import but do not identify plans. This is distinct from paid hands-on migration. Lower and upper-tier entitlements all Unconfirmed until account test/sales confirmation. | Confirm the specific workflow and entitlement in a current account or written vendor response. | [S078](https://help.getjobber.com/en/articles/import-quotes/), [S076](https://help.getjobber.com/en/articles/import-invoices/) |
| V-015 | Automatic payment geography and ACH support | Pricing shorthand says cards US/Canada. Nov26 dedicated help says saved cards or ACH, plus subscribed UK accounts. Use dedicated workflow document with ACH still US-only. | Confirm the specific workflow and entitlement in a current account or written vendor response. | [S018](https://help.getjobber.com/en/articles/automatic-payments/), [S217](https://www.getjobber.com/pricing/) |
| V-016 | New versus legacy QuickBooks integration | New integration docs describe gradual rollout, while legacy docs say new connections use new integration. New integration is US/Canada and one-way; legacy covered UK/global. Do not combine into a fictional bidirectional new integration. | Confirm the specific workflow and entitlement in a current account or written vendor response. | [S070](https://help.getjobber.com/en/articles/how-to-connect-jobber-and-quickbooks-online-new-quickbooks-integration/), [S067](https://help.getjobber.com/en/articles/how-items-sync-between-jobber-and-quickbooks-online/) |
| V-017 | Progress-invoice customer schedule visibility | Progress invoicing article body says invoices display payment schedule, while FAQ says each invoice omits future payments and original quote holds the full schedule. Validate customer UI before specifying exact presentation. | Confirm the specific workflow and entitlement in a current account or written vendor response. | [S152](https://help.getjobber.com/en/articles/progress-invoicing/) |
| V-018 | Jobber Money | Help article begins with closed-beta notice: no new participants and no self-service signup. Later signup text applies only to existing cohort; do not classify as generally available add-on. | Confirm the specific workflow and entitlement in a current account or written vendor response. | [S122](https://help.getjobber.com/en/articles/jobber-money/) |
| V-019 | Jobber Capital tier and geography | Official article specifies payment-history eligibility rather than plan entitlement and does not clearly state regional limits. Treat as offer-based separate financing, not automatic Plus inclusion. | Confirm the specific workflow and entitlement in a current account or written vendor response. | [S118](https://help.getjobber.com/en/articles/jobber-capital/) |
| V-020 | Card-reader price | Official help directs authenticated users to card-reader store; no current hardware list price verified. | Confirm the specific workflow and entitlement in a current account or written vendor response. | [S119](https://help.getjobber.com/en/articles/jobber-card-reader/) |
| V-021 | Website-only AI chat | Website article explicitly says chat included all plans while adjacent Receptionist availability box says Plus/add-on; retain separate website-chat row and verify usage/activation. | Confirm the specific workflow and entitlement in a current account or written vendor response. | [S210](https://help.getjobber.com/en/articles/website-marketing-tools/), [S162](https://help.getjobber.com/en/articles/receptionistpowered-by-jobber-ai/) |
| V-022 | Dedicated number with Core/Connect Receptionist | Receptionist is explicitly offered on Core/Connect and requires DPN, but DPN article states Grow/Plus. Do not infer general two-way SMS entitlement from Receptionist purchase. | Confirm the specific workflow and entitlement in a current account or written vendor response. | [S162](https://help.getjobber.com/en/articles/receptionistpowered-by-jobber-ai/), [S051](https://help.getjobber.com/en/articles/dedicated-phone-number/) |
| V-023 | API tier gate | Public developer docs document custom apps broadly; Plus prices include API access/tour. No explicit current Core/Connect/Grow API matrix found. Do not equate paid API tour with API-exclusive tier. | Confirm the specific workflow and entitlement in a current account or written vendor response. | [S006](https://developer.getjobber.com/docs/), [S197](https://help.getjobber.com/en/articles/the-plus-plan/) |
| V-024 | Receptionist old pricing | Current Nov26 help and pricing show $99/100 conversations and $0.79 overages; older third-party mentions of $29 are stale; Plus unlimited is a meaningful difference. | Confirm the specific workflow and entitlement in a current account or written vendor response. | [S162](https://help.getjobber.com/en/articles/receptionistpowered-by-jobber-ai/), [S217](https://www.getjobber.com/pricing/) |
| V-025 | Marketing a-la-carte add-ons | Current add-on guide says marketing tools available through bundled Suite; no current separate Campaigns/Reviews/Referrals standalone prices verified. | Confirm the specific workflow and entitlement in a current account or written vendor response. | [S010](https://help.getjobber.com/en/articles/add-on-features-to-your-jobber-plan-subscription/) |
| V-026 | AI action role limits | Plus overview advertises field-team Voice, while dedicated AI doc restricts non-admin users to product-support functions; not full operational writes. | Confirm the specific workflow and entitlement in a current account or written vendor response. | [S090](https://help.getjobber.com/en/articles/jobber-ai-voice-and-chat-beta/), [S197](https://help.getjobber.com/en/articles/the-plus-plan/) |
| V-027 | AI automatic quote subfeature tiers | Automation page gates overall feature Connect+; individual autodraft/high-value sections lack a separate explicit tier. Mark Medium, not asserted independent Core entitlement. | Confirm the specific workflow and entitlement in a current account or written vendor response. | [S019](https://help.getjobber.com/en/articles/automations/) |
| V-028 | Files/media invoice wording | Files library page gates Plus or Marketing Suite. Invoice page reportedly references Grow/Plus file attachments; library access and individual attachment insertion should be separate. | Confirm the specific workflow and entitlement in a current account or written vendor response. | [S061](https://help.getjobber.com/en/articles/files-and-media-library/), [S081](https://help.getjobber.com/en/articles/invoice-basics/) |
| V-029 | Security certifications | Public security page establishes TLS, AWS and external testing only; SSO/SAML/SCIM and company SOC2 certification not established in reviewed sources. Do not claim absence. | Confirm the specific workflow and entitlement in a current account or written vendor response. | [S218](https://www.getjobber.com/security/) |
| V-030 | Unpriced integrations | Broadly, SendJim, NiceJob and Report Scheduler official pages establish functionality but omit Jobber plan gate. Their existence is confirmed; tier assignment left Unconfirmed. | Confirm the specific workflow and entitlement in a current account or written vendor response. | [S093](https://help.getjobber.com/en/articles/jobber-and-broadly-integration/), [S110](https://help.getjobber.com/en/articles/jobber-and-sendjim-integration/), [S107](https://help.getjobber.com/en/articles/jobber-and-nicejob-reviews-and-referrals/), [S167](https://help.getjobber.com/en/articles/report-scheduler-app/) |
| V-031 | Marketplace coverage | Pricing advertises 100+ tools. Inventory covers named first-party-documented integrations and capability categories, not a guarantee of every app in the dynamic marketplace. | Confirm the specific workflow and entitlement in a current account or written vendor response. | [S217](https://www.getjobber.com/pricing/), [S014](https://help.getjobber.com/en/articles/app-marketplace/) |
| V-032 | Bookkeeping public price | Product page describes revenue-based pricing without a rate card; official comparison page says starts $149/month. | Use from $149 with quote-required label; do not invent revenue bands. | [S216](https://www.getjobber.com/features/bookkeeping/), [S214](https://www.getjobber.com/comparison/jobber-vs-quickbooks/) |
| V-033 | Retail team bands versus old plan help | Older plan overviews describe Connect 5, Grow 10 and Plus 15 users; live pricing offers 1/5/10/15 bands and Plus 5/10/15. | Use current pricing bands, not fixed historical per-tier seat counts. | [S217](https://www.getjobber.com/pricing/), [S195](https://help.getjobber.com/en/articles/the-connect-plan/), [S197](https://help.getjobber.com/en/articles/the-plus-plan/) |
| V-034 | Core extra seat | Current pricing defaults to one Core user; Nov27 seat help explicitly allows one additional seat. | Treat Core as one included plus at most one paid extra; more requires Connect. | [S134](https://help.getjobber.com/en/articles/manage-team-members-and-seats/), [S217](https://www.getjobber.com/pricing/) |
| V-035 | Additional seat rate | First-party comparison pages list $29, but latest seat help directs users to in-account seat purchase. | Record published $29 reference with account-level confirmation required. | [S213](https://www.getjobber.com/comparison/jobber-vs-housecall-pro/), [S134](https://help.getjobber.com/en/articles/manage-team-members-and-seats/) |
| V-036 | Lite references | Help pages still exclude Lite for some products, but live retail page lists only Core, Connect, Grow, Plus. | Do not represent Lite as a currently purchasable public tier. Mark legacy/limited offering as unresolved. | [S217](https://www.getjobber.com/pricing/), [S063](https://help.getjobber.com/en/articles/franchising-adding-another-account/) |
| V-037 | Central scope and commercial entitlement | Central is documented for group/franchise admins; no standard retail tier gate or standalone rate is published. | Use Custom arrangement in all tier columns; do not label as automatically included with Plus. | [S120](https://help.getjobber.com/en/articles/jobber-central-basics-jobber-central/), [S063](https://help.getjobber.com/en/articles/franchising-adding-another-account/) |
| V-038 | Trial scope | Pricing FAQ offers 14 days of Grow features, while add-ons and certain services require paid accounts. | Trial does not demonstrate Plus, Bookkeeping or every add-on entitlement. | [S217](https://www.getjobber.com/pricing/), [S074](https://help.getjobber.com/en/articles/how-to-subscribe/), [S117](https://help.getjobber.com/en/articles/jobber-bookkeeping/) |
| V-039 | In-car On My Way on Core | CarPlay/Android Auto article says all plans and includes On My Way; regular app messaging documentation limits it to Connect+. | Mark in-car Core availability conditional and validate separately from standard app messaging. | [S204](https://help.getjobber.com/en/articles/use-jobber-with-apple-carplay-and-android-auto/), [S145](https://help.getjobber.com/en/articles/on-my-way-text-messages-in-the-jobber-app/) |
| V-040 | Onboarding allowances | Live pricing comparison contains 3 sessions/up to3hours and2sessions/up to2hours, in Grow and Connect column order; Plus is unlimited. | Preserve distinct allocation but verify current customer offer; $599/$99/$499 stated values are not verified retail add-on prices. | [S217](https://www.getjobber.com/pricing/) |
| V-041 | Team productivity minimum tier | Article lists timesheet permissions but no plan box. Core remains Unconfirmed; Connect/Grow are inferred conditional inclusion. Root should confirm pricing-grid checkmarks if retained as high confidence. | Confirm the specific workflow and entitlement in a current account or written vendor response. | [S194](https://help.getjobber.com/en/articles/team-productivity-report/) |
| V-042 | Photo markup minimum tier | Plus plan advertises image markup, but Connect+ checklist article gives markup instructions without a separate Plus gate. Lower tiers deliberately Unconfirmed. | Confirm the specific workflow and entitlement in a current account or written vendor response. | [S197](https://help.getjobber.com/en/articles/the-plus-plan/), [S031](https://help.getjobber.com/en/articles/checklists/) |
| V-043 | Invoice media add-on bypass | Invoice-basics explicitly says Grow, Plus and Marketing Suite; notes-and-attachments only mentions Grow/Plus. Prefer explicit invoice-specific add-on text. | Confirm the specific workflow and entitlement in a current account or written vendor response. | [S081](https://help.getjobber.com/en/articles/invoice-basics/) |
| V-044 | Native stock ledger and replenishment | Do not claim native inventory management. The documented route is Ply, and a Jobber product-team response on the 2026 Q/A board says inventory tracking is on its radar. This is evidence of partner coverage and an identified limitation, not proof of every current beta or private entitlement. | Partner route verified; native generally available capability not established | [S212](https://productupdates.getjobber.com/79867-simplify-inventory-tracking-with-instant-access-to-materials-in-jobber-with-ply), [S001](https://community.getjobber.com/discussions/announcements/jobber-now-2026-qa-board/16813) |
| V-045 | Native purchase orders | An older Jobber Support reply explicitly says Jobber has no purchase-order field, while another suggests custom fields for PO numbers. Current supplier invoice scanning reads a PO/reference containing the job number to match expenses; this does not itself create or manage purchase orders. Validate purchasing/receiving/three-way matching separately. | No current first-party evidence of native procurement workflow; old support limitation plus current OCR scope | [S002](https://community.getjobber.com/discussions/invoicing-getting-paid/purchase-invoices-automatically-linked-to-jobs/2274), [S003](https://community.getjobber.com/discussions/invoicing-getting-paid/purchase-orders-have-you-found-a-way-to-do-them-in-jobber/331), [S189](https://help.getjobber.com/en/articles/supplier-invoice-scanning/) |
| V-046 | Customer equipment, serial numbers and warranty history | Custom fields on properties and jobs can record equipment information (Connect+), and DocuSign can document warranties. Reviewed first-party help does not establish dedicated equipment entities, serial-level service history, warranty expiry rules or asset-based scheduling. FleetSharp asset location devices are a different partner capability. | Dedicated equipment-management parity not established; avoid treating custom fields or GPS as equivalent | [S049](https://help.getjobber.com/en/articles/custom-fields/), [S096](https://help.getjobber.com/en/articles/jobber-and-docusign-integration/), [S062](https://help.getjobber.com/en/articles/fleetsharp-tracker-devices/) |
| V-047 | Memberships and maintenance-plan entitlements | Recurring jobs, automatic payments and recurring service contracts are documented. Those components do not establish a native membership engine for benefit balances, included visits, automatic member discounts, renewals and coverage per equipment item. Leave these individual capabilities unconfirmed until demonstrated. | Adjacent workflows verified; dedicated membership lifecycle not established | [S046](https://help.getjobber.com/en/articles/create-a-recurring-job/), [S018](https://help.getjobber.com/en/articles/automatic-payments/), [S096](https://help.getjobber.com/en/articles/jobber-and-docusign-integration/) |
| V-048 | Complete backup/restore, account access and data ownership | Published exports are record/report-specific, not a documented full account snapshot with attachment restoration. Cancellation loses data access at the end of the paid term; permanent closure is a separate process. Import terms explicitly preserve ownership of migrated data; general terms distinguish account ownership and require users to retain backups. Do not promise a full self-service restore or post-cancellation read-only account. | Documented export/cancellation behavior; complete backup/restore unestablished | [S060](https://help.getjobber.com/en/articles/export-your-data-from-jobber/), [S029](https://help.getjobber.com/en/articles/cancel-your-jobber-subscription/), [S065](https://help.getjobber.com/en/articles/how-do-i-permanently-close-my-account/), [S215](https://www.getjobber.com/data-import-terms-of-service/), [S219](https://www.getjobber.com/terms-of-service/) |
| V-049 | Appointment visibility versus Receptionist setting | Client Hub is explicitly all plans, but settings article says disabling Receptionist appointment handling hides the Appointments tab. Scope/rollout of this caveat is unclear; do not infer Receptionist purchase is required for ordinary appointments. | Confirm the specific workflow and entitlement in a current account or written vendor response. | [S038](https://help.getjobber.com/en/articles/client-hub-settings/), [S024](https://help.getjobber.com/en/articles/booking-confirmation/) |
| V-050 | Per-message SMS editing | General settings article says SMS cannot be edited individually; booking confirmation article explicitly allows individual SMS customization. Treat as message-specific or documentation discrepancy, not a universal restriction. | Confirm the specific workflow and entitlement in a current account or written vendor response. | [S056](https://help.getjobber.com/en/articles/emails-and-text-messages-settings/), [S024](https://help.getjobber.com/en/articles/booking-confirmation/) |
| V-051 | Core rescheduling notifications | Rescheduling functionality appears under Connect+ reminder article, while all-plan settings article lists rescheduling notices without a distinct gate. Core entitlement remains unconfirmed. | Confirm the specific workflow and entitlement in a current account or written vendor response. | [S017](https://help.getjobber.com/en/articles/assessment-and-visit-reminders/), [S056](https://help.getjobber.com/en/articles/emails-and-text-messages-settings/) |
| V-052 | Survey rating endpoints | Job follow-ups article describes both 1–10 and 0–10 ratings; benchmark as numeric satisfaction survey until UI-confirmed. | Confirm the specific workflow and entitlement in a current account or written vendor response. | [S088](https://help.getjobber.com/en/articles/job-follow-ups/) |
| V-053 | Customer profile self-editing | Reviewed portal docs document payment-method management, requests and appointment confirmation. They do not substantiate self-editing contact details or unrestricted self-reschedule/cancel; leave those capabilities unconfirmed. | Confirm the specific workflow and entitlement in a current account or written vendor response. | [S038](https://help.getjobber.com/en/articles/client-hub-settings/), [S211](https://help.getjobber.com/en/articles/what-do-your-clients-see-in-client-hub/), [S008](https://help.getjobber.com/en/articles/a-guide-for-your-clients-how-to-navigate-client-hub/) |

## Source directory

Primary Jobber pricing, product, help, developer, and product-update pages form the evidence base. The few Community sources are specific product-team or staff statements used for experiments or unresolved product gaps. General forum opinions do not establish retail entitlements. URLs below were used for the November 29, 2026 research snapshot; their contents may change.

| ID | Source | URL |
| --- | --- | --- |
| S001 | 16813 | [https://community.getjobber.com/discussions/announcements/jobber-now-2026-qa-board/16813](https://community.getjobber.com/discussions/announcements/jobber-now-2026-qa-board/16813) |
| S002 | 2274 | [https://community.getjobber.com/discussions/invoicing-getting-paid/purchase-invoices-automatically-linked-to-jobs/2274](https://community.getjobber.com/discussions/invoicing-getting-paid/purchase-invoices-automatically-linked-to-jobs/2274) |
| S003 | 331 | [https://community.getjobber.com/discussions/invoicing-getting-paid/purchase-orders-have-you-found-a-way-to-do-them-in-jobber/331](https://community.getjobber.com/discussions/invoicing-getting-paid/purchase-orders-have-you-found-a-way-to-do-them-in-jobber/331) |
| S004 | 16825 | [https://community.getjobber.com/discussions/jobber-now-2026-qa/welcome-to-the-jobber-now-2026-qa-board/16813/replies/16825](https://community.getjobber.com/discussions/jobber-now-2026-qa/welcome-to-the-jobber-now-2026-qa-board/16813/replies/16825) |
| S005 | 16827 | [https://community.getjobber.com/discussions/jobber-now-2026-qa/welcome-to-the-jobber-now-2026-qa-board/16813/replies/16827](https://community.getjobber.com/discussions/jobber-now-2026-qa/welcome-to-the-jobber-now-2026-qa-board/16813/replies/16827) |
| S006 | Jobber API documentation | [https://developer.getjobber.com/docs/](https://developer.getjobber.com/docs/) |
| S007 | API Rate Limits | [https://developer.getjobber.com/docs/using_jobbers_api/api_rate_limits/](https://developer.getjobber.com/docs/using_jobbers_api/api_rate_limits/) |
| S008 | A guide for your clients: How to navigate client hub | [https://help.getjobber.com/en/articles/a-guide-for-your-clients-how-to-navigate-client-hub/](https://help.getjobber.com/en/articles/a-guide-for-your-clients-how-to-navigate-client-hub/) |
| S009 | activity feed | [https://help.getjobber.com/en/articles/activity-feed/](https://help.getjobber.com/en/articles/activity-feed/) |
| S010 | Add-on features to your Jobber plan subscription | [https://help.getjobber.com/en/articles/add-on-features-to-your-jobber-plan-subscription/](https://help.getjobber.com/en/articles/add-on-features-to-your-jobber-plan-subscription/) |
| S011 | add your request and booking forms to your website and social media | [https://help.getjobber.com/en/articles/add-your-request-and-booking-forms-to-your-website-and-social-media/](https://help.getjobber.com/en/articles/add-your-request-and-booking-forms-to-your-website-and-social-media/) |
| S012 | Adding text to quotes | [https://help.getjobber.com/en/articles/adding-text-to-quotes/](https://help.getjobber.com/en/articles/adding-text-to-quotes/) |
| S013 | Advanced quote customization | [https://help.getjobber.com/en/articles/advanced-quote-customization/](https://help.getjobber.com/en/articles/advanced-quote-customization/) |
| S014 | App Marketplace | [https://help.getjobber.com/en/articles/app-marketplace/](https://help.getjobber.com/en/articles/app-marketplace/) |
| S015 | approving timesheets | [https://help.getjobber.com/en/articles/approving-timesheets/](https://help.getjobber.com/en/articles/approving-timesheets/) |
| S016 | arrival windows | [https://help.getjobber.com/en/articles/arrival-windows/](https://help.getjobber.com/en/articles/arrival-windows/) |
| S017 | Assessment and visit reminders | [https://help.getjobber.com/en/articles/assessment-and-visit-reminders/](https://help.getjobber.com/en/articles/assessment-and-visit-reminders/) |
| S018 | Automatic payments | [https://help.getjobber.com/en/articles/automatic-payments/](https://help.getjobber.com/en/articles/automatic-payments/) |
| S019 | Automations | [https://help.getjobber.com/en/articles/automations/](https://help.getjobber.com/en/articles/automations/) |
| S020 | bad debt | [https://help.getjobber.com/en/articles/bad-debt/](https://help.getjobber.com/en/articles/bad-debt/) |
| S021 | Bank payments (ACH) | [https://help.getjobber.com/en/articles/bank-payments-ach/](https://help.getjobber.com/en/articles/bank-payments-ach/) |
| S022 | Batch create invoices | [https://help.getjobber.com/en/articles/batch-create-invoices/](https://help.getjobber.com/en/articles/batch-create-invoices/) |
| S023 | Batch deliver invoices | [https://help.getjobber.com/en/articles/batch-deliver-invoices/](https://help.getjobber.com/en/articles/batch-deliver-invoices/) |
| S024 | Booking confirmation | [https://help.getjobber.com/en/articles/booking-confirmation/](https://help.getjobber.com/en/articles/booking-confirmation/) |
| S025 | Brand Center \| Marketing Tools | [https://help.getjobber.com/en/articles/brand-center-marketing-tools/](https://help.getjobber.com/en/articles/brand-center-marketing-tools/) |
| S026 | calendar syncing | [https://help.getjobber.com/en/articles/calendar-syncing/](https://help.getjobber.com/en/articles/calendar-syncing/) |
| S027 | campaigns jobber central | [https://help.getjobber.com/en/articles/campaigns-jobber-central/](https://help.getjobber.com/en/articles/campaigns-jobber-central/) |
| S028 | Campaigns \| Marketing Tools | [https://help.getjobber.com/en/articles/campaigns-marketing-tools/](https://help.getjobber.com/en/articles/campaigns-marketing-tools/) |
| S029 | cancel your jobber subscription | [https://help.getjobber.com/en/articles/cancel-your-jobber-subscription/](https://help.getjobber.com/en/articles/cancel-your-jobber-subscription/) |
| S030 | checklists report | [https://help.getjobber.com/en/articles/checklists-report/](https://help.getjobber.com/en/articles/checklists-report/) |
| S031 | checklists | [https://help.getjobber.com/en/articles/checklists/](https://help.getjobber.com/en/articles/checklists/) |
| S032 | chemical tracking | [https://help.getjobber.com/en/articles/chemical-tracking/](https://help.getjobber.com/en/articles/chemical-tracking/) |
| S033 | client balance summary report | [https://help.getjobber.com/en/articles/client-balance-summary-report/](https://help.getjobber.com/en/articles/client-balance-summary-report/) |
| S034 | client basics | [https://help.getjobber.com/en/articles/client-basics/](https://help.getjobber.com/en/articles/client-basics/) |
| S035 | Client billing history | [https://help.getjobber.com/en/articles/client-billing-history/](https://help.getjobber.com/en/articles/client-billing-history/) |
| S036 | client communications report | [https://help.getjobber.com/en/articles/client-communications-report/](https://help.getjobber.com/en/articles/client-communications-report/) |
| S037 | Client document settings | [https://help.getjobber.com/en/articles/client-document-settings/](https://help.getjobber.com/en/articles/client-document-settings/) |
| S038 | Client hub settings | [https://help.getjobber.com/en/articles/client-hub-settings/](https://help.getjobber.com/en/articles/client-hub-settings/) |
| S039 | client re engagement report | [https://help.getjobber.com/en/articles/client-re-engagement-report/](https://help.getjobber.com/en/articles/client-re-engagement-report/) |
| S040 | clients report | [https://help.getjobber.com/en/articles/clients-report/](https://help.getjobber.com/en/articles/clients-report/) |
| S041 | company settings | [https://help.getjobber.com/en/articles/company-settings/](https://help.getjobber.com/en/articles/company-settings/) |
| S042 | confirm payroll | [https://help.getjobber.com/en/articles/confirm-payroll/](https://help.getjobber.com/en/articles/confirm-payroll/) |
| S043 | Connect Jobber to AI assistants | [https://help.getjobber.com/en/articles/connect-jobber-to-ai-assistants/](https://help.getjobber.com/en/articles/connect-jobber-to-ai-assistants/) |
| S044 | Yelp lead intake | [https://help.getjobber.com/en/articles/connect-yelp-leads-to-jobber/](https://help.getjobber.com/en/articles/connect-yelp-leads-to-jobber/) |
| S045 | create a custom report with jobber ai | [https://help.getjobber.com/en/articles/create-a-custom-report-with-jobber-ai/](https://help.getjobber.com/en/articles/create-a-custom-report-with-jobber-ai/) |
| S046 | create a recurring job | [https://help.getjobber.com/en/articles/create-a-recurring-job/](https://help.getjobber.com/en/articles/create-a-recurring-job/) |
| S047 | crew scheduling | [https://help.getjobber.com/en/articles/crew-scheduling/](https://help.getjobber.com/en/articles/crew-scheduling/) |
| S048 | Custom automation builder | [https://help.getjobber.com/en/articles/custom-automation-builder/](https://help.getjobber.com/en/articles/custom-automation-builder/) |
| S049 | custom fields | [https://help.getjobber.com/en/articles/custom-fields/](https://help.getjobber.com/en/articles/custom-fields/) |
| S050 | day sheets | [https://help.getjobber.com/en/articles/day-sheets/](https://help.getjobber.com/en/articles/day-sheets/) |
| S051 | Dedicated phone number | [https://help.getjobber.com/en/articles/dedicated-phone-number/](https://help.getjobber.com/en/articles/dedicated-phone-number/) |
| S052 | delete log report | [https://help.getjobber.com/en/articles/delete-log-report/](https://help.getjobber.com/en/articles/delete-log-report/) |
| S053 | Deposits on quotes | [https://help.getjobber.com/en/articles/deposits-on-quotes/](https://help.getjobber.com/en/articles/deposits-on-quotes/) |
| S054 | Developer Center | [https://help.getjobber.com/en/articles/developer-center/](https://help.getjobber.com/en/articles/developer-center/) |
| S055 | Discounts | [https://help.getjobber.com/en/articles/discounts/](https://help.getjobber.com/en/articles/discounts/) |
| S056 | emails and text messages settings | [https://help.getjobber.com/en/articles/emails-and-text-messages-settings/](https://help.getjobber.com/en/articles/emails-and-text-messages-settings/) |
| S057 | expenses in the jobber app | [https://help.getjobber.com/en/articles/expenses-in-the-jobber-app/](https://help.getjobber.com/en/articles/expenses-in-the-jobber-app/) |
| S058 | expenses | [https://help.getjobber.com/en/articles/expenses/](https://help.getjobber.com/en/articles/expenses/) |
| S059 | export client information | [https://help.getjobber.com/en/articles/export-client-information/](https://help.getjobber.com/en/articles/export-client-information/) |
| S060 | export your data from jobber | [https://help.getjobber.com/en/articles/export-your-data-from-jobber/](https://help.getjobber.com/en/articles/export-your-data-from-jobber/) |
| S061 | Files and media library | [https://help.getjobber.com/en/articles/files-and-media-library/](https://help.getjobber.com/en/articles/files-and-media-library/) |
| S062 | fleetsharp tracker devices | [https://help.getjobber.com/en/articles/fleetsharp-tracker-devices/](https://help.getjobber.com/en/articles/fleetsharp-tracker-devices/) |
| S063 | franchise | [https://help.getjobber.com/en/articles/franchising-adding-another-account/](https://help.getjobber.com/en/articles/franchising-adding-another-account/) |
| S064 | gps waypoint tracking | [https://help.getjobber.com/en/articles/gps-waypoint-tracking/](https://help.getjobber.com/en/articles/gps-waypoint-tracking/) |
| S065 | how do i permanently close my account | [https://help.getjobber.com/en/articles/how-do-i-permanently-close-my-account/](https://help.getjobber.com/en/articles/how-do-i-permanently-close-my-account/) |
| S066 | How items sync between Jobber and QuickBooks Online: New QuickBooks integration | [https://help.getjobber.com/en/articles/how-items-sync-between-jobber-and-quickbooks-online-new-quickbooks-integration/](https://help.getjobber.com/en/articles/how-items-sync-between-jobber-and-quickbooks-online-new-quickbooks-integration/) |
| S067 | How items sync between Jobber and QuickBooks Online (legacy) | [https://help.getjobber.com/en/articles/how-items-sync-between-jobber-and-quickbooks-online/](https://help.getjobber.com/en/articles/how-items-sync-between-jobber-and-quickbooks-online/) |
| S068 | How Jobber Payments fees and payouts sync to QuickBooks Online | [https://help.getjobber.com/en/articles/how-jobber-payments-fees-and-payouts-sync-to-quickbooks-online/](https://help.getjobber.com/en/articles/how-jobber-payments-fees-and-payouts-sync-to-quickbooks-online/) |
| S069 | How to collect payment on an invoice | [https://help.getjobber.com/en/articles/how-to-collect-payment-on-an-invoice/](https://help.getjobber.com/en/articles/how-to-collect-payment-on-an-invoice/) |
| S070 | How to connect Jobber and QuickBooks Online: New QuickBooks integration | [https://help.getjobber.com/en/articles/how-to-connect-jobber-and-quickbooks-online-new-quickbooks-integration/](https://help.getjobber.com/en/articles/how-to-connect-jobber-and-quickbooks-online-new-quickbooks-integration/) |
| S071 | How to get help | [https://help.getjobber.com/en/articles/how-to-get-help/](https://help.getjobber.com/en/articles/how-to-get-help/) |
| S072 | how to measure property distance and size | [https://help.getjobber.com/en/articles/how-to-measure-property-distance-and-size/](https://help.getjobber.com/en/articles/how-to-measure-property-distance-and-size/) |
| S073 | how to route | [https://help.getjobber.com/en/articles/how-to-route/](https://help.getjobber.com/en/articles/how-to-route/) |
| S074 | subscribe | [https://help.getjobber.com/en/articles/how-to-subscribe/](https://help.getjobber.com/en/articles/how-to-subscribe/) |
| S075 | import clients | [https://help.getjobber.com/en/articles/import-clients/](https://help.getjobber.com/en/articles/import-clients/) |
| S076 | Import invoices | [https://help.getjobber.com/en/articles/import-invoices/](https://help.getjobber.com/en/articles/import-invoices/) |
| S077 | import jobs | [https://help.getjobber.com/en/articles/import-jobs/](https://help.getjobber.com/en/articles/import-jobs/) |
| S078 | Import quotes | [https://help.getjobber.com/en/articles/import-quotes/](https://help.getjobber.com/en/articles/import-quotes/) |
| S079 | insights dashboard | [https://help.getjobber.com/en/articles/insights-dashboard/](https://help.getjobber.com/en/articles/insights-dashboard/) |
| S080 | Instant payouts | [https://help.getjobber.com/en/articles/instant-payouts/](https://help.getjobber.com/en/articles/instant-payouts/) |
| S081 | Invoice basics | [https://help.getjobber.com/en/articles/invoice-basics/](https://help.getjobber.com/en/articles/invoice-basics/) |
| S082 | invoice tracking jobber central | [https://help.getjobber.com/en/articles/invoice-tracking-jobber-central/](https://help.getjobber.com/en/articles/invoice-tracking-jobber-central/) |
| S083 | Invoices in the Jobber app | [https://help.getjobber.com/en/articles/invoices-in-the-jobber-app/](https://help.getjobber.com/en/articles/invoices-in-the-jobber-app/) |
| S084 | Invoices list page and key metrics | [https://help.getjobber.com/en/articles/invoices-list-page-and-key-metrics/](https://help.getjobber.com/en/articles/invoices-list-page-and-key-metrics/) |
| S085 | invoices report | [https://help.getjobber.com/en/articles/invoices-report/](https://help.getjobber.com/en/articles/invoices-report/) |
| S086 | job basics | [https://help.getjobber.com/en/articles/job-basics/](https://help.getjobber.com/en/articles/job-basics/) |
| S087 | job costing | [https://help.getjobber.com/en/articles/job-costing/](https://help.getjobber.com/en/articles/job-costing/) |
| S088 | Job follow-ups | [https://help.getjobber.com/en/articles/job-follow-ups/](https://help.getjobber.com/en/articles/job-follow-ups/) |
| S089 | Job Showcase \| Marketing Tools | [https://help.getjobber.com/en/articles/job-showcase-marketing-tools/](https://help.getjobber.com/en/articles/job-showcase-marketing-tools/) |
| S090 | Jobber AI voice and chat (beta) | [https://help.getjobber.com/en/articles/jobber-ai-voice-and-chat-beta/](https://help.getjobber.com/en/articles/jobber-ai-voice-and-chat-beta/) |
| S091 | Angi lead intake | [https://help.getjobber.com/en/articles/jobber-and-angi-leads-integration/](https://help.getjobber.com/en/articles/jobber-and-angi-leads-integration/) |
| S092 | Azuga fleet integration | [https://help.getjobber.com/en/articles/jobber-and-azuga-fleet-integration/](https://help.getjobber.com/en/articles/jobber-and-azuga-fleet-integration/) |
| S093 | Broadly review integration | [https://help.getjobber.com/en/articles/jobber-and-broadly-integration/](https://help.getjobber.com/en/articles/jobber-and-broadly-integration/) |
| S094 | CallRail integration | [https://help.getjobber.com/en/articles/jobber-and-callrail-integration/](https://help.getjobber.com/en/articles/jobber-and-callrail-integration/) |
| S095 | CompanyCam integration | [https://help.getjobber.com/en/articles/jobber-and-companycam-integration/](https://help.getjobber.com/en/articles/jobber-and-companycam-integration/) |
| S096 | DocuSign integration | [https://help.getjobber.com/en/articles/jobber-and-docusign-integration/](https://help.getjobber.com/en/articles/jobber-and-docusign-integration/) |
| S097 | Eagleview measurement integration | [https://help.getjobber.com/en/articles/jobber-and-eagleview-integration/](https://help.getjobber.com/en/articles/jobber-and-eagleview-integration/) |
| S098 | FleetSharp live tracking | [https://help.getjobber.com/en/articles/jobber-and-fleetsharp-gps-tracking-integration/](https://help.getjobber.com/en/articles/jobber-and-fleetsharp-gps-tracking-integration/) |
| S099 | Force fleet integration | [https://help.getjobber.com/en/articles/jobber-and-force-fleet-tracking/](https://help.getjobber.com/en/articles/jobber-and-force-fleet-tracking/) |
| S100 | Jobber and Fundbox integration | [https://help.getjobber.com/en/articles/jobber-and-fundbox-integration/](https://help.getjobber.com/en/articles/jobber-and-fundbox-integration/) |
| S101 | Jobber and Google Local Services Ads | [https://help.getjobber.com/en/articles/jobber-and-googles-local-services-ads/](https://help.getjobber.com/en/articles/jobber-and-googles-local-services-ads/) |
| S102 | jobber and gusto integration | [https://help.getjobber.com/en/articles/jobber-and-gusto-integration/](https://help.getjobber.com/en/articles/jobber-and-gusto-integration/) |
| S103 | Hatch communication integration | [https://help.getjobber.com/en/articles/jobber-and-hatch-integration/](https://help.getjobber.com/en/articles/jobber-and-hatch-integration/) |
| S104 | LoyalAs referral integration | [https://help.getjobber.com/en/articles/jobber-and-loyalas-integration/](https://help.getjobber.com/en/articles/jobber-and-loyalas-integration/) |
| S105 | Mailchimp audience sync | [https://help.getjobber.com/en/articles/jobber-and-mailchimp-integration/](https://help.getjobber.com/en/articles/jobber-and-mailchimp-integration/) |
| S106 | NiceJob Sites/Convert integration | [https://help.getjobber.com/en/articles/jobber-and-nicejob-convert-websites/](https://help.getjobber.com/en/articles/jobber-and-nicejob-convert-websites/) |
| S107 | NiceJob Reviews and Referrals | [https://help.getjobber.com/en/articles/jobber-and-nicejob-reviews-and-referrals/](https://help.getjobber.com/en/articles/jobber-and-nicejob-reviews-and-referrals/) |
| S108 | Quo call sync | [https://help.getjobber.com/en/articles/jobber-and-quo-integration/](https://help.getjobber.com/en/articles/jobber-and-quo-integration/) |
| S109 | ResponsiBid quoting and CrewCal | [https://help.getjobber.com/en/articles/jobber-and-responsibid-integration/](https://help.getjobber.com/en/articles/jobber-and-responsibid-integration/) |
| S110 | SendJim direct-mail integration | [https://help.getjobber.com/en/articles/jobber-and-sendjim-integration/](https://help.getjobber.com/en/articles/jobber-and-sendjim-integration/) |
| S111 | Jobber and the Home Depot integration | [https://help.getjobber.com/en/articles/jobber-and-the-home-depot-integration/](https://help.getjobber.com/en/articles/jobber-and-the-home-depot-integration/) |
| S112 | Thumbtack lead intake | [https://help.getjobber.com/en/articles/jobber-and-thumbtack-integration/](https://help.getjobber.com/en/articles/jobber-and-thumbtack-integration/) |
| S113 | Jobber and Wisetack consumer financing integration | [https://help.getjobber.com/en/articles/jobber-and-wisetack-consumer-financing-integration/](https://help.getjobber.com/en/articles/jobber-and-wisetack-consumer-financing-integration/) |
| S114 | Jobber and Xero integration | [https://help.getjobber.com/en/articles/jobber-and-xero-integration/](https://help.getjobber.com/en/articles/jobber-and-xero-integration/) |
| S115 | Zapier integration | [https://help.getjobber.com/en/articles/jobber-and-zapier-integration/](https://help.getjobber.com/en/articles/jobber-and-zapier-integration/) |
| S116 | jobber app basics | [https://help.getjobber.com/en/articles/jobber-app-basics/](https://help.getjobber.com/en/articles/jobber-app-basics/) |
| S117 | jobber bookkeeping | [https://help.getjobber.com/en/articles/jobber-bookkeeping/](https://help.getjobber.com/en/articles/jobber-bookkeeping/) |
| S118 | Jobber Capital | [https://help.getjobber.com/en/articles/jobber-capital/](https://help.getjobber.com/en/articles/jobber-capital/) |
| S119 | Jobber Card Reader | [https://help.getjobber.com/en/articles/jobber-card-reader/](https://help.getjobber.com/en/articles/jobber-card-reader/) |
| S120 | jobber central basics jobber central | [https://help.getjobber.com/en/articles/jobber-central-basics-jobber-central/](https://help.getjobber.com/en/articles/jobber-central-basics-jobber-central/) |
| S121 | jobber labs | [https://help.getjobber.com/en/articles/jobber-labs/](https://help.getjobber.com/en/articles/jobber-labs/) |
| S122 | Jobber Money | [https://help.getjobber.com/en/articles/jobber-money/](https://help.getjobber.com/en/articles/jobber-money/) |
| S123 | Jobber Payments basics | [https://help.getjobber.com/en/articles/jobber-payments-basics/](https://help.getjobber.com/en/articles/jobber-payments-basics/) |
| S124 | Jobber Payments disputes | [https://help.getjobber.com/en/articles/jobber-payments-disputes/](https://help.getjobber.com/en/articles/jobber-payments-disputes/) |
| S125 | Jobber Payments refunds | [https://help.getjobber.com/en/articles/jobber-payments-refunds/](https://help.getjobber.com/en/articles/jobber-payments-refunds/) |
| S126 | Jobber Payments reports | [https://help.getjobber.com/en/articles/jobber-payments-reports/](https://help.getjobber.com/en/articles/jobber-payments-reports/) |
| S127 | lead funnel jobber central | [https://help.getjobber.com/en/articles/lead-funnel-jobber-central/](https://help.getjobber.com/en/articles/lead-funnel-jobber-central/) |
| S128 | lead management | [https://help.getjobber.com/en/articles/lead-management/](https://help.getjobber.com/en/articles/lead-management/) |
| S129 | lead source report | [https://help.getjobber.com/en/articles/lead-source-report/](https://help.getjobber.com/en/articles/lead-source-report/) |
| S130 | lead sources jobber central | [https://help.getjobber.com/en/articles/lead-sources-jobber-central/](https://help.getjobber.com/en/articles/lead-sources-jobber-central/) |
| S131 | Let clients pay by scanning a check | [https://help.getjobber.com/en/articles/let-clients-pay-by-scanning-a-check/](https://help.getjobber.com/en/articles/let-clients-pay-by-scanning-a-check/) |
| S132 | Line item images on quotes | [https://help.getjobber.com/en/articles/line-item-images-on-quotes/](https://help.getjobber.com/en/articles/line-item-images-on-quotes/) |
| S133 | location timers in the jobber app | [https://help.getjobber.com/en/articles/location-timers-in-the-jobber-app/](https://help.getjobber.com/en/articles/location-timers-in-the-jobber-app/) |
| S134 | manage team members and seats | [https://help.getjobber.com/en/articles/manage-team-members-and-seats/](https://help.getjobber.com/en/articles/manage-team-members-and-seats/) |
| S135 | Manage your Google Business Profile in Jobber | [https://help.getjobber.com/en/articles/manage-your-google-business-profile/](https://help.getjobber.com/en/articles/manage-your-google-business-profile/) |
| S136 | Marketing Dashboard \| Marketing Tools | [https://help.getjobber.com/en/articles/marketing-dashboard-marketing-tools/](https://help.getjobber.com/en/articles/marketing-dashboard-marketing-tools/) |
| S137 | Marketing focus \| Marketing Tools | [https://help.getjobber.com/en/articles/marketing-focus-marketing-tools/](https://help.getjobber.com/en/articles/marketing-focus-marketing-tools/) |
| S138 | Marketing performance \| Marketing Tools | [https://help.getjobber.com/en/articles/marketing-performance-marketing-tools/](https://help.getjobber.com/en/articles/marketing-performance-marketing-tools/) |
| S139 | Marketing Plan \| Marketing Tools | [https://help.getjobber.com/en/articles/marketing-plan-marketing-tools/](https://help.getjobber.com/en/articles/marketing-plan-marketing-tools/) |
| S140 | Markups on quotes | [https://help.getjobber.com/en/articles/markups-on-quotes/](https://help.getjobber.com/en/articles/markups-on-quotes/) |
| S141 | merge duplicate clients | [https://help.getjobber.com/en/articles/merge-duplicate-clients/](https://help.getjobber.com/en/articles/merge-duplicate-clients/) |
| S142 | new schedule | [https://help.getjobber.com/en/articles/new-schedule/](https://help.getjobber.com/en/articles/new-schedule/) |
| S143 | notes and attachments in the jobber app | [https://help.getjobber.com/en/articles/notes-and-attachments-in-the-jobber-app/](https://help.getjobber.com/en/articles/notes-and-attachments-in-the-jobber-app/) |
| S144 | notes and attachments | [https://help.getjobber.com/en/articles/notes-and-attachments/](https://help.getjobber.com/en/articles/notes-and-attachments/) |
| S145 | On my way text messages in the Jobber app | [https://help.getjobber.com/en/articles/on-my-way-text-messages-in-the-jobber-app/](https://help.getjobber.com/en/articles/on-my-way-text-messages-in-the-jobber-app/) |
| S146 | one off jobs report | [https://help.getjobber.com/en/articles/one-off-jobs-report/](https://help.getjobber.com/en/articles/one-off-jobs-report/) |
| S147 | online booking | [https://help.getjobber.com/en/articles/online-booking/](https://help.getjobber.com/en/articles/online-booking/) |
| S148 | Optional line items on quotes | [https://help.getjobber.com/en/articles/optional-line-items-on-quotes/](https://help.getjobber.com/en/articles/optional-line-items-on-quotes/) |
| S149 | Payment integrations | [https://help.getjobber.com/en/articles/payment-integrations/](https://help.getjobber.com/en/articles/payment-integrations/) |
| S150 | Payments list page and key metrics | [https://help.getjobber.com/en/articles/payments-list-page-and-key-metrics/](https://help.getjobber.com/en/articles/payments-list-page-and-key-metrics/) |
| S151 | products and services report | [https://help.getjobber.com/en/articles/products-and-services-report/](https://help.getjobber.com/en/articles/products-and-services-report/) |
| S152 | Payment schedules and progress invoicing | [https://help.getjobber.com/en/articles/progress-invoicing/](https://help.getjobber.com/en/articles/progress-invoicing/) |
| S153 | projected income report | [https://help.getjobber.com/en/articles/projected-income-report/](https://help.getjobber.com/en/articles/projected-income-report/) |
| S154 | properties | [https://help.getjobber.com/en/articles/properties/](https://help.getjobber.com/en/articles/properties/) |
| S155 | Quote approvals | [https://help.getjobber.com/en/articles/quote-approvals/](https://help.getjobber.com/en/articles/quote-approvals/) |
| S156 | Quote basics | [https://help.getjobber.com/en/articles/quote-basics/](https://help.getjobber.com/en/articles/quote-basics/) |
| S157 | Quote templates | [https://help.getjobber.com/en/articles/quote-templates/](https://help.getjobber.com/en/articles/quote-templates/) |
| S158 | quote tracking jobber central | [https://help.getjobber.com/en/articles/quote-tracking-jobber-central/](https://help.getjobber.com/en/articles/quote-tracking-jobber-central/) |
| S159 | Quotes in the Jobber app | [https://help.getjobber.com/en/articles/quotes-in-the-jobber-app/](https://help.getjobber.com/en/articles/quotes-in-the-jobber-app/) |
| S160 | quotes report | [https://help.getjobber.com/en/articles/quotes-report/](https://help.getjobber.com/en/articles/quotes-report/) |
| S161 | Quoting on the Grow plan | [https://help.getjobber.com/en/articles/quoting-on-the-grow-plan/](https://help.getjobber.com/en/articles/quoting-on-the-grow-plan/) |
| S162 | Receptionist–powered by Jobber AI | [https://help.getjobber.com/en/articles/receptionistpowered-by-jobber-ai/](https://help.getjobber.com/en/articles/receptionistpowered-by-jobber-ai/) |
| S163 | recurring jobs report | [https://help.getjobber.com/en/articles/recurring-jobs-report/](https://help.getjobber.com/en/articles/recurring-jobs-report/) |
| S164 | referrals in client hub | [https://help.getjobber.com/en/articles/referrals-in-client-hub/](https://help.getjobber.com/en/articles/referrals-in-client-hub/) |
| S165 | Referrals \| Marketing Tools | [https://help.getjobber.com/en/articles/referrals-marketing-tools/](https://help.getjobber.com/en/articles/referrals-marketing-tools/) |
| S166 | Reminders on the schedule | [https://help.getjobber.com/en/articles/reminders-on-the-schedule/](https://help.getjobber.com/en/articles/reminders-on-the-schedule/) |
| S167 | Report scheduler app | [https://help.getjobber.com/en/articles/report-scheduler-app/](https://help.getjobber.com/en/articles/report-scheduler-app/) |
| S168 | reports basics | [https://help.getjobber.com/en/articles/reports-basics/](https://help.getjobber.com/en/articles/reports-basics/) |
| S169 | request basics | [https://help.getjobber.com/en/articles/request-basics/](https://help.getjobber.com/en/articles/request-basics/) |
| S170 | requests and bookings settings | [https://help.getjobber.com/en/articles/requests-and-bookings-settings/](https://help.getjobber.com/en/articles/requests-and-bookings-settings/) |
| S171 | revenue goals | [https://help.getjobber.com/en/articles/revenue-goals/](https://help.getjobber.com/en/articles/revenue-goals/) |
| S172 | reviews jobber central | [https://help.getjobber.com/en/articles/reviews-jobber-central/](https://help.getjobber.com/en/articles/reviews-jobber-central/) |
| S173 | Reviews \| Marketing Tools | [https://help.getjobber.com/en/articles/reviews-marketing-tools/](https://help.getjobber.com/en/articles/reviews-marketing-tools/) |
| S174 | route optimization new schedule | [https://help.getjobber.com/en/articles/route-optimization-new-schedule/](https://help.getjobber.com/en/articles/route-optimization-new-schedule/) |
| S175 | royalty management jobber central | [https://help.getjobber.com/en/articles/royalty-management-jobber-central/](https://help.getjobber.com/en/articles/royalty-management-jobber-central/) |
| S176 | Sales pipeline | [https://help.getjobber.com/en/articles/sales-pipeline/](https://help.getjobber.com/en/articles/sales-pipeline/) |
| S177 | Salesperson performance | [https://help.getjobber.com/en/articles/salesperson-performance/](https://help.getjobber.com/en/articles/salesperson-performance/) |
| S178 | schedule an assessment | [https://help.getjobber.com/en/articles/schedule-an-assessment/](https://help.getjobber.com/en/articles/schedule-an-assessment/) |
| S179 | schedule in the jobber app | [https://help.getjobber.com/en/articles/schedule-in-the-jobber-app/](https://help.getjobber.com/en/articles/schedule-in-the-jobber-app/) |
| S180 | schedule overview new schedule | [https://help.getjobber.com/en/articles/schedule-overview-new-schedule/](https://help.getjobber.com/en/articles/schedule-overview-new-schedule/) |
| S181 | Security and passwords | [https://help.getjobber.com/en/articles/security-passwords/](https://help.getjobber.com/en/articles/security-passwords/) |
| S182 | Send a general email | [https://help.getjobber.com/en/articles/send-a-general-email/](https://help.getjobber.com/en/articles/send-a-general-email/) |
| S183 | Set invoice payment terms | [https://help.getjobber.com/en/articles/set-invoice-payment-terms/](https://help.getjobber.com/en/articles/set-invoice-payment-terms/) |
| S184 | Set up a custom domain for your website | [https://help.getjobber.com/en/articles/set-up-a-custom-domain-for-your-website-marketing-tools/](https://help.getjobber.com/en/articles/set-up-a-custom-domain-for-your-website-marketing-tools/) |
| S185 | set up and approve pay periods | [https://help.getjobber.com/en/articles/set-up-and-approve-pay-periods/](https://help.getjobber.com/en/articles/set-up-and-approve-pay-periods/) |
| S186 | set up overtime rules | [https://help.getjobber.com/en/articles/set-up-overtime-rules/](https://help.getjobber.com/en/articles/set-up-overtime-rules/) |
| S187 | Social Posting \| Marketing Tools | [https://help.getjobber.com/en/articles/social-posting-marketing-tools/](https://help.getjobber.com/en/articles/social-posting-marketing-tools/) |
| S188 | spanish language in jobber faq | [https://help.getjobber.com/en/articles/spanish-language-in-jobber-faq/](https://help.getjobber.com/en/articles/spanish-language-in-jobber-faq/) |
| S189 | supplier invoice scanning | [https://help.getjobber.com/en/articles/supplier-invoice-scanning/](https://help.getjobber.com/en/articles/supplier-invoice-scanning/) |
| S190 | tags | [https://help.getjobber.com/en/articles/tags/](https://help.getjobber.com/en/articles/tags/) |
| S191 | Tap to Pay | [https://help.getjobber.com/en/articles/tap-to-pay/](https://help.getjobber.com/en/articles/tap-to-pay/) |
| S192 | tax settings | [https://help.getjobber.com/en/articles/tax-settings/](https://help.getjobber.com/en/articles/tax-settings/) |
| S193 | taxation report | [https://help.getjobber.com/en/articles/taxation-report/](https://help.getjobber.com/en/articles/taxation-report/) |
| S194 | team productivity report | [https://help.getjobber.com/en/articles/team-productivity-report/](https://help.getjobber.com/en/articles/team-productivity-report/) |
| S195 | The Connect plan | [https://help.getjobber.com/en/articles/the-connect-plan/](https://help.getjobber.com/en/articles/the-connect-plan/) |
| S196 | the core plan | [https://help.getjobber.com/en/articles/the-core-plan/](https://help.getjobber.com/en/articles/the-core-plan/) |
| S197 | The Plus plan | [https://help.getjobber.com/en/articles/the-plus-plan/](https://help.getjobber.com/en/articles/the-plus-plan/) |
| S198 | timers and timesheets in the jobber app | [https://help.getjobber.com/en/articles/timers-and-timesheets-in-the-jobber-app/](https://help.getjobber.com/en/articles/timers-and-timesheets-in-the-jobber-app/) |
| S199 | timesheets | [https://help.getjobber.com/en/articles/timesheets/](https://help.getjobber.com/en/articles/timesheets/) |
| S200 | Tip collection with Jobber Payments | [https://help.getjobber.com/en/articles/tip-collection-with-jobber-payments/](https://help.getjobber.com/en/articles/tip-collection-with-jobber-payments/) |
| S201 | track time categories and breaks | [https://help.getjobber.com/en/articles/track-time-categories-and-breaks/](https://help.getjobber.com/en/articles/track-time-categories-and-breaks/) |
| S202 | Two-step verification | [https://help.getjobber.com/en/articles/two-step-verification/](https://help.getjobber.com/en/articles/two-step-verification/) |
| S203 | Two-way text messaging | [https://help.getjobber.com/en/articles/two-way-text-messaging/](https://help.getjobber.com/en/articles/two-way-text-messaging/) |
| S204 | use jobber with apple carplay and android auto | [https://help.getjobber.com/en/articles/use-jobber-with-apple-carplay-and-android-auto/](https://help.getjobber.com/en/articles/use-jobber-with-apple-carplay-and-android-auto/) |
| S205 | use the jobber app offline | [https://help.getjobber.com/en/articles/use-the-jobber-app-offline/](https://help.getjobber.com/en/articles/use-the-jobber-app-offline/) |
| S206 | user permissions | [https://help.getjobber.com/en/articles/user-permissions/](https://help.getjobber.com/en/articles/user-permissions/) |
| S207 | View client messages in Comms | [https://help.getjobber.com/en/articles/view-client-messages-in-comms/](https://help.getjobber.com/en/articles/view-client-messages-in-comms/) |
| S208 | view property enrichment data | [https://help.getjobber.com/en/articles/view-property-enrichment-data/](https://help.getjobber.com/en/articles/view-property-enrichment-data/) |
| S209 | visits report | [https://help.getjobber.com/en/articles/visits-report/](https://help.getjobber.com/en/articles/visits-report/) |
| S210 | Website \| Marketing Tools | [https://help.getjobber.com/en/articles/website-marketing-tools/](https://help.getjobber.com/en/articles/website-marketing-tools/) |
| S211 | What do your clients see in client hub? | [https://help.getjobber.com/en/articles/what-do-your-clients-see-in-client-hub/](https://help.getjobber.com/en/articles/what-do-your-clients-see-in-client-hub/) |
| S212 | 79867 simplify inventory tracking with instant access to materials in jobber with ply | [https://productupdates.getjobber.com/79867-simplify-inventory-tracking-with-instant-access-to-materials-in-jobber-with-ply](https://productupdates.getjobber.com/79867-simplify-inventory-tracking-with-instant-access-to-materials-in-jobber-with-ply) |
| S213 | seatprice | [https://www.getjobber.com/comparison/jobber-vs-housecall-pro/](https://www.getjobber.com/comparison/jobber-vs-housecall-pro/) |
| S214 | bookprice | [https://www.getjobber.com/comparison/jobber-vs-quickbooks/](https://www.getjobber.com/comparison/jobber-vs-quickbooks/) |
| S215 | data import terms of service | [https://www.getjobber.com/data-import-terms-of-service/](https://www.getjobber.com/data-import-terms-of-service/) |
| S216 | bookkeeping | [https://www.getjobber.com/features/bookkeeping/](https://www.getjobber.com/features/bookkeeping/) |
| S217 | Jobber pricing | [https://www.getjobber.com/pricing/](https://www.getjobber.com/pricing/) |
| S218 | Security at Jobber | [https://www.getjobber.com/security/](https://www.getjobber.com/security/) |
| S219 | terms of service | [https://www.getjobber.com/terms-of-service/](https://www.getjobber.com/terms-of-service/) |
