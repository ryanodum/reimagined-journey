ALTER TABLE time_entries ADD COLUMN note text NOT NULL DEFAULT '', ADD COLUMN origin_timer_id uuid;
ALTER TABLE time_entries ADD FOREIGN KEY(tenant_id,origin_timer_id) REFERENCES time_entries(tenant_id,id) DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE expenses ADD COLUMN receipt_reference text, ADD COLUMN approved_at timestamptz, ADD COLUMN approved_by uuid,
  ADD FOREIGN KEY(tenant_id,approved_by) REFERENCES members(tenant_id,id);
CREATE UNIQUE INDEX expense_receipt_reference ON expenses(tenant_id,lower(receipt_reference)) WHERE receipt_reference IS NOT NULL;
CREATE UNIQUE INDEX expense_receipt_single ON expenses(tenant_id,receipt_asset_id) WHERE receipt_asset_id IS NOT NULL;
ALTER TABLE pay_periods ADD CONSTRAINT payroll_period_overlap EXCLUDE USING gist(tenant_id WITH =,daterange(starts_on,ends_on,'[]') WITH &&);
ALTER TABLE profit_digests ADD COLUMN job_ids uuid[] NOT NULL DEFAULT '{}';
CREATE TABLE workforce_commands(tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL,member_id uuid NOT NULL,
 input_hash bytea NOT NULL,result jsonb NOT NULL,PRIMARY KEY(tenant_id,id),FOREIGN KEY(tenant_id,member_id) REFERENCES members(tenant_id,id));
CREATE TABLE workforce_notifications(tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL DEFAULT gen_random_uuid(),
 member_id uuid NOT NULL,kind text NOT NULL CHECK(kind IN('break_end','profit_digest')),
 source_id uuid NOT NULL,due_at timestamptz NOT NULL,subject text NOT NULL,body text NOT NULL,acknowledged_at timestamptz,
 delivered_at timestamptz,attempts int NOT NULL DEFAULT 0,next_attempt_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(tenant_id,id),UNIQUE(tenant_id,kind,source_id,member_id),FOREIGN KEY(tenant_id,member_id) REFERENCES members(tenant_id,id));
CREATE TABLE workforce_mailbox(tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL,
 recipient text NOT NULL,subject text NOT NULL,body text NOT NULL,delivered_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(tenant_id,id),FOREIGN KEY(tenant_id,id) REFERENCES workforce_notifications(tenant_id,id));
CREATE TABLE qbo_payroll_simulator(tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL,
 connection_id uuid NOT NULL,external_id text NOT NULL,payload jsonb NOT NULL,
 PRIMARY KEY(tenant_id,id),UNIQUE(tenant_id,connection_id,external_id),
 FOREIGN KEY(tenant_id,connection_id) REFERENCES accounting_connections(tenant_id,id));
ALTER TABLE payroll_exports ADD COLUMN approved_seconds int NOT NULL DEFAULT 0,
 ADD COLUMN status text NOT NULL DEFAULT 'queued' CHECK(status IN ('queued','sent','retry')), ADD COLUMN external_id text;
DO $$ DECLARE rel text; BEGIN
 FOREACH rel IN ARRAY ARRAY['workforce_commands','workforce_notifications','workforce_mailbox','qbo_payroll_simulator'] LOOP
  EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',rel);EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',rel);
  EXECUTE format('CREATE POLICY tenant_fence ON %I AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id())',rel);
  EXECUTE format('CREATE POLICY tenant_access ON %I USING(true) WITH CHECK(true)',rel);
 END LOOP;
END $$;
CREATE INDEX time_entries_period_day ON time_entries(tenant_id,member_id,started_at,ended_at);
CREATE INDEX workforce_notifications_due ON workforce_notifications(tenant_id,next_attempt_at) WHERE delivered_at IS NULL;
CREATE UNIQUE INDEX payroll_extra_reimbursement_once ON payroll_extras(tenant_id,source_id) WHERE kind='expense_reimbursement';
CREATE FUNCTION fsm.protect_reimbursed_expense() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF OLD.paid_period_id IS NOT NULL THEN RAISE EXCEPTION 'Paid reimbursements are immutable'; END IF;
 IF TG_OP='DELETE' THEN RETURN OLD; END IF;RETURN NEW;
END $$;
CREATE TRIGGER protect_reimbursed_expense BEFORE UPDATE OR DELETE ON expenses FOR EACH ROW EXECUTE FUNCTION fsm.protect_reimbursed_expense();
GRANT SELECT,INSERT ON workforce_commands,workforce_notifications,workforce_mailbox,qbo_payroll_simulator,
 time_entries,pay_periods,payroll_extras,time_categories,overtime_rules,overtime_buckets,labor_rates,
 expense_categories,expenses,profit_thresholds,profit_alerts,profit_digests,accounting_sync_items,payroll_exports TO fsm_app_runtime;
GRANT UPDATE,DELETE ON time_entries,overtime_buckets TO fsm_app_runtime;
GRANT UPDATE ON time_categories,pay_periods,payroll_extras,expenses,profit_thresholds,profit_alerts,profit_digests,workforce_notifications,
 accounting_sync_items,payroll_exports TO fsm_app_runtime;
GRANT SELECT ON accounting_connections,accounting_mappings,invoice_lines,invoice_sources,payment_allocations,payments,chart_accounts,
 billing_schedules,job_lines,jobs,visits,job_visit_earnings TO fsm_app_runtime;
