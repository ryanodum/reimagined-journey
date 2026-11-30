ALTER TABLE document_styles ADD COLUMN revision integer NOT NULL DEFAULT 1,
 ADD COLUMN business_name text, ADD COLUMN public_contact text,
 ADD COLUMN use_portal_logo boolean NOT NULL DEFAULT true;
GRANT SELECT,INSERT,UPDATE(quote_term,logo_asset_id,header_color,header_layout,footer_text,contact_fields,
 envelope_layout,default_terms,revision,business_name,public_contact,use_portal_logo) ON document_styles TO fsm_app_runtime;

ALTER TABLE quote_deliveries ADD COLUMN delivery_state text NOT NULL DEFAULT 'queued' CHECK(delivery_state IN('queued','sent','failed','suppressed','uncertain')),
 ADD COLUMN requested_by uuid, ADD COLUMN command_id uuid, ADD COLUMN request_hash text, ADD COLUMN created_at timestamptz NOT NULL DEFAULT now(),
 ADD COLUMN email_reminder_days integer[] NOT NULL DEFAULT '{}',ADD COLUMN staff_reminder_days integer[] NOT NULL DEFAULT '{}',
 ADD CONSTRAINT quote_sender_fk FOREIGN KEY(tenant_id,requested_by) REFERENCES members(tenant_id,id),
 ADD UNIQUE(tenant_id,command_id);
UPDATE quote_deliveries SET delivery_state='sent' WHERE sent_at IS NOT NULL;
ALTER TABLE quote_reminders ADD COLUMN scheduled_item_id uuid,ADD FOREIGN KEY(tenant_id,scheduled_item_id) REFERENCES schedule_items(tenant_id,id);
CREATE TABLE quote_message_queue (
 tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL DEFAULT gen_random_uuid(),delivery_id uuid NOT NULL,reminder_id uuid,
 due_at timestamptz NOT NULL DEFAULT now(),attempts integer NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 8),
 state text NOT NULL DEFAULT 'pending' CHECK(state IN('pending','retry','leased','sent','suppressed','failed','uncertain')),
 recipient text NOT NULL, provider_ref text, failure_code text, sent_at timestamptz, lease_token uuid, lease_until timestamptz, first_attempt timestamptz,ambiguous_sms boolean NOT NULL DEFAULT false,
 reverification_session_id uuid,PRIMARY KEY(tenant_id,id),
 FOREIGN KEY(tenant_id,reverification_session_id) REFERENCES portal_sessions(tenant_id,id),CHECK(reverification_session_id IS NULL OR reminder_id IS NULL),
 FOREIGN KEY(tenant_id,delivery_id) REFERENCES quote_deliveries(tenant_id,id),FOREIGN KEY(tenant_id,reminder_id) REFERENCES quote_reminders(tenant_id,id)
);
CREATE UNIQUE INDEX unique_quote_delivery_step ON quote_message_queue(tenant_id,delivery_id,reminder_id) NULLS NOT DISTINCT WHERE reverification_session_id IS NULL;
CREATE INDEX quote_reverification_cooldown ON quote_message_queue(tenant_id,reverification_session_id,due_at) WHERE reverification_session_id IS NOT NULL;
CREATE INDEX quote_message_due ON quote_message_queue(tenant_id,due_at,id) WHERE state IN('pending','retry');
CREATE INDEX internal_followups_due ON quote_reminders(tenant_id,due_at,id) WHERE state='scheduled' AND kind='internal';
CREATE TABLE quote_message_files (
 tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL DEFAULT gen_random_uuid(),message_id uuid NOT NULL,name text NOT NULL,
 mime_type text NOT NULL,content bytea NOT NULL CHECK(octet_length(content) BETWEEN 1 AND 20000000),PRIMARY KEY(tenant_id,id),
 FOREIGN KEY(tenant_id,message_id) REFERENCES quote_message_queue(tenant_id,id)
);
CREATE TABLE quote_delivery_sim_mailbox (
 tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL,channel text NOT NULL CHECK(channel IN('email','sms')),
 recipient text NOT NULL,subject text NOT NULL,body text NOT NULL,files jsonb NOT NULL,received_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(tenant_id,id),FOREIGN KEY(tenant_id,id) REFERENCES quote_message_queue(tenant_id,id)
);
CREATE TABLE quote_delivery_sim_rules(
 tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL DEFAULT gen_random_uuid(),channel text NOT NULL CHECK(channel IN('email','sms')),
 recipient text NOT NULL,remaining integer NOT NULL CHECK(remaining>=0),outcome text NOT NULL CHECK(outcome IN('retryable','rejected','uncertain')),
 PRIMARY KEY(tenant_id,id),UNIQUE(tenant_id,channel,recipient)
);
ALTER TABLE portal_grants ADD COLUMN challenge_channel text NOT NULL DEFAULT 'email' CHECK(challenge_channel IN('email','sms'));
DO $$
DECLARE tab text;
BEGIN
 FOREACH tab IN ARRAY ARRAY['quote_message_queue','quote_message_files','quote_delivery_sim_mailbox','quote_delivery_sim_rules'] LOOP
   EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',tab); EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',tab);
   EXECUTE format('CREATE POLICY tenant_fence ON %I AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id())',tab);
   EXECUTE format('CREATE POLICY tenant_access ON %I USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id())',tab);
 END LOOP;
