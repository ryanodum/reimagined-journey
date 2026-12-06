-- Keep passwordless email deduplication scoped to its authorized invoice destination.
ALTER TABLE portal_grants ADD COLUMN return_invoice_id uuid,
  ADD FOREIGN KEY (tenant_id,return_invoice_id) REFERENCES invoices(tenant_id,id);
GRANT SELECT(return_invoice_id), INSERT(return_invoice_id) ON portal_grants TO fsm_app_runtime;
