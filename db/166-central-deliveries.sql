-- A simulator mailbox for invitations to operating-location administrators, who are staff and not CRM contacts.
CREATE TABLE fsm_hub_mail.local_central_mailbox(
 tenant_id uuid NOT NULL, id uuid NOT NULL, unit_id uuid NOT NULL, recipient text NOT NULL,
 subject text NOT NULL, body_text text NOT NULL, delivered_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(tenant_id,id), FOREIGN KEY(tenant_id,unit_id) REFERENCES central_units(tenant_id,id)
);
ALTER TABLE fsm_hub_mail.local_central_mailbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE fsm_hub_mail.local_central_mailbox FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_insert ON fsm_hub_mail.local_central_mailbox FOR INSERT TO fsm_app_runtime
 WITH CHECK(tenant_id=fsm.tenant_id());
GRANT INSERT ON fsm_hub_mail.local_central_mailbox TO fsm_app_runtime;
