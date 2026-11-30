# Reporting, developer platform and multi-location architecture

## Report definitions

Area 20 has 25 feature IDs. Some describe report tooling and some describe several reports. The following catalog defines 25 built-in report datasets using the report types named across the benchmark. Insights, Goals, Heatmap and the custom builder sit above these datasets.

| Dataset key | Row grain | Date basis and accounting rule | Emailed CSV |
| --- | --- | --- | --- |
| one-off-jobs | One job | Selected creation, scheduled or closed date. Gate cost and margin fields on job costing. | Yes |
| recurring-jobs | One recurring contract | Contract dates with separate visit and billing plans. | Yes |
| visits | One visit | Local service date, completion, assignees and duration. Display fixed contract value separately to avoid multiplying contract revenue by visits. | Yes |
| requests | One request | Received date, assessment and conversion milestones. | Yes |
| clients | One client | Acquisition cohort, UTM, distinct work counts and invoice value. | Yes |
| lead-sources | One acquisition source | First issued invoice per acquired client, deterministic tie breaker on document ID. | Yes |
| reengagement | One client | Last closed job, twelve-month inactivity and separate active-recurring indicator. | Yes |
| checklist-responses | One checklist submission | Submission date, stable question IDs across renamed fields. | Yes |
| timesheets | One time entry | Local worked date, approved duration, payroll and eligible overtime fields. | Yes |
| waypoints | One worker action | Action timestamp and captured precision. Require worker-location permission. | Yes |
| quote-conversion | One quote | Sent cohort, conversion by end of period, deposits and conversion denominator displayed. | Yes |
| products-services | One catalog item | Separate quote-sent, job-scheduled and invoice-sent quantities, values and dates. | Yes |
| invoices | One invoice | Selected created, sent, due or paid date. Net, tax, received tips and outstanding balance. | Yes |
| cash-taxation | One tax component | Payment allocation date and proportional realized tax. Show unallocated cash separately. | Yes |
| accrual-taxation | One tax component | Issued date and tax liability. Display reversals and separately attributed bad debt. | Yes |
| projected-income | One due bucket | Positive outstanding receivables grouped on due date, including overdue invoices. | Yes |
| aged-receivables | One debtor and aging bucket | As-of ledger balance grouped by local days past due. | Yes |
| client-balances | One client and currency | Posted AR and unapplied credits as of the selected ledger date. | Yes |
| communications | One recipient delivery | Sent date, message outcome, previews, sent attachments and latest email open. | Yes |
| team-productivity | One worker | Visit revenue allocated by visit time, equally when no worker recorded visit time. Report general time separately. | Yes |
| job-followups | One follow-up notice | Follow-up send date, delivery and satisfaction response. | Yes |
| expenses | One expense | Incurred date, category, job and signed amount including supplier credits. | Yes |
| payment-transactions | One payment or refund | Effective transaction date, fee and tip displayed separately. | Yes |
| payouts | One settlement batch | Provider settlement date, net transfer and constituent charges, fees and refunds. | Yes |
| deletions | One audited deletion | Deletion time, actor and record summary from the immutable deletion journal. | Yes |

Each dataset has an allowlist of dimensions, selectable columns, joins and date bases. Compile one filtered relation under the current tenant, user, entitlements and column mask. Use that relation for detail, aggregates, geographical bins and export before pagination. The separately labeled account benchmark runs only on explicit selection, with the same permissions and dates. Ratios aggregate their component counts. Money is aggregated per currency. Zero denominators display an undefined rate.

Annual goals accept the current or next year in the tenant timezone. ZIP regions use a versioned PostGIS polygon vintage and a documented boundary tie breaker. Canada and UK use uppercased normalized three-character prefixes. An unlocated bucket reconciles heatmap totals to the scoped invoice dataset.

Every built-in dataset supports date and dimension filters, a column picker and on-demand CSV delivery by email. Persist the selected dataset key, filters, date basis, sort and authorized columns with the export request. Deliver an expiring link and recheck the recipient’s access on retrieval. This contract includes waypoints, both taxation bases, productivity and job follow-ups.

