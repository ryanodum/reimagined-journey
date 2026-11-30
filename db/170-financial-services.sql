-- Enrollment is signed by the partner or support, and is separate from a plan purchase.
CREATE TABLE financial_service_agreements (
 tenant_id uuid NOT NULL REFERENCES tenants(id), id uuid NOT NULL DEFAULT gen_random_uuid(),
 product text NOT NULL CHECK(product IN('wisetack','capital','treasury','fundbox','alternative')),
 mode text NOT NULL CHECK(mode IN('production','simulator')), partner text NOT NULL, external_account text NOT NULL,
 credential_ref text NOT NULL, agreement_ref text NOT NULL CHECK(btrim(agreement_ref)<>''), effective_at timestamptz NOT NULL, expires_at timestamptz,
 PRIMARY KEY(tenant_id,id),UNIQUE(tenant_id,product),CHECK(expires_at IS NULL OR expires_at>effective_at)
);
CREATE TABLE financial_service_events (
 tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL DEFAULT gen_random_uuid(),agreement_id uuid NOT NULL,
 event_ref text NOT NULL,kind text NOT NULL,provider_ref text NOT NULL,body_hash bytea NOT NULL CHECK(octet_length(body_hash)=32),
 occurred_at timestamptz NOT NULL,result jsonb NOT NULL,PRIMARY KEY(tenant_id,id),UNIQUE(tenant_id,agreement_id,event_ref),
 FOREIGN KEY(tenant_id,agreement_id) REFERENCES financial_service_agreements(tenant_id,id)
);
CREATE TABLE financial_service_sim_queue (
 tenant_id uuid NOT NULL REFERENCES tenants(id), id uuid NOT NULL DEFAULT gen_random_uuid(), agreement_id uuid NOT NULL, ref text NOT NULL, event jsonb NOT NULL,
 due_at timestamptz NOT NULL, delivered_at timestamptz, attempts int NOT NULL DEFAULT 0,
 PRIMARY KEY(tenant_id,id),UNIQUE(tenant_id,agreement_id,ref),FOREIGN KEY(tenant_id,agreement_id) REFERENCES financial_service_agreements(tenant_id,id)
);
CREATE TABLE treasury_destinations (
 tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL DEFAULT gen_random_uuid(),treasury_id uuid NOT NULL,
 provider_ref text NOT NULL,display_name text NOT NULL,verified_at timestamptz NOT NULL,disabled_at timestamptz,
 PRIMARY KEY(tenant_id,id),FOREIGN KEY(tenant_id,treasury_id) REFERENCES treasury_accounts(tenant_id,id),UNIQUE(tenant_id,treasury_id,provider_ref)
);
ALTER TABLE treasury_transfers ADD COLUMN destination_id uuid,ADD COLUMN fee_minor bigint NOT NULL DEFAULT 0 CHECK(fee_minor>=0),
 ADD COLUMN returned_entry_id uuid,ADD COLUMN requested_at timestamptz NOT NULL DEFAULT now(),ADD COLUMN settled_at timestamptz,
 ADD FOREIGN KEY(tenant_id,destination_id) REFERENCES treasury_destinations(tenant_id,id),ADD FOREIGN KEY(tenant_id,returned_entry_id) REFERENCES journal_entries(tenant_id,id);
ALTER TABLE treasury_accounts ADD COLUMN statement_balance_minor bigint NOT NULL DEFAULT 0,ADD COLUMN as_of timestamptz;
ALTER TABLE funding_offers ADD COLUMN status text NOT NULL DEFAULT 'offered' CHECK(status IN('offered','accepted','funded','paid','expired','declined')),
 ADD COLUMN proceeds_entry_id uuid,ADD COLUMN repayment_href text,ADD COLUMN offer_href text,ADD COLUMN terms_snapshot jsonb NOT NULL DEFAULT '{}',
 ADD FOREIGN KEY(tenant_id,proceeds_entry_id) REFERENCES journal_entries(tenant_id,id);
ALTER TABLE consumer_financing ADD COLUMN application_href text,ADD COLUMN merchant_fee_bps int NOT NULL DEFAULT 390 CHECK(merchant_fee_bps BETWEEN 0 AND 10000),
 ADD COLUMN offered_on date,ADD COLUMN planned_completion date,ADD COLUMN lender_terms jsonb NOT NULL DEFAULT '{}',ADD COLUMN fee_entry_id uuid,
 ADD FOREIGN KEY(tenant_id,fee_entry_id) REFERENCES journal_entries(tenant_id,id);
