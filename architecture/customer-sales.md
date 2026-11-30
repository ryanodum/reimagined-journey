# Customer and sales architecture

Areas 01–05 share a customer identity from first inquiry through signed work. The account owns the client. A property belongs to one client. Contacts can serve more than one property of the same client. Separate billing details, contact methods and contact preferences survive changes to the service address.

| Domain boundary | Authoritative records | Consistency boundary |
| --- | --- | --- |
| Customer directory | clients, properties, contacts, contact_methods, property_contacts, custom_field_values | A client or property merge locks the two records in stable ID order. |
| Intake and online booking | booking_forms, booking_form_versions, booking_work_windows, requests, assessments, requested_services | A publication seals its question definitions. An accepted booking commits the request, assignment, downstream work and events together. |
| Client Hub | portal_grants, portal_sessions, portal_settings, appointment_confirmations, portal_change_requests, hub_referral_links | A session identifies exactly one client, with a verified contact grant or a staff delegate. Document and mutation authorization also run on the server. |
| Quoting | quotes, quote_sections, quote_lines, quote_revisions, quote_signatures, quote_deliveries | Delivery and approval take a row lock and compare the client-supplied revision. Each delivery refers to an immutable snapshot. |
| Pricebook | catalog_items, assembly_components, quote_assembly_costs | A service quotation freezes component quantities, labor rates and markups when the line is created. |
| Pipeline | pipeline_opportunities, pipeline_stages, pipeline_stage_events, opportunity_tasks | Request and quote references are each unique per tenant. A retry updates the existing card. |

## Identity, deduplication and merges

Normalize email and phone at ingress while retaining contact labels. Search tenant-local exact phone or email plus name, property and billing address to show candidate matches. A public form never reveals a match to another customer's record. Link only after verified contact ownership or staff review. Store the original inbound source and all five UTM fields in the same transaction as submission. Approval of a quote, creation of a job or delivery of an invoice stamps conversion once. Imported customers enter the converted state.

The merge command checks actor scope and current revisions before locking both records. Move relationships transactionally, deduplicate join rows and retain the retired ID as an alias for audited work. Posted journals, payment attempts and signed revisions retain their original identity. The merged timeline includes aliased history. Revoke the retired client's hub grants, prevent traversal from its tokens to the primary client, and retire the secondary payment methods and ACH consent from future collection without rebinding provider credentials. Record outstanding connector cleanup for staff. A property merge can only join siblings under the same client.

Forward-only custom fields use a typed definition and typed value column with a database reference to the destination entity. Copy the permitted value at conversion and retain the source value ID. Portal, PDF and report serializers independently test visibility. Never expose an internal value by hiding it only in a browser component.

## Booking and appointments

Publish immutable form snapshots, including labels, question types, service price and duration rules, and page order. The submission names the version the customer saw. Verify required answers, option membership and media content during finalization. Enforce the decimal 10 MB image ceiling and ten images across the entire submission. Recompute service quantities, durations and prices from the selected version. A tariff or availability change subsequent to preview requires a fresh confirmation when it affects the submitted terms.

1. Resolve the tenant and current public form from the host plus slug. Run server-side polygon coverage against the confirmed geocode using ST_Covers, including the boundary.
2. Expand working windows and local lead-time rules in the form's IANA time zone. Resolve local times to UTC. Enumerate valid instants during clock changes and distinguish repeated wall-clock times by UTC offset.
3. Query the selected members' timed visits and tasks, travel time from the prior stop and travel time to the next stop. Events do not reduce availability. Rank feasible results by incremental driving time. Use the same travel estimator in dispatch and booking, with a distinct entitlement for staff Find a Time.
4. Lock the eligible member row before committing attendance. All timed booking and dispatch writers acquire those same member locks in ascending ID order before testing overlap. Recompute availability under the lock, choose among equally eligible staff and insert work using a submission idempotency key. A stale slot yields a new choice list.
5. An assessment waits for approval when configured. A direct service booking creates a one-off job and visit. Commit office and customer notifications through the outbox; delivery retries never create another appointment.

