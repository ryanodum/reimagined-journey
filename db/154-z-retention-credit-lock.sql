-- PostgreSQL row locking on an earned credit requires an UPDATE privilege.
-- Credits stay immutable. Applying or removing them writes to the separate redemption ledger.
CREATE TRIGGER immutable_earned_referral BEFORE UPDATE OR DELETE ON referral_credits FOR EACH ROW EXECUTE FUNCTION reject_audit_rewrite();
GRANT UPDATE(id) ON referral_credits TO fsm_app_runtime,fsm_worker_runtime;
