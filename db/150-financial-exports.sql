CREATE TABLE finance_export_files(
 tenant_id uuid NOT NULL REFERENCES tenants(id), asset_id uuid NOT NULL, pdf bytea NOT NULL CHECK(substring(pdf from 1 for 5)=convert_to('%PDF-','UTF8')),
 PRIMARY KEY(tenant_id,asset_id), FOREIGN KEY(tenant_id,asset_id) REFERENCES media_assets(tenant_id,id)
);
ALTER TABLE finance_export_files ENABLE ROW LEVEL SECURITY;
ALTER TABLE finance_export_files FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON finance_export_files AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
CREATE POLICY tenant_access ON finance_export_files USING(true) WITH CHECK(true);
GRANT SELECT,INSERT ON finance_export_files,statement_exports TO fsm_app_runtime;
ALTER TABLE fsm_hub_mail.local_mailbox ADD COLUMN attachments jsonb NOT NULL DEFAULT '[]' CHECK(jsonb_typeof(attachments)='array');
