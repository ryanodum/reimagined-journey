# PostgreSQL recovery and historical upgrade drill

Run from a checkout with full Git history, installed workspace dependencies, Node 24 and Python 3.10+. Supply two running **disposable** fixture containers, one PostgreSQL 16 with PostGIS and pgvector and one Redis 7. Both must have an `fsm.qa` or `fsm.disposable.mode` label. The PostgreSQL fixture must have at least 900 MB free on its tmpfs data mount. The drill creates private PostgreSQL and Redis processes with their own directories and ports. It leaves the existing fixture servers running.

```sh
python3 tests/operations/recovery-drill.py \
  --postgres-container "$TEST_PG_CONTAINER" \
  --redis-container "$TEST_REDIS_CONTAINER"
```

1. The script starts the December 1 pre-remediation revision from Git, applies that revision’s migrations, and runs its signing and recurring-invoice scenarios. It adds a future contract with too few seats for the existing staff. The current migration runner must abort atomically while the old API can still authenticate a staff member. After a seat correction, two concurrent runners must apply the pending suffix once. The script checks signed PDF digests, payment totals, balanced books, members and migration history.
2. PostgreSQL takes a physical base backup and archives WAL. The business fixture creates an invoice with a pending simulator settlement and publishes a staff-deactivation event to BullMQ. PostgreSQL writes a named recovery point. The simulator then sends a signed payment callback to the API, which commits the payment. A final marker records a transaction after the recovery point.
3. The drill stops its primary, restarts its private Redis with no persisted data, and promotes a separate PostgreSQL data directory from the base backup and archived WAL. It verifies records on each side of the recovery point, signs in with restricted application roles, resends the provider’s retained callback, and waits for the normal outbox retry deadline. One payment, receipt, balanced posting and consumer receipt must survive repeat delivery.

The JSON output reports the observed recovery interval on this fixture machine, using primary shutdown as the start and verified business reconciliation as the endpoint. Its timing is specific to the local dataset, storage and processor simulator. Backup encryption, cross-region storage, live provider availability and production-scale recovery objectives need deployment-specific evidence.
