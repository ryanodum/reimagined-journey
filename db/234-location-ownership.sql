CREATE TABLE location_ownership_transfers (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL,
  previous_owner uuid NOT NULL,
  next_owner uuid NOT NULL,
  session_id uuid NOT NULL,
  proof_hash bytea NOT NULL,
  issued_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  completed_at timestamptz,
  cancelled_at timestamptz,
  PRIMARY KEY (tenant_id,id),
  FOREIGN KEY (tenant_id,previous_owner) REFERENCES members(tenant_id,id),
  FOREIGN KEY (tenant_id,next_owner) REFERENCES members(tenant_id,id),
  CHECK (previous_owner <> next_owner AND expires_at > issued_at),
  CHECK (completed_at IS NULL OR cancelled_at IS NULL)
);
CREATE INDEX ownership_recent ON location_ownership_transfers(tenant_id,previous_owner,issued_at DESC);
ALTER TABLE location_ownership_transfers ENABLE ROW LEVEL SECURITY;
ALTER TABLE location_ownership_transfers FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON location_ownership_transfers AS RESTRICTIVE
 USING (tenant_id=fsm.tenant_id()) WITH CHECK (tenant_id=fsm.tenant_id());
CREATE POLICY tenant_access ON location_ownership_transfers USING(true) WITH CHECK(true);
GRANT SELECT, INSERT, UPDATE(completed_at,cancelled_at) ON location_ownership_transfers TO fsm_app_runtime;

CREATE TABLE fsm_hub_mail.local_ownership_mailbox (
  tenant_id uuid NOT NULL,
  transfer_id uuid NOT NULL,
  recipient text NOT NULL,
  body_text text NOT NULL,
  PRIMARY KEY(tenant_id, transfer_id),
  FOREIGN KEY(tenant_id,transfer_id) REFERENCES location_ownership_transfers(tenant_id,id)
);
ALTER TABLE fsm_hub_mail.local_ownership_mailbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE fsm_hub_mail.local_ownership_mailbox FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON fsm_hub_mail.local_ownership_mailbox AS RESTRICTIVE
 USING (tenant_id=fsm.tenant_id()) WITH CHECK (tenant_id=fsm.tenant_id());
CREATE POLICY tenant_access ON fsm_hub_mail.local_ownership_mailbox USING(true) WITH CHECK(true);
GRANT INSERT ON fsm_hub_mail.local_ownership_mailbox TO fsm_app_runtime;
