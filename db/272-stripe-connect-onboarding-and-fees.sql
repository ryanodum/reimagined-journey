ALTER TABLE payment_gateways
    ADD COLUMN onboarding_state text NOT NULL DEFAULT 'active'
        CHECK (onboarding_state IN ('pending','active','restricted','disabled')),
    ADD COLUMN charges_enabled boolean NOT NULL DEFAULT true,
    ADD COLUMN payouts_enabled boolean NOT NULL DEFAULT true,
    ADD COLUMN details_submitted boolean NOT NULL DEFAULT true,
    ADD COLUMN platform_fee_bps smallint NOT NULL DEFAULT 40 CHECK (platform_fee_bps BETWEEN 0 AND 500),
    ADD COLUMN platform_fee_fixed_minor integer NOT NULL DEFAULT 0 CHECK (platform_fee_fixed_minor >= 0),
    ADD COLUMN ach_fee_bps smallint NOT NULL DEFAULT 25 CHECK (ach_fee_bps BETWEEN 0 AND 500),
    ADD COLUMN ach_fee_cap_minor integer NOT NULL DEFAULT 1500 CHECK (ach_fee_cap_minor >= 0);

ALTER TABLE instant_payout_orders
    DROP CONSTRAINT instant_payout_orders_quoted_fee_minor_check,
    ADD CHECK (quoted_fee_minor >= 0);

GRANT INSERT (tenant_id, provider, country, merchant_ref, credential_ref, onboarding_state, charges_enabled, payouts_enabled, details_submitted, enabled) ON payment_gateways TO fsm_app_runtime;
GRANT UPDATE (charges_enabled, payouts_enabled, details_submitted, onboarding_state) ON payment_gateways TO fsm_app_runtime;
