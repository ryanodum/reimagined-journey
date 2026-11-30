# Staff API

Run `pnpm dev:core` from the repository root to start a temporary local PostgreSQL database, seed its owner and launch the API. The bootstrap prints the tenant ID and local sign-in details. Keep that process running while using the API. The database is removed on shutdown.

For an existing migrated database, run `pnpm api` with distinct `FSM_DATABASE_URL` and `FSM_IDENTITY_DATABASE_URL` connection strings. Their login roles must inherit `fsm_app_runtime` and `fsm_identity_runtime` respectively. The server defaults to 127.0.0.1 on port 4000. Set `PORT` or `FSM_PORT` and `FSM_HOST` to override the listener. Production mode requires TLS. A TLS-terminating reverse proxy running on the local host can overwrite the forwarded protocol header and connect over a protected loopback listener with `FSM_TRUST_LOOPBACK_TLS_PROXY=true`.

| Method | Path | Request | Response |
| --- | --- | --- | --- |
| POST | `/v1/session/login` | JSON with `tenantId`, `email`, `password` and optional `deviceRef` | Opaque `accessToken` and ISO `expiresAt` |
| GET | `/v1/me` | Bearer authorization header | Authenticated identity, member, tenant, session and role |
| POST | `/v1/session/logout` | Bearer authorization header, empty body | HTTP 204 |
| POST | `/api/graphql/2026-11-01` | Bearer authorization header, JSON with `query`, optional `variables` and `operationName` | GraphQL JSON result |

Pass the login token in `Authorization: Bearer <accessToken>`. A session belongs to the selected membership. Logging out, expiry and membership revocation invalidate that token. Login errors use one credential-failure response. Login attempts consume shared five-minute budgets per source and tenant/email combination.

The GraphQL queries are `viewer`, `teamMembers(limit, afterId)` and `regionalSettings`. Administrator mutations are `assignTeamRole`, `setMemberPermission`, `deactivateTeamMember`, `reactivateTeamMember` and `updateRegionalSettings`. Mutations require a stable UUID `requestId`. Repeating a request ID with identical inputs returns the stored result. Reusing it for a different command fails.

```graphql
query TeamPage($cursor: ID) {
  teamMembers(limit: 25, afterId: $cursor) {
    id
    displayName
    role
    state
  }
}
```

```graphql
mutation SetTimezone($requestId: ID!, $zone: String!) {
  updateRegionalSettings(input: {requestId: $requestId, timezone: $zone}) {
    country
    currency
    timezone
  }
}
```

GraphQL shares a rolling budget of 2,500 requests per five minutes per tenant for the staff app. Its independent cost bucket holds 10,000 points and replenishes over five minutes. Aliases, fragment expansion and list size contribute to the charged estimate. A request may cost up to 2,500 points. Responses expose `X-RateLimit-Limit`, `X-RateLimit-Window`, `X-RateLimit-Remaining`, `X-Query-Cost`, `X-Query-Cost-Limit` and `X-Query-Cost-Remaining`. A throttled request returns HTTP 429 with `Retry-After` in seconds.

Invalid credentials return HTTP 401. Invalid transport input returns HTTP 400. Authenticated resolver errors expose `FORBIDDEN`, `INVALID_INPUT`, `NOT_FOUND` or `CONFLICT` under `errors[].extensions.code`. Internal failures mask the database error.

## Customer operations

