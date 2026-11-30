-- A pending field collection observes referral credit allocations made by other channels.
GRANT SELECT (tenant_id,invoice_id,amount_minor,journal_id,removed_at) ON referral_redemptions TO fsm_app_runtime;
-- SELECT FOR UPDATE inside check_available_principal needs a column-level UPDATE
-- grant. The freeze_payment trigger rejects every UPDATE/DELETE on posted payments.
GRANT UPDATE (id) ON payments TO fsm_app_runtime;