END $$;
GRANT INSERT,SELECT ON quote_deliveries,quote_message_queue,quote_message_files,quote_reminders TO fsm_app_runtime;
GRANT SELECT,UPDATE ON quote_message_queue TO fsm_worker_runtime;
GRANT SELECT ON quote_deliveries,quote_message_files,quote_reminders,contacts,contact_methods,subscriptions,role_capabilities,member_permissions,
 quote_revisions,portal_grants TO fsm_worker_runtime;
GRANT SELECT(tenant_id,id,display_name,role_key) ON members TO fsm_worker_runtime;
GRANT SELECT(id,access_state,country,channel,timezone) ON tenants TO fsm_worker_runtime;
GRANT SELECT(tenant_id,id,client_id,quote_number,status,revision,salesperson_id) ON quotes TO fsm_worker_runtime;
GRANT INSERT ON portal_grants,quote_delivery_sim_mailbox,schedule_items,schedule_assignments,quote_reminders,quote_message_queue TO fsm_worker_runtime;
GRANT SELECT,UPDATE(remaining) ON quote_delivery_sim_rules TO fsm_worker_runtime;
GRANT UPDATE(sent_at,provider_message_id,delivery_state) ON quote_deliveries TO fsm_worker_runtime;
GRANT UPDATE(state,scheduled_item_id,due_at) ON quote_reminders TO fsm_worker_runtime;
CREATE TABLE fsm_hub_mail.quote_link_key(singleton boolean PRIMARY KEY CHECK(singleton),secret bytea NOT NULL CHECK(octet_length(secret)=32));
INSERT INTO fsm_hub_mail.quote_link_key VALUES(true,gen_random_bytes(32));
GRANT USAGE ON SCHEMA fsm_hub_mail TO fsm_worker_runtime;
GRANT SELECT ON fsm_hub_mail.quote_link_key TO fsm_worker_runtime;
GRANT SELECT ON channel_suppressions TO fsm_app_runtime,fsm_worker_runtime;
GRANT SELECT(tenant_id,id,created_by) ON clients TO fsm_worker_runtime;
GRANT SELECT(created_by,reverted_at) ON quotes TO fsm_worker_runtime;
GRANT SELECT(tenant_id,id,quote_id) ON jobs TO fsm_worker_runtime;
GRANT SELECT(tenant_id,job_id,schedule_item_id) ON visits TO fsm_worker_runtime;
GRANT SELECT(tenant_id,schedule_item_id,member_id) ON schedule_assignments TO fsm_worker_runtime;
GRANT SELECT(tenant_id,schedule_item_id,crew_id) ON schedule_crews TO fsm_worker_runtime;
GRANT SELECT(tenant_id,crew_id,member_id,left_at) ON crew_memberships TO fsm_worker_runtime;
GRANT SELECT(id) ON schedule_items TO fsm_worker_runtime;
GRANT UPDATE(status,issued_at) ON quotes TO fsm_app_runtime;

GRANT SELECT ON addon_subscriptions TO fsm_worker_runtime;
GRANT SELECT ON principal_capabilities TO fsm_worker_runtime;

-- Caller can materialize a named internal follow-up only for a pending, locked queue row.
-- The narrowly scoped definer owns the maintenance grants needed by schedule assignment triggers.
DO $$ BEGIN
 IF NOT EXISTS(SELECT FROM pg_roles WHERE rolname='fsm_quote_reminder_writer') THEN
   CREATE ROLE fsm_quote_reminder_writer NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
 END IF;
