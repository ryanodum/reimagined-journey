ALTER TABLE automation_definitions DROP CONSTRAINT automation_definitions_trigger_object_check,
    ADD CHECK(trigger_object IN ('quote','invoice','job','visit','payment','membership'));
ALTER TABLE automation_events DROP CONSTRAINT automation_events_object_kind_check,
    ADD CHECK(object_kind IN ('quote','invoice','job','visit','payment','membership'));
ALTER TABLE automation_conditions DROP CONSTRAINT automation_conditions_field_check,
    DROP CONSTRAINT automation_conditions_comparison_check,
    ADD CHECK(field IN ('status','client_tag','line_item','value_minor')),
    ADD CHECK(comparison IN ('equals','includes','excludes','gte','lte','gt','lt'));
ALTER TABLE automation_actions DROP CONSTRAINT automation_actions_action_check,
    DROP CONSTRAINT automation_actions_check, DROP CONSTRAINT automation_actions_check1,
    ADD COLUMN action_payload jsonb,
    ADD CHECK(action IN ('send_notice','send_sms','add_tag','remove_tag','create_task','update_stage','archive_quote','archive_stale')),
    ADD CHECK((action='send_notice')=(template_id IS NOT NULL)),
    ADD CHECK((action IN ('add_tag','remove_tag'))=(tag_value IS NOT NULL)),
    ADD CHECK((action IN ('send_sms','create_task','update_stage'))=(action_payload IS NOT NULL)),
    ADD CHECK(action_payload IS NULL OR jsonb_typeof(action_payload)='object'),
    ADD CHECK(action<>'send_sms' OR (jsonb_typeof(action_payload->'body')='string' AND nullif(btrim(action_payload->>'body'),'') IS NOT NULL)),
    ADD CHECK(action<>'create_task' OR (jsonb_typeof(action_payload->'title')='string' AND nullif(btrim(action_payload->>'title'),'') IS NOT NULL)),
    ADD CHECK(action<>'update_stage' OR coalesce(nullif(btrim(action_payload->>'stageId'),''),nullif(btrim(action_payload->>'systemKey'),'')) IS NOT NULL);
ALTER TABLE automation_executions DROP CONSTRAINT automation_executions_check,
    ADD COLUMN job_id uuid, ADD COLUMN visit_id uuid, ADD COLUMN payment_id uuid, ADD COLUMN membership_id uuid,
    ADD FOREIGN KEY(tenant_id,job_id) REFERENCES jobs(tenant_id,id),
    ADD FOREIGN KEY(tenant_id,visit_id) REFERENCES visits(tenant_id,id),
    ADD FOREIGN KEY(tenant_id,payment_id) REFERENCES payments(tenant_id,id),
    ADD FOREIGN KEY(tenant_id,membership_id) REFERENCES service_memberships(tenant_id,id),
    ADD CHECK(num_nonnulls(quote_id,invoice_id,job_id,visit_id,payment_id,membership_id)=1);

CREATE FUNCTION fsm.capture_service_automation() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,public,fsm AS $$
DECLARE kind text:=TG_ARGV[0]; transition text; eid uuid; instant timestamptz:=clock_timestamp();
BEGIN
 IF kind='visit' THEN
    IF TG_OP='UPDATE' AND (OLD.completed_at IS NULL)=(NEW.completed_at IS NULL) THEN RETURN NEW; END IF;
    transition:=CASE WHEN NEW.completed_at IS NULL THEN 'scheduled' ELSE 'completed' END;
 ELSIF kind='payment' THEN transition:='received';
 ELSE
    transition:=to_jsonb(NEW)->>TG_ARGV[1];
    IF TG_OP='UPDATE' AND transition=to_jsonb(OLD)->>TG_ARGV[1] THEN RETURN NEW; END IF;
 END IF;
 IF NOT EXISTS(SELECT FROM automation_definitions WHERE tenant_id=NEW.tenant_id AND enabled AND trigger_object=kind AND trigger_event=transition) THEN RETURN NEW; END IF;
 INSERT INTO automation_events(tenant_id,object_kind,document_id,event_name,occurred_at)
 VALUES(NEW.tenant_id,kind,NEW.id,transition,instant) RETURNING id INTO eid;
 INSERT INTO automation_executions(tenant_id,definition_id,source_event_id,job_id,visit_id,payment_id,membership_id,due_at,state)
 SELECT d.tenant_id,d.id,eid,CASE WHEN kind='job' THEN NEW.id END,CASE WHEN kind='visit' THEN NEW.id END,
 CASE WHEN kind='payment' THEN NEW.id END,CASE WHEN kind='membership' THEN NEW.id END,
 CASE WHEN local_hour IS NULL THEN ((instant AT TIME ZONE t.timezone)+make_interval(days=>delay_days)) AT TIME ZONE t.timezone
 ELSE fsm.automation_due(instant,t.timezone,delay_days,local_hour) END,'scheduled'
 FROM automation_definitions d JOIN tenants t ON t.id=d.tenant_id
 WHERE d.tenant_id=NEW.tenant_id AND enabled AND trigger_object=kind AND trigger_event=transition;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION fsm.capture_service_automation() FROM PUBLIC;
