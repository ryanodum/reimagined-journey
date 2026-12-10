# Production deployment

The Compose stack runs the API, worker, Client Hub mail delivery and the three Next.js applications on one Linux host. It uses external PostgreSQL 16 with PostGIS and pgvector, Redis, a private S3-compatible bucket and a TLS reverse proxy. The Dockerfiles use Node 24 and BuildKit.

1. Copy `.env.example` from the repository root to a protected file such as `.env`. Supply real origins, signing and encryption keys, provider accounts and database URLs. Configure the live tenant senders, Stripe connected accounts and mail tenant UUIDs before onboarding. API, identity, worker and mail delivery each use their own database login.
2. From a clean LF checkout with Node 24, install dependencies with `corepack pnpm install --frozen-lockfile`. Run `node --env-file=.env tools/migrate.ts` with the migration owner credentials before starting the new release. Provision runtime logins with the grants described in the API and worker READMEs.
3. Route public HTTPS traffic on the host to loopback listeners. The API uses port 4000, staff uses 3000, sites uses 3101, and the portal uses 3102. Preserve the public Host for tenant sites. At public ingress, replace the client-IP header `x-fsm-client-ip` with the verified remote address, strip incoming `x-fsm-source-proof`, and set `X-Forwarded-Proto: https`. The API accepts TLS forwarding only from loopback.
4. Set `FSM_API_ORIGIN` to an internal HTTPS listener reachable by the containers. Restrict this listener to trusted application callers, preserve their signed client-IP and proof headers, and proxy to the API over loopback with the TLS forwarding header. Public webhook and customer-facing origins should use their public HTTPS hosts.
5. From the repository root, run the commands below. The Compose file passes database credentials by service. Populate `FSM_MAIL_TENANTS` for the separate mail delivery process and update it as tenants are added. The main worker discovers active tenants automatically.

```sh
docker compose --env-file .env -f infra/compose.prod.yml config --quiet
docker compose --env-file .env -f infra/compose.prod.yml up -d --build
docker compose --env-file .env -f infra/compose.prod.yml ps
curl --fail http://127.0.0.1:4000/ready
```

The web Dockerfile accepts `APP_NAME=web`, `sites` or `portal` and emits a standalone Next.js server. Rebuild the web images when changing public build flags. The API writes structured JSON to stdout at `FSM_LOG_LEVEL`. A collector can forward those logs to your observability service.
