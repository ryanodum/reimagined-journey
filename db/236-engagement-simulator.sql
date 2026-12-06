CREATE TABLE automation_sim_mailbox (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL,
  channel text NOT NULL CHECK (channel IN ('email', 'sms')),
  recipient text NOT NULL,
  subject text NOT NULL,
  body text NOT NULL,
  received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, id) REFERENCES automation_notices(tenant_id, id)
);
ALTER TABLE automation_sim_mailbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE automation_sim_mailbox FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON automation_sim_mailbox AS RESTRICTIVE
  USING (tenant_id=fsm.tenant_id()) WITH CHECK (tenant_id=fsm.tenant_id());
CREATE POLICY tenant_access ON automation_sim_mailbox USING (true) WITH CHECK (true);
GRANT SELECT, INSERT ON automation_sim_mailbox TO fsm_worker_runtime;