CREATE UNIQUE INDEX financing_active_job ON consumer_financing(tenant_id,job_id) WHERE state NOT IN('expired','declined');
CREATE TABLE fundbox_applications (
 tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL DEFAULT gen_random_uuid(),agreement_id uuid NOT NULL,
 requested_by uuid NOT NULL,consent_at timestamptz NOT NULL,consent_text text NOT NULL,provider_ref text NOT NULL,application_href text,
 invoice_evidence jsonb NOT NULL,state text NOT NULL CHECK(state IN('submitted','under_review','declined','offered')),offer_id uuid,
 PRIMARY KEY(tenant_id,id),UNIQUE(tenant_id,provider_ref),FOREIGN KEY(tenant_id,requested_by) REFERENCES members(tenant_id,id),
 FOREIGN KEY(tenant_id,agreement_id) REFERENCES financial_service_agreements(tenant_id,id),FOREIGN KEY(tenant_id,offer_id) REFERENCES funding_offers(tenant_id,id)
);
CREATE TABLE financial_gateway_activations (
 tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL DEFAULT gen_random_uuid(),gate_id uuid NOT NULL,
 previous_id uuid,support_reference text NOT NULL,authorized_by uuid NOT NULL,changed_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(tenant_id,id),FOREIGN KEY(tenant_id,gate_id) REFERENCES payment_gateways(tenant_id,id),FOREIGN KEY(tenant_id,previous_id) REFERENCES payment_gateways(tenant_id,id),
 FOREIGN KEY(tenant_id,authorized_by) REFERENCES members(tenant_id,id)
);
DO $$
DECLARE table_name text;
BEGIN
 FOREACH table_name IN ARRAY ARRAY['financial_service_agreements','financial_service_events','financial_service_sim_queue','treasury_destinations','fundbox_applications','financial_gateway_activations'] LOOP
 EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',table_name);
 EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',table_name);
 EXECUTE format('CREATE POLICY tenant_fence ON %I AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id())',table_name);
 EXECUTE format('CREATE POLICY tenant_access ON %I USING(true) WITH CHECK(true)',table_name);
 END LOOP;
END $$;
GRANT SELECT ON financial_service_agreements,treasury_destinations TO fsm_app_runtime;
GRANT SELECT,INSERT ON financial_service_events,financial_gateway_activations,funding_repayments TO fsm_app_runtime;
GRANT SELECT,INSERT,UPDATE ON consumer_financing,fundbox_applications,funding_offers,treasury_transfers,spend_authorizations,financial_service_sim_queue TO fsm_app_runtime;
GRANT SELECT,UPDATE(statement_balance_minor,as_of) ON treasury_accounts TO fsm_app_runtime;
GRANT SELECT,UPDATE(frozen,allowed_mcc,daily_limit_minor,monthly_limit_minor,atm_limit_minor) ON spend_cards TO fsm_app_runtime;
GRANT UPDATE(enabled) ON payment_gateways TO fsm_app_runtime;
GRANT SELECT,UPDATE(delivered_at,attempts,due_at) ON financial_service_sim_queue TO fsm_worker_runtime;
GRANT SELECT ON financial_service_agreements TO fsm_worker_runtime;

ALTER TABLE consumer_financing ADD COLUMN requested_by uuid,ADD COLUMN confirmed_contact uuid,
 ADD FOREIGN KEY(tenant_id,requested_by) REFERENCES members(tenant_id,id),ADD FOREIGN KEY(tenant_id,confirmed_contact) REFERENCES contacts(tenant_id,id);
ALTER TABLE spend_authorizations ADD COLUMN capture_minor bigint CHECK(capture_minor>0 AND capture_minor<=amount_minor);
GRANT SELECT,INSERT ON lender_disclosures TO fsm_app_runtime;
ALTER TABLE consumer_financing ADD COLUMN customer_confirmed_by_provider boolean NOT NULL DEFAULT false;

