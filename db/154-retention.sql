ALTER TABLE campaign_drafts ADD COLUMN created_by uuid,ADD COLUMN approved_by uuid,ADD COLUMN approved_at timestamptz,ADD COLUMN revision integer NOT NULL DEFAULT 1,
 ADD FOREIGN KEY(tenant_id,created_by) REFERENCES members(tenant_id,id),ADD FOREIGN KEY(tenant_id,approved_by) REFERENCES members(tenant_id,id);
ALTER TABLE review_request_rules ADD COLUMN configured_by uuid,ADD COLUMN profile_id uuid,ADD COLUMN message text,ADD COLUMN followup_message text,ADD COLUMN enabled boolean NOT NULL DEFAULT true,
 ADD FOREIGN KEY(tenant_id,configured_by) REFERENCES members(tenant_id,id),ADD FOREIGN KEY(tenant_id,profile_id) REFERENCES business_profiles(tenant_id,id);
ALTER TABLE business_profiles ADD COLUMN review_url text;
ALTER TABLE referral_programs ADD COLUMN configured_by uuid,ADD COLUMN auto_apply boolean NOT NULL DEFAULT true,ADD COLUMN retired_at timestamptz,
 ADD FOREIGN KEY(tenant_id,configured_by) REFERENCES members(tenant_id,id);
CREATE TABLE retention_primary_contacts(
 tenant_id uuid NOT NULL REFERENCES tenants(id),client_id uuid NOT NULL,contact_id uuid NOT NULL,
 PRIMARY KEY(tenant_id,client_id),FOREIGN KEY(tenant_id,client_id) REFERENCES clients(tenant_id,id),
 FOREIGN KEY(tenant_id,contact_id) REFERENCES contacts(tenant_id,id)
);
CREATE TABLE retention_referrers(
 tenant_id uuid NOT NULL REFERENCES tenants(id),client_id uuid NOT NULL,referrer_id uuid NOT NULL,source_request_id uuid,linked_by uuid,linked_at timestamptz NOT NULL,
 PRIMARY KEY(tenant_id,client_id),CHECK(client_id<>referrer_id),FOREIGN KEY(tenant_id,client_id) REFERENCES clients(tenant_id,id),
 FOREIGN KEY(tenant_id,referrer_id) REFERENCES clients(tenant_id,id),FOREIGN KEY(tenant_id,source_request_id) REFERENCES requests(tenant_id,id),
 FOREIGN KEY(tenant_id,linked_by) REFERENCES members(tenant_id,id)
);
CREATE TABLE retention_events(
 tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL,processed_at timestamptz NOT NULL,PRIMARY KEY(tenant_id,id),FOREIGN KEY(tenant_id,id) REFERENCES outbox_events(tenant_id,id)
);
CREATE TABLE retention_deliveries(
 tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL DEFAULT gen_random_uuid(),requested_by uuid NOT NULL,client_id uuid NOT NULL,contact_id uuid NOT NULL,
 campaign_recipient_id uuid,review_ask_id uuid,reminder_no smallint,channel text NOT NULL CHECK(channel IN('email','sms')),address text NOT NULL,subject text NOT NULL,body text NOT NULL,
 due_at timestamptz NOT NULL,state text NOT NULL DEFAULT 'queued' CHECK(state IN('queued','accepted','delivered','failed','cancelled','uncertain')),
 attempts integer NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 6),first_attempt_at timestamptz,provider_ref text,last_error text,
 PRIMARY KEY(tenant_id,id),CHECK(num_nonnulls(review_ask_id,campaign_recipient_id)=1),CHECK((review_ask_id IS NULL)=(reminder_no IS NULL)),CHECK(reminder_no BETWEEN 0 AND 2),
 FOREIGN KEY(tenant_id,campaign_recipient_id) REFERENCES campaign_recipients(tenant_id,id),FOREIGN KEY(tenant_id,review_ask_id) REFERENCES review_asks(tenant_id,id),
 FOREIGN KEY(tenant_id,requested_by) REFERENCES members(tenant_id,id),FOREIGN KEY(tenant_id,client_id) REFERENCES clients(tenant_id,id),FOREIGN KEY(tenant_id,contact_id) REFERENCES contacts(tenant_id,id),
 UNIQUE(tenant_id,review_ask_id,reminder_no),UNIQUE(tenant_id,campaign_recipient_id)
);
CREATE INDEX retention_delivery_due ON retention_deliveries(tenant_id,due_at,id) WHERE state='queued';
CREATE TABLE retention_callbacks(
 tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL,event_type text NOT NULL,due_at timestamptz NOT NULL,attempts integer NOT NULL DEFAULT 0,acknowledged_at timestamptz,
 PRIMARY KEY(tenant_id,id,event_type),FOREIGN KEY(tenant_id,id) REFERENCES retention_deliveries(tenant_id,id)
);
CREATE TABLE retention_mailbox(
 tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL,recipient text NOT NULL,channel text NOT NULL,subject text NOT NULL,body text NOT NULL,accepted_at timestamptz NOT NULL,
 PRIMARY KEY(tenant_id,id),FOREIGN KEY(tenant_id,id) REFERENCES retention_deliveries(tenant_id,id)
);
CREATE TABLE retention_receipts(
 tenant_id uuid NOT NULL REFERENCES tenants(id),provider_event_id text NOT NULL,delivery_id uuid NOT NULL,event_type text NOT NULL,received_at timestamptz NOT NULL,
 PRIMARY KEY(tenant_id,provider_event_id),FOREIGN KEY(tenant_id,delivery_id) REFERENCES retention_deliveries(tenant_id,id)
);
DO $$ DECLARE tab text;BEGIN
 FOREACH tab IN ARRAY ARRAY['retention_primary_contacts','retention_referrers','retention_events','retention_deliveries','retention_callbacks','retention_mailbox','retention_receipts'] LOOP
 EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',tab);EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',tab);
 EXECUTE format('CREATE POLICY tenant_fence ON %I AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id())',tab);
 EXECUTE format('CREATE POLICY tenant_access ON %I USING(true) WITH CHECK(true)',tab);END LOOP;END $$;
