ALTER TABLE time_entries ADD COLUMN IF NOT EXISTS start_monotonic_ms bigint CHECK(start_monotonic_ms >= 0),
  ADD COLUMN IF NOT EXISTS start_boot_id uuid;

ALTER TABLE visit_arrival_shares ADD COLUMN report_digest bytea,
  ADD COLUMN report_session_id uuid,
  ADD FOREIGN KEY(tenant_id,report_session_id) REFERENCES access_sessions(tenant_id,id);
GRANT UPDATE(report_digest,report_session_id) ON visit_arrival_shares TO fsm_app_runtime;

GRANT UPDATE(outcome) ON terminal_sim_intents TO fsm_app_runtime;

CREATE OR REPLACE FUNCTION fsm.notify_schedule_change() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  PERFORM pg_notify('fsm_communications',json_build_object('tenant',coalesce(NEW.tenant_id,OLD.tenant_id),'kind','schedule')::text);
  RETURN NULL;
END;
$$;

DO $$
DECLARE tab text;
BEGIN
  FOREACH tab IN ARRAY ARRAY['schedule_items','visits','time_entries'] LOOP
    EXECUTE format('CREATE OR REPLACE TRIGGER schedule_change AFTER INSERT OR UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION fsm.notify_schedule_change()',tab);
  END LOOP;
END;
$$;