A scheduled report job rechecks its owner's privileges when acquiring the job, when rendering the file and when authorizing retrieval. A private artifact reference expires. Use server-side cursor export, stable sort plus primary-key tie breaker, neutralize spreadsheet formulas on CSV output and use UTF-8 with an explicit header row. Persist failures and delivery receipts. A unique job key includes the schedule and local occurrence with timezone offset.

## Custom reports

The model receives the available semantic schema, column masks and the user's reporting question. Parse its proposal into a read-only projection AST. Allow only registered report relations, vetted scalar or aggregate functions, bounded groupings and bound filter values. Reject access outside this grammar, stacked commands, arbitrary function calls, catalog access, mutations and locking reads. Compile the AST to parameterized SQL. Validate chart fields, series and aggregation against projected output types.

Execute under a non-owner analytics role on read-only tenant views in a read-only transaction. Install statement_timeout and a total wall-clock deadline of 300 seconds including generation. Cache the snapshot with its policy epoch, tenant, owner/visibility, SQL revision, selected columns, row count and cutoff. Recheck permissions on every read, including old artifacts. Only a fully written snapshot becomes current. Deactivation transfers a private report to an active owner or admin in the same transaction. Private snapshots are invalidated on transfer or policy change.

Staff use **Reports → Custom reports** to generate a preview, revise the question and publish privately or to all administrators. The command API exposes `generateCustomReport`, `publishCustomReport` and `refreshReportSnapshot`. Cached result tables show up to 100 pages of 50 rows and display the full result count. Multi-dataset summaries aggregate each dataset at the requested grain before combining measures. Monetary measures carry a currency grouping.

The default local planner accepts report subjects, counts, totals, averages, status and amount filters, ISO date ranges, client or period groupings, and table, bar or line outputs. Set `FSM_CUSTOM_REPORT_MODEL` to `openai`, `anthropic` or `gemini` to use the corresponding configured text rail. The model receives the authorized column catalog and prompt. PostgreSQL evaluates the generated parameterized projection under `fsm_report_reader` in a read-only repeatable-read transaction. Snapshot reads revalidate source grants and return fresh data only after explicit generation or refresh.

## Developer API and connector delivery

Each published GraphQL schema is pinned to an ISO date. Validate against the chosen schema before resolver execution. Reject unsupported dates with a list of available versions. OAuth uses an exact registered redirect URI, expiring single-use authorization code, PKCE S256 and rotating refresh-token families. Intersect requested scopes with application scopes and the approving active user's current account rights. Store token digests and vault references. A grant is checked on every API call, callback dispatch and worker retry. Disabling a member revokes grants, tokens and connector sessions in the deactivation transaction. Lock the app row during consent to serialize the five-paying-account private installation limit.

A single Redis operation trims entries at or before now minus 300 seconds, checks the sorted-set length and reserves estimated query cost in a separate token bucket for the same app/account. Count requests that reach the endpoint and reject work before executing an over-budget query. Estimate expanded aliases, nested cardinalities, bounded connection sizes and resolver weights. Refund unused cost against a bounded maximum. Expose request limit, remaining requests, retry/reset and available/restoring/requested/actual cost in diagnostics. Use a persisted-operation allowlist for privileged internal clients. The simulator uses the same charge function with a deterministic clock.

Outbox deliveries carry an event ID, tenant, source aggregate revision, schema date and timestamp. HMAC-SHA256 covers timestamp and raw body. The receiver validates under a narrow time window, then owns replay protection by provider connection and event ID. Outbound retries sign the same event with the current attempt timestamp. A lease recovers abandoned jobs. Dead-letter entries preserve the payload and error class, and replay retains idempotency. Validate callback destinations against permitted public HTTPS addresses at subscription and connect time, including redirect handling.

