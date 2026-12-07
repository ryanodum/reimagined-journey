-- Original receipts, allocations and journals remain append-only. A settled refund per
-- source makes each reversal visible to both live balances and dated AR projections.
CREATE TABLE offline_payment_reversals (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    payment_id uuid NOT NULL,
    entry_id uuid NOT NULL,
    state text NOT NULL DEFAULT 'reversed' CHECK (state='reversed'),
    reason text NOT NULL CHECK (length(trim(reason)) BETWEEN 1 AND 500),
    PRIMARY KEY (tenant_id,payment_id),
    UNIQUE (tenant_id,entry_id),
    FOREIGN KEY (tenant_id,payment_id) REFERENCES payments(tenant_id,id),
    FOREIGN KEY (tenant_id,entry_id) REFERENCES journal_entries(tenant_id,id)
);
ALTER TABLE offline_payment_reversals ENABLE ROW LEVEL SECURITY;
ALTER TABLE offline_payment_reversals FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON offline_payment_reversals AS RESTRICTIVE
    USING (tenant_id=fsm.tenant_id()) WITH CHECK (tenant_id=fsm.tenant_id());
CREATE POLICY tenant_access ON offline_payment_reversals USING (true) WITH CHECK (true);
CREATE TRIGGER freeze_offline_reversal BEFORE UPDATE OR DELETE ON offline_payment_reversals
    FOR EACH ROW EXECUTE FUNCTION protect_posted_record();
GRANT SELECT,INSERT ON offline_payment_reversals TO fsm_app_runtime;
