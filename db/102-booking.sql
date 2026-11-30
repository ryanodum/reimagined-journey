ALTER TABLE booking_forms ADD COLUMN assessment_duration_minutes int NOT NULL DEFAULT 60
  CHECK(assessment_duration_minutes BETWEEN 15 AND 720);

-- At most one job produced by a particular request, including simultaneous approvals.
CREATE UNIQUE INDEX one_converted_job_per_request ON jobs(tenant_id,request_id) WHERE request_id IS NOT NULL;
CREATE INDEX assessments_request ON assessments(tenant_id,request_id);
CREATE INDEX booking_window_lookup ON booking_work_windows(tenant_id,form_id,iso_weekday,member_id);
CREATE TABLE booking_commands (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL,
  input_digest bytea NOT NULL CHECK(octet_length(input_digest)=32),
  result jsonb NOT NULL,
  PRIMARY KEY(tenant_id,id)
);
ALTER TABLE booking_commands ENABLE ROW LEVEL SECURITY;
ALTER TABLE booking_commands FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_access ON booking_commands USING (tenant_id=fsm.tenant_id()) WITH CHECK (tenant_id=fsm.tenant_id());
CREATE POLICY tenant_fence ON booking_commands AS RESTRICTIVE USING (tenant_id=fsm.tenant_id()) WITH CHECK (tenant_id=fsm.tenant_id());
GRANT SELECT,INSERT ON booking_commands TO fsm_app_runtime;
GRANT SELECT ON booking_forms,booking_form_versions,booking_form_services,booking_work_windows,catalog_items,services,
  requested_services,requests,properties,jobs,job_lines,visits,assessments,schedule_items,schedule_assignments,worker_reservations
  TO fsm_app_runtime;
GRANT INSERT ON jobs,job_lines,visits,schedule_items,schedule_assignments,assessments,worker_reservations,services,catalog_items
  TO fsm_app_runtime;
GRANT UPDATE (status) ON requests TO fsm_app_runtime;
GRANT UPDATE (state) ON schedule_items TO fsm_app_runtime;
GRANT UPDATE (status) ON assessments TO fsm_app_runtime;
GRANT DELETE ON worker_reservations TO fsm_app_runtime;
GRANT UPDATE(name,description,unit_price_minor) ON catalog_items TO fsm_app_runtime;
GRANT UPDATE(duration_minutes,quantity_allowed,published) ON services TO fsm_app_runtime;

CREATE TABLE booking_notifications (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  recipient_id uuid NOT NULL,
  request_id uuid NOT NULL,
  item_id uuid NOT NULL,
  kind text NOT NULL CHECK(kind IN ('pending_assessment','confirmed','declined')),
  created_at timestamptz NOT NULL DEFAULT now(),
  read_at timestamptz,
  PRIMARY KEY(tenant_id,id),
  FOREIGN KEY(tenant_id,recipient_id) REFERENCES members(tenant_id,id),
  FOREIGN KEY(tenant_id,request_id) REFERENCES requests(tenant_id,id),
  FOREIGN KEY(tenant_id,item_id) REFERENCES schedule_items(tenant_id,id),
  UNIQUE(tenant_id,recipient_id,item_id,kind)
);
CREATE INDEX booking_notification_feed ON booking_notifications(tenant_id,recipient_id,created_at DESC,id);
ALTER TABLE booking_notifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE booking_notifications FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_access ON booking_notifications USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
CREATE POLICY tenant_fence ON booking_notifications AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
GRANT SELECT,INSERT,UPDATE(read_at) ON booking_notifications TO fsm_app_runtime;
GRANT SELECT ON member_notification_preferences TO fsm_app_runtime;
