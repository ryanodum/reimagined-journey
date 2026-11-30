-- Event capture and execution creation commit with the document transition.
CREATE TABLE automation_events (
 tenant_id uuid NOT NULL REFERENCES tenants, id uuid NOT NULL DEFAULT gen_random_uuid(),
 object_kind text NOT NULL CHECK(object_kind IN ('quote','invoice')), document_id uuid NOT NULL,
 event_name text NOT NULL, occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant_id,id)
);
ALTER TABLE automation_executions ADD FOREIGN KEY(tenant_id,source_event_id) REFERENCES automation_events,
 ADD COLUMN outcome text, ADD COLUMN evaluated_at timestamptz;
CREATE UNIQUE INDEX one_enabled_automation_revision ON automation_definitions(tenant_id,stable_key) WHERE enabled;
CREATE INDEX active_automation_triggers ON automation_definitions(tenant_id,trigger_object,trigger_event) WHERE enabled;
CREATE INDEX due_automation_executions ON automation_executions(tenant_id,due_at,id) WHERE state='scheduled';
CREATE TABLE automation_notices (
 tenant_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), execution_id uuid NOT NULL,
 action_id uuid NOT NULL, client_id uuid NOT NULL, channel text NOT NULL CHECK(channel IN('sms','email')),
 recipient text NOT NULL, subject text NOT NULL, body text NOT NULL,
 state text NOT NULL DEFAULT 'queued' CHECK(state IN('queued','sending','sent','delivered','failed','uncertain','suppressed')),
 retry_at timestamptz NOT NULL DEFAULT now(), attempts integer NOT NULL DEFAULT 0, provider_ref text, error_code text,
 PRIMARY KEY(tenant_id,id), UNIQUE(tenant_id,execution_id,action_id,channel,recipient),
 FOREIGN KEY(tenant_id,execution_id) REFERENCES automation_executions,
 FOREIGN KEY(tenant_id,action_id) REFERENCES automation_actions, FOREIGN KEY(tenant_id,client_id) REFERENCES clients
);
CREATE INDEX due_automation_notices ON automation_notices(tenant_id,retry_at) WHERE state IN('queued','sending');
DO $$ DECLARE tab text; BEGIN
 FOREACH tab IN ARRAY ARRAY['automation_events','automation_notices'] LOOP
  EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',tab);
  EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',tab);
  EXECUTE format('CREATE POLICY tenant_fence ON %I AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id())',tab);
  EXECUTE format('CREATE POLICY tenant_access ON %I USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id())',tab);
 END LOOP;
END $$;
CREATE FUNCTION fsm.automation_due(at_time timestamptz, tz text, days integer, hour integer) RETURNS timestamptz
 LANGUAGE sql STABLE STRICT AS $$
 SELECT (((at_time AT TIME ZONE tz)::date+days+CASE WHEN days=0 AND (at_time AT TIME ZONE tz)::time>make_time(hour,0,0) THEN 1 ELSE 0 END)+make_time(hour,0,0)) AT TIME ZONE tz
$$;
CREATE FUNCTION fsm.capture_automation_event() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,fsm AS $$
DECLARE kind text := TG_ARGV[0]; new_state text; old_state text; eid uuid; at_time timestamptz := clock_timestamp(); tz text;
BEGIN
 new_state := to_jsonb(NEW)->>TG_ARGV[1];
 IF TG_OP='UPDATE' THEN old_state:=to_jsonb(OLD)->>TG_ARGV[1]; END IF;
 IF new_state IS NOT DISTINCT FROM old_state OR NOT EXISTS(SELECT FROM automation_definitions WHERE tenant_id=NEW.tenant_id AND enabled AND trigger_object=kind AND trigger_event=new_state) THEN RETURN NEW; END IF;
 SELECT timezone INTO tz FROM tenants WHERE id=NEW.tenant_id;
 INSERT INTO automation_events(tenant_id,object_kind,document_id,event_name,occurred_at) VALUES(NEW.tenant_id,kind,NEW.id,new_state,at_time) RETURNING id INTO eid;
 INSERT INTO automation_executions(tenant_id,definition_id,source_event_id,quote_id,invoice_id,due_at,state)
 SELECT tenant_id,id,eid,CASE WHEN kind='quote' THEN NEW.id END,CASE WHEN kind='invoice' THEN NEW.id END,
 CASE WHEN local_hour IS NULL THEN (((at_time AT TIME ZONE tz)+make_interval(days=>delay_days)) AT TIME ZONE tz) ELSE fsm.automation_due(at_time,tz,delay_days,local_hour) END,'scheduled'
 FROM automation_definitions WHERE tenant_id=NEW.tenant_id AND enabled AND trigger_object=kind AND trigger_event=new_state;
 RETURN NEW;
END $$;
CREATE TRIGGER quote_automation AFTER INSERT OR UPDATE OF status ON quotes FOR EACH ROW EXECUTE FUNCTION fsm.capture_automation_event('quote','status');
CREATE TRIGGER invoice_automation AFTER INSERT OR UPDATE OF state ON invoices FOR EACH ROW EXECUTE FUNCTION fsm.capture_automation_event('invoice','state');
REVOKE ALL ON FUNCTION fsm.capture_automation_event() FROM PUBLIC;
GRANT SELECT,INSERT ON automation_definitions,automation_conditions,automation_actions,message_templates TO fsm_app_runtime;
GRANT UPDATE(enabled) ON automation_definitions TO fsm_app_runtime;
GRANT SELECT ON automation_executions,automation_notices TO fsm_app_runtime;
GRANT SELECT ON automation_definitions,automation_conditions,automation_actions,message_templates,automation_executions,automation_notices,
 client_tags,client_tag_assignments,quote_lines,invoice_lines,quotes,invoices,clients,contact_methods,contacts,channel_suppressions,quote_message_queue,invoice_deliveries,addon_subscriptions TO fsm_worker_runtime;
GRANT UPDATE(state,action_cursor,outcome,evaluated_at) ON automation_executions TO fsm_worker_runtime;
GRANT INSERT ON automation_notices,client_tag_assignments,client_tags TO fsm_worker_runtime;
GRANT UPDATE(state,retry_at,attempts,provider_ref,error_code) ON automation_notices TO fsm_worker_runtime;
GRANT UPDATE(status,loss_reason) ON quotes TO fsm_worker_runtime;
GRANT UPDATE(state,error_code) ON automation_notices TO fsm_app_runtime;
ALTER TABLE automation_notices ADD COLUMN callback_token uuid NOT NULL DEFAULT gen_random_uuid(), ADD COLUMN callback_due_at timestamptz;
GRANT UPDATE(callback_due_at) ON automation_notices TO fsm_worker_runtime;
CREATE INDEX due_automation_callbacks ON automation_notices(tenant_id,callback_due_at) WHERE callback_due_at IS NOT NULL AND state='sent';
GRANT SELECT(display_name) ON tenants TO fsm_worker_runtime;
