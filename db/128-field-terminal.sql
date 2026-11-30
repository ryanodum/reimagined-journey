-- Field devices may collect only after a tenant administrator enrolls a location or reader.
CREATE TABLE field_terminal_devices (
 tenant_id uuid NOT NULL,device_id uuid NOT NULL,mode text NOT NULL CHECK(mode IN('tap','reader')),
 model text NOT NULL,os_version text NOT NULL,nfc boolean NOT NULL,approved boolean NOT NULL DEFAULT false,
 location_ref text,reader_ref text,
 PRIMARY KEY(tenant_id,device_id),
 FOREIGN KEY(tenant_id,device_id) REFERENCES field_devices(tenant_id,id),
 CHECK(mode<>'reader' OR reader_ref IS NOT NULL)
);
CREATE TABLE field_terminal_collections (
 tenant_id uuid NOT NULL,id uuid NOT NULL,device_id uuid NOT NULL,member_id uuid NOT NULL,visit_id uuid NOT NULL,
 invoice_id uuid NOT NULL,command_id uuid NOT NULL, gateway_id uuid NOT NULL, finished_at timestamptz,
 PRIMARY KEY(tenant_id,id),UNIQUE(tenant_id,command_id),
 FOREIGN KEY(tenant_id,id) REFERENCES payment_attempts(tenant_id,id),
 FOREIGN KEY(tenant_id,device_id) REFERENCES field_terminal_devices(tenant_id,device_id),
 FOREIGN KEY(tenant_id,member_id) REFERENCES members(tenant_id,id),FOREIGN KEY(tenant_id,visit_id) REFERENCES visits(tenant_id,id),
 FOREIGN KEY(tenant_id,invoice_id) REFERENCES invoices(tenant_id,id),FOREIGN KEY(tenant_id,gateway_id) REFERENCES payment_gateways(tenant_id,id)
);
CREATE UNIQUE INDEX terminal_one_collection ON field_terminal_collections(tenant_id,invoice_id) WHERE finished_at IS NULL;
CREATE TABLE terminal_sim_rules (
 tenant_id uuid NOT NULL,device_id uuid NOT NULL,outcome text NOT NULL CHECK(outcome IN('approve','decline','delay')),
 available_at timestamptz, PRIMARY KEY(tenant_id,device_id),
 FOREIGN KEY(tenant_id,device_id) REFERENCES field_terminal_devices(tenant_id,device_id)
);
CREATE TABLE terminal_sim_intents (
 tenant_id uuid NOT NULL,attempt_id uuid NOT NULL,gateway_id uuid NOT NULL,provider_ref text NOT NULL,
 amount_minor bigint NOT NULL CHECK(amount_minor>0),currency char(3) NOT NULL,outcome text NOT NULL,
 settles_at timestamptz NOT NULL,received_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(tenant_id,attempt_id),UNIQUE(tenant_id,provider_ref),
 FOREIGN KEY(tenant_id,attempt_id) REFERENCES payment_attempts(tenant_id,id),FOREIGN KEY(tenant_id,gateway_id) REFERENCES payment_gateways(tenant_id,id)
);
DO $$
DECLARE tab text;
BEGIN
 FOREACH tab IN ARRAY ARRAY['field_terminal_devices','field_terminal_collections','terminal_sim_rules','terminal_sim_intents'] LOOP
  EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',tab);
  EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',tab);
  EXECUTE format('CREATE POLICY tenant_fence ON %I AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id())',tab);
  EXECUTE format('CREATE POLICY tenant_access ON %I USING(true) WITH CHECK(true)',tab);
  EXECUTE format('GRANT SELECT ON %I TO fsm_app_runtime',tab);
 END LOOP;
END $$;
GRANT INSERT,UPDATE ON field_terminal_devices,field_terminal_collections TO fsm_app_runtime;
GRANT INSERT ON terminal_sim_intents TO fsm_app_runtime;
GRANT SELECT ON payment_gateways,field_devices,invoices,invoice_sources,payment_attempts,payments,payment_allocations,credit_applications,refunds,chart_accounts,book_periods,journal_entries,journal_lines,terminal_sessions TO fsm_app_runtime;
GRANT INSERT ON terminal_sessions,chart_accounts,journal_entries,journal_lines,payment_attempts,payments,payment_allocations,payment_receipts TO fsm_app_runtime;
GRANT UPDATE(posted) ON journal_entries TO fsm_app_runtime;
GRANT UPDATE(gateway_intent_ref,state,error_code) ON payment_attempts TO fsm_app_runtime;
GRANT UPDATE(state) ON invoices TO fsm_app_runtime;
ALTER TABLE terminal_sim_intents ADD COLUMN callback_at timestamptz, ADD COLUMN callback_lease_until timestamptz, ADD COLUMN callback_attempts integer NOT NULL DEFAULT 0;
CREATE INDEX terminal_pending_callbacks ON terminal_sim_intents(tenant_id,settles_at) WHERE callback_at IS NULL;
CREATE SCHEMA fsm_terminal_private;
CREATE TABLE fsm_terminal_private.local_key(singleton boolean PRIMARY KEY CHECK(singleton),secret bytea NOT NULL);
INSERT INTO fsm_terminal_private.local_key VALUES(true,gen_random_bytes(32));
CREATE FUNCTION fsm.terminal_sim_mac(payload text) RETURNS text
 LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,fsm_terminal_private
 AS $$ SELECT encode(public.hmac(convert_to(fsm.tenant_id()::text||'/'||payload,'utf8'),secret,'sha256'),'hex') FROM fsm_terminal_private.local_key WHERE singleton $$;
REVOKE ALL ON FUNCTION fsm.terminal_sim_mac(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fsm.terminal_sim_mac(text) TO fsm_app_runtime,fsm_worker_runtime;
GRANT SELECT,UPDATE(callback_at,callback_lease_until,callback_attempts) ON terminal_sim_intents TO fsm_worker_runtime;
GRANT INSERT,SELECT ON client_credits TO fsm_app_runtime;
