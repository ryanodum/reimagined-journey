-- Durable, consent-bound Twilio requests and physically delivered simulator callbacks.
CREATE TABLE recurring_mandate_messages(
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL,
  recipient text NOT NULL CHECK(recipient ~ '^\+[1-9][0-9]{6,14}$'),
  body text NOT NULL CHECK(char_length(body) BETWEEN 1 AND 1600),
  state text NOT NULL DEFAULT 'queued' CHECK(state IN ('queued','sending','accepted','delivered','failed','uncertain')),
  provider_ref text,
  last_error text,
  attempts integer NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 12),
  retry_at timestamptz NOT NULL DEFAULT now(),
  callback_due_at timestamptz,
  PRIMARY KEY(tenant_id,id),
  FOREIGN KEY(tenant_id,id) REFERENCES recurring_mandate_requests(tenant_id,id)
);
CREATE INDEX recurring_sms_due ON recurring_mandate_messages(tenant_id,retry_at) WHERE state='queued';
CREATE INDEX recurring_sms_callbacks ON recurring_mandate_messages(tenant_id,callback_due_at) WHERE callback_due_at IS NOT NULL;
ALTER TABLE recurring_mandate_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE recurring_mandate_messages FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON recurring_mandate_messages AS RESTRICTIVE
  USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
CREATE POLICY tenant_access ON recurring_mandate_messages USING(true) WITH CHECK(true);
GRANT SELECT,INSERT,UPDATE(state,provider_ref,last_error,callback_due_at)
  ON recurring_mandate_messages TO fsm_app_runtime;
GRANT SELECT,UPDATE(state,provider_ref,retry_at,attempts,last_error,callback_due_at)
  ON recurring_mandate_messages TO fsm_worker_runtime;
GRANT SELECT ON contacts,contact_methods,property_contacts,channel_suppressions TO fsm_worker_runtime;
INSERT INTO principal_capabilities(principal,capability,action)
  VALUES('worker','payments','request_mandate') ON CONFLICT DO NOTHING;
