ALTER TABLE communication_settings ADD COLUMN configured_by uuid,ADD COLUMN confirm_approved_assessments boolean NOT NULL DEFAULT false,ADD COLUMN automatic_followup boolean NOT NULL DEFAULT false,ADD COLUMN include_survey boolean NOT NULL DEFAULT false,ADD COLUMN office_phone text;
ALTER TABLE communication_settings ADD FOREIGN KEY(tenant_id,configured_by) REFERENCES members(tenant_id,id);
CREATE TABLE contact_notice_preferences(tenant_id uuid NOT NULL REFERENCES tenants(id),contact_id uuid NOT NULL,purpose text NOT NULL CHECK(purpose IN('booking','reminder','reschedule','on_my_way','followup','quote_followup','invoice_followup','receipt')),allowed boolean NOT NULL,changed_by uuid NOT NULL,PRIMARY KEY(tenant_id,contact_id,purpose),FOREIGN KEY(tenant_id,contact_id) REFERENCES contacts(tenant_id,id),FOREIGN KEY(tenant_id,changed_by) REFERENCES members(tenant_id,id));
CREATE TABLE notice_staff_phones(tenant_id uuid NOT NULL REFERENCES tenants(id),member_id uuid NOT NULL,callback_e164 text NOT NULL,PRIMARY KEY(tenant_id,member_id),FOREIGN KEY(tenant_id,member_id) REFERENCES members(tenant_id,id));
CREATE TABLE service_notice_events(tenant_id uuid NOT NULL REFERENCES tenants(id),id bigint GENERATED ALWAYS AS IDENTITY,kind text NOT NULL CHECK(kind IN('schedule','assessment_approved','job_closed','rules')),target_id uuid NOT NULL,record_version bigint NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),processed_at timestamptz,PRIMARY KEY(tenant_id,id));
CREATE INDEX service_notice_pending_events ON service_notice_events(tenant_id,id) WHERE processed_at IS NULL;
CREATE TABLE service_notice_commands(tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL,member_id uuid NOT NULL,input_hash bytea NOT NULL,result jsonb NOT NULL,PRIMARY KEY(tenant_id,id),FOREIGN KEY(tenant_id,member_id) REFERENCES members(tenant_id,id));
ALTER TABLE reminder_rules ADD COLUMN configured_by uuid,ADD FOREIGN KEY(tenant_id,configured_by) REFERENCES members(tenant_id,id);
ALTER TABLE appointment_notices ADD COLUMN schedule_item_id uuid,ADD COLUMN contact_id uuid,ADD COLUMN channel text CHECK(channel IN('email','sms')),ADD COLUMN sender_id uuid,ADD COLUMN body_override text,ADD COLUMN subject_override text,ADD COLUMN manual boolean NOT NULL DEFAULT false,ADD COLUMN cancel_reason text;
ALTER TABLE appointment_notices ADD FOREIGN KEY(tenant_id,schedule_item_id) REFERENCES schedule_items(tenant_id,id),ADD FOREIGN KEY(tenant_id,contact_id) REFERENCES contacts(tenant_id,id),ADD FOREIGN KEY(tenant_id,sender_id) REFERENCES members(tenant_id,id);
CREATE UNIQUE INDEX service_reminder_once ON appointment_notices(tenant_id,rule_id,schedule_item_id,revision,contact_id) WHERE rule_id IS NOT NULL;
CREATE UNIQUE INDEX service_automatic_booking_once ON appointment_notices(tenant_id,schedule_item_id,revision,contact_id) WHERE kind='booking' AND NOT manual AND schedule_item_id IS NOT NULL;
CREATE TABLE service_notice_deliveries(tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL DEFAULT gen_random_uuid(),member_id uuid NOT NULL,feature_id text NOT NULL,client_id uuid NOT NULL,contact_id uuid NOT NULL,channel text NOT NULL CHECK(channel IN('email','sms')),purpose text NOT NULL,recipient text NOT NULL,state text NOT NULL DEFAULT 'queued' CHECK(state IN('queued','submitting','sent','suppressed','failed','uncertain')),attempts int NOT NULL DEFAULT 0,next_at timestamptz NOT NULL DEFAULT now(),submitted_at timestamptz,provider_ref text,notice_id uuid,job_id uuid,include_survey boolean NOT NULL DEFAULT false,extra jsonb NOT NULL DEFAULT '{}',PRIMARY KEY(tenant_id,id),UNIQUE(tenant_id,notice_id),FOREIGN KEY(tenant_id,member_id) REFERENCES members(tenant_id,id),FOREIGN KEY(tenant_id,client_id,contact_id) REFERENCES contacts(tenant_id,client_id,id),FOREIGN KEY(tenant_id,id) REFERENCES communication_messages(tenant_id,id),FOREIGN KEY(tenant_id,notice_id) REFERENCES appointment_notices(tenant_id,id),FOREIGN KEY(tenant_id,job_id) REFERENCES jobs(tenant_id,id));
CREATE INDEX pending_service_delivery ON service_notice_deliveries(tenant_id,next_at) WHERE state='queued';
CREATE TABLE service_notice_links(tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL DEFAULT gen_random_uuid(),message_id uuid NOT NULL,kind text NOT NULL CHECK(kind IN('appointment','survey')),token_hash bytea NOT NULL UNIQUE,expires_at timestamptz NOT NULL,PRIMARY KEY(tenant_id,id),UNIQUE(tenant_id,message_id,kind),FOREIGN KEY(tenant_id,message_id) REFERENCES service_notice_deliveries(tenant_id,id));
CREATE TABLE service_notice_files(tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL DEFAULT gen_random_uuid(),member_id uuid NOT NULL,client_id uuid NOT NULL,file_name text NOT NULL,mime_type text NOT NULL,bytes bytea NOT NULL CHECK(octet_length(bytes) BETWEEN 1 AND 2000000),PRIMARY KEY(tenant_id,id),FOREIGN KEY(tenant_id,member_id) REFERENCES members(tenant_id,id),FOREIGN KEY(tenant_id,client_id) REFERENCES clients(tenant_id,id));
CREATE TABLE reply_work_alerts(tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL DEFAULT gen_random_uuid(),member_id uuid NOT NULL,message_id uuid NOT NULL,work_type text NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),read_at timestamptz,PRIMARY KEY(tenant_id,id),UNIQUE(tenant_id,member_id,message_id),FOREIGN KEY(tenant_id,member_id) REFERENCES members(tenant_id,id),FOREIGN KEY(tenant_id,message_id) REFERENCES communication_messages(tenant_id,id));
CREATE TABLE notice_sms_answers(tenant_id uuid NOT NULL REFERENCES tenants(id),provider_id text NOT NULL,remote_address text NOT NULL,message_id uuid,accepted boolean NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(tenant_id,provider_id),FOREIGN KEY(tenant_id,message_id) REFERENCES communication_messages(tenant_id,id));
DO $$ DECLARE rel text; BEGIN FOREACH rel IN ARRAY ARRAY['contact_notice_preferences','notice_staff_phones','service_notice_events','service_notice_commands','service_notice_deliveries','service_notice_links','service_notice_files','reply_work_alerts','notice_sms_answers'] LOOP
 EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',rel); EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',rel);
 EXECUTE format('CREATE POLICY tenant_fence ON %I AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id())',rel);EXECUTE format('CREATE POLICY tenant_access ON %I USING(true) WITH CHECK(true)',rel);
 END LOOP; END $$;