CREATE TRIGGER job_automation AFTER INSERT OR UPDATE OF status ON jobs FOR EACH ROW EXECUTE FUNCTION fsm.capture_service_automation('job','status');
CREATE TRIGGER membership_automation AFTER INSERT OR UPDATE OF state ON service_memberships FOR EACH ROW EXECUTE FUNCTION fsm.capture_service_automation('membership','state');
CREATE TRIGGER payment_automation AFTER INSERT ON payments FOR EACH ROW EXECUTE FUNCTION fsm.capture_service_automation('payment');
CREATE TRIGGER visit_automation AFTER INSERT OR UPDATE OF completed_at ON visits FOR EACH ROW EXECUTE FUNCTION fsm.capture_service_automation('visit');
GRANT SELECT ON pipeline_opportunities,pipeline_stages,opportunity_tasks,membership_offers,service_memberships,job_lines TO fsm_worker_runtime;
GRANT INSERT ON opportunity_tasks TO fsm_worker_runtime;
GRANT INSERT ON schedule_items TO fsm_worker_runtime;
GRANT UPDATE(archived_at,revision) ON clients TO fsm_worker_runtime;
GRANT UPDATE(stage_id,last_activity_at,revision) ON pipeline_opportunities TO fsm_worker_runtime;
GRANT DELETE ON client_tag_assignments TO fsm_worker_runtime;

ALTER TABLE campaign_drafts ADD COLUMN channel text NOT NULL DEFAULT 'email' CHECK(channel IN ('email','sms','postcard')),
    ADD COLUMN sms_body text, ADD COLUMN postcard_template jsonb;
CREATE TABLE campaign_drip_steps (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    campaign_id uuid NOT NULL,
    step_position smallint NOT NULL CHECK(step_position>=1),
    delay_days integer NOT NULL DEFAULT 0 CHECK(delay_days>=0),
    channel text NOT NULL CHECK(channel IN ('email','sms','postcard')),
    subject text,
    body text NOT NULL,
    postcard_template jsonb,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY(tenant_id,id),
    FOREIGN KEY(tenant_id,campaign_id) REFERENCES campaign_drafts(tenant_id,id) ON DELETE CASCADE,
    UNIQUE(tenant_id,campaign_id,step_position)
);

CREATE TABLE campaign_drip_enrollments (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    campaign_id uuid NOT NULL,
    client_id uuid NOT NULL,
    current_step smallint NOT NULL DEFAULT 0,
    next_run_at timestamptz,
    state text NOT NULL DEFAULT 'active' CHECK(state IN ('active','completed','unsubscribed','stopped')),
    enrolled_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY(tenant_id,id),
    FOREIGN KEY(tenant_id,campaign_id) REFERENCES campaign_drafts(tenant_id,id),
    FOREIGN KEY(tenant_id,client_id) REFERENCES clients(tenant_id,id),
    UNIQUE(tenant_id,campaign_id,client_id)
);

