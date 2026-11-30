ALTER TABLE quotes ADD COLUMN created_by uuid, ADD COLUMN created_at timestamptz NOT NULL DEFAULT now(),
    ADD FOREIGN KEY(tenant_id,created_by) REFERENCES members(tenant_id,id);
ALTER TABLE quote_review_snapshots ADD COLUMN source_review_id uuid,
    ADD FOREIGN KEY(tenant_id,source_review_id) REFERENCES google_reviews(tenant_id,id);
CREATE TABLE quote_acceptances (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    quote_id uuid NOT NULL, revision integer NOT NULL,
    contact_id uuid,staff_member_id uuid,channel text NOT NULL CHECK(channel IN('portal','on_site','staff_manual')),
    selected_optional_ids uuid[] NOT NULL, total_minor bigint NOT NULL CHECK(total_minor>=0),
    deposit_minor bigint NOT NULL CHECK(deposit_minor>=0 AND deposit_minor<=total_minor),
    payload jsonb NOT NULL,digest bytea NOT NULL CHECK(octet_length(digest)=32),
    signed_pdf bytea NOT NULL CHECK(octet_length(signed_pdf)>0),note_id uuid NOT NULL,
    accepted_at timestamptz NOT NULL,
    PRIMARY KEY(tenant_id,id),UNIQUE(tenant_id,quote_id,revision),
    FOREIGN KEY(tenant_id,quote_id,revision) REFERENCES quote_revisions(tenant_id,quote_id,revision),
    FOREIGN KEY(tenant_id,contact_id) REFERENCES contacts(tenant_id,id),
    FOREIGN KEY(tenant_id,staff_member_id) REFERENCES members(tenant_id,id),
    FOREIGN KEY(tenant_id,note_id) REFERENCES field_notes(tenant_id,id),
    CHECK(num_nonnulls(contact_id,staff_member_id)=1)
);
CREATE TRIGGER quote_acceptance_seal BEFORE UPDATE OR DELETE ON quote_acceptances FOR EACH ROW EXECUTE FUNCTION reject_document_rewrite();
CREATE TABLE quote_contact_commands (
    tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL,contact_id uuid NOT NULL,
    quote_id uuid NOT NULL,digest bytea NOT NULL CHECK(octet_length(digest)=32),result jsonb NOT NULL,
    PRIMARY KEY(tenant_id,id), FOREIGN KEY(tenant_id,contact_id) REFERENCES contacts(tenant_id,id),
    FOREIGN KEY(tenant_id,quote_id) REFERENCES quotes(tenant_id,id)
);
CREATE INDEX quotes_by_owner ON quotes(tenant_id,salesperson_id,status,id);
CREATE INDEX quote_sent_history ON quote_deliveries(tenant_id,quote_id,contact_id,sent_at DESC);
CREATE INDEX quotes_by_client ON quotes(tenant_id,client_id,id);
ALTER TABLE quote_acceptances ENABLE ROW LEVEL SECURITY; ALTER TABLE quote_acceptances FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON quote_acceptances AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
CREATE POLICY tenant_access ON quote_acceptances USING(true) WITH CHECK(true);
ALTER TABLE quote_contact_commands ENABLE ROW LEVEL SECURITY; ALTER TABLE quote_contact_commands FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON quote_contact_commands AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
CREATE POLICY tenant_access ON quote_contact_commands USING(true) WITH CHECK(true);
GRANT SELECT,INSERT,UPDATE,DELETE ON quote_templates,quote_lines,quote_sections,quote_media,quote_review_snapshots,quote_assembly_costs TO fsm_app_runtime;
GRANT SELECT,INSERT ON quote_acceptances,quote_contact_commands,quote_change_requests,quote_signatures,quote_revisions,
    field_notes,note_links,field_attachments,media_assets,job_lines TO fsm_app_runtime;
GRANT SELECT ON google_reviews,business_profiles TO fsm_app_runtime;
GRANT SELECT(tenant_id,id,channel,provider_object_id,verified_at,revoked_at) ON social_accounts TO fsm_app_runtime;
GRANT SELECT(job_number,salesperson_id) ON jobs TO fsm_app_runtime;
GRANT SELECT ON catalog_items,assembly_components TO fsm_app_runtime;
-- Preserve the quote quantity precision and the accepted line tax/discount inputs through conversion.
ALTER TABLE job_lines ALTER COLUMN quantity TYPE numeric(25,6),
    ADD COLUMN quote_line_tax_bps int CHECK(quote_line_tax_bps BETWEEN 0 AND 10000),
    ADD COLUMN quote_line_discount_bps int CHECK(quote_line_discount_bps BETWEEN 0 AND 10000);
ALTER TABLE jobs ADD COLUMN quote_discount_bps int CHECK(quote_discount_bps BETWEEN 0 AND 10000);
CREATE FUNCTION fsm.inherit_invoice_salesperson() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
   UPDATE invoices i SET salesperson_id=(SELECT CASE WHEN count(DISTINCT j.salesperson_id)=1 AND count(*)=count(j.salesperson_id)
       THEN min(j.salesperson_id::text)::uuid END FROM invoice_sources s JOIN jobs j ON(j.tenant_id,j.id)=(s.tenant_id,s.job_id)
       WHERE s.tenant_id=NEW.tenant_id AND s.invoice_id=NEW.invoice_id)
   WHERE i.tenant_id=NEW.tenant_id AND i.id=NEW.invoice_id AND i.state='draft';
   RETURN NEW;
END $$;
CREATE TRIGGER invoice_source_seller AFTER INSERT ON invoice_sources FOR EACH ROW EXECUTE FUNCTION fsm.inherit_invoice_salesperson();
GRANT UPDATE(salesperson_id) ON invoices TO fsm_app_runtime;
ALTER TABLE quote_acceptances ADD COLUMN pdf_asset_id uuid,
    ADD FOREIGN KEY(tenant_id,pdf_asset_id) REFERENCES media_assets(tenant_id,id);
