-- Merchant feedback is a distinct external system in local mode. Synchronization
-- and reply operations traverse the same provider interface used in production.
ALTER TABLE business_profiles ADD COLUMN provider_account text,ADD COLUMN revision int NOT NULL DEFAULT 1;
ALTER TABLE social_consent_states ADD COLUMN feature_id text NOT NULL DEFAULT 'AP-032' CHECK(feature_id IN('AP-032','AP-050'));
CREATE TABLE merchant_sim_reviews (
 tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL DEFAULT gen_random_uuid(),profile_id uuid NOT NULL,remote_id text NOT NULL,
 name text NOT NULL,rating smallint NOT NULL CHECK(rating BETWEEN 1 AND 5),body text NOT NULL,reviewed_at timestamptz NOT NULL,reply text,
 PRIMARY KEY(tenant_id,id),UNIQUE(tenant_id,profile_id,remote_id),FOREIGN KEY(tenant_id,profile_id) REFERENCES business_profiles(tenant_id,id)
);
CREATE TABLE merchant_sim_changes (
 tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL DEFAULT gen_random_uuid(),profile_id uuid NOT NULL,action text NOT NULL,details jsonb NOT NULL,recorded_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(tenant_id,id),FOREIGN KEY(tenant_id,profile_id) REFERENCES business_profiles(tenant_id,id)
);
CREATE TABLE merchant_sim_places (
 tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL DEFAULT gen_random_uuid(),place_ref text NOT NULL,name text NOT NULL,rating numeric(2,1) NOT NULL CHECK(rating BETWEEN 1 AND 5),reviews int NOT NULL CHECK(reviews>=0),
 PRIMARY KEY(tenant_id,id),UNIQUE(tenant_id,place_ref)
);
DO $$ DECLARE rel text; BEGIN FOREACH rel IN ARRAY ARRAY['merchant_sim_reviews','merchant_sim_changes','merchant_sim_places'] LOOP
 EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',rel);
 EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',rel);
 EXECUTE format('CREATE POLICY tenant_fence ON %I AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id())',rel);
 EXECUTE format('CREATE POLICY tenant_access ON %I USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id())',rel);
END LOOP; END $$;
GRANT SELECT,INSERT,UPDATE ON merchant_sim_reviews,merchant_sim_places,google_reviews,business_profiles,competitor_observations TO fsm_app_runtime;
GRANT SELECT,INSERT ON merchant_sim_changes TO fsm_app_runtime;
GRANT SELECT,INSERT,DELETE ON review_competitors TO fsm_app_runtime;
