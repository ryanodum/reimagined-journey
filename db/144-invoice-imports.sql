-- Original UTF-8 source is preserved with its metadata and protected by the same tenant fence.
CREATE TABLE invoice_import_sources (
 tenant_id uuid NOT NULL,import_id uuid NOT NULL,source bytea NOT NULL CHECK(octet_length(source) BETWEEN 1 AND 16777216),
 row_count integer NOT NULL CHECK(row_count BETWEEN 1 AND 5000),document_count integer NOT NULL CHECK(document_count BETWEEN 1 AND 5000),
 PRIMARY KEY(tenant_id,import_id),FOREIGN KEY(tenant_id,import_id) REFERENCES invoice_imports(tenant_id,id)
);
ALTER TABLE invoice_import_sources ENABLE ROW LEVEL SECURITY;
ALTER TABLE invoice_import_sources FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON invoice_import_sources AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
CREATE POLICY tenant_access ON invoice_import_sources USING(true) WITH CHECK(true);
GRANT SELECT,INSERT ON invoice_import_sources,invoice_imports TO fsm_app_runtime;
GRANT UPDATE(state,reverted_at) ON invoice_imports TO fsm_app_runtime;
CREATE INDEX invoice_import_documents ON invoices(tenant_id,import_id,id) WHERE import_id IS NOT NULL;
