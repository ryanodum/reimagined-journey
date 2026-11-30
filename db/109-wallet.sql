-- Provider tokens remain in tenant-scoped server storage. Customer surfaces receive masked metadata only.
ALTER TABLE payment_methods ADD COLUMN expiry_month smallint CHECK(expiry_month BETWEEN 1 AND 12),
    ADD COLUMN expiry_year smallint CHECK(expiry_year BETWEEN 2000 AND 9999),
    ADD UNIQUE(tenant_id,client_id,gateway_id,id);
CREATE TABLE wallet_customers (
    tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL DEFAULT gen_random_uuid(),
    gateway_id uuid NOT NULL,client_id uuid NOT NULL,customer_ref text NOT NULL,
    default_method_id uuid,
    PRIMARY KEY(tenant_id,id),UNIQUE(tenant_id,client_id,gateway_id),UNIQUE(tenant_id,gateway_id,customer_ref),
    FOREIGN KEY(tenant_id,gateway_id) REFERENCES payment_gateways(tenant_id,id),
    FOREIGN KEY(tenant_id,client_id) REFERENCES clients(tenant_id,id),
    FOREIGN KEY(tenant_id,client_id,gateway_id,default_method_id) REFERENCES payment_methods(tenant_id,client_id,gateway_id,id)
);
CREATE TABLE wallet_setups (
    tenant_id uuid NOT NULL REFERENCES tenants(id), id uuid NOT NULL, client_id uuid NOT NULL,
    gateway_id uuid NOT NULL,contact_id uuid NOT NULL,customer_ref text NOT NULL,
    session_ref text NOT NULL,checkout_url text,consented_at timestamptz NOT NULL DEFAULT now(),
    expires_at timestamptz NOT NULL, method_id uuid,
    PRIMARY KEY(tenant_id,id),UNIQUE(tenant_id,gateway_id,session_ref),
    FOREIGN KEY(tenant_id,client_id,contact_id) REFERENCES contacts(tenant_id,client_id,id),
    FOREIGN KEY(tenant_id,client_id,gateway_id) REFERENCES wallet_customers(tenant_id,client_id,gateway_id),
    FOREIGN KEY(tenant_id,client_id,gateway_id,method_id) REFERENCES payment_methods(tenant_id,client_id,gateway_id,id)
);
CREATE TABLE wallet_changes (
    tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL,client_id uuid NOT NULL,contact_id uuid NOT NULL,
    method_id uuid NOT NULL,operation text NOT NULL CHECK(operation IN ('set_default','remove')),
    replace_autopay boolean NOT NULL DEFAULT false,changed_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY(tenant_id,id),FOREIGN KEY(tenant_id,client_id,contact_id) REFERENCES contacts(tenant_id,client_id,id),
    FOREIGN KEY(tenant_id,method_id,client_id) REFERENCES payment_methods(tenant_id,id,client_id)
);
CREATE TABLE wallet_detachments (
    tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL,
    gateway_id uuid NOT NULL,provider_token text NOT NULL,customer_ref text NOT NULL,
    attempts integer NOT NULL DEFAULT 0,due_at timestamptz NOT NULL DEFAULT now(),detached_at timestamptz,
    PRIMARY KEY(tenant_id,id),
    FOREIGN KEY(tenant_id,id) REFERENCES payment_methods(tenant_id,id),
    FOREIGN KEY(tenant_id,gateway_id) REFERENCES payment_gateways(tenant_id,id)
);
CREATE INDEX wallet_detach_due ON wallet_detachments(tenant_id,due_at) WHERE detached_at IS NULL;
CREATE TABLE wallet_sim_setups (
    tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL,customer_ref text NOT NULL,gateway_id uuid NOT NULL,
    outcome text CHECK(outcome IN ('visa','mastercard','decline','cancel')),detached boolean NOT NULL DEFAULT false,
    PRIMARY KEY(tenant_id,id),FOREIGN KEY(tenant_id,gateway_id) REFERENCES payment_gateways(tenant_id,id)
);
DO $$
DECLARE rel text;
BEGIN
 FOREACH rel IN ARRAY ARRAY['wallet_customers','wallet_setups','wallet_changes','wallet_detachments','wallet_sim_setups'] LOOP
   EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',rel);
   EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',rel);
   EXECUTE format('CREATE POLICY tenant_fence ON %I AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id())',rel);
   EXECUTE format('CREATE POLICY tenant_access ON %I USING(true) WITH CHECK(true)',rel);
 END LOOP;
END $$;
GRANT SELECT ON payment_gateways,payment_methods,autopay_instructions TO fsm_app_runtime;
GRANT INSERT,UPDATE(disabled_at) ON payment_methods TO fsm_app_runtime;
GRANT UPDATE(payment_method_id,consent_ref) ON autopay_instructions TO fsm_app_runtime;
GRANT SELECT,INSERT,UPDATE ON wallet_customers,wallet_setups,wallet_sim_setups TO fsm_app_runtime;
GRANT SELECT,INSERT ON wallet_changes,wallet_detachments TO fsm_app_runtime;
GRANT SELECT,UPDATE ON wallet_detachments TO fsm_worker_runtime;
GRANT SELECT(id,tenant_id,provider,merchant_ref,credential_ref,country,enabled) ON payment_gateways TO fsm_worker_runtime;
GRANT SELECT,UPDATE(detached) ON wallet_sim_setups TO fsm_worker_runtime;

CREATE FUNCTION verify_default_wallet_card() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.default_method_id IS NOT NULL AND NOT EXISTS(
      SELECT FROM payment_methods WHERE tenant_id=NEW.tenant_id AND client_id=NEW.client_id AND gateway_id=NEW.gateway_id
        AND id=NEW.default_method_id AND type='card' AND disabled_at IS NULL FOR UPDATE
  ) THEN RAISE EXCEPTION 'default payment method must be an active customer card'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER wallet_default_card BEFORE INSERT OR UPDATE OF default_method_id ON wallet_customers
  FOR EACH ROW EXECUTE FUNCTION verify_default_wallet_card();
CREATE FUNCTION protect_default_wallet_card() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (TG_OP='DELETE' OR NEW.disabled_at IS NOT NULL) AND EXISTS(
      SELECT FROM wallet_customers WHERE tenant_id=OLD.tenant_id AND default_method_id=OLD.id
  ) THEN RAISE EXCEPTION 'select a replacement or clear the default before removing this payment method'; END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER wallet_protect_default BEFORE UPDATE OF disabled_at OR DELETE ON payment_methods
  FOR EACH ROW EXECUTE FUNCTION protect_default_wallet_card();
