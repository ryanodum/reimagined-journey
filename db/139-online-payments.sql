-- Provider checkout sessions and remote intents are distinct from the authoritative AR reservation.
CREATE TABLE invoice_checkout_sessions (
 tenant_id uuid NOT NULL,attempt_id uuid NOT NULL,session_ref text NOT NULL,expires_at timestamptz NOT NULL,
 checkout_url text,created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(tenant_id,attempt_id),UNIQUE(tenant_id,session_ref),
 FOREIGN KEY(tenant_id,attempt_id) REFERENCES payment_attempts(tenant_id,id)
);
CREATE TABLE invoice_sim_outcomes (
 tenant_id uuid NOT NULL,gateway_id uuid NOT NULL,client_id uuid NOT NULL,
 outcome text NOT NULL CHECK(outcome IN('approve','decline','delay','requires_action')),
 settles_at timestamptz,PRIMARY KEY(tenant_id,gateway_id,client_id),
 FOREIGN KEY(tenant_id,gateway_id) REFERENCES payment_gateways(tenant_id,id),
 FOREIGN KEY(tenant_id,client_id) REFERENCES clients(tenant_id,id)
);
CREATE TABLE invoice_sim_intents (
 tenant_id uuid NOT NULL,attempt_id uuid NOT NULL,invoice_id uuid NOT NULL,gateway_id uuid NOT NULL,client_id uuid NOT NULL,
 intent_ref text NOT NULL,session_ref text,principal_minor bigint NOT NULL CHECK(principal_minor>0),
 tip_minor bigint NOT NULL CHECK(tip_minor>=0),currency text NOT NULL,expires_at timestamptz,
 outcome text NOT NULL CHECK(outcome IN ('awaiting','approve','decline','delay','requires_action','expired')),
 settles_at timestamptz,callback_at timestamptz,lease_until timestamptz,deliveries integer NOT NULL DEFAULT 0,
 PRIMARY KEY(tenant_id,attempt_id),UNIQUE(tenant_id,intent_ref),UNIQUE(tenant_id,session_ref),
 FOREIGN KEY(tenant_id,attempt_id) REFERENCES payment_attempts(tenant_id,id),
 FOREIGN KEY(tenant_id,invoice_id) REFERENCES invoices(tenant_id,id),
 FOREIGN KEY(tenant_id,gateway_id) REFERENCES payment_gateways(tenant_id,id),
 FOREIGN KEY(tenant_id,client_id) REFERENCES clients(tenant_id,id)
);
CREATE INDEX invoice_sim_callbacks ON invoice_sim_intents(tenant_id,settles_at) WHERE callback_at IS NULL;
DO $$
DECLARE tab text;
BEGIN
 FOREACH tab IN ARRAY ARRAY['invoice_checkout_sessions','invoice_sim_outcomes','invoice_sim_intents'] LOOP
  EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',tab);
  EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',tab);
  EXECUTE format('CREATE POLICY tenant_fence ON %I AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id())',tab);
  EXECUTE format('CREATE POLICY tenant_access ON %I USING(true) WITH CHECK(true)',tab);
  EXECUTE format('GRANT SELECT ON %I TO fsm_app_runtime,fsm_worker_runtime',tab);
 END LOOP;
END $$;
GRANT INSERT ON invoice_checkout_sessions TO fsm_app_runtime;
GRANT INSERT,UPDATE (outcome,settles_at) ON invoice_sim_intents TO fsm_app_runtime,fsm_worker_runtime;
GRANT UPDATE (lease_until,deliveries,callback_at) ON invoice_sim_intents TO fsm_worker_runtime;