CREATE FUNCTION fsm.capture_service_schedule() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$BEGIN
 IF NEW.kind IN('visit','assessment') THEN INSERT INTO public.service_notice_events(tenant_id,kind,target_id,record_version)VALUES(NEW.tenant_id,'schedule',NEW.id,NEW.version);END IF;RETURN NEW;
END$$;
CREATE TRIGGER service_recalculate_after_schedule AFTER INSERT OR UPDATE OF starts_at,ends_at,local_day,state,version ON schedule_items FOR EACH ROW EXECUTE FUNCTION fsm.capture_service_schedule();
CREATE FUNCTION fsm.capture_service_job_close() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$BEGIN
 IF NEW.status='closed' AND OLD.status<>'closed' THEN INSERT INTO public.service_notice_events(tenant_id,kind,target_id,record_version)VALUES(NEW.tenant_id,'job_closed',NEW.id,NEW.version);END IF;RETURN NEW;
END$$;
CREATE TRIGGER service_followup_after_close AFTER UPDATE OF status ON jobs FOR EACH ROW EXECUTE FUNCTION fsm.capture_service_job_close();
CREATE FUNCTION fsm.capture_service_approval() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$BEGIN
 IF NEW.status IN('accepted','scheduled') AND OLD.status='pending' AND NEW.schedule_item_id IS NOT NULL THEN INSERT INTO public.service_notice_events(tenant_id,kind,target_id,record_version) SELECT NEW.tenant_id,'assessment_approved',NEW.schedule_item_id,s.version FROM public.schedule_items s WHERE s.tenant_id=NEW.tenant_id AND s.id=NEW.schedule_item_id;END IF;RETURN NEW;