CREATE FUNCTION fsm.workforce_recipient(t uuid,m uuid) RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT i.email FROM public.members x JOIN public.identities i ON i.id=x.identity_id
 WHERE t=fsm.tenant_id() AND x.tenant_id=t AND x.id=m AND x.state='active' AND x.role_key IN ('owner','admin')
$$;
REVOKE ALL ON FUNCTION fsm.workforce_recipient(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fsm.workforce_recipient(uuid,uuid) TO fsm_app_runtime,fsm_worker_runtime;
GRANT SELECT(tenant_id,provider_key,member_id,status) ON connector_connections TO fsm_app_runtime;
GRANT SELECT(tenant_id,id,job_id,tip_minor,client_id,currency) ON payment_attempts TO fsm_app_runtime;
ALTER TABLE accounting_mappings ADD COLUMN verified_employee_name text;
GRANT UPDATE(verified_employee_name) ON accounting_mappings TO fsm_app_runtime;
ALTER TABLE payroll_exports ADD COLUMN approved_note text NOT NULL DEFAULT '';
GRANT SELECT,UPDATE ON workforce_notifications,profit_digests,payroll_exports,accounting_sync_items TO fsm_worker_runtime;
GRANT SELECT,INSERT ON workforce_mailbox,qbo_payroll_simulator TO fsm_worker_runtime;
GRANT SELECT(tenant_id,id,active,provider,account_ref,credential_ref,payroll_enabled,country) ON accounting_connections TO fsm_worker_runtime;
GRANT SELECT(tenant_id,id,local_id,connection_id,entity_type,external_id,verified_employee_name) ON accounting_mappings TO fsm_worker_runtime;
GRANT SELECT(tenant_id,id,member_id,approved_at,paid_at) ON time_entries TO fsm_worker_runtime;
GRANT SELECT(tenant_id,id,state,display_name) ON members TO fsm_worker_runtime;
CREATE TABLE workforce_digest_days(tenant_id uuid NOT NULL REFERENCES tenants(id),local_date date NOT NULL,PRIMARY KEY(tenant_id,local_date));
ALTER TABLE workforce_digest_days ENABLE ROW LEVEL SECURITY;
ALTER TABLE workforce_digest_days FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON workforce_digest_days AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
CREATE POLICY tenant_access ON workforce_digest_days USING(true) WITH CHECK(true);
GRANT SELECT,INSERT ON workforce_digest_days,profit_digests,workforce_notifications TO fsm_worker_runtime;
GRANT SELECT,INSERT,UPDATE ON profit_alerts TO fsm_worker_runtime;
GRANT SELECT ON fsm.job_access,fsm.current_crew_memberships,job_team_members,crew_memberships,visits,schedule_assignments,schedule_crews,
 job_lines,job_visit_earnings,time_entries,expenses,profit_thresholds,invoices,invoice_lines,billing_schedules TO fsm_worker_runtime;
GRANT SELECT(tenant_id,id,title,kind,job_type,status,created_by,salesperson_id,quote_id,client_id,quote_discount_bps) ON jobs TO fsm_worker_runtime;
GRANT SELECT(tenant_id,id,created_by) ON clients,quotes TO fsm_worker_runtime;
GRANT SELECT(id,tenant_id,state,role_key) ON members TO fsm_worker_runtime;
GRANT SELECT ON subscriptions,role_capabilities,member_permissions TO fsm_worker_runtime;
GRANT SELECT(id,access_state,country,channel,timezone,currency) ON tenants TO fsm_worker_runtime;

ALTER TABLE payroll_exports ADD COLUMN requested_by uuid, ADD FOREIGN KEY(tenant_id,requested_by) REFERENCES members(tenant_id,id);
ALTER TABLE field_devices ADD COLUMN location_consent text NOT NULL DEFAULT 'none' CHECK(location_consent IN('none','foreground','background'));
ALTER TABLE field_settings ADD COLUMN location_mode_changed_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE field_waypoints ADD COLUMN source_id uuid;
CREATE UNIQUE INDEX field_action_waypoint_once ON field_waypoints(tenant_id,member_id,kind,source_id) WHERE source_id IS NOT NULL;
CREATE TABLE work_geofence_states(tenant_id uuid NOT NULL REFERENCES tenants(id),member_id uuid NOT NULL,visit_id uuid NOT NULL,
 inside boolean NOT NULL,last_observed_at timestamptz NOT NULL,PRIMARY KEY(tenant_id,member_id,visit_id),
 FOREIGN KEY(tenant_id,member_id) REFERENCES members(tenant_id,id),FOREIGN KEY(tenant_id,visit_id) REFERENCES visits(tenant_id,id));
ALTER TABLE work_geofence_states ENABLE ROW LEVEL SECURITY;
ALTER TABLE work_geofence_states FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON work_geofence_states AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
CREATE POLICY tenant_access ON work_geofence_states USING(true) WITH CHECK(true);
GRANT SELECT,INSERT,UPDATE ON work_geofence_states,field_settings TO fsm_app_runtime;
GRANT SELECT,INSERT ON field_waypoints TO fsm_app_runtime;
GRANT SELECT,UPDATE(location_consent) ON field_devices TO fsm_app_runtime;