INSERT INTO role_capabilities(role_key,capability,action,scope) VALUES('owner','financing','service','all') ON CONFLICT DO NOTHING;
CREATE TABLE alternative_gateway_sessions (
 tenant_id uuid NOT NULL REFERENCES tenants(id),attempt_id uuid NOT NULL,gateway_id uuid NOT NULL,provider_ref text NOT NULL,
 order_ref text,hosted_token text,hosted_origin text,expires_at timestamptz NOT NULL,confirmed_ref text,
 PRIMARY KEY(tenant_id,attempt_id),UNIQUE(tenant_id,gateway_id,provider_ref),FOREIGN KEY(tenant_id,attempt_id) REFERENCES payment_attempts(tenant_id,id),
 FOREIGN KEY(tenant_id,gateway_id) REFERENCES payment_gateways(tenant_id,id)
);
ALTER TABLE alternative_gateway_sessions ENABLE ROW LEVEL SECURITY;ALTER TABLE alternative_gateway_sessions FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON alternative_gateway_sessions AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
CREATE POLICY tenant_access ON alternative_gateway_sessions USING(true) WITH CHECK(true);
GRANT SELECT,INSERT,UPDATE(confirmed_ref,hosted_token) ON alternative_gateway_sessions TO fsm_app_runtime;
ALTER TABLE financial_service_agreements ADD COLUMN processor_active_since timestamptz;

ALTER TABLE consumer_financing ADD COLUMN sim_request uuid,ADD COLUMN sim_decision text CHECK(sim_decision IN('approve','decline')),ADD COLUMN applied_contact uuid, ADD FOREIGN KEY(tenant_id,applied_contact) REFERENCES contacts(tenant_id,id);
CREATE TABLE capital_collection_cycles (
 tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL DEFAULT gen_random_uuid(),offer_id uuid NOT NULL,source_ref text NOT NULL,
 expected_minor bigint NOT NULL CHECK(expected_minor>=0),scheduled_on date NOT NULL,PRIMARY KEY(tenant_id,id),UNIQUE(tenant_id,offer_id,source_ref),
 FOREIGN KEY(tenant_id,offer_id) REFERENCES funding_offers(tenant_id,id)
);
ALTER TABLE capital_collection_cycles ENABLE ROW LEVEL SECURITY;ALTER TABLE capital_collection_cycles FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON capital_collection_cycles AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
CREATE POLICY tenant_access ON capital_collection_cycles USING(true) WITH CHECK(true);
GRANT SELECT,INSERT ON capital_collection_cycles,financial_service_sim_queue TO fsm_worker_runtime;
GRANT SELECT ON funding_offers,funding_repayments TO fsm_worker_runtime;

ALTER TABLE consumer_financing ADD COLUMN funding_fee_minor bigint CHECK(funding_fee_minor>=0 AND funding_fee_minor<=offer_minor);
CREATE TABLE treasury_incoming_credits (
 tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL DEFAULT gen_random_uuid(),treasury_id uuid NOT NULL,provider_ref text NOT NULL,
 amount_minor bigint NOT NULL CHECK(amount_minor>0),entry_id uuid NOT NULL,received_at timestamptz NOT NULL,PRIMARY KEY(tenant_id,id),UNIQUE(tenant_id,provider_ref),
 FOREIGN KEY(tenant_id,treasury_id) REFERENCES treasury_accounts(tenant_id,id),FOREIGN KEY(tenant_id,entry_id) REFERENCES journal_entries(tenant_id,id)
);
ALTER TABLE treasury_incoming_credits ENABLE ROW LEVEL SECURITY;ALTER TABLE treasury_incoming_credits FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON treasury_incoming_credits AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
CREATE POLICY tenant_access ON treasury_incoming_credits USING(true) WITH CHECK(true);
GRANT SELECT,INSERT ON treasury_incoming_credits TO fsm_app_runtime;
CREATE TABLE treasury_cardholders (
 tenant_id uuid NOT NULL REFERENCES tenants(id), id uuid NOT NULL DEFAULT gen_random_uuid(),treasury_id uuid NOT NULL,member_id uuid NOT NULL,
 provider_ref text NOT NULL,consented_at timestamptz NOT NULL,shipping_name text NOT NULL,shipping_address jsonb NOT NULL,
 PRIMARY KEY(tenant_id,id),UNIQUE(tenant_id,treasury_id,member_id),UNIQUE(tenant_id,treasury_id,provider_ref),FOREIGN KEY(tenant_id,member_id) REFERENCES members(tenant_id,id),FOREIGN KEY(tenant_id,treasury_id) REFERENCES treasury_accounts(tenant_id,id)
);
ALTER TABLE treasury_cardholders ENABLE ROW LEVEL SECURITY;ALTER TABLE treasury_cardholders FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON treasury_cardholders AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
CREATE POLICY tenant_access ON treasury_cardholders USING(true) WITH CHECK(true);
GRANT SELECT ON treasury_cardholders TO fsm_app_runtime;
GRANT INSERT ON spend_cards TO fsm_app_runtime;
