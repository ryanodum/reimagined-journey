# Northstar commercial demo

From the repository root, use Node 24, install the workspace dependencies with `pnpm install --frozen-lockfile`, start Docker, and run `npm run dev:demo` in Bash. The launcher migrates a disposable database, builds the five Next.js apps, exports Mobile Web, and prints the sign-in sheet once all eight services are running. On Linux with PostgreSQL 16, PostGIS, pgvector and Redis installed, `FSM_DEMO_NATIVE=1 npm run dev:demo` uses a private local cluster. Ctrl-C removes the database. Restart to restore the starting balances.

Staff sign in with the persona email and password. If the workspace picker appears, select the company for that persona. The default password is `Northstar-Demo-2026`. Set `FSM_DEMO_PASSWORD` before launch to choose another. Use separate browser profiles for office, field, HQ, backoffice and each customer. All amounts below are USD. Check the opening figures before performing the steps that change balances.

| Persona | Default entry point | Sign-in email |
| --- | --- | --- |
| Owner | http://127.0.0.1:3100/today | owner@northstar.example.test |
| Dispatcher | http://127.0.0.1:3100/today | dispatcher@northstar.example.test |
| Estimator | http://127.0.0.1:3100/quotes | estimator@northstar.example.test |
| Field technician | http://127.0.0.1:3180 | tech@northstar.example.test |
| Homeowner | http://127.0.0.1:3106 | sarah.chen@example.test |
| Commercial client | http://127.0.0.1:3106 | ops@harborplaza.example.test |
| Franchise HQ | http://127.0.0.1:3103 | hq@northstar.example.test |
| Bookkeeper | http://127.0.0.1:3105 | books@fieldwork-ops.example.test |
| Support operator | http://127.0.0.1:3105/support | support@fieldwork-ops.example.test |

Customer sign-in starts at the local mailbox. Enter the customer email and demo password, then follow the most recent one-time Client Hub link. For an expired or used link, request another from the portal URL on the sign-in sheet and refresh the mailbox. For the HQ persona, choose **Franchise HQ** if prompted.

## Owner

- [ ] Open **Projects** and select **HP-101, Harbor Plaza mechanical retrofit**. Verify the $10,000 contract, the $4,000 equipment line billed at 50%, and the $6,000 installation line. Open the first draw and its AIA document. Gross work is $2,000, retainage is $200, and the amount due is $1,800.
- [ ] Open the signed conditional progress waiver. The PDF identifies Jo Rivera as signer and $1,800 as the waiver amount. Confirm delivery to Harbor Operations.
- [ ] Open **Workforce → Business units** and include today. Commercial Install has $2,000 invoiced revenue. Residential Service has $200 invoiced and collected, $50 materials and $150 gross profit. Unassigned contains the $199 membership invoice. Total net sales are $2,399 and cash collected is $200.
- [ ] Open **Workforce → Commissions**. The paid hydronic tune-up earned Riley Park $15 on $150 gross profit at 10%.
- [ ] Open **Memberships**. The Comfort Care annual plan is active for Sarah Chen. Enroll another eligible client with a start five days ago and initial billing selected. The new $199 invoice posts today with one cycle against the original start date.
- [ ] Issue a standalone $500 invoice, void it with a reason, then issue its $500 replacement. In the invoice report, filter to this client and date. Both document numbers remain visible. Compared with the report before this step, the effective total rises by $500. An API consumer of `runBuiltInReport` can also check `financialTotals` for effective and voided amounts in each currency.

## Dispatcher

- [ ] Open today's schedule in the Northstar workspace. Find **Furnace warranty service** at Sarah Chen's Burlington property, scheduled for 10:00 Eastern on Riley Park's day.
- [ ] Inspect the customer, property and technician assignment. Move the appointment later on the same day and save. Refresh the schedule and open the field technician's day in a second profile. Both show the new appointment time.
- [ ] Open the inventory workspace. Verify the completed receipt of 24 MERV 13 filters from Champlain Supply, with 18 at Main Warehouse and six on Truck 12 before consumption.

## Estimator

