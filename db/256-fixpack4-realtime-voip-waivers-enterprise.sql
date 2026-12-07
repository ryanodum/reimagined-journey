GRANT SELECT(tenant_id,id,name,lead_source) ON call_tracking_sources TO fsm_report_reader;
GRANT SELECT(tenant_id,id,started_at,client_id,direction,call_tracking_source_id) ON voip_calls TO fsm_report_reader;
CREATE TABLE voip_tenant_settings (
  tenant_id uuid PRIMARY KEY REFERENCES tenants(id),
  provider_mode text NOT NULL CHECK(provider_mode IN ('twilio','simulator')),
  caller_id uuid, recording_enabled boolean NOT NULL DEFAULT true,
  forward_to text CHECK(forward_to ~ '^\+[1-9][0-9]{6,14}$'),
  FOREIGN KEY(tenant_id,caller_id) REFERENCES phone_numbers(tenant_id,id)
);
ALTER TABLE voip_calls ADD COLUMN call_control_state text NOT NULL DEFAULT 'active'
  CHECK(call_control_state IN ('active','on_hold','muted','transferred')),
  ADD COLUMN transferred_to text;
GRANT DELETE ON receptionist_ivr_options TO fsm_app_runtime;
ALTER TABLE receptionist_ivr_options DROP CONSTRAINT receptionist_ivr_options_action_check,
  ADD COLUMN ring_group_id uuid,
  ADD FOREIGN KEY(tenant_id,ring_group_id) REFERENCES voip_ring_groups(tenant_id,id),
  ADD CHECK(action IN ('intake','booking','transfer','callback','ring_group')),
  ADD CHECK((action='ring_group')=(ring_group_id IS NOT NULL));

CREATE TABLE service_waiver_templates (
  tenant_id uuid NOT NULL REFERENCES tenants(id), id uuid NOT NULL DEFAULT gen_random_uuid(),
  name text NOT NULL CHECK(length(trim(name)) BETWEEN 1 AND 240),
  body_markdown text NOT NULL CHECK(length(trim(body_markdown)) BETWEEN 1 AND 64000),
  require_signature boolean NOT NULL DEFAULT true, active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(tenant_id,id)
);
CREATE TABLE signed_service_waivers (
  tenant_id uuid NOT NULL REFERENCES tenants(id), id uuid NOT NULL DEFAULT gen_random_uuid(),
  template_id uuid NOT NULL, client_id uuid NOT NULL, job_id uuid,
  title text NOT NULL, body_snapshot text NOT NULL, require_signature boolean NOT NULL,
  status text NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','sent','signed','void')),
  signer_name text, signature_data text, signed_at timestamptz, channel text, created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(tenant_id,id),
  FOREIGN KEY(tenant_id,template_id) REFERENCES service_waiver_templates(tenant_id,id),
  FOREIGN KEY(tenant_id,client_id) REFERENCES clients(tenant_id,id),
  FOREIGN KEY(tenant_id,job_id) REFERENCES jobs(tenant_id,id),
  CHECK(status<>'signed' OR (signed_at IS NOT NULL AND signer_name IS NOT NULL AND (NOT require_signature OR signature_data IS NOT NULL)))
);
CREATE FUNCTION fsm.preserve_signed_waiver() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 IF OLD.status='signed' THEN RAISE EXCEPTION 'Signed waivers are immutable'; END IF;
 IF TG_OP='DELETE' THEN RETURN OLD; END IF;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION fsm.preserve_signed_waiver() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fsm.preserve_signed_waiver() TO fsm_app_runtime;
CREATE TRIGGER preserve_signed BEFORE UPDATE OR DELETE ON signed_service_waivers FOR EACH ROW EXECUTE FUNCTION fsm.preserve_signed_waiver();
CREATE TRIGGER preserve_signed BEFORE UPDATE OR DELETE ON project_lien_waivers FOR EACH ROW EXECUTE FUNCTION fsm.preserve_signed_waiver();

