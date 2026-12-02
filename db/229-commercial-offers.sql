-- Negotiated prices are issued by account servicing. Workspace members can accept
-- their own offer but cannot author its price or the underlying signed contract.
CREATE TABLE commercial_offers (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  product text NOT NULL CHECK (product IN ('bookkeeping','Custom')),
  signed_ref text NOT NULL CHECK (length(trim(signed_ref))>0),
  monthly_amount integer NOT NULL CHECK (monthly_amount>=0),
  base_plan text CHECK (base_plan IN ('Core','Connect','Grow','Plus')),
  included_seats smallint,
  commitment text CHECK (commitment IN ('month_to_month','monthly_12m_term','annual_prepaid')),
  expires_at timestamptz NOT NULL,
  PRIMARY KEY(tenant_id,id), UNIQUE(tenant_id,signed_ref),
  CHECK ((product='bookkeeping' AND base_plan IS NULL AND included_seats IS NULL AND commitment IS NULL)
      OR (product='Custom' AND base_plan IS NOT NULL AND included_seats IS NOT NULL AND included_seats>=16 AND commitment IS NOT NULL))
);
ALTER TABLE commercial_offers ENABLE ROW LEVEL SECURITY;
ALTER TABLE commercial_offers FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_access ON commercial_offers USING(true) WITH CHECK(true);
CREATE POLICY tenant_fence ON commercial_offers AS RESTRICTIVE USING (tenant_id=fsm.tenant_id()) WITH CHECK (tenant_id=fsm.tenant_id());
GRANT SELECT ON commercial_offers,retail_rates TO fsm_app_runtime;
GRANT INSERT,UPDATE(valid_during) ON subscriptions TO fsm_app_runtime;
GRANT INSERT,UPDATE(effective_during) ON addon_subscriptions TO fsm_app_runtime;
GRANT INSERT ON seat_contract_changes TO fsm_app_runtime;
