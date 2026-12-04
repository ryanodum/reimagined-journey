CREATE TABLE field_push_subscriptions (
  tenant_id uuid NOT NULL, device_id uuid NOT NULL, member_id uuid NOT NULL, session_id uuid NOT NULL,
  mode text NOT NULL CHECK(mode IN ('expo','simulator')), token text NOT NULL, enabled boolean NOT NULL,
  revision bigint NOT NULL DEFAULT 1,
  PRIMARY KEY(tenant_id,device_id),
  FOREIGN KEY(tenant_id,device_id) REFERENCES field_devices(tenant_id,id),
  FOREIGN KEY(tenant_id,member_id) REFERENCES members(tenant_id,id),
  FOREIGN KEY(tenant_id,session_id) REFERENCES access_sessions(tenant_id,id)
);
CREATE TABLE field_mention_pushes (
  tenant_id uuid NOT NULL, mention_id uuid NOT NULL, device_id uuid NOT NULL, subscription_revision bigint NOT NULL,
  state text NOT NULL DEFAULT 'queued' CHECK(state IN ('queued','ticket','delivered','cancelled','failed')),
  next_attempt timestamptz NOT NULL DEFAULT now(), created_at timestamptz NOT NULL DEFAULT now(),
  attempts int NOT NULL DEFAULT 0, ticket text, last_error text,
  PRIMARY KEY(tenant_id,mention_id,device_id),
  FOREIGN KEY(tenant_id,mention_id) REFERENCES note_mentions(tenant_id,id),
  FOREIGN KEY(tenant_id,device_id) REFERENCES field_push_subscriptions(tenant_id,device_id)
);
CREATE INDEX field_mention_push_due ON field_mention_pushes(tenant_id,next_attempt) WHERE state IN('queued','ticket');
CREATE TABLE field_push_mailbox (
  tenant_id uuid NOT NULL, mention_id uuid NOT NULL, device_id uuid NOT NULL, payload jsonb NOT NULL,
  PRIMARY KEY(tenant_id,mention_id,device_id),
  FOREIGN KEY(tenant_id,mention_id,device_id) REFERENCES field_mention_pushes(tenant_id,mention_id,device_id)
);
DO $$ DECLARE tab text; BEGIN
 FOREACH tab IN ARRAY ARRAY['field_push_subscriptions','field_mention_pushes','field_push_mailbox'] LOOP
  EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',tab);
  EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',tab);
  EXECUTE format('CREATE POLICY tenant_fence ON %I AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id())',tab);
  EXECUTE format('CREATE POLICY tenant_access ON %I USING(true) WITH CHECK(true)',tab);
 END LOOP;
END $$;
GRANT SELECT,INSERT,UPDATE ON field_push_subscriptions TO fsm_app_runtime;
GRANT INSERT ON field_mention_pushes TO fsm_app_runtime;
GRANT SELECT,UPDATE ON field_push_subscriptions,field_mention_pushes TO fsm_worker_runtime;
GRANT INSERT ON field_push_mailbox TO fsm_worker_runtime;
GRANT SELECT(id,member_id,tenant_id,revoked_at,expires_at) ON access_sessions TO fsm_worker_runtime;
GRANT SELECT ON note_mentions,field_devices,note_links TO fsm_worker_runtime;