- [ ] Open Sarah Chen's issued quote. Compare Good (furnace repair, $1,650), Better (two-stage furnace, $6,800) and Best (variable-speed heat pump, $12,000). Better is recommended.
- [ ] Preview the customer copy. Select Better and the optional $250 smart thermostat in the homeowner session. The selection totals $7,050 before tax. Check that the other packages are still available until approval.
- [ ] After homeowner approval, refresh the office quote and verify the accepted option and selected add-on against the customer copy.

## Field technician

- [ ] Sign in on Mobile Web with the Northstar technician email and password. Open today's furnace visit and verify the customer, site and required warranty inspection checklist.
- [ ] Record the serial and filter condition on the visit, complete the checklist and sync. In the office job record verify the saved response belongs to the same visit.
- [ ] For the warranty-cost check, open the office **Inventory** stock action as an authorized operator. Choose Truck 12, MERV 13 filter, the furnace job, **Consume**, quantity two, and clear customer billing. Check the truck balance of four, job revenue of $125, material cost of $50 and gross profit of $75 before other costs. The invoice preview still has only the original service line.
- [ ] Consume one more filter with billing selected. The stock balance is three. Job revenue becomes $170, material cost becomes $75, and the added customer line is $45.

## Homeowner

- [ ] Open Sarah's Client Hub link. Verify the Comfort Care invoice of $199 and the paid hydronic tune-up of $200. Open the furnace proposal, approve the chosen option and retain the signed customer copy.
- [ ] Open the company's public website and booking links printed by the launcher. Choose **HVAC diagnostic visit**, select an available slot and submit contact details. Verify the acknowledgement and check the matching request or booking in the staff workspace.

## Commercial client

- [ ] Open Harbor Operations' Client Hub link. Locate the Harbor Plaza draw, verify the $1,800 balance and inspect the delivered lien waiver. Sarah's furnace proposal belongs in her own customer session.
- [ ] Review the draw with the owner. If testing a retainage release, have the owner release $200 from this draw. Verify the $200 release invoice and zero held retainage. Commercial Install still shows $2,000 of sales from the draw and release together.

## Franchise HQ

- [ ] Sign in with the HQ persona email and password and open **Locations**. Verify both **Northstar Mechanical & Plumbing** and **Northstar Westside** appear as accepted locations.
- [ ] Select each location in the financial or invoice report for a range including today. The primary location shows the seeded invoices. Westside starts with no invoiced sales. Switching the filter back restores the primary location's figures.

## Bookkeeper

- [ ] Sign in at the backoffice Books page. Open the assigned **Northstar Mechanical & Plumbing** subscriber. Verify the bookkeeping engagement and its setup state.
- [ ] Inspect current-period activity against the owner's opening figures. The $200 tune-up has a payment. The $1,800 commercial receivable and $200 retainage are separate balances. Include the $199 membership invoice in open customer receivables.

## Support operator

- [ ] Sign in at **Backoffice → Support**. Claim the open standard-queue case **Verify the service schedule for Harbor Plaza**. Verify it becomes assigned to Kim Price.
- [ ] Open the customer-approved read-only preview during the first hour of the demo. The grant covers the schedule. Inspect it, return to the case and verify the access event in case history. An owner can grant fresh consent if the original hour has elapsed.

## Operations

- [ ] Read `/health` and `/ready` on the API origin printed by the launcher. Expect HTTP 200 with `ok` and `ready`, respectively. Each of the five Next.js origins serves `/api/health`. To inspect a worker under orchestration, set `FSM_WORKER_HEARTBEAT_FILE` to a writable file path and check its modification time against twice `FSM_WORKER_DISCOVERY_INTERVAL_MS` (30 seconds by default).
- [ ] For saved-charge recovery, sign in as a staff member authorized for reconciliation and payment recording. Read `GET /v1/payments/uncertain` using the staff bearer token. A fresh demo returns an empty list. An interrupted saved charge appears after an hour. Submit `POST /v1/payments/uncertain/{attemptId}/reconcile` with a UUID `commandId`. Confirm the processor outcome, updated reservation and `saved_charge.reconciled` audit event. Retry the same command to verify the original receipt. The automated regression exercises confirmed absence and successful settlement using the local processor.
