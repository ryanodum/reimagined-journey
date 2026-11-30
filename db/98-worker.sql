-- A delivery lease is fenced by the generation observed by the relay that took it.
ALTER TABLE outbox_events ADD COLUMN relay_generation bigint NOT NULL DEFAULT 0;
ALTER TABLE consumer_receipts ADD FOREIGN KEY (tenant_id,event_id) REFERENCES outbox_events(tenant_id,id);
CREATE INDEX outbox_deactivation_reconcile ON outbox_events(tenant_id,next_attempt_at,recorded_at,id)
  WHERE dead_at IS NULL AND topic='identity.member.deactivated';

DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='fsm_worker_runtime') THEN
    CREATE ROLE fsm_worker_runtime NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  ELSIF EXISTS (SELECT FROM pg_roles WHERE rolname='fsm_worker_runtime'
      AND (rolcanlogin OR rolsuper OR rolcreatedb OR rolcreaterole OR rolbypassrls)) THEN
    RAISE EXCEPTION 'Unsafe preexisting fsm_worker_runtime role';
  END IF;
END
$$;
GRANT USAGE ON SCHEMA public,fsm TO fsm_worker_runtime;
GRANT SELECT ON outbox_events,consumer_receipts TO fsm_worker_runtime;
GRANT UPDATE (relay_generation,lease_until,attempt_count,next_attempt_at,published_at,dead_at,last_error_code)
  ON outbox_events TO fsm_worker_runtime;
GRANT INSERT (tenant_id,event_id,consumer) ON consumer_receipts TO fsm_worker_runtime;
GRANT SELECT (id,tenant_id,identity_id,state) ON members TO fsm_worker_runtime;
GRANT SELECT (tenant_id,id,member_id,status,grant_id) ON connector_connections TO fsm_worker_runtime;
GRANT SELECT (tenant_id,id,member_id,revoked_at,revocation_reason) ON oauth_grants TO fsm_worker_runtime;
GRANT SELECT (tenant_id,connection_id,status), UPDATE (status,last_error_class,last_error_detail)
  ON connector_jobs TO fsm_worker_runtime;

-- Scope this worker's database privileges to its only registered consumer.
CREATE POLICY worker_deactivation_events ON outbox_events AS RESTRICTIVE TO fsm_worker_runtime
  USING (topic='identity.member.deactivated') WITH CHECK (topic='identity.member.deactivated');
CREATE POLICY worker_deactivation_receipts ON consumer_receipts AS RESTRICTIVE TO fsm_worker_runtime
  USING (consumer='connectors.cancelRevokedJobs.v1')
  WITH CHECK (consumer='connectors.cancelRevokedJobs.v1' AND EXISTS (
    SELECT FROM outbox_events e WHERE e.tenant_id=consumer_receipts.tenant_id AND e.id=consumer_receipts.event_id
  ));
CREATE POLICY worker_revoked_jobs ON connector_jobs AS RESTRICTIVE FOR UPDATE TO fsm_worker_runtime
  USING (status IN ('ready','retry') AND EXISTS (
    SELECT FROM connector_connections c JOIN members m ON (m.tenant_id,m.id)=(c.tenant_id,c.member_id)
      LEFT JOIN oauth_grants g ON (g.tenant_id,g.id,g.member_id)=(c.tenant_id,c.grant_id,c.member_id)
    WHERE (c.tenant_id,c.id)=(connector_jobs.tenant_id,connector_jobs.connection_id) AND c.status='disconnected'
      AND ((c.grant_id IS NULL AND m.state='deactivated') OR (g.revoked_at IS NOT NULL AND g.revocation_reason='member_deactivated'))
  ))
  WITH CHECK (status='dead' AND last_error_class='grant_revoked');
