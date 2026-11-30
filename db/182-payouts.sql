CREATE TABLE instant_payout_orders(
 tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL,gateway_id uuid NOT NULL,member_id uuid NOT NULL,
 destination text NOT NULL,currency text NOT NULL,net_minor bigint NOT NULL CHECK(net_minor>0),
 quoted_fee_minor bigint NOT NULL CHECK(quoted_fee_minor>0),actual_fee_minor bigint CHECK(actual_fee_minor>=0),
 provider_ref text NOT NULL,state text NOT NULL CHECK(state IN('pending','paid','failed','cancelled','reversed')),
 requested_at timestamptz NOT NULL DEFAULT now(),arrival_on date,
 PRIMARY KEY(tenant_id,id),UNIQUE(tenant_id,gateway_id,provider_ref),
 FOREIGN KEY(tenant_id,gateway_id) REFERENCES payment_gateways(tenant_id,id),
 FOREIGN KEY(tenant_id,member_id) REFERENCES members(tenant_id,id)
);
ALTER TABLE instant_payout_orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE instant_payout_orders FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON instant_payout_orders AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
CREATE POLICY tenant_access ON instant_payout_orders USING(true) WITH CHECK(true);
GRANT SELECT,INSERT,UPDATE ON instant_payout_orders TO fsm_app_runtime;
GRANT SELECT,UPDATE(state,actual_fee_minor,arrival_on) ON instant_payout_orders TO fsm_worker_runtime;
