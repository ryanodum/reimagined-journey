# Managed bookkeeping

The subscriber opens **Bookkeeping** in the staff workspace. An assigned specialist signs into the backoffice at port 3105 during local development. The two applications have independent sessions. The billing agreement must include the separately priced Bookkeeping subscription on an active, paid US direct account.

## Assigning the signed agreement

Run the following command in a provisioning environment with the administrative database credential in `FSM_BOOTSTRAP_DATABASE_URL`. Provide `FSM_NEW_BOOKKEEPER_PASSWORD` from a secret store when creating a new operator identity.

```sh
node tools/manage-bookkeeper.ts TENANT_UUID operator@example.com "Operator name" SIGNED_QUOTE_REFERENCE
```

The signed quote reference must already be on the active Bookkeeping add-on. The command registers the specialist and associates the engagement with their identity. The operator can open that case for as long as the roster entry, assignment, subscription and eight-hour session are active. Reassignment removes the previous specialist's access. Money movement permissions belong to separate financial products.

## Bank imports and human review

An owner or authorized subscriber opens **Bank feeds** and completes Plaid Link. The API binds completed Link sessions to the original tenant, engagement and member, encrypts production credentials with AES-256-GCM, and stores a transaction cursor. The worker imports newly reported transactions and updates or removals. Completed journal entries remain sealed. Changed or reversed bank records require bookkeeper review and a separately posted adjustment.

Production uses `PLAID_CLIENT_ID`, `PLAID_SECRET` and a 64-character hexadecimal `FSM_BOOK_BANK_KEY`. Set `FSM_PLAID_ENV=sandbox` to connect to Plaid's sandbox. OAuth-based institutions may require a registered `FSM_PLAID_REDIRECT_URI`. OpenAI classification uses `OPENAI_API_KEY` and optionally `FSM_BOOK_MODEL`. Imports automatically post a balanced journal when the classifier returns an active income or expense account with at least 85% confidence, the amount and currency agree with the account, the month is open, and no potential ledger match needs review. Other imports go to the specialist, who can categorize the transaction, match a journal line or ask the customer for clarification. Corrections and removals of posted transactions require specialist review. Supplier originals in the review pane are streamed from their validated expense upload. The API rechecks the operator's assignment before each chunk.

The local bank simulator supports read-only checking and credit-card balances, additions, corrections, removals and institution errors. Every approved category writes a balanced journal. A monthly close requires independent statement balances and resolution of the month's uncategorized transactions and client questions. Financial reports use posted journals, effective dates, currency and integer minor units. A separately quoted catch-up agreement covers up to 24 completed calendar months. Each month must reconcile and close before the assignment can complete.

## Messages and exports

The case message timeline supports both subscribers and specialists. Optional email or SMS deliveries use the tenant's registered sender and recipient consent. Live Twilio status callbacks use `/webhooks/books/twilio/:tenant/:id`. Register `/webhooks/books/resend/:tenant` for Resend delivery notifications. Both verify provider signatures. Case reports export as CSV or PDF. An annual tax packet includes all six statement families and records the original download bytes.

## Verification

`node --test packages/domains/test/book-rails.test.ts` checks production adapter request and response contracts using local wire fixtures. The PostgreSQL suite exercises the assigned case through the Fastify API, GraphQL API, worker and durable local financial rails. The browser suite signs in separately to the subscriber and specialist workspaces, connects a bank, sends a case message and downloads a tax packet.

```sh
bash tools/core-database.sh test
bash tools/core-database.sh browser-run backoffice
```
