-- The general worker outbox policy intentionally exposes only member revocations.
-- This read-only projection delegates the retention topics to a non-login, RLS-bound owner.
DO $$ BEGIN IF NOT EXISTS(SELECT FROM pg_roles WHERE rolname='fsm_retention_reader') THEN
 CREATE ROLE fsm_retention_reader NOLOGIN NOSUPERUSER NOBYPASSRLS;
END IF; END $$;
GRANT USAGE,CREATE ON SCHEMA fsm TO fsm_retention_reader;
GRANT SELECT ON outbox_events TO fsm_retention_reader;
CREATE VIEW fsm.retention_outbox WITH(security_barrier=true) AS SELECT tenant_id,id,topic,aggregate_id,recorded_at,retention_clock_at,payload
 FROM outbox_events WHERE tenant_id=fsm.tenant_id() AND topic IN('job.closed','visit.completed','invoice.paid','invoice.issued','payment.settled');
ALTER VIEW fsm.retention_outbox OWNER TO fsm_retention_reader;
REVOKE CREATE ON SCHEMA fsm FROM fsm_retention_reader;
GRANT SELECT ON fsm.retention_outbox TO fsm_worker_runtime;
