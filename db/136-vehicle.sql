CREATE TABLE vehicle_enrollments (
 tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL DEFAULT gen_random_uuid(),device_id uuid NOT NULL,member_id uuid NOT NULL,
 session_id uuid NOT NULL,token_hash bytea NOT NULL CHECK(octet_length(token_hash)=32),consented_at timestamptz NOT NULL DEFAULT now(),
 expires_at timestamptz NOT NULL,revoked_at timestamptz,PRIMARY KEY(tenant_id,id),
 FOREIGN KEY(tenant_id,device_id) REFERENCES field_devices(tenant_id,id),FOREIGN KEY(tenant_id,session_id) REFERENCES access_sessions(tenant_id,id),
 FOREIGN KEY(tenant_id,member_id) REFERENCES members(tenant_id,id)
);
CREATE UNIQUE INDEX current_vehicle_installation ON vehicle_enrollments(tenant_id,device_id) WHERE revoked_at IS NULL;
CREATE TABLE vehicle_arrival_messages (
 tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL,enrollment_id uuid NOT NULL,visit_id uuid NOT NULL,service_day date NOT NULL,
 recipient_method_id uuid NOT NULL,recipient text NOT NULL,body text NOT NULL,eta_minutes smallint NOT NULL CHECK(eta_minutes BETWEEN 1 AND 120),
 state text NOT NULL DEFAULT 'queued' CHECK(state IN('queued','submitting','accepted','delivered','failed','uncertain','suppressed')),
 due_at timestamptz NOT NULL DEFAULT now(),created_at timestamptz NOT NULL DEFAULT now(),attempts smallint NOT NULL DEFAULT 0,claimed_at timestamptz,
 provider_ref text,callback_nonce bytea NOT NULL DEFAULT gen_random_bytes(32),PRIMARY KEY(tenant_id,id),UNIQUE(tenant_id,visit_id,service_day),
 FOREIGN KEY(tenant_id,enrollment_id) REFERENCES vehicle_enrollments(tenant_id,id),FOREIGN KEY(tenant_id,visit_id) REFERENCES visits(tenant_id,id),
 FOREIGN KEY(tenant_id,recipient_method_id) REFERENCES contact_methods(tenant_id,id)
);
CREATE INDEX due_vehicle_arrivals ON vehicle_arrival_messages(tenant_id,due_at) WHERE state='queued';
CREATE TABLE vehicle_sms_sim_mailbox (
 tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL,recipient text NOT NULL,body text NOT NULL,received_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(tenant_id,id),FOREIGN KEY(tenant_id,id) REFERENCES vehicle_arrival_messages(tenant_id,id)
);
DO $$ DECLARE n text; BEGIN FOREACH n IN ARRAY ARRAY['vehicle_enrollments','vehicle_arrival_messages','vehicle_sms_sim_mailbox'] LOOP
 EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',n); EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',n);
 EXECUTE format('CREATE POLICY tenant_fence ON %I AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id())',n);
 EXECUTE format('CREATE POLICY tenant_access ON %I USING(true) WITH CHECK(true)',n);
END LOOP; END $$;
GRANT SELECT,INSERT,UPDATE(revoked_at) ON vehicle_enrollments TO fsm_app_runtime;
GRANT SELECT,INSERT,UPDATE(state,provider_ref) ON vehicle_arrival_messages TO fsm_app_runtime;
GRANT SELECT,UPDATE(state,provider_ref,due_at,attempts,claimed_at) ON vehicle_arrival_messages TO fsm_worker_runtime;
GRANT SELECT,INSERT ON vehicle_sms_sim_mailbox TO fsm_worker_runtime;
GRANT SELECT ON vehicle_enrollments,field_devices,channel_suppressions,property_contacts,contact_methods,contacts,role_capabilities,member_permissions,crews,subscriptions,addon_subscriptions TO fsm_worker_runtime;
GRANT SELECT(id,tenant_id,member_id,expires_at,revoked_at) ON access_sessions TO fsm_worker_runtime;
GRANT SELECT(id,access_state,policy_epoch,channel,country,timezone,display_name) ON tenants TO fsm_worker_runtime;
GRANT SELECT(id,tenant_id,state,role_key,identity_id) ON members TO fsm_worker_runtime;
GRANT SELECT ON schedule_items,schedule_assignments,visits,properties,dispatch_routes,dispatch_stops TO fsm_worker_runtime;
GRANT SELECT(tenant_id,id,property_id,client_id) ON jobs TO fsm_worker_runtime;
GRANT SELECT ON channel_suppressions TO fsm_app_runtime;
