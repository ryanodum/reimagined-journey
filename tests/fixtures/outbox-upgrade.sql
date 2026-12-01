-- Run against a disposable pre-201 database using psql -f.
\set ON_ERROR_STOP on
BEGIN;
CREATE TEMP TABLE delivery_upgrade(tenant_id uuid, event_id uuid, reason text, consumed boolean);
INSERT INTO tenants(display_name,country,currency) VALUES ('Relay upgrade','US','USD') RETURNING id AS tenant \gset
INSERT INTO delivery_upgrade
SELECT :'tenant', gen_random_uuid(), reason, consumed FROM (VALUES
  ('queue_unavailable',false), ('consumer_failed',false),
  ('consumer_failed',true), ('unsupported_event',false)) AS cases(reason,consumed);
INSERT INTO outbox_events(tenant_id,id,topic,aggregate_type,aggregate_id,aggregate_version,payload,
  correlation_id,attempt_count,dead_at,last_error_code)
SELECT tenant_id,event_id,'identity.member.deactivated','member',gen_random_uuid(),1,'{}',
  gen_random_uuid(),9,now(),reason FROM delivery_upgrade;
INSERT INTO consumer_receipts(tenant_id,event_id,consumer)
SELECT tenant_id,event_id,'connectors.cancelRevokedJobs.v1' FROM delivery_upgrade WHERE consumed;

\ir ../../db/201-g-outbox-recovery.sql
DO $$
BEGIN
  IF EXISTS (SELECT FROM delivery_upgrade f JOIN outbox_events e ON e.id=f.event_id AND e.tenant_id=f.tenant_id
     WHERE (e.dead_at IS NOT NULL) <> (f.consumed OR f.reason='unsupported_event')
        OR e.invalid_delivery_attempts <> CASE WHEN f.reason='unsupported_event' THEN 8 ELSE 0 END) THEN
    RAISE EXCEPTION 'Recovery must reopen only unconsumed transient deliveries';
  END IF;
END $$;
ROLLBACK;