CREATE TABLE postcard_orders (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    campaign_id uuid NOT NULL,
    client_id uuid NOT NULL,
    property_id uuid NOT NULL,
    provider text NOT NULL DEFAULT 'local_simulator',
    external_order_id text,
    recipient_name text NOT NULL,
    address_line text NOT NULL,
    city text NOT NULL,
    region text,
    postal_code text NOT NULL,
    country_code char(2) NOT NULL,
    front_headline text NOT NULL,
    back_message text NOT NULL,
    status text NOT NULL DEFAULT 'queued' CHECK(status IN ('queued','submitted','in_transit','delivered','failed','canceled')),
    cost_minor bigint NOT NULL DEFAULT 0 CHECK(cost_minor>=0),
    currency char(3) NOT NULL DEFAULT 'USD',
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY(tenant_id,id),
    FOREIGN KEY(tenant_id,campaign_id) REFERENCES campaign_drafts(tenant_id,id),
    FOREIGN KEY(tenant_id,client_id) REFERENCES clients(tenant_id,id),
    FOREIGN KEY(tenant_id,property_id) REFERENCES properties(tenant_id,id)
);

CREATE TABLE campaign_step_deliveries (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    enrollment_id uuid NOT NULL,
    step_id uuid NOT NULL,
    channel text NOT NULL CHECK(channel IN ('email','sms','postcard')),
    state text NOT NULL CHECK(state IN ('queued','sending','sent','delivered','failed','uncertain','suppressed')),
    recipient text NOT NULL,
    postcard_id uuid,
    provider_ref text,
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY(tenant_id,id),
    FOREIGN KEY(tenant_id,enrollment_id) REFERENCES campaign_drip_enrollments(tenant_id,id),
    FOREIGN KEY(tenant_id,step_id) REFERENCES campaign_drip_steps(tenant_id,id),
    FOREIGN KEY(tenant_id,postcard_id) REFERENCES postcard_orders(tenant_id,id),
    UNIQUE(tenant_id,enrollment_id,step_id)
);

ALTER TABLE campaign_drip_steps ENABLE ROW LEVEL SECURITY;
ALTER TABLE campaign_drip_steps FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON campaign_drip_steps AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
CREATE POLICY tenant_access ON campaign_drip_steps USING(true) WITH CHECK(true);
GRANT SELECT, INSERT, UPDATE ON campaign_drip_steps TO fsm_app_runtime, fsm_worker_runtime;

ALTER TABLE campaign_drip_enrollments ENABLE ROW LEVEL SECURITY;
ALTER TABLE campaign_drip_enrollments FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON campaign_drip_enrollments AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
CREATE POLICY tenant_access ON campaign_drip_enrollments USING(true) WITH CHECK(true);
GRANT SELECT, INSERT, UPDATE ON campaign_drip_enrollments TO fsm_app_runtime, fsm_worker_runtime;

ALTER TABLE postcard_orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE postcard_orders FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON postcard_orders AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
CREATE POLICY tenant_access ON postcard_orders USING(true) WITH CHECK(true);
GRANT SELECT, INSERT, UPDATE ON postcard_orders TO fsm_app_runtime, fsm_worker_runtime;

ALTER TABLE campaign_step_deliveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE campaign_step_deliveries FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON campaign_step_deliveries AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
CREATE POLICY tenant_access ON campaign_step_deliveries USING(true) WITH CHECK(true);
GRANT SELECT, INSERT, UPDATE ON campaign_step_deliveries TO fsm_app_runtime, fsm_worker_runtime;

ALTER TABLE campaign_drip_enrollments ADD COLUMN run_id uuid NOT NULL,ADD COLUMN position integer NOT NULL CHECK(position BETWEEN 1 AND 15000),
    ADD FOREIGN KEY(tenant_id,run_id) REFERENCES campaign_runs(tenant_id,id);
ALTER TABLE campaign_step_deliveries ADD COLUMN recipient_id uuid NOT NULL,
    ADD FOREIGN KEY(tenant_id,recipient_id) REFERENCES campaign_recipients(tenant_id,id);
GRANT SELECT ON commission_entries,service_memberships,membership_offers TO fsm_report_reader;
GRANT INSERT ON pipeline_stage_events TO fsm_worker_runtime;
GRANT DELETE ON campaign_drip_steps TO fsm_app_runtime;
CREATE INDEX due_drip_enrollments ON campaign_drip_enrollments(tenant_id,next_run_at) WHERE state='active';