END$$;
CREATE TRIGGER service_booking_after_approval AFTER UPDATE OF status ON assessments FOR EACH ROW EXECUTE FUNCTION fsm.capture_service_approval();
CREATE FUNCTION fsm.service_notice_lookup(p_hash bytea,p_kind text) RETURNS TABLE(tenant_id uuid,message_id uuid) LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT l.tenant_id,l.message_id FROM public.service_notice_links l JOIN public.service_notice_deliveries d ON(d.tenant_id,d.id)=(l.tenant_id,l.message_id) JOIN public.tenants t ON t.id=l.tenant_id WHERE l.token_hash=p_hash AND l.kind=p_kind AND l.expires_at>now() AND d.state='sent' AND t.access_state='open' AND EXISTS(SELECT FROM public.subscriptions sub WHERE sub.tenant_id=l.tenant_id AND sub.state IN ('paid','trial') AND sub.valid_during @> now())
$$;
REVOKE ALL ON FUNCTION fsm.service_notice_lookup(bytea,text) FROM PUBLIC;GRANT EXECUTE ON FUNCTION fsm.service_notice_lookup(bytea,text) TO fsm_app_runtime;
GRANT SELECT,INSERT,UPDATE ON contact_notice_preferences,notice_staff_phones,service_notice_events,appointment_notices,service_notice_deliveries,reply_work_alerts,reminder_rules TO fsm_app_runtime,fsm_worker_runtime;
GRANT USAGE, SELECT ON SEQUENCE service_notice_events_id_seq TO fsm_app_runtime,fsm_worker_runtime,fsm_job_pattern_writer;
GRANT INSERT ON service_notice_events TO fsm_job_pattern_writer;
GRANT SELECT,INSERT ON service_notice_commands,service_notice_files,service_notice_links,notice_sms_answers TO fsm_app_runtime;
GRANT SELECT,INSERT ON service_notice_links,comms_simulator_keys,message_recipients,reply_work_alerts TO fsm_worker_runtime;
GRANT SELECT,INSERT,UPDATE ON communication_threads,communication_messages,satisfaction_surveys,appointment_confirmations TO fsm_worker_runtime;
GRANT SELECT ON communication_settings,reply_routing_rules,message_templates,service_notice_files,contact_methods,contacts,members,member_permissions,role_capabilities,schedule_items,visits,assessments,requests,jobs,tenants,subscriptions,addon_subscriptions TO fsm_worker_runtime;
CREATE FUNCTION fsm.notice_member_address(p_member uuid) RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT i.email::text FROM public.members m JOIN public.identities i ON i.id=m.identity_id WHERE m.tenant_id=fsm.tenant_id() AND m.id=p_member AND m.state='active'
$$;
REVOKE ALL ON FUNCTION fsm.notice_member_address(uuid) FROM PUBLIC;GRANT EXECUTE ON FUNCTION fsm.notice_member_address(uuid) TO fsm_app_runtime,fsm_worker_runtime;
GRANT SELECT,INSERT,UPDATE ON satisfaction_surveys,appointment_confirmations,communication_settings,message_templates,reply_routing_rules TO fsm_app_runtime;

CREATE TABLE service_notice_sim_mailbox (
 tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL,channel text NOT NULL CHECK(channel IN('email','sms')),
 recipient text NOT NULL,subject text NOT NULL,body text NOT NULL,html text,files jsonb NOT NULL,cc text[] NOT NULL DEFAULT '{}',bcc text[] NOT NULL DEFAULT '{}',reply_to text,
 callback_attempts int NOT NULL DEFAULT 0,callback_due_at timestamptz NOT NULL DEFAULT now(),acknowledged_at timestamptz,received_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(tenant_id,id),FOREIGN KEY(tenant_id,id) REFERENCES service_notice_deliveries(tenant_id,id));
