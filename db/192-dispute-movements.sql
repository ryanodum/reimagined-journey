-- Existing journals were inferred from case status. Reconcile them from an
-- authenticated balance history when the provider next returns the dispute.
ALTER TABLE payment_disputes
    ADD COLUMN ledger_basis text NOT NULL DEFAULT 'legacy' CHECK (ledger_basis IN ('legacy','movements')),
    ADD COLUMN loss_minor bigint NOT NULL DEFAULT 0 CHECK (loss_minor >= 0),
    ADD COLUMN review_message text,
    DROP CONSTRAINT payment_disputes_state_check,
    ADD CHECK (state IN ('inquiry_needs_response','inquiry_submitted','inquiry_closed',
                         'needs_response','submitted','won','lost','withdrawn','prevented'));
ALTER TABLE payment_disputes ALTER COLUMN ledger_basis SET DEFAULT 'movements';
ALTER TABLE processor_events ADD COLUMN observed_dispute_state text;

-- Submit evidence independently for the inquiry and any later chargeback.
ALTER TABLE processor_dispute_submissions
    ADD COLUMN stage text NOT NULL DEFAULT 'dispute' CHECK (stage IN ('inquiry','dispute')),
    DROP CONSTRAINT processor_dispute_submissions_tenant_id_dispute_id_key,
    ADD UNIQUE (tenant_id,dispute_id,stage);
GRANT UPDATE(stage) ON processor_dispute_submissions TO fsm_app_runtime,fsm_worker_runtime;
GRANT SELECT ON processor_dispute_submissions TO fsm_worker_runtime;

CREATE TABLE processor_dispute_movements (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    gateway_id uuid NOT NULL,
    dispute_id uuid NOT NULL,
    provider_ref text NOT NULL,
    gross_minor bigint NOT NULL,
    fee_minor bigint NOT NULL,
    source_day date NOT NULL,
    entry_id uuid,
    PRIMARY KEY (tenant_id,gateway_id,provider_ref),
    FOREIGN KEY (tenant_id,gateway_id) REFERENCES payment_gateways(tenant_id,id),
    FOREIGN KEY (tenant_id,dispute_id) REFERENCES payment_disputes(tenant_id,id),
    FOREIGN KEY (tenant_id,entry_id) REFERENCES journal_entries(tenant_id,id),
    CHECK ((gross_minor=0 AND fee_minor=0)=(entry_id IS NULL))
);
CREATE INDEX processor_dispute_by_case ON processor_dispute_movements(tenant_id,dispute_id);
ALTER TABLE processor_dispute_movements ENABLE ROW LEVEL SECURITY;
ALTER TABLE processor_dispute_movements FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON processor_dispute_movements AS RESTRICTIVE
    USING (tenant_id=fsm.tenant_id()) WITH CHECK (tenant_id=fsm.tenant_id());
CREATE POLICY tenant_access ON processor_dispute_movements USING(true) WITH CHECK(true);
GRANT SELECT,INSERT ON processor_dispute_movements TO fsm_app_runtime,fsm_worker_runtime;
CREATE TRIGGER freeze_dispute_movement BEFORE UPDATE OR DELETE ON processor_dispute_movements
    FOR EACH ROW EXECUTE FUNCTION protect_posted_record();