Upcoming appointments sort by instant and ID and cap at five within five years. Past history paginates five at a time with a stable cursor. Confirmation keys include calendar revision, preserving confirmation history across rescheduling. Change requests for client details and appointments keep the current record in force until an authorized staff member approves.

## Portal authorization

Issue opaque document tokens and store a digest. Redeem over TLS into a scoped session with a maximum verification age of 336 hours. A returning holder must reverify through their contact channel. Check same tenant, same client, permitted document state and document binding on every fetch and download. Hiding a menu leaves valid direct grants usable. Financial fields, methods and customer uploads use the same ownership checks as top-level documents.

Staff delegates authenticate through a separate principal that applies a read-only restriction to every endpoint, including GraphQL, uploads, payment setup, requests, appointments and quote acceptance. Saving a wallet method creates a provider token via the payment adapter. Selecting a new default and updating its autopay mandate is atomic. Removing the sole autopay card fails before removal at the provider.

Basic referral links resolve the tenant's current published default form at click time. Attribute the request to the referrer without granting marketing reporting, issuing a reward or identifying a referred customer's private records.

## Quotes and commercial calculations

Money uses currency-qualified minor units. Quantities and rates use decimal arithmetic. Multiply quantities by unit prices at full precision and round extended amounts once to the currency scale using the finance service's rounding rule. Tax bases and tax group overrides follow the invoicing calculation. Cost, markup and margin are separate. Markup uses cost as the denominator. Margin uses selling price. A zero denominator yields an undefined percentage and retains the original cost and price. A single assembly price sums its rounded material and labor line prices; customer serializers omit internal assembly rows.

On first delivery, materialize a numbered revision with its chosen options, deposit rule, terms, client-visible fields, review attribution, branding and pricing. Re-sending unchanged content may reuse its snapshot. A change to signed content requires a new revision. Approval checks the displayed revision and optional selections under lock, stores final render inputs, binds the signature evidence and signed PDF, and enqueues a staff notification. A stale acceptance challenge receives the new revision for review. The signer may choose a typed or drawn signature. On-site capture uses the same revision and evidence protocol. Conversion copies only selected priced lines and ordered narrative sections, with a read-only reference to line imagery. Gallery, text, template and review authoring share the same model on Android, iOS and web. Grow+ proposal customization and the Marketing entitlement must both pass before embedding reviews. Every plan can author narrative text sections.

An import first validates all row groups, identifying existing clients and recording candidate matches. It stages at most 5,000 input rows and 100 items per quote and writes no customer-visible work until the entire transaction can commit. Each created quote stores its origin transfer. Committing the batch records its row-to-entity mapping and expected revision. Reverting locks every affected aggregate, checks for later edits, signatures, deliveries, deposits or downstream work, and aborts without change if any dependent workflow would be broken. Eligible historical drafts revert together, retaining import history. Historical invoices follow the finance domain's journal reversal rules.

## Pipeline consistency

A request creates one opportunity. A quote converted from that request attaches to the same opportunity. Manually created quotes can open independent opportunities. Distinct system stages carry explicit workflow commands and allowed forward transitions. Custom stages control board presentation. Only a successful system transition can enqueue the corresponding automation using the transition idempotency key. Closing sets the outcome, close instant, reason where applicable, and currency-specific value. Apply identical scope, owner and date predicates to counts, values and win-rate denominator. Closed wins divided by closed wins plus closed losses omits open work. An empty denominator returns no rate.

## Verification scope

The feature mapping has a separate behavioral acceptance criterion for each of the 79 entries. The SQL fixture exercises same-client ownership, tenant separation, lead-source capacity, dropdown typing, sealed quote revisions and signatures, assembly classification/currency, and revision-bound appointment confirmation in a migrated PostgreSQL database. End-to-end delivery, mobile capture, provider authorization and browser flows require the corresponding runtime and acceptance tests.
