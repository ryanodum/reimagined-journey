ALTER TABLE webhook_subscriptions ADD COLUMN destination_mode text NOT NULL DEFAULT 'production' CHECK(destination_mode IN('production','simulator'));
ALTER TABLE webhook_subscriptions ADD COLUMN secret_ciphertext bytea;
ALTER TABLE webhook_subscriptions ADD COLUMN simulator_failures_remaining smallint NOT NULL DEFAULT 0 CHECK(simulator_failures_remaining BETWEEN 0 AND 10);
CREATE TABLE developer_sim_hook_receipts (
 tenant_id uuid NOT NULL REFERENCES tenants(id), id uuid NOT NULL DEFAULT gen_random_uuid(),subscription_id uuid NOT NULL,event_id uuid NOT NULL,
 body jsonb NOT NULL, attempts integer NOT NULL DEFAULT 1, received_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(tenant_id,id), FOREIGN KEY(tenant_id,subscription_id) REFERENCES webhook_subscriptions(tenant_id,id),UNIQUE(tenant_id,subscription_id,event_id)
);
ALTER TABLE developer_sim_hook_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE developer_sim_hook_receipts FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON developer_sim_hook_receipts AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
CREATE POLICY tenant_runtime ON developer_sim_hook_receipts USING(true) WITH CHECK(true);
CREATE INDEX developer_hook_due ON webhook_deliveries(tenant_id,available_at,id) WHERE status IN('queued','retry');
GRANT SELECT,INSERT,UPDATE ON webhook_subscriptions,developer_sim_hook_receipts TO fsm_app_runtime;
GRANT SELECT,UPDATE ON webhook_deliveries TO fsm_app_runtime,fsm_worker_runtime;
GRANT SELECT ON webhook_subscriptions,assistant_local_keys TO fsm_worker_runtime;

CREATE FUNCTION fsm.enqueue_app_events() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
 INSERT INTO public.webhook_deliveries(tenant_id,subscription_id,event_id,status,payload,available_at)
 SELECT NEW.tenant_id,s.id,NEW.id,'queued',jsonb_build_object('id',NEW.id,'topic',NEW.topic,'recordId',NEW.aggregate_id,
 'revision',NEW.aggregate_version::text,'occurredAt',NEW.recorded_at,'apiVersion',s.schema_date),NEW.recorded_at
 FROM public.webhook_subscriptions s JOIN public.oauth_grants g ON(g.tenant_id,g.id)=(s.tenant_id,s.grant_id)
 JOIN public.oauth_apps a ON a.id=g.app_id JOIN public.members m ON(m.tenant_id,m.id)=(g.tenant_id,g.member_id)
 WHERE s.tenant_id=NEW.tenant_id AND s.enabled AND s.topic=NEW.topic AND g.revoked_at IS NULL AND 'hooks:manage'=ANY(g.scopes)
 AND m.state='active' AND a.visibility<>'suspended' AND g.scopes<@a.allowed_scopes ON CONFLICT DO NOTHING;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION fsm.enqueue_app_events() FROM PUBLIC;
CREATE TRIGGER emit_registered_hooks AFTER INSERT ON outbox_events FOR EACH ROW EXECUTE FUNCTION fsm.enqueue_app_events();
CREATE POLICY tenant_fence ON assistant_local_keys AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
