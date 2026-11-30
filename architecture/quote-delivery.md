# Quote delivery operations

Sending a quote locks its draft, checks the salesperson’s record scope, validates the contact’s channel preference, and seals the customer proposal and its prices. The same transaction enqueues the delivery, records its command UUID, and attaches the generated PDF and selected file bytes for email. A retry with the same command and payload reads the original delivery. The Client Hub opens the revision most recently delivered to that contact. A draft change stays private until the new revision is delivered.

Staff configure document identity, logo, color, envelope layout, footer, estimate terminology and default terms at `/settings/documents`. The portal uses the delivered quote’s branding and price controls. Approval preserves the signed PDF and selected options. Receipt and invoice PDFs use the document style when printed. Invoice line items, tax and discount amounts come from the snapshot taken when the invoice revision was shared.

## Local delivery

Run `pnpm dev:workspace` with Docker running. Choose a contact and an email or SMS channel in the quote editor. Read the latest local message with `bash tools/local-quote-messages.sh CONTAINER RECIPIENT`, using the disposable PostgreSQL container printed at startup. The command accepts email and international-format telephone numbers. Opening the link verifies a one-use capability scoped to that contact and quote. When its 14-day session expires, the recipient can request a fresh link on the original channel.

The worker claims due messages in PostgreSQL, reconciles provider receipts, and sends signed local callbacks to the running API. Simulated recipients see the same link, subject and attachment list as production recipients. Local test fixtures can insert a row into `quote_delivery_sim_rules` to force a bounded number of retryable, rejected or uncertain outcomes. Inspect `quote_message_queue`, `quote_message_files`, `quote_provider_receipts` and the restricted `quote_delivery_sim_mailbox` in the disposable database. Staff GraphQL exposes delivery status and omits outgoing bearer links.

## Production configuration

Provision the worker and API with the same settings.

| Variable | Configuration |
| --- | --- |
| `FSM_QUOTE_MESSAGES_MODE` | `production` |
| `FSM_PORTAL_ORIGIN` or `FSM_HUB_ORIGIN` | Public HTTPS origin of the Client Hub |
| `FSM_QUOTE_WEBHOOK_ORIGIN` | Public HTTPS origin of the API receiving provider callbacks |
| `FSM_QUOTE_MESSAGING_ACCOUNTS` | Secret JSON object keyed by tenant UUID. Each tenant configures its verified `emailFrom`, `resendKey`, `resendWebhookSecret`, `smsFrom`, `twilioAccountSid` and `twilioAuthToken` for the channels it uses. |

Configure Resend to send delivery events to `/webhooks/quotes/resend/TENANT_UUID` on the API origin. The API verifies Svix signatures against the raw body and a five-minute timestamp window. Twilio receives each message’s status callback URL in the message creation request. The API verifies the Twilio account SID and signature over the exact public URL and form values. Mature delivery records match incoming receipts by provider message ID. Replayed provider status messages are idempotent.

Resend submissions use the durable message UUID as their provider idempotency key. Explicit rate-limit responses retry with backoff. An ambiguous Twilio timeout enters the uncertain state. An authenticated provider callback can reconcile the send and activate its one-use link. The worker rechecks tenant subscription, member permissions, contact address, channel consent, suppression records, quote status and delivered revision before a send.

## Follow-ups

Staff can choose two internal calendar reminders and two customer reminders, each one to 90 days after the original delivery. Customer reminders require the Connect, Grow or Plus entitlement and follow the original channel. PostgreSQL computes each due time in the tenant’s timezone, preserving the original local wall clock across daylight-saving changes. Internal reminders create assigned schedule items. A changed quote, withdrawn consent, or deactivated sender suppresses pending customer sends.
