ALTER TABLE quotes ADD COLUMN global_discount_bps int NOT NULL DEFAULT 0 CHECK(global_discount_bps BETWEEN 0 AND 10000);
ALTER TABLE quote_lines ADD COLUMN tax_bps int NOT NULL DEFAULT 0 CHECK(tax_bps BETWEEN 0 AND 10000),
    ADD COLUMN discount_bps int NOT NULL DEFAULT 0 CHECK(discount_bps BETWEEN 0 AND 10000);
ALTER TABLE catalog_items ADD COLUMN revision integer NOT NULL DEFAULT 1 CHECK(revision>0);
CREATE TABLE pricebook_commands(
    tenant_id uuid NOT NULL REFERENCES tenants(id), id uuid NOT NULL,actor_id uuid NOT NULL,
    digest bytea NOT NULL CHECK(octet_length(digest)=32),result jsonb NOT NULL,
    PRIMARY KEY(tenant_id,id), FOREIGN KEY(tenant_id,actor_id) REFERENCES members(tenant_id,id)
);
ALTER TABLE pricebook_commands ENABLE ROW LEVEL SECURITY;
ALTER TABLE pricebook_commands FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON pricebook_commands AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
CREATE POLICY tenant_access ON pricebook_commands USING(true) WITH CHECK(true);
GRANT SELECT,INSERT ON pricebook_commands,quote_assembly_costs TO fsm_app_runtime;
GRANT SELECT,INSERT,UPDATE,DELETE ON assembly_components TO fsm_app_runtime;
GRANT UPDATE(sku,unit_cost_minor,markup_rate,image_asset_id,revision) ON catalog_items TO fsm_app_runtime;
GRANT SELECT,INSERT ON quotes,quote_lines,data_transfers,data_transfer_rows TO fsm_app_runtime;
GRANT UPDATE(status,committed_at,mapping) ON data_transfers TO fsm_app_runtime;
GRANT UPDATE(entity_id,entity_kind,committed_revision,undo_values) ON data_transfer_rows TO fsm_app_runtime;
GRANT UPDATE(reverted_at,revision,status,loss_reason) ON quotes TO fsm_app_runtime;
-- Retain import provenance and allow the original business number to be imported again after a verified rollback.
ALTER TABLE quotes DROP CONSTRAINT quotes_tenant_id_quote_number_key;
CREATE UNIQUE INDEX quotes_active_number ON quotes(tenant_id,quote_number) WHERE reverted_at IS NULL;
GRANT SELECT(tenant_id,quote_id) ON payment_attempts TO fsm_app_runtime;
GRANT SELECT ON quote_sections,quote_revisions TO fsm_app_runtime;
GRANT SELECT(tenant_id,quote_id) ON quote_payment_options,quote_review_snapshots,progress_contracts,client_credits,document_tax_overrides,
    communication_messages,automation_executions,ai_draft_proposals,partner_envelopes TO fsm_app_runtime;
