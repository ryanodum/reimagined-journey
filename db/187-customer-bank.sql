-- Operator-approved eligibility is independent of enabling standard US ACH on the merchant.
CREATE TABLE check_scan_enrollments(
 tenant_id uuid NOT NULL, gateway_id uuid NOT NULL, approved_at timestamptz NOT NULL DEFAULT now(),
 expires_at timestamptz, approval_reference text NOT NULL CHECK(length(approval_reference)>0),
 PRIMARY KEY(tenant_id,gateway_id), FOREIGN KEY(tenant_id,gateway_id) REFERENCES payment_gateways,
 CHECK(expires_at IS NULL OR expires_at>approved_at)
);
CREATE TABLE customer_bank_setups(
 tenant_id uuid NOT NULL, id uuid NOT NULL,client_id uuid NOT NULL, contact_id uuid NOT NULL,gateway_id uuid NOT NULL,
 entry_mode text NOT NULL CHECK(entry_mode IN('manual','plaid','check_scan')),customer_ref text NOT NULL,
 setup_ref text, public_link_token text, last_four char(4), consented_at timestamptz,
 verification_ref uuid, method_id uuid, scan_reviewed_at timestamptz,
 state text NOT NULL DEFAULT 'input' CHECK(state IN('input','pending','verified','failed','revoked')),
 created_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL DEFAULT (now()+interval '10 days'),
 PRIMARY KEY(tenant_id,id),UNIQUE(tenant_id,gateway_id,setup_ref),
 FOREIGN KEY(tenant_id,client_id,contact_id) REFERENCES contacts(tenant_id,client_id,id),
 FOREIGN KEY(tenant_id,gateway_id) REFERENCES payment_gateways,FOREIGN KEY(tenant_id,verification_ref) REFERENCES bank_authorizations,
 FOREIGN KEY(tenant_id,client_id,gateway_id,method_id) REFERENCES payment_methods(tenant_id,client_id,gateway_id,id),
 CHECK(state<>'verified' OR method_id IS NOT NULL AND verification_ref IS NOT NULL AND consented_at IS NOT NULL)
);
CREATE TABLE bank_link_simulations(
 tenant_id uuid NOT NULL,setup_id uuid NOT NULL,public_token_hash bytea,account_ref text,provider_method text,mandate text, detached boolean NOT NULL DEFAULT false,
 last_four char(4),attempts smallint NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 3),verified boolean NOT NULL DEFAULT false,
 PRIMARY KEY(tenant_id,setup_id),FOREIGN KEY(tenant_id,setup_id) REFERENCES customer_bank_setups
);
CREATE TABLE saved_invoice_charges(
 tenant_id uuid NOT NULL,attempt_id uuid NOT NULL,client_id uuid NOT NULL,contact_id uuid NOT NULL,gateway_id uuid NOT NULL,
 method_id uuid NOT NULL, action_url text,issued_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(tenant_id,attempt_id),FOREIGN KEY(tenant_id,attempt_id) REFERENCES payment_attempts,
 FOREIGN KEY(tenant_id,client_id,contact_id) REFERENCES contacts(tenant_id,client_id,id),
 FOREIGN KEY(tenant_id,client_id,gateway_id,method_id) REFERENCES payment_methods(tenant_id,client_id,gateway_id,id)
);
DO $$ DECLARE t text;BEGIN FOREACH t IN ARRAY ARRAY['check_scan_enrollments','customer_bank_setups','bank_link_simulations','saved_invoice_charges'] LOOP
 EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',t);EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',t);
 EXECUTE format('CREATE POLICY tenant_fence ON %I AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id())',t);
 EXECUTE format('CREATE POLICY tenant_access ON %I USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id())',t);
END LOOP; END $$;
GRANT SELECT ON check_scan_enrollments TO fsm_app_runtime;
GRANT SELECT,INSERT ON customer_bank_setups,bank_link_simulations,bank_authorizations,saved_invoice_charges TO fsm_app_runtime;
GRANT UPDATE(setup_ref,public_link_token,last_four,consented_at,verification_ref,method_id,scan_reviewed_at,state) ON customer_bank_setups TO fsm_app_runtime;
GRANT UPDATE(public_token_hash,account_ref,provider_method,mandate,last_four,attempts,verified) ON bank_link_simulations TO fsm_app_runtime;
GRANT UPDATE(verification_state,mandate_ref,method_id) ON bank_authorizations TO fsm_app_runtime;
GRANT UPDATE(action_url) ON saved_invoice_charges TO fsm_app_runtime;

GRANT SELECT ON bank_link_simulations,customer_bank_setups TO fsm_worker_runtime;
GRANT UPDATE(detached) ON bank_link_simulations TO fsm_worker_runtime;
GRANT SELECT ON saved_invoice_charges TO fsm_worker_runtime;
