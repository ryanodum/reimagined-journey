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
