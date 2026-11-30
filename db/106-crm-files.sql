-- Persist the precise bytes returned on repeat export requests.
CREATE TABLE crm_transfer_files (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    transfer_id uuid NOT NULL,
    part integer NOT NULL CHECK (part > 0),
    name text NOT NULL,
    content bytea NOT NULL,
    PRIMARY KEY(tenant_id,transfer_id,part),
    FOREIGN KEY(tenant_id,transfer_id) REFERENCES data_transfers(tenant_id,id)
);
ALTER TABLE crm_transfer_files ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm_transfer_files FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON crm_transfer_files AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
CREATE POLICY tenant_access ON crm_transfer_files USING(true) WITH CHECK(true);
GRANT SELECT,INSERT ON crm_transfer_files,data_transfers,data_transfer_rows TO fsm_app_runtime;
GRANT UPDATE(mapping,status,committed_at,content_sha256) ON data_transfers TO fsm_app_runtime;
GRANT SELECT ON book_periods TO fsm_app_runtime;
GRANT SELECT,INSERT ON chart_accounts,journal_entries,journal_lines,custom_field_definitions,custom_field_values TO fsm_app_runtime;
GRANT UPDATE(posted) ON journal_entries TO fsm_app_runtime;
GRANT UPDATE(text_value,numeric_value,boolean_value,area_unit) ON custom_field_values TO fsm_app_runtime;
