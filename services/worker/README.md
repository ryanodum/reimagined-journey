# Outbox worker

The worker consumes committed `identity.member.deactivated` events. It marks ready or retrying connector jobs dead when their authorizing member's connection and grant are still revoked. It records the receipt and connector job changes in one PostgreSQL transaction. The member-deactivation command revokes sessions, grants and connections synchronously.

Run `node services/worker/src/main.ts` with these variables.

| Variable | Value |
| --- | --- |
| FSM_WORKER_DATABASE_URL | A PostgreSQL LOGIN granted membership in the `fsm_worker_runtime` group. Its transactions switch to that restricted role and bind the current tenant. |
| FSM_WORKER_TENANTS | Comma-separated tenant UUIDs assigned to this worker. Each has a separate BullMQ queue. |
| FSM_REDIS_URL | Redis connection URL, including TLS and authentication when configured. |

PostgreSQL stores event state and consumer receipts. The relay polls each assigned tenant, leases committed records for 30 seconds, and puts only the tenant and event ID in Redis. The queue identity is stable across relays and restarts. A worker verifies the current event version and reads the member and grant state from PostgreSQL before performing cleanup. Redelivery checks the existing receipt under the event row lock. A connected replacement grant keeps its queued jobs.

Every 30 seconds the relay revisits a published event that still lacks a receipt. A missing Redis job can be reconstructed from PostgreSQL. Relay and consumer failures use exponential backoff. Eight recorded failures set the event's `dead_at` timestamp and preserve `last_error_code` for inspection. A slow, healthy queue accrues no failures during periodic reconciliation. Shutdown stops polling, waits for current processing and closes queue and database connections.

Run the PostgreSQL and Redis integration test with `bash tools/core-database.sh worker-test`. The fixture enqueues a real member-deactivation event, interrupts delivery, removes a queued pointer, and verifies recovery, tenant isolation, reauthorization, receipts and terminal failure handling.
