-- Selected team members receive a separate export built under their own current permissions.
ALTER TABLE report_schedules ADD COLUMN connection_id uuid,
 ADD COLUMN cadence text CHECK(cadence IN('daily','weekdays','weekly','monthly')),
 ADD COLUMN local_time time,ADD COLUMN period_day smallint, ADD COLUMN command_id uuid,
 ADD COLUMN command_digest text, ADD FOREIGN KEY(tenant_id,connection_id) REFERENCES connector_connections(tenant_id,id),
 ADD UNIQUE(tenant_id,command_id);
CREATE TABLE report_external_recipients(
 tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL DEFAULT gen_random_uuid(),
 name text NOT NULL,email text NOT NULL,authorized_by uuid NOT NULL,authorized_at timestamptz NOT NULL DEFAULT now(),revoked_at timestamptz,
 PRIMARY KEY(tenant_id,id), FOREIGN KEY(tenant_id,authorized_by) REFERENCES members(tenant_id,id)
);
CREATE UNIQUE INDEX report_live_external ON report_external_recipients(tenant_id,lower(email)) WHERE revoked_at IS NULL;
CREATE TABLE report_schedule_runs(
 tenant_id uuid NOT NULL, schedule_id uuid NOT NULL, scheduled_at timestamptz NOT NULL,
 recipient_ref uuid NOT NULL,recipient_id uuid,external_recipient_id uuid, export_id uuid, result text NOT NULL CHECK(result IN('queued','skipped')),
 detail text,PRIMARY KEY(tenant_id,schedule_id,scheduled_at,recipient_ref),UNIQUE(tenant_id,export_id),
 FOREIGN KEY(tenant_id,schedule_id) REFERENCES report_schedules(tenant_id,id),
 CHECK(num_nonnulls(recipient_id,external_recipient_id)=1 AND recipient_ref=coalesce(recipient_id,external_recipient_id)),
 FOREIGN KEY(tenant_id,external_recipient_id) REFERENCES report_external_recipients(tenant_id,id),
 FOREIGN KEY(tenant_id,recipient_id) REFERENCES members(tenant_id,id), FOREIGN KEY(tenant_id,export_id) REFERENCES report_exports(tenant_id,id),
 CHECK ((result='queued')=(export_id IS NOT NULL))
);
CREATE TABLE report_mailbox(
 tenant_id uuid NOT NULL,export_id uuid NOT NULL,recipient text NOT NULL,received_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(tenant_id,export_id), FOREIGN KEY(tenant_id,export_id) REFERENCES report_exports(tenant_id,id)
);
DO $$ DECLARE t text;BEGIN FOREACH t IN ARRAY ARRAY['report_schedule_runs','report_mailbox','report_external_recipients'] LOOP
 EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',t); EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',t);
 EXECUTE format('CREATE POLICY tenant_fence ON %I AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id())',t);
 EXECUTE format('CREATE POLICY tenant_access ON %I USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id())',t);
END LOOP;END $$;
-- PostgreSQL uses standard time at fall overlap, and shifts forward across a spring gap.
CREATE FUNCTION fsm.next_report_delivery(instant timestamptz,zone text,wall_time time,cadence text,day_number int)
RETURNS timestamptz LANGUAGE sql STABLE STRICT AS $$
 SELECT min(ts) FROM (
  SELECT (d+wall_time) AT TIME ZONE zone AS ts FROM (
   SELECT (instant AT TIME ZONE zone)::date+i AS d FROM generate_series(0,63)i
  ) dates WHERE cadence='daily' OR (cadence='weekdays' AND extract(isodow FROM d)<6)
   OR (cadence='weekly' AND extract(isodow FROM d)=day_number) OR (cadence='monthly' AND extract(day FROM d)=day_number)
 ) candidates WHERE ts>instant
$$;
CREATE UNIQUE INDEX one_active_report_scheduler ON connector_connections(tenant_id) WHERE provider_key='report_scheduler' AND status='connected';
CREATE FUNCTION fsm.pause_disconnected_schedules() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
BEGIN
 IF NEW.provider_key='report_scheduler' AND OLD.status='connected' AND NEW.status<>'connected' THEN
  UPDATE public.report_schedules SET enabled=false WHERE tenant_id=NEW.tenant_id AND connection_id=NEW.id;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER pause_disconnected_schedules AFTER UPDATE OF status ON connector_connections FOR EACH ROW EXECUTE FUNCTION fsm.pause_disconnected_schedules();
CREATE INDEX report_schedule_due ON report_schedules(tenant_id,next_run_at) WHERE enabled AND connection_id IS NOT NULL;
GRANT SELECT,INSERT ON report_external_recipients TO fsm_app_runtime;
GRANT UPDATE(revoked_at) ON report_external_recipients TO fsm_app_runtime;
GRANT SELECT ON report_external_recipients TO fsm_worker_runtime;
GRANT SELECT,INSERT ON report_presets,report_schedules TO fsm_app_runtime;
GRANT UPDATE(enabled) ON report_schedules TO fsm_app_runtime;
GRANT SELECT ON report_schedule_runs TO fsm_app_runtime;
GRANT SELECT ON report_presets,report_schedules,report_schedule_runs TO fsm_worker_runtime;
GRANT UPDATE(next_run_at) ON report_schedules TO fsm_worker_runtime;
GRANT INSERT ON report_exports,report_export_files,report_schedule_runs,report_mailbox TO fsm_worker_runtime;
GRANT SELECT ON report_mailbox TO fsm_worker_runtime;
GRANT SELECT ON client_attributions,job_visit_earnings,invoice_sources,credit_applications,referral_redemptions,journal_entries,refunds,payment_allocations,payments,quote_deliveries,quote_revisions TO fsm_worker_runtime;
