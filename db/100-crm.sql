ALTER TABLE clients ADD COLUMN created_by uuid,
    ADD FOREIGN KEY (tenant_id,created_by) REFERENCES members(tenant_id,id);
CREATE INDEX clients_owned ON clients(tenant_id,created_by,id);
CREATE INDEX properties_by_client ON properties(tenant_id,client_id,id);
CREATE INDEX contacts_by_client ON contacts(tenant_id,client_id,id);
CREATE INDEX jobs_by_client ON jobs(tenant_id,client_id,id);

CREATE TABLE crm_command_receipts (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL,
    member_id uuid NOT NULL,
    input_hash bytea NOT NULL CHECK (octet_length(input_hash)=32),
    result jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY(tenant_id,id),
    FOREIGN KEY(tenant_id,member_id) REFERENCES members(tenant_id,id)
);
ALTER TABLE crm_command_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm_command_receipts FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON crm_command_receipts AS RESTRICTIVE
USING (tenant_id=fsm.tenant_id()) WITH CHECK (tenant_id=fsm.tenant_id());
CREATE POLICY tenant_access ON crm_command_receipts USING (tenant_id=fsm.tenant_id()) WITH CHECK (tenant_id=fsm.tenant_id());
CREATE TRIGGER immutable_crm_receipts BEFORE UPDATE OR DELETE ON crm_command_receipts
FOR EACH ROW EXECUTE FUNCTION reject_audit_rewrite();

CREATE FUNCTION crm_convert_on_work() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    UPDATE clients SET converted_at=clock_timestamp(), lifecycle='client', revision=revision+1
    WHERE tenant_id=NEW.tenant_id AND id=NEW.client_id AND lifecycle='lead';
    RETURN NEW;
END
$$;
CREATE TRIGGER convert_on_created_job AFTER INSERT ON jobs FOR EACH ROW EXECUTE FUNCTION crm_convert_on_work();
CREATE TRIGGER convert_on_quote_approval AFTER INSERT OR UPDATE OF status ON quotes FOR EACH ROW
WHEN (NEW.status IN ('approved','converted')) EXECUTE FUNCTION crm_convert_on_work();
CREATE TRIGGER convert_on_invoice_issue AFTER INSERT OR UPDATE OF state ON invoices FOR EACH ROW
WHEN (NEW.state IN ('issued','paid','written_off')) EXECUTE FUNCTION crm_convert_on_work();

GRANT SELECT,INSERT ON clients,properties,contacts,contact_methods,property_contacts,lead_sources,
    client_tags,client_tag_assignments,client_attributions,crm_command_receipts TO fsm_app_runtime;
GRANT UPDATE(display_name,kind,lifecycle,converted_at,archived_at,revision,lead_source_id,billing_address)
    ON clients TO fsm_app_runtime;
GRANT UPDATE(billing_contact) ON property_contacts TO fsm_app_runtime;
GRANT DELETE ON contact_methods,client_tag_assignments TO fsm_app_runtime;
GRANT UPDATE(label,is_primary) ON contact_methods TO fsm_app_runtime;
GRANT SELECT(tenant_id,id,client_id) ON jobs TO fsm_app_runtime;
GRANT SELECT(tenant_id,id,job_id,schedule_item_id) ON visits TO fsm_app_runtime;
GRANT SELECT(tenant_id,schedule_item_id,member_id) ON schedule_assignments TO fsm_app_runtime;
GRANT SELECT(tenant_id,schedule_item_id,crew_id) ON schedule_crews TO fsm_app_runtime;
GRANT SELECT(tenant_id,member_id,crew_id,left_at) ON crew_memberships TO fsm_app_runtime;

ALTER TABLE contacts ADD COLUMN revision integer NOT NULL DEFAULT 1 CHECK (revision>0);
ALTER TABLE properties ADD COLUMN revision integer NOT NULL DEFAULT 1 CHECK (revision>0);
GRANT UPDATE(display_name,role_label,billing_contact,hub_access,communication_preferences,revision) ON contacts TO fsm_app_runtime;
GRANT UPDATE(label,address_line,city,region,postal_code,country_code,location,pin_adjusted,revision) ON properties TO fsm_app_runtime;