The connector contract declares provider, supported commands, auth mechanism, region and event schema. Each command has a typed input/output and idempotency class. OAuth token refresh uses a connection lock and a versioned vault pointer. Streaming adapters expose start, frame, cancel and final receipt. Signed webhook verification precedes parsing and tenant binding. Map errors into throttled with retry interval, transient, permanent, ambiguous completion, or reauthorization required. For ambiguous completion query the remote object before retrying. Workers use per-provider concurrency limits, durable cursors and unique external-object links.

A production adapter must obtain real provider authorization and pass a capability-specific contract test prior to release. The simulator runs on virtual time, retains its own remote state and issues HTTP callbacks through the same receiving path. Fixtures include delayed and out-of-order delivery, duplicated messages, invalid credentials, exhausted stock and provider refusal. A private partner API requires partner onboarding or vendor documentation for production certification. Provider catalog entries and planned tests are design evidence.

MCP serves only an explicit schema of read/search operations, upsert client, upsert property, create request and create quote. A create-quote request accepts no existing object ID. The dispatcher intersects OAuth grant, member policies, scope and fresh tenant entitlement for each tool call. A model cannot choose a tenant or use a generic GraphQL mutation proxy. Both direct agent actions and MCP clients produce per-tool audit records.

## Franchise and royalty accounting

The head office is a separate tenant with its own membership, scopes, reporting projections and accounting currency groups. An existing paid location's owner accepts an invitation while authenticated in the location. Commit the signed acceptance and publish the handoff to the head-office partition. An outbox consumer accepts only an active link tied to that producer location. Scoped head-office users see only their permitted units. Revocation blocks reads and downstream export downloads and stops ingestion. A location switch binds a new tenant session after checking active membership. Each location purchases its seats and maintains independent books and connected accounting realm.

For operational snapshots retain source record, monotonically increasing version and unique event ID. For each cutoff select the latest eligible revision per unit and source record before calculating a count. Financial recognition is an append-only stream of posted amounts, partitioned by basis and currency. Issued invoice basis recognizes the issue amount and compensating revisions. Paid invoice basis recognizes the pre-tax amount on full settlement and reverses it on reopen. Payment basis recognizes settled principal including paid quote deposits, net of refunds. Applying that deposit to an invoice does not create another payment. Exclude sales tax and tips. Keep stable recognition keys to make retries harmless.

Each versioned royalty rule selects one basis and a decimal percentage. Each matched event contributes signed pre-tax minor units times the rate, rounded half away from zero to the currency minor unit. Store both amounts and the source fact. Compare statement, rule assignment and financial event unit, effective date, cutoff and currency before admitting a line. Multiple named rules apply independently. When a rule changes create a revision and recalculate into a new statement version. Prior issued statements retain their recorded basis and rate. A view selecting the active revision distinguishes a current recalculation from an older issued statement.

## Support and extension workflows

Support authorization belongs to one tenant, case, operator, approved action list and finite time window. A backoffice session records the true operator and grant identity. Access checks join an active grant at request time and check record scope under tenant RLS. Deactivation of the authorizer revokes outstanding grants. The database independently checks allowed audit entries against the grant and protects the audit history. Recheck scope on every action and on background work. Onboarding reservations serialize under the subscription and count scheduled plus completed training sessions and minutes. Cancellations release unused allocations. Premium and specialist services use separate queues with assigned operators.

Equipment attaches to a specific property and carries its serial, installation date and warranty. An inspection or repair records its job, visit, technician and follow-up date. Service agreements can cover several properties for the same client, with versioned service benefits and per-period redemption entries. A renewal command uses the membership and coverage-period key to avoid duplicate charges. Purchase orders have typed supplier, job and catalog references, versioned local offer snapshots, line quantities and idempotent stock receipts. Match OCR expense evidence against the purchase reference. Validate cumulative received quantities and remaining membership benefit quantities while locking their source lines. Core jobs, quotes and invoices remain independently creatable with these extensions omitted.
