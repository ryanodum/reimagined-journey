ALTER TABLE schedule_items ADD COLUMN created_by uuid,
  ADD FOREIGN KEY (tenant_id,created_by) REFERENCES members(tenant_id,id);
CREATE TABLE dispatch_commands (
  tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL,member_id uuid NOT NULL,
  operation text NOT NULL,input_digest bytea NOT NULL CHECK(octet_length(input_digest)=32),
  result jsonb NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(tenant_id,id),FOREIGN KEY(tenant_id,member_id) REFERENCES members(tenant_id,id)
);
ALTER TABLE dispatch_commands ENABLE ROW LEVEL SECURITY;
ALTER TABLE dispatch_commands FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON dispatch_commands AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
CREATE POLICY tenant_access ON dispatch_commands USING(true) WITH CHECK(true);
DO $$
DECLARE exclusion_name name;
BEGIN
  SELECT conname INTO STRICT exclusion_name FROM pg_constraint WHERE conrelid='worker_reservations'::regclass AND contype='x';
  EXECUTE format('ALTER TABLE worker_reservations RENAME CONSTRAINT %I TO worker_reservations_no_overlap',exclusion_name);
END $$;
CREATE INDEX dispatch_crew_upcoming ON schedule_crews(tenant_id, crew_id, schedule_item_id);
GRANT SELECT,INSERT ON dispatch_commands TO fsm_app_runtime;
GRANT SELECT,INSERT,UPDATE ON crews,crew_memberships,dispatch_routes TO fsm_app_runtime;
GRANT SELECT,INSERT,UPDATE,DELETE ON dispatch_stops,schedule_crews,schedule_assignments TO fsm_app_runtime;
GRANT SELECT,INSERT,UPDATE ON schedule_items TO fsm_app_runtime;
GRANT SELECT ON jobs,visits,booking_work_windows,properties TO fsm_app_runtime;
CREATE TABLE dispatch_worker_hours (
  tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL DEFAULT gen_random_uuid(),member_id uuid NOT NULL,
  weekday smallint NOT NULL CHECK(weekday BETWEEN 1 AND 7),local_start time NOT NULL,local_end time NOT NULL,timezone text NOT NULL,
  PRIMARY KEY(tenant_id,id),FOREIGN KEY(tenant_id,member_id) REFERENCES members(tenant_id,id),CHECK(local_end>local_start),
  UNIQUE(tenant_id,member_id,weekday,local_start)
);
ALTER TABLE dispatch_worker_hours ENABLE ROW LEVEL SECURITY;
ALTER TABLE dispatch_worker_hours FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON dispatch_worker_hours AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
CREATE POLICY tenant_access ON dispatch_worker_hours USING(true) WITH CHECK(true);
GRANT SELECT,INSERT,DELETE ON dispatch_worker_hours TO fsm_app_runtime;

GRANT SELECT,INSERT,DELETE ON master_route_properties TO fsm_app_runtime;