The versioned staff GraphQL schema includes the client directory, contact preferences, properties, lead sources, bulk tagging and lifecycle changes. Request operations cover branded form publishing, service and work-window configuration, duplicate review, assessment scheduling and conversion. Consult [customer schema](src/customer-schema.ts) and [form editor](src/form-editor.ts) for argument and result types. Commercial policy and record scopes apply to each operation. A CRM mutation uses its declared command UUID and the current record revision where the input requires one.

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/public/forms/:token` | Retrieve one published form revision, services and business branding. |
| POST | `/public/forms/:token/addresses/search` and `/addresses/resolve` under the same form | Obtain suggestions and resolve a selected property location within one Places session. |
| POST | `/public/forms/:token/eligibility` and `/slots` under the same form | Test a point against the polygon and list feasible worker start times in the business timezone. |
| POST | `/public/forms/:token/requests` | Submit a versioned form with a UUID submission key. Slot claims and creation of work share a transaction. |
| POST | `/public/forms/:token/receipt` | Read a submission using the matching receipt token and request ID. |
| POST | `/hub/access/request`, `/hub/access/exchange`, `/hub/access/logout` | Request email verification, redeem a link and end a customer session. |
| GET | `/hub/overview`, `/hub/documents/:kind/:id` | Read a verified contact’s scoped work and eligible documents. |
| POST | `/hub/appointments/confirm`, `/hub/appointments/slots`, `/hub/requests` | Confirm a visit or submit a request for an authorized property. |
| GET | `/hub/quotes/:quoteId`, `/hub/quotes/:quoteId/media/:assetId` | Read the latest revision delivered to the verified recipient and its published files. |
| POST | `/hub/quotes/:quoteId/selection` | Recalculate optional items and the deposit for the submitted revision. |
| POST | `/hub/quotes/:quoteId/approve`, `/hub/quotes/:quoteId/changes` | Approve with consent or request changes using a unique command ID and the displayed revision. |
| GET | `/hub/wallet` | List the customer’s saved cards and active automatic payment assignments. |
| POST | `/hub/wallet/setup`, `/hub/wallet/complete`, `/hub/wallet/default`, `/hub/wallet/remove` | Create a consented setup, verify its provider result, choose the default or detach an eligible card. |
| POST | `/hub/wallet/simulate` | Choose an approval, decline or cancellation in a local simulated setup. |

For Google address search, use `FSM_PLACES_MODE=production` and a server-side `GOOGLE_PLACES_API_KEY` with Places API (New). For driving times use `FSM_ROUTES_MODE=google` and `GOOGLE_ROUTES_API_KEY` with Routes API enabled. `simulator` selects the local implementation of either adapter. Both live transports have request/response contract tests using local responses.

Client Hub verification defaults to a private PostgreSQL mailbox in the disposable workspace. Live delivery uses `FSM_HUB_MAIL_MODE=production`, a secure `FSM_HUB_ORIGIN`, a 64-hex-character `FSM_HUB_MAIL_KEY`, a verified `FSM_HUB_FROM_EMAIL` and `RESEND_API_KEY`. Run `node packages/domains/src/client-hub-mail.ts` with `FSM_HUB_MAIL_DATABASE_URL` for a login that can assume `fsm_hub_mail_delivery`, and `FSM_WORKER_TENANTS` with the assigned tenant UUIDs. The worker decrypts pending envelopes and retries using a stable provider idempotency key.

A deployment with a shared Next.js frontend can preserve per-customer rate limits. Isolate the frontend behind a trusted ingress that **overwrites** `x-fsm-client-ip` with the observed client address. Set `FSM_TRUST_INGRESS_CLIENT_HEADER=true` on that frontend and share a high-entropy `FSM_INGRESS_HMAC_KEY` of at least 32 characters with the API. Configure the API’s `FSM_TRUSTED_BFF_IPS` with the immediate frontend addresses. The API verifies the source signature, request path, HTTP method and timestamp before charging that address. Otherwise it charges the socket peer. Keep ingress signing disabled on directly exposed frontend servers.

The local workspace includes a simulated connected merchant. For a live wallet, set the tenant’s active Stripe gateway credential reference to `env:FSM_STRIPE_SECRET_KEY` (or a configured suffixed key), supply that secret to the API and set `FSM_PORTAL_ORIGIN` to the public HTTPS portal origin. Stripe Connect additionally requires the merchant’s `acct_` ID. Card details are entered on hosted Stripe Checkout. The return page independently verifies the Checkout session and SetupIntent against the client, merchant and original setup before saving a token. Automatic payment assignments protect linked cards against removal.


## Quotes, Pricebook and Sales Pipeline

The staff workspace at `/quotes` and the field app use the same date-versioned GraphQL operations. `createQuote` binds a draft to its customer and property. `saveQuoteDraft`, `sendQuote`, on-site approval and conversion require the expected revision and a command UUID. The server calculates configured pricing, checks the actor's field grants and freezes sent revisions. Quote templates, Pricebook imports, pipeline stages and salesperson conversion reporting have their own typed operations. [Quote schema](src/quote-api.ts) · [Pricebook schema](src/pricebook-api.ts) · [Pipeline schema](src/pipeline.ts)

| Method | Path | Purpose |
| --- | --- | --- |
| POST | `/v1/quotes/:quoteId/media/:kind` | Stream a draft line, intro or gallery image, or a proposal attachment, with its MIME type, encoded filename and UUID idempotency key. |
| GET | `/v1/quotes/:quoteId/media/:assetId` | Read authorized quote media. Images return a normalized preview. |
| GET | `/v1/jobs/:jobId/lines/:lineId/image` | Read the source image on an accepted job line, subject to the caller's job access. |
| GET | `/hub/quotes/:quoteId` | Read the delivered revision as its verified, authorized contact. |
| POST | `/hub/quotes/:quoteId/selection`, `/changes`, `/approve` under that quote | Reprice optional items, request changes or sign with explicit consent. |
| GET | `/hub/documents/quote/:quoteId/pdf` | Download the customer-authorized printable document. |

The local quote delivery worker writes email and SMS messages to a PostgreSQL mailbox. Read the delivery link with `bash tools/local-quote-messages.sh <workspace-container-id> avery@example.test`. The Client Hub exchanges the link for a contact-scoped session. The simulator can delay, reject and retry delivery. For real messaging, configure `FSM_QUOTE_MESSAGES_MODE=production`, the HTTPS callback origin and tenant sender credentials as described in the connector. [Quote delivery operations](../../architecture/quote-delivery.md) · [Messaging adapter](../../packages/connectors/src/quote-messenger.ts) · [Callback receiver](src/quote-webhooks.ts)
