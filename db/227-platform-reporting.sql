CREATE TABLE invoice_hub_views (
    tenant_id uuid NOT NULL,
    invoice_id uuid NOT NULL,
    first_viewed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (tenant_id,invoice_id),
    FOREIGN KEY(tenant_id,invoice_id) REFERENCES invoices(tenant_id,id)
);
ALTER TABLE invoice_hub_views ENABLE ROW LEVEL SECURITY;
ALTER TABLE invoice_hub_views FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_access ON invoice_hub_views USING(true) WITH CHECK(true);
CREATE POLICY tenant_fence ON invoice_hub_views AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
GRANT INSERT(tenant_id,invoice_id),SELECT ON invoice_hub_views TO fsm_app_runtime;
GRANT SELECT ON invoice_hub_views,invoice_deliveries,custom_field_cells,custom_field_values,custom_field_copies,custom_field_definitions,client_credits TO fsm_worker_runtime,fsm_report_reader;
GRANT SELECT(authenticated_at) ON access_sessions TO fsm_app_runtime;
CREATE INDEX office_member_signins ON access_sessions(tenant_id,member_id,authenticated_at DESC);
GRANT SELECT(tenant_id,quote_id,revision,deposit_minor) ON quote_acceptances TO fsm_worker_runtime,fsm_report_reader;
GRANT SELECT(tenant_id,id,client_id,display_name) ON contacts TO fsm_report_reader,fsm_worker_runtime;
GRANT SELECT(tenant_id,quote_id,contact_id,sent_at,requested_by) ON quote_deliveries TO fsm_report_reader,fsm_worker_runtime;