-- Only the selected primary contact and that contact's primary channel addresses are candidates.
-- Administrators can resolve imported multi-contact records explicitly. Single-contact records are unambiguous.
CREATE VIEW fsm.retention_contacts WITH(security_invoker=true) AS
 SELECT cl.tenant_id,cl.id client_id,ct.id contact_id,ct.display_name contact_name,ct.communication_preferences,m.kind,m.normalized_value address
 FROM clients cl JOIN contacts ct ON ct.tenant_id=cl.tenant_id AND ct.client_id=cl.id
 JOIN contact_methods m ON(m.tenant_id,m.contact_id)=(ct.tenant_id,ct.id) AND m.is_primary
 LEFT JOIN retention_primary_contacts primary_contact ON(primary_contact.tenant_id,primary_contact.client_id)=(cl.tenant_id,cl.id)
 WHERE cl.archived_at IS NULL AND cl.merged_into IS NULL AND
 (ct.id=primary_contact.contact_id OR(primary_contact.contact_id IS NULL AND NOT EXISTS(SELECT FROM contacts other WHERE other.tenant_id=ct.tenant_id AND other.client_id=ct.client_id AND other.id<>ct.id)));
GRANT SELECT ON fsm.retention_contacts,retention_primary_contacts,retention_referrers,retention_deliveries,retention_receipts,campaign_drafts,campaign_filters,campaign_exceptions,campaign_runs,campaign_recipients,campaign_receipts,campaign_attributions,review_request_rules,review_asks,referral_programs,referral_credits,referral_redemptions,social_accounts,business_profiles,channel_suppressions TO fsm_app_runtime,fsm_worker_runtime;
GRANT INSERT,UPDATE ON campaign_drafts,review_request_rules,referral_programs,retention_primary_contacts,retention_referrers TO fsm_app_runtime;
GRANT INSERT,DELETE ON campaign_filters,campaign_exceptions TO fsm_app_runtime;
GRANT INSERT,UPDATE ON campaign_runs,campaign_recipients,campaign_receipts,retention_deliveries,retention_receipts,channel_suppressions,referral_redemptions TO fsm_app_runtime,fsm_worker_runtime;
GRANT SELECT ON requests,hub_referral_links,crm_command_receipts,job_lines,client_tags,client_tag_assignments,properties,contacts,contact_methods,invoice_sources,payment_attempts,referral_programs TO fsm_worker_runtime;
GRANT SELECT,INSERT ON retention_mailbox,retention_events,referral_credits TO fsm_worker_runtime;
GRANT SELECT,INSERT,UPDATE ON retention_callbacks,review_asks,retention_referrers,campaign_attributions TO fsm_worker_runtime;
GRANT UPDATE ON campaign_drafts TO fsm_worker_runtime;
GRANT SELECT ON retention_callbacks TO fsm_app_runtime;
GRANT SELECT,INSERT,UPDATE ON business_profiles,social_accounts TO fsm_app_runtime;
CREATE INDEX retention_review_due ON review_asks(tenant_id,initial_at) WHERE completed_at IS NULL;
CREATE INDEX retention_event_lookup ON outbox_events(tenant_id,recorded_at,id) WHERE topic IN('job.closed','visit.completed','invoice.paid','job.created','invoice.issued','payment.settled');
CREATE TABLE retention_consent_events(
 tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL DEFAULT gen_random_uuid(),contact_id uuid NOT NULL,member_id uuid NOT NULL,
 opted_in boolean NOT NULL,recorded_at timestamptz NOT NULL,source text NOT NULL,PRIMARY KEY(tenant_id,id),
 FOREIGN KEY(tenant_id,contact_id) REFERENCES contacts(tenant_id,id),FOREIGN KEY(tenant_id,member_id) REFERENCES members(tenant_id,id)
);
ALTER TABLE retention_consent_events ENABLE ROW LEVEL SECURITY;ALTER TABLE retention_consent_events FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON retention_consent_events AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
CREATE POLICY tenant_access ON retention_consent_events USING(true) WITH CHECK(true);
CREATE TRIGGER immutable_consent_evidence BEFORE UPDATE OR DELETE ON retention_consent_events FOR EACH ROW EXECUTE FUNCTION reject_audit_rewrite();
GRANT SELECT,INSERT ON retention_consent_events TO fsm_app_runtime;
-- Disposable local simulations advance tenant business time independently of identity/session expiry.
CREATE TABLE retention_sim_clock(tenant_id uuid PRIMARY KEY REFERENCES tenants(id),as_of timestamptz NOT NULL);
ALTER TABLE retention_sim_clock ENABLE ROW LEVEL SECURITY;ALTER TABLE retention_sim_clock FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON retention_sim_clock AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
CREATE POLICY tenant_access ON retention_sim_clock USING(true) WITH CHECK(true);
GRANT SELECT ON retention_sim_clock TO fsm_app_runtime,fsm_worker_runtime,fsm_job_pattern_writer;
CREATE FUNCTION fsm.retention_now() RETURNS timestamptz LANGUAGE sql STABLE AS $$
 SELECT coalesce(nullif(current_setting('fsm.retention_as_of',true),'')::timestamptz,(SELECT c.as_of FROM retention_sim_clock c WHERE c.tenant_id=fsm.tenant_id()),statement_timestamp())