CREATE TABLE project_sov_lines (
  tenant_id uuid NOT NULL REFERENCES tenants(id), id uuid NOT NULL DEFAULT gen_random_uuid(), project_id uuid NOT NULL,
  position integer NOT NULL CHECK(position>0), item_code text NOT NULL, description text NOT NULL,
  scheduled_value_minor bigint NOT NULL CHECK(scheduled_value_minor>0),
  previous_billed_minor bigint NOT NULL DEFAULT 0 CHECK(previous_billed_minor>=0),
  current_billed_minor bigint NOT NULL DEFAULT 0 CHECK(current_billed_minor>=0),
  materials_stored_minor bigint NOT NULL DEFAULT 0 CHECK(materials_stored_minor>=0),
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(tenant_id,id), UNIQUE(tenant_id,project_id,item_code),
  FOREIGN KEY(tenant_id,project_id) REFERENCES commercial_projects(tenant_id,id),
  CHECK(previous_billed_minor+current_billed_minor+materials_stored_minor<=scheduled_value_minor)
);
ALTER TABLE project_billing_documents ADD COLUMN sov_snapshot jsonb;
ALTER TABLE automation_definitions ADD COLUMN delay_direction text NOT NULL DEFAULT 'after' CHECK(delay_direction IN ('after','before'));

CREATE TABLE member_totp_factors (
  tenant_id uuid NOT NULL, member_id uuid NOT NULL, totp_secret_encrypted bytea NOT NULL,
  totp_enabled_at timestamptz, last_step bigint,
  PRIMARY KEY(tenant_id,member_id), FOREIGN KEY(tenant_id,member_id) REFERENCES members(tenant_id,id)
);

DO $$
DECLARE rel text;
BEGIN
 FOREACH rel IN ARRAY ARRAY['voip_tenant_settings','project_sov_lines','service_waiver_templates','signed_service_waivers','member_totp_factors'] LOOP
  EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',rel);
  EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',rel);
  EXECUTE format('CREATE POLICY tenant_fence ON %I AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id())',rel);
  EXECUTE format('CREATE POLICY tenant_access ON %I USING(true) WITH CHECK(true)',rel);
 END LOOP;
END $$;
GRANT SELECT,INSERT,UPDATE ON voip_tenant_settings,project_sov_lines,service_waiver_templates,signed_service_waivers,member_totp_factors TO fsm_app_runtime;
GRANT DELETE ON project_sov_lines,member_totp_factors TO fsm_app_runtime;
GRANT SELECT ON voip_tenant_settings TO fsm_worker_runtime;
GRANT INSERT(sov_snapshot) ON project_billing_documents TO fsm_app_runtime;
GRANT INSERT(delay_direction),UPDATE(delay_direction) ON automation_definitions TO fsm_app_runtime;
GRANT SELECT(delay_direction) ON automation_definitions TO fsm_worker_runtime;
GRANT SELECT(tenant_id,id,occurred_at,event_name) ON automation_events TO fsm_worker_runtime;

-- Only opaque invalidations travel through NOTIFY. Subscribers re-read under current session policy.
CREATE FUNCTION fsm.notify_communications() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 PERFORM pg_notify('fsm_communications',json_build_object('tenant',NEW.tenant_id,'kind',TG_ARGV[0])::text);
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION fsm.notify_communications() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fsm.notify_communications() TO fsm_app_runtime,fsm_worker_runtime;
CREATE TRIGGER notify_call AFTER INSERT OR UPDATE ON voip_calls FOR EACH ROW WHEN(NEW.direction='inbound') EXECUTE FUNCTION fsm.notify_communications('call');
CREATE TRIGGER notify_sms AFTER INSERT OR UPDATE ON communication_messages FOR EACH ROW WHEN(NEW.channel IN ('sms','mms')) EXECUTE FUNCTION fsm.notify_communications('sms');
CREATE TRIGGER notify_unread AFTER UPDATE OF unread,archived_at,removed ON communication_threads FOR EACH ROW EXECUTE FUNCTION fsm.notify_communications('sms');

