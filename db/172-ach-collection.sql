-- The processor supplies these account-specific USD limits after enabling bank debits.
ALTER TABLE payment_gateways ADD COLUMN ach_transaction_limit_minor bigint,
 ADD COLUMN ach_day_limit_minor bigint, ADD COLUMN ach_30_day_limit_minor bigint,
 ADD CONSTRAINT approved_bank_limits CHECK (
   num_nonnulls(ach_transaction_limit_minor,ach_day_limit_minor,ach_30_day_limit_minor)=0 OR
   (num_nonnulls(ach_transaction_limit_minor,ach_day_limit_minor,ach_30_day_limit_minor)=3 AND country='US'
    AND provider IN ('stripe_connect','stripe') AND ach_transaction_limit_minor>0
    AND ach_day_limit_minor>=ach_transaction_limit_minor AND ach_30_day_limit_minor>=ach_day_limit_minor));
GRANT SELECT(ach_transaction_limit_minor,ach_day_limit_minor,ach_30_day_limit_minor) ON payment_gateways TO fsm_app_runtime,fsm_worker_runtime;
CREATE INDEX payment_bank_risk_window ON payment_attempts(tenant_id,gateway_id,created_at)
 WHERE channel IN ('ach','autopay') AND state NOT IN ('failed','cancelled');
ALTER TABLE invoice_sim_intents ADD COLUMN wallet_brand text CHECK(wallet_brand IN ('apple_pay','google_pay'));
GRANT SELECT(wallet_brand),UPDATE(wallet_brand) ON invoice_sim_intents TO fsm_app_runtime;