END $$;
GRANT USAGE ON SCHEMA public,fsm TO fsm_quote_reminder_writer;
GRANT SELECT ON quote_message_queue,quote_reminders,quote_deliveries,quote_revisions,quotes,tenants,schedule_items,schedule_assignments TO fsm_quote_reminder_writer;
GRANT INSERT ON schedule_items,schedule_assignments TO fsm_quote_reminder_writer;
GRANT UPDATE(version) ON schedule_items TO fsm_quote_reminder_writer;
GRANT SELECT,DELETE ON worker_reservations TO fsm_quote_reminder_writer;
REVOKE INSERT ON schedule_items,schedule_assignments FROM fsm_worker_runtime;
CREATE FUNCTION fsm.materialize_quote_reminder(queue_id uuid,lease uuid) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,fsm AS $$
DECLARE row record; item uuid:=gen_random_uuid();
BEGIN
 SELECT q.tenant_id,d.requested_by,z.due_at,t.timezone,coalesce(v.render_input->>'label','Quote') label,q.quote_number INTO STRICT row
 FROM quote_message_queue z JOIN quote_reminders r ON (r.tenant_id,r.id)=(z.tenant_id,z.reminder_id) AND r.kind='internal' AND r.state='scheduled' AND r.scheduled_item_id IS NULL
 JOIN quote_deliveries d ON(d.tenant_id,d.id)=(z.tenant_id,z.delivery_id)
 JOIN quotes q ON (q.tenant_id,q.id,q.revision)=(d.tenant_id,d.quote_id,d.revision) AND q.status='awaiting_response'
 JOIN quote_revisions v ON(v.tenant_id,v.quote_id,v.revision)=(q.tenant_id,q.id,q.revision) JOIN tenants t ON t.id=q.tenant_id
 WHERE z.tenant_id=fsm.tenant_id() AND z.id=queue_id AND z.lease_token=lease AND z.state='leased';
 INSERT INTO schedule_items(tenant_id,id,kind,title,local_day,starts_at,ends_at,duration_minutes,tzid,state)
 VALUES(row.tenant_id,item,'reminder','Follow up on '||lower(row.label)||' '||row.quote_number,(row.due_at AT TIME ZONE row.timezone)::date,
 row.due_at,row.due_at+interval '15 minutes',15,row.timezone,'open');
 INSERT INTO schedule_assignments(tenant_id,schedule_item_id,member_id) VALUES(row.tenant_id,item,row.requested_by);
 RETURN item;
END $$;
ALTER FUNCTION fsm.materialize_quote_reminder(uuid,uuid) OWNER TO fsm_quote_reminder_writer;
REVOKE ALL ON FUNCTION fsm.materialize_quote_reminder(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fsm.materialize_quote_reminder(uuid,uuid) TO fsm_worker_runtime;
CREATE TABLE quote_provider_receipts (
 tenant_id uuid NOT NULL REFERENCES tenants(id), id uuid NOT NULL DEFAULT gen_random_uuid(), message_id uuid NOT NULL,
 provider_ref text NOT NULL, source text NOT NULL CHECK(source IN('twilio','resend','simulator')),
 status text NOT NULL CHECK(status IN('accepted','delivered','failed')), received_at timestamptz NOT NULL DEFAULT now(), processed_at timestamptz,
 PRIMARY KEY(tenant_id,id), FOREIGN KEY(tenant_id,message_id) REFERENCES quote_message_queue(tenant_id,id), UNIQUE(tenant_id,message_id,source,provider_ref,status)
);
CREATE TABLE quote_sim_callbacks (
 tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL,attempts smallint NOT NULL DEFAULT 0,due_at timestamptz NOT NULL DEFAULT now(),
 acknowledged_at timestamptz,PRIMARY KEY(tenant_id,id),FOREIGN KEY(tenant_id,id) REFERENCES quote_message_queue(tenant_id,id)
);
DO $$ DECLARE tab text; BEGIN
 FOREACH tab IN ARRAY ARRAY['quote_provider_receipts','quote_sim_callbacks'] LOOP
   EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',tab); EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',tab);
   EXECUTE format('CREATE POLICY tenant_fence ON %I AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id())',tab);
   EXECUTE format('CREATE POLICY tenant_access ON %I USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id())',tab);
 END LOOP;
END $$;
CREATE INDEX quote_receipts_due ON quote_provider_receipts(tenant_id,received_at,id) WHERE processed_at IS NULL;
GRANT INSERT ON quote_provider_receipts TO fsm_app_runtime;
GRANT SELECT,UPDATE(processed_at) ON quote_provider_receipts TO fsm_worker_runtime;
GRANT SELECT,INSERT,UPDATE(acknowledged_at,due_at,attempts) ON quote_sim_callbacks TO fsm_worker_runtime;
CREATE FUNCTION fsm.verify_quote_simulator_message(payload text,sig text) RETURNS boolean
LANGUAGE sql SECURITY DEFINER STABLE SET search_path=pg_catalog,public,fsm_hub_mail AS $$
 SELECT hmac(digest(coalesce(sig,''),'sha256'),secret,'sha256')=
   hmac(digest(encode(hmac(convert_to('callback/'||payload,'UTF8'),secret,'sha256'),'hex'),'sha256'),secret,'sha256')
 FROM fsm_hub_mail.quote_link_key WHERE singleton
$$;
REVOKE ALL ON FUNCTION fsm.verify_quote_simulator_message(text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fsm.verify_quote_simulator_message(text,text) TO fsm_app_runtime;
ALTER TABLE quote_message_queue ADD COLUMN last_provider_status text CHECK(last_provider_status IN('accepted','delivered','failed'));

GRANT SELECT(tenant_id,id,contact_id,client_id,grant_id,revoked_at) ON portal_sessions TO fsm_worker_runtime;
