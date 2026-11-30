ALTER TABLE portal_grants ADD COLUMN redeemed_at timestamptz,
  ADD COLUMN address_digest bytea,
  ADD COLUMN challenge_expires_at timestamptz NOT NULL DEFAULT (now()+interval '30 minutes');
ALTER TABLE portal_sessions ADD COLUMN contact_id uuid,
  ADD COLUMN delegate_session_id uuid,
  ADD FOREIGN KEY(tenant_id,client_id,contact_id) REFERENCES contacts(tenant_id,client_id,id),
  ADD FOREIGN KEY(tenant_id,delegate_session_id) REFERENCES access_sessions(tenant_id,id);
CREATE INDEX hub_grants_contact ON portal_grants(tenant_id,contact_id,issued_at DESC);
ALTER TABLE requests ADD COLUMN submitted_contact_id uuid,
  ADD FOREIGN KEY(tenant_id,client_id,submitted_contact_id) REFERENCES contacts(tenant_id,client_id,id);
CREATE TABLE hub_request_commands (
  tenant_id uuid NOT NULL REFERENCES tenants(id), id uuid NOT NULL, contact_id uuid NOT NULL,
  input_digest bytea NOT NULL, request_id uuid NOT NULL,
  PRIMARY KEY(tenant_id,id), FOREIGN KEY(tenant_id,contact_id) REFERENCES contacts(tenant_id,id),
  FOREIGN KEY(tenant_id,request_id) REFERENCES requests(tenant_id,id)
);
ALTER TABLE hub_request_commands ENABLE ROW LEVEL SECURITY;
ALTER TABLE hub_request_commands FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON hub_request_commands AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
CREATE POLICY tenant_access ON hub_request_commands USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
GRANT SELECT,INSERT ON portal_grants,portal_sessions,hub_request_commands,appointment_confirmations,hub_referral_links TO fsm_app_runtime;
GRANT UPDATE(redeemed_at,revoked_at) ON portal_grants TO fsm_app_runtime;
GRANT UPDATE(revoked_at) ON portal_sessions TO fsm_app_runtime;
GRANT UPDATE(verified_at) ON contact_methods TO fsm_app_runtime;
GRANT SELECT ON portal_settings,quote_deliveries,quote_revisions,invoices,invoice_deliveries,payment_receipts TO fsm_app_runtime;
GRANT SELECT(id,tenant_id,client_id,currency,principal_minor,tip_minor) ON payments TO fsm_app_runtime;

CREATE SCHEMA fsm_hub_mail;
REVOKE ALL ON SCHEMA fsm_hub_mail FROM PUBLIC;
-- Customer inbox and outgoing production messages are outside the application-readable schema.
CREATE TABLE fsm_hub_mail.local_mailbox (
 tenant_id uuid NOT NULL REFERENCES tenants(id), id uuid NOT NULL, contact_id uuid NOT NULL,
 recipient text NOT NULL,subject text NOT NULL,body_text text NOT NULL,delivered_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(tenant_id,id),FOREIGN KEY(tenant_id,contact_id) REFERENCES contacts(tenant_id,id)
);
CREATE TABLE fsm_hub_mail.deliveries (
 tenant_id uuid NOT NULL REFERENCES tenants(id), id uuid NOT NULL, encrypted_envelope bytea NOT NULL,
 due_at timestamptz NOT NULL DEFAULT now(), attempt_count int NOT NULL DEFAULT 0, acknowledged_at timestamptz,
 dead_at timestamptz, PRIMARY KEY(tenant_id,id)
);
DO $$
DECLARE tab text;
BEGIN
 IF NOT EXISTS(SELECT FROM pg_roles WHERE rolname='fsm_hub_mail_delivery') THEN
   CREATE ROLE fsm_hub_mail_delivery NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
 END IF;
 FOREACH tab IN ARRAY ARRAY['local_mailbox','deliveries'] LOOP
   EXECUTE format('ALTER TABLE fsm_hub_mail.%I ENABLE ROW LEVEL SECURITY',tab);
   EXECUTE format('ALTER TABLE fsm_hub_mail.%I FORCE ROW LEVEL SECURITY',tab);
   EXECUTE format('CREATE POLICY tenant_fence ON fsm_hub_mail.%I AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id())',tab);
   EXECUTE format('CREATE POLICY tenant_access ON fsm_hub_mail.%I USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id())',tab);
 END LOOP;
END $$;
GRANT USAGE ON SCHEMA fsm_hub_mail TO fsm_app_runtime,fsm_hub_mail_delivery;
GRANT USAGE ON SCHEMA fsm TO fsm_hub_mail_delivery;
GRANT INSERT ON fsm_hub_mail.local_mailbox,fsm_hub_mail.deliveries TO fsm_app_runtime;
GRANT SELECT,UPDATE ON fsm_hub_mail.deliveries TO fsm_hub_mail_delivery;
