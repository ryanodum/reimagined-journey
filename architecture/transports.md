# API and integration transports

The published schema version for this blueprint is 2026-11-01. Each operation in the manifest identifies a named GraphQL query or mutation. Separately authenticated transports carry messages from browsers, devices, OAuth clients, external assistants and providers.

| Endpoint | Principal and contract |
| --- | --- |
| POST /api/graphql/2026-11-01 | Active member or OAuth application acting under one tenant grant. Parse, validate, calculate cost, consume rate budget, then resolve. Allow introspection only per the client's developer policy. |
| POST /portal/graphql/2026-11-01 | Verified contact session, or read-only preview principal. Document and property visibility constrain every field. CSRF-protect browser mutations and invalidate expired re-verification. |
| POST /intake/forms/:publicId/submissions | Published, tenant-bound form revision, per-origin controls, upload receipts, server-side service area and capacity checks. |
| POST /mobile/sync | Device plus active membership. Batch client operation IDs, source versions, canonical result and per-command acknowledgements. |
| GET /calendar/:feedToken.ics | Revocable opaque read grant, digest lookup, scoped schedule and bounded subscription window. |
| GET /oauth/authorize and POST /oauth/token | Registered redirect, scoped consent, PKCE S256, single-use code, rotating refresh credentials and replay detection. |
| POST /oauth/revoke | Authenticated OAuth client revoking its grant or token family. Revalidate existing authorizations after member deactivation. |
| POST /mcp | Authenticated MCP streamable HTTP. Discovery and invocation consult a fixed typed tool list, current grants, row policies and read masks. |
| POST /callbacks/:provider/:connectionKey | Raw bytes and provider-native signature, key/certificate and timestamp verification. Route only through an already registered credential binding. |
| WSS /voice/:provider/:streamTicket | Single-use short-lived stream handoff issued from an authenticated inbound call, bound to tenant, call, codec and provider identity. |
| POST /files/uploads and POST /files/uploads/:id/finalize | Scoped upload session, quota/MIME check, digest, object verification and content scan. Download and reuse authorize the source object again. |
| GET /exports/:id | Expiring authorized artifact, with policy epoch and scope checks at retrieval. A download generates an audit record. |

## Version, rate and cost

Key the sliding request window by app and tenant. At most **2,500 requests per rolling 300 seconds** may enter the execution path. An independent cost bucket charges the expanded operation including aliases, list bounds, nested selections and fragments. Bounded pagination, maximum query depth, finite response size and a server deadline limit individual operations. Set per-field weights and a bucket capacity/refill schedule under the versioned release configuration.

Successful responses and 429 responses expose `RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset`, `X-Query-Cost-Requested`, `X-Query-Cost-Actual`, `X-Query-Cost-Remaining` and `X-Query-Cost-Restore-Rate`. A throttled request also receives `Retry-After`. Use Redis server time in the atomic reservation to keep multiple API replicas consistent. An unavailable limiter fails closed on public integrations. Per-actor limits on login, inbound public forms and voice sessions are separate budgets.

## Offline and event delivery

A mobile actor sends device command IDs, an ordered dependency list and the server base version. Stable duplicate IDs replay the acknowledged result. Conflicting intervening edits surface the new revision and a typed resolution reason. Field users control the retry of invalid commands independently from successful uploads. Server-generated money movements and card SDK operations require a live, freshly authorized session.

Provider receipt deduplication uses provider, merchant binding and provider event ID. Payment settlement, inbound SMS/voice, accounting sync and DNS state changes have distinct provider payloads and state transitions. An HTTP 2xx acknowledges durable receipt. Dispatch failures after receipt are recoverable through the inbox/outbox. Use the same callback paths, validation and row policies with the simulator and live implementations.

The local simulator owns its own remote objects and callback scheduler. Select a provider, scripted scenario and seeded clock before the run. Persist external IDs, idempotency keys, account bindings, state transitions and due callback attempts across process restarts. `advanceTo` may advance settlement and webhook delivery independently. Contract tests consume public commands and callbacks and inspect resulting balances, conversations, bookings and accounting records. Expose fault controls only in a local simulator process with separate credentials.