CREATE OR REPLACE VIEW crm_history_rows WITH (security_invoker = true) AS
SELECT tenant_id,client_id,id,'request' AS kind,summary AS label,status AS state,created_at AS occurred_at FROM requests
UNION ALL SELECT tenant_id,client_id,id,'quote',quote_number,status,issued_at FROM quotes WHERE reverted_at IS NULL
UNION ALL SELECT tenant_id,client_id,id,'job',title,status,created_at FROM jobs
UNION ALL SELECT j.tenant_id,j.client_id,v.id,'visit',s.title,s.state,s.starts_at FROM jobs j
  JOIN visits v ON (v.tenant_id,v.job_id)=(j.tenant_id,j.id)
  JOIN schedule_items s ON (s.tenant_id,s.id)=(v.tenant_id,v.schedule_item_id)
UNION ALL SELECT tenant_id,client_id,id,'invoice',number,state,created_at FROM invoices
UNION ALL SELECT tenant_id,client_id,id,'payment',method,'received',received_at FROM payments
UNION ALL SELECT t.tenant_id,t.client_id,m.id,'message',m.channel,m.direction,m.sent_at FROM communication_threads t
  JOIN communication_messages m ON (m.tenant_id,m.thread_id)=(t.tenant_id,t.id) WHERE m.alert_member_id IS NULL AND NOT t.removed AND m.recorded_at>t.hidden_through
UNION ALL SELECT tenant_id,client_id,id,'call',direction||' call',state,started_at FROM voip_calls
UNION ALL SELECT tenant_id,client_id,id,'receptionist_call','Receptionist call',state,started_at FROM receptionist_conversations WHERE channel='voice' AND NOT is_test;

-- Recalculate outstanding reminders when an appointment moves or a membership renews.
CREATE FUNCTION fsm.schedule_before(t uuid,kind text,doc uuid,anchor timestamptz,zone text,only_rule uuid DEFAULT NULL)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE rule record; event_key uuid; due timestamptz;
BEGIN
 IF t IS DISTINCT FROM fsm.tenant_id() THEN RETURN; END IF;
 UPDATE automation_executions e SET state='skipped',outcome='date_changed' FROM automation_definitions d
 WHERE (d.tenant_id,d.id)=(e.tenant_id,e.definition_id) AND e.tenant_id=t AND d.delay_direction='before'
 AND (only_rule IS NULL OR d.id=only_rule) AND e.state='scheduled' AND (e.visit_id=doc OR e.membership_id=doc);
 IF anchor IS NULL OR anchor<=now() THEN RETURN; END IF;
 FOR rule IN SELECT * FROM automation_definitions WHERE tenant_id=t AND enabled AND trigger_object=kind AND delay_direction='before'
 AND (only_rule IS NULL OR id=only_rule) LOOP
   due:=CASE WHEN rule.local_hour IS NULL THEN (((anchor AT TIME ZONE zone)-make_interval(days=>rule.delay_days)) AT TIME ZONE zone)
     ELSE (((anchor AT TIME ZONE zone)::date-rule.delay_days+make_time(rule.local_hour,0,0)) AT TIME ZONE zone) END;
   event_key:=md5(t::text||doc::text||extract(epoch FROM anchor)::text||'before')::uuid;
   INSERT INTO automation_events(tenant_id,id,object_kind,document_id,event_name,occurred_at)
     VALUES(t,event_key,kind,doc,'before',anchor) ON CONFLICT DO NOTHING;
   INSERT INTO automation_executions(tenant_id,definition_id,source_event_id,visit_id,membership_id,due_at,state)
     VALUES(t,rule.id,event_key,CASE WHEN kind='visit' THEN doc END,CASE WHEN kind='membership' THEN doc END,due,'scheduled')
     ON CONFLICT(tenant_id,definition_id,source_event_id) DO UPDATE SET due_at=excluded.due_at,state='scheduled',outcome=NULL
     WHERE automation_executions.state='skipped' AND automation_executions.outcome='date_changed';
 END LOOP;
