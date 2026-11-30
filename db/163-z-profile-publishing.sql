CREATE TABLE profile_publication_jobs(
 tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL DEFAULT gen_random_uuid(),recommendation_id uuid NOT NULL,profile_id uuid NOT NULL,
 asset_id uuid NOT NULL,origin_key text NOT NULL,requested_by uuid NOT NULL,token_digest bytea NOT NULL CHECK(octet_length(token_digest)=32),
 token text NOT NULL,web_image bytea NOT NULL CHECK(octet_length(web_image)<5000000),
 state text NOT NULL CHECK(state IN('queued','sending','published','missed')),expires_at timestamptz NOT NULL,claim_expires_at timestamptz,
 failure text,remote_id text,PRIMARY KEY(tenant_id,id),UNIQUE(tenant_id,recommendation_id),UNIQUE(tenant_id,token_digest),
 FOREIGN KEY(tenant_id,recommendation_id) REFERENCES profile_photo_recommendations(tenant_id,id),
 FOREIGN KEY(tenant_id,profile_id) REFERENCES business_profiles(tenant_id,id),
 FOREIGN KEY(tenant_id,asset_id) REFERENCES media_assets(tenant_id,id),FOREIGN KEY(tenant_id,requested_by) REFERENCES members(tenant_id,id)
);
ALTER TABLE profile_publication_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE profile_publication_jobs FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON profile_publication_jobs AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
CREATE POLICY tenant_access ON profile_publication_jobs USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
GRANT SELECT,INSERT ON profile_publication_jobs TO fsm_app_runtime;
GRANT SELECT,UPDATE(state,claim_expires_at,failure,remote_id,expires_at) ON profile_publication_jobs TO fsm_worker_runtime;
GRANT SELECT,INSERT,UPDATE ON profile_photo_recommendations TO fsm_app_runtime;
GRANT SELECT,UPDATE(decision,provider_photo_id) ON profile_photo_recommendations TO fsm_worker_runtime;
GRANT INSERT ON merchant_sim_changes TO fsm_worker_runtime;
GRANT UPDATE(verified) ON retention_sim_locations TO fsm_app_runtime;