ALTER TABLE service_notice_sim_mailbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE service_notice_sim_mailbox FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON service_notice_sim_mailbox AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
CREATE POLICY tenant_access ON service_notice_sim_mailbox USING(true) WITH CHECK(true);
GRANT SELECT,INSERT,UPDATE(callback_attempts,callback_due_at,acknowledged_at) ON service_notice_sim_mailbox TO fsm_worker_runtime;

CREATE FUNCTION fsm.reset_notice_reply_delegate() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$ BEGIN
 IF OLD.state='active' AND NEW.state<>'active' THEN UPDATE public.reply_routing_rules SET member_id=NULL,use_company_mailbox=false WHERE tenant_id=NEW.tenant_id AND member_id=NEW.id; END IF; RETURN NEW;
END$$;
CREATE TRIGGER reset_notice_reply_delegate AFTER UPDATE OF state ON members FOR EACH ROW EXECUTE FUNCTION fsm.reset_notice_reply_delegate();
ALTER TABLE appointment_notices ADD COLUMN reply_member_id uuid, ADD FOREIGN KEY(tenant_id,reply_member_id) REFERENCES members(tenant_id,id);
ALTER TABLE fsm_hub_mail.local_mailbox ADD COLUMN reply_to text;
ALTER TABLE quote_delivery_sim_mailbox ADD COLUMN reply_to text;
CREATE TABLE document_reply_notices (
 tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL,delegate_id uuid NOT NULL,quote_id uuid,invoice_id uuid,subject text NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(tenant_id,id),FOREIGN KEY(tenant_id,delegate_id) REFERENCES members(tenant_id,id),FOREIGN KEY(tenant_id,quote_id) REFERENCES quotes(tenant_id,id),FOREIGN KEY(tenant_id,invoice_id) REFERENCES invoices(tenant_id,id),CHECK(num_nonnulls(quote_id,invoice_id)=1));
ALTER TABLE document_reply_notices ENABLE ROW LEVEL SECURITY;
ALTER TABLE document_reply_notices FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON document_reply_notices AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
CREATE POLICY tenant_access ON document_reply_notices USING(true) WITH CHECK(true);
GRANT SELECT,INSERT ON document_reply_notices TO fsm_app_runtime,fsm_worker_runtime;
CREATE TABLE service_receipt_mail (
 tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL DEFAULT gen_random_uuid(),receipt_id uuid NOT NULL,contact_id uuid NOT NULL,state text NOT NULL DEFAULT 'pending' CHECK(state IN('pending','queued','suppressed')),created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(tenant_id,id),UNIQUE(tenant_id,receipt_id,contact_id),FOREIGN KEY(tenant_id,receipt_id,contact_id) REFERENCES financial_receipt_recipients(tenant_id,receipt_id,contact_id));
ALTER TABLE service_receipt_mail ENABLE ROW LEVEL SECURITY;ALTER TABLE service_receipt_mail FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON service_receipt_mail AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
CREATE POLICY tenant_access ON service_receipt_mail USING(true) WITH CHECK(true);
GRANT SELECT,INSERT,UPDATE ON service_receipt_mail TO fsm_worker_runtime;
CREATE FUNCTION fsm.queue_billing_receipt_mail() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$ BEGIN
 IF EXISTS (SELECT FROM public.contact_notice_preferences p WHERE p.tenant_id=NEW.tenant_id AND p.contact_id=NEW.contact_id AND p.purpose='receipt' AND p.allowed) THEN INSERT INTO public.service_receipt_mail(tenant_id,receipt_id,contact_id)VALUES(NEW.tenant_id,NEW.receipt_id,NEW.contact_id)ON CONFLICT DO NOTHING; END IF; RETURN NEW;
END$$;
CREATE TRIGGER enqueue_optional_receipt_mail AFTER INSERT ON financial_receipt_recipients FOR EACH ROW EXECUTE FUNCTION fsm.queue_billing_receipt_mail();
GRANT USAGE ON SCHEMA fsm_hub_mail TO fsm_worker_runtime;
GRANT INSERT ON fsm_hub_mail.local_mailbox,fsm_hub_mail.deliveries TO fsm_worker_runtime;
