# Deterministic provider simulation

The simulator has its own PostgreSQL 16 database, provider accounts, object identities, clock and signing material. Each test runs in an isolated world with an explicit seed and UTC start time. The application receives provider callbacks at its normal HTTP routes and consumes voice frames over its normal stream transport. All provider clocks, retry timers and fixture dispatchers take their time from the world. A platform commit cannot change a simulator balance, remote invoice or SMS conversation directly.

The database migration and rollback-only verification live together. [Schema](../infra/simulator/schema.sql) · [Database tests](../infra/simulator/test.sql) · [Typed adapter interfaces](integration-ports.d.ts) · [Provider matrix](adapters.tsv)

A reproducible development fixture starts at 13:00 UTC on January 5, 2026. Its seed is 448. It includes isolated payment, banking, phone, model and accounting bindings and a card capture scheduled to settle two days later. Reapplying the fixture preserves remote state and elapsed virtual time. [Local seed](../infra/simulator/seed.sql)

## Database boundaries

| Records | Authority and behavior |
| --- | --- |
| Worlds and bindings | A scenario installs a world with a fixed clock and seed. Separate bindings identify the remote tenant or merchant for each provider. Local fixture secrets are scoped to these bindings. Foreign keys include world and binding so scenarios can reuse the same simulated external IDs concurrently. |
| Captures and payouts | A successful capture can await settlement. Clock advancement makes a capture eligible. Settlement updates the remote account's balance and queues a serialized callback in one transaction. Differentiate principal, tip and fees in integer minor units. A failed capture records its decline code and cannot settle. Refunds enforce independent principal and tip limits under a capture lock. Payout allocations bind captures to one payout and reserve funds by currency. |
| Disputes | The original charge, disputed amount, deadline and submitted evidence remain linked. An open or lost dispute holds available funds. A won dispute releases them. Fixtures can advance to evidence expiry without changing the host clock. |
| Bank changes | A Plaid binding has a monotonically ordered cursor. Pending, posted and removed transaction revisions retain their remote identities, currency and causal replacement. Scenario setup can exercise read-only feeds independently of debit mandates. |
| Telephony | Twilio and Telnyx each own their remote number, voice/SMS permissions and session identity. Calls persist timed inbound and outbound frames with explicit codec, sequence, transcript, interruption and end markers. SMS turns retain direction, media references and receipt status. Replay a frame sequence from a stored offset after a reconnect. |
| Models | OpenAI, Anthropic and Gemini fixtures expose ordered text or audio deltas, fragmented tool arguments, interruptions, errors and completions. Advance by the turn's offset from the scenario clock. Route tool invocations through the same schema and role checks as production. |
| External accounting | QBO and Xero each own a separate set of remote records and immutable revisions. Writes include expected remote revision and idempotency key. A repeated successful command returns its original revision. An edit made at the provider creates a separate remote revision. A stale subsequent push produces a conflict visible in the platform's sync queue. Approval to import an initial account is distinct from ongoing outbound synchronization. |
| Callback queue | Each remote fact has immutable body bytes, event ID, provider binding, callback route and original emission time. Each delivery has its own ordered attempts, lease, retry budget, exact signature headers and final outcome. Duplicate and out-of-order deliveries can exercise the platform's durable inbox independently of provider object changes. |

## Delivery and restart semantics

1. The simulator creates a remote object or transition and schedules its callback in the same database transaction. Each command has an idempotency key. Reusing a callback identity with different body bytes or destination fails. Scheduled intents use a local route identifier under the test API origin. The adapter cannot take an arbitrary callback host from a test payload.
2. The fixture driver advances its virtual clock explicitly. It settles due captures and claims due deliveries until no work is runnable at the current instant. An unacknowledged lease can become due again. Queries and claims use deterministic ordering; a single dispatcher provides reproducible callback order. Contention tests may start multiple dispatchers and assert the set of resulting identities.
3. The dispatcher records the leased attempt, signs the immutable body with the binding's fixture key and the attempt's virtual time, and stores the signature headers before the HTTP request. Commit the lease and headers before opening the socket. POST body bytes unchanged to the configured local API. The platform receiver resolves the binding, authenticates the payload, and stores a durable event receipt before returning success. A provider-specific transport classifier supplies the appropriate response code or timeout to the delivery state machine.
4. A 2xx response acknowledges the delivery. Other responses or transport failures consume an attempt and retry at 1, 2, 4 and subsequent powers of two seconds, capped at 300. The default budget is five attempts. An expired 30-second lease records a timeout, and an older worker cannot acknowledge a newer attempt. Exhaustion enters the dead state. Records survive dispatcher restarts. A lost HTTP response can yield successful application receipt followed by simulator redelivery.
5. Explicit replay starts a new delivery number. It preserves the remote object, event identity and original body bytes. Each attempt gets a fresh valid signature based on its attempt time. Platform inbox de-duplication should prevent repeated business effects. Replaying a finished delivery leaves every previous outcome and signature available for inspection.

## Signature and stream contract

| Provider | Input sent to the local receiver |
| --- | --- |
| Stripe | Stripe-Signature contains the integer attempt epoch and a v1 hexadecimal HMAC-SHA256 over the ASCII timestamp, a period and the exact body bytes. The settlement payload carries the balance.available event type, remote account, currency and net available amount. |
| Twilio | Generate the real X-Twilio-Signature for the absolute receiver URL and the canonical form values using the binding's auth token. For JSON callbacks, include the SHA-256 body digest in the URL as required by that protocol. The configured local origin is stable for the entire scenario. |
| Telnyx | A deterministic, simulator-only Ed25519 keypair signs the timestamp, a vertical bar and the exact payload. The receiver verifies the Telnyx-Signature-Ed25519 and Telnyx-Timestamp headers with the public fixture key. |
| QuickBooks and Xero | Compute the provider-specific Base64 HMAC-SHA256 over the unmodified body with its verifier secret and emit the Intuit-Signature or X-Xero-Signature header. Preserve event ordering fields and organization/realm binding. |
| Simulator-owned partner fixtures | A versioned local HMAC envelope supplies event identity, timestamp and body integrity for partners using the explicit fixture protocol. Partner-specific production verification stays on the adapter interface. |

Stripe signature computation is executable in the schema. Provider SDK signing, Ed25519 signing, HTTP POST, voice frame streaming and identity verification belong to the simulator and receiver processes. Record vendor-native headers with each delivery. Configure both the receiver and vendor verification helper with the test clock to exercise stale timestamps and key rotation. Do not place production tokens, real phone numbers, bank credentials or customer media in fixtures.

## Scenario evidence

For E2E-04, advance invoice and billing-cycle clocks independently, inject a failed collection and collect with a new payment attempt. For E2E-08, reconcile principal, tip, fee and settlement; create an external-only accounting edit and verify that the platform retains its own invoice. For E2E-09, connect simultaneous call streams, deliver a missed-call event and inbound STOP, and inspect the Receptionist usage ledger after advancing the allowance. For E2E-10, replay the same event across review, campaign and referral workers, and inspect each delivery and resulting financial entry.

The database test exercises delayed settlement, raw signed body verification, backoff, lost worker leases, dead-letter replay, immutable events, refund limits, dispute balances, external edits, stale revisions and ordered voice frames. Full HTTP receivers, native vendor signatures and media streams need separate end-to-end tests once their transports exist.