$$;

CREATE TABLE retention_job_bookings(
 tenant_id uuid NOT NULL REFERENCES tenants(id),job_id uuid NOT NULL,booked_at timestamptz NOT NULL,examined_at timestamptz,
 PRIMARY KEY(tenant_id,job_id),FOREIGN KEY(tenant_id,job_id) REFERENCES jobs(tenant_id,id)
);
ALTER TABLE retention_job_bookings ENABLE ROW LEVEL SECURITY;ALTER TABLE retention_job_bookings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON retention_job_bookings AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
CREATE POLICY tenant_access ON retention_job_bookings USING(true) WITH CHECK(true);
CREATE FUNCTION fsm.first_scheduled_visit() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE item_id uuid; BEGIN
 IF TG_TABLE_NAME='visits' THEN item_id:=NEW.schedule_item_id; ELSE item_id:=NEW.id;END IF;
 INSERT INTO retention_job_bookings(tenant_id,job_id,booked_at)
 SELECT v.tenant_id,v.job_id,fsm.retention_now()
 FROM visits v JOIN schedule_items s ON(s.tenant_id,s.id)=(v.tenant_id,v.schedule_item_id)
 WHERE v.tenant_id=NEW.tenant_id AND v.schedule_item_id=item_id AND s.state='open' AND s.local_day IS NOT NULL
 ON CONFLICT DO NOTHING;
 RETURN NEW;END $$;