END $$;
CREATE FUNCTION fsm.refresh_before_schedule() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE zone text; v record; m record; rule_id uuid;
BEGIN
 SELECT timezone INTO zone FROM tenants WHERE id=NEW.tenant_id;
 IF TG_TABLE_NAME='automation_definitions' THEN
   IF NEW.delay_direction<>'before' OR NOT NEW.enabled THEN RETURN NEW; END IF;
   rule_id:=NEW.id;
 END IF;
 IF TG_TABLE_NAME='service_memberships' THEN
   PERFORM fsm.schedule_before(NEW.tenant_id,'membership',NEW.id,CASE WHEN NEW.state='active' THEN NEW.renews_on::timestamp AT TIME ZONE zone END,zone);
 ELSIF TG_TABLE_NAME='automation_definitions' THEN
   IF NEW.trigger_object='membership' THEN
     FOR m IN SELECT * FROM service_memberships WHERE tenant_id=NEW.tenant_id AND state='active' AND renews_on>=current_date LOOP
       PERFORM fsm.schedule_before(m.tenant_id,'membership',m.id,m.renews_on::timestamp AT TIME ZONE zone,zone,rule_id);
     END LOOP;
   ELSE
     FOR v IN SELECT v1.id,s.starts_at,s.local_day FROM visits v1 JOIN schedule_items s ON(s.tenant_id,s.id)=(v1.tenant_id,v1.schedule_item_id)
       WHERE v1.tenant_id=NEW.tenant_id AND v1.completed_at IS NULL AND s.state='open' AND s.local_day>=current_date LOOP
       PERFORM fsm.schedule_before(NEW.tenant_id,'visit',v.id,coalesce(v.starts_at,v.local_day::timestamp AT TIME ZONE zone),zone,rule_id);
     END LOOP;
   END IF;
 ELSE
   SELECT v1.id,s.state,v1.completed_at,s.starts_at,s.local_day INTO v FROM visits v1 JOIN schedule_items s ON(s.tenant_id,s.id)=(v1.tenant_id,v1.schedule_item_id)
     WHERE v1.tenant_id=NEW.tenant_id AND CASE WHEN TG_TABLE_NAME='visits' THEN v1.id=NEW.id ELSE s.id=NEW.id END;
   IF FOUND THEN PERFORM fsm.schedule_before(NEW.tenant_id,'visit',v.id,CASE WHEN v.state='open' AND v.completed_at IS NULL THEN coalesce(v.starts_at,v.local_day::timestamp AT TIME ZONE zone) END,zone); END IF;
 END IF;
 RETURN NEW;
END $$;
CREATE FUNCTION fsm.filter_before_execution() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
 IF EXISTS(SELECT FROM automation_definitions WHERE tenant_id=NEW.tenant_id AND id=NEW.definition_id AND delay_direction='before')
 AND NOT EXISTS(SELECT FROM automation_events WHERE tenant_id=NEW.tenant_id AND id=NEW.source_event_id AND event_name='before') THEN RETURN NULL; END IF;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION fsm.schedule_before(uuid,text,uuid,timestamptz,text,uuid),fsm.refresh_before_schedule(),fsm.filter_before_execution() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fsm.refresh_before_schedule(),fsm.filter_before_execution() TO fsm_app_runtime,fsm_worker_runtime;
CREATE TRIGGER before_execution BEFORE INSERT ON automation_executions FOR EACH ROW EXECUTE FUNCTION fsm.filter_before_execution();
CREATE TRIGGER before_rule AFTER INSERT ON automation_definitions FOR EACH ROW WHEN (NEW.delay_direction='before') EXECUTE FUNCTION fsm.refresh_before_schedule();
CREATE TRIGGER before_member AFTER INSERT OR UPDATE OF renews_on,state ON service_memberships FOR EACH ROW EXECUTE FUNCTION fsm.refresh_before_schedule();
CREATE TRIGGER before_visit AFTER INSERT OR UPDATE OF completed_at,schedule_item_id ON visits FOR EACH ROW EXECUTE FUNCTION fsm.refresh_before_schedule();
CREATE TRIGGER before_move AFTER UPDATE OF starts_at,local_day,state ON schedule_items FOR EACH ROW EXECUTE FUNCTION fsm.refresh_before_schedule();