CREATE TRIGGER retention_first_visit AFTER INSERT OR UPDATE OF schedule_item_id ON visits FOR EACH ROW EXECUTE FUNCTION fsm.first_scheduled_visit();
CREATE TRIGGER retention_first_date AFTER UPDATE OF local_day,state ON schedule_items FOR EACH ROW EXECUTE FUNCTION fsm.first_scheduled_visit();
GRANT SELECT,INSERT ON retention_job_bookings TO fsm_app_runtime,fsm_worker_runtime;GRANT UPDATE(examined_at) ON retention_job_bookings TO fsm_worker_runtime;

CREATE TABLE retention_sim_locations(
 tenant_id uuid NOT NULL REFERENCES tenants(id),location_id text NOT NULL,title text NOT NULL,verified boolean NOT NULL,PRIMARY KEY(tenant_id,location_id)
);
ALTER TABLE retention_sim_locations ENABLE ROW LEVEL SECURITY;ALTER TABLE retention_sim_locations FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON retention_sim_locations AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
CREATE POLICY tenant_access ON retention_sim_locations USING(true) WITH CHECK(true);
GRANT SELECT,INSERT ON retention_sim_locations TO fsm_app_runtime;
ALTER TABLE retention_deliveries ADD COLUMN token_digest bytea UNIQUE,ADD COLUMN public_token text;
GRANT INSERT,SELECT ON retention_job_bookings TO fsm_job_pattern_writer;
CREATE FUNCTION fsm.retention_verify_sim(t uuid,d uuid,event text,signature text) RETURNS boolean
 LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
 SELECT t=fsm.tenant_id() AND signature=encode(public.hmac(convert_to('retention-callback/'||t||'/'||d||'/'||event,'UTF8'),secret,'sha256'),'hex') FROM fsm_hub_mail.quote_link_key WHERE singleton
$$;
REVOKE ALL ON FUNCTION fsm.retention_verify_sim(uuid,uuid,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fsm.retention_verify_sim(uuid,uuid,text,text) TO fsm_app_runtime;
GRANT SELECT ON invoice_lines TO fsm_worker_runtime;
GRANT UPDATE(completed_at) ON review_asks TO fsm_app_runtime;
GRANT UPDATE(examined_at) ON retention_job_bookings TO fsm_app_runtime;
GRANT UPDATE(follow_ups_sent) ON review_asks TO fsm_app_runtime;
CREATE UNIQUE INDEX retention_provider_message ON retention_deliveries(tenant_id,provider_ref) WHERE provider_ref IS NOT NULL;
ALTER TABLE outbox_events ADD COLUMN retention_clock_at timestamptz;
CREATE FUNCTION fsm.stamp_retention_clock() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN NEW.retention_clock_at:=fsm.retention_now();RETURN NEW;END $$;
CREATE TRIGGER retention_clock_before_event BEFORE INSERT ON outbox_events FOR EACH ROW WHEN (NEW.topic IN('job.closed','visit.completed','invoice.paid','job.created','invoice.issued','payment.settled')) EXECUTE FUNCTION fsm.stamp_retention_clock();
