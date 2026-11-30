-- Current Brand Center settings are versioned. The draft carries its human input
-- separately so regeneration always starts from that input, never from prior model output.
ALTER TABLE brand_versions ADD COLUMN created_by uuid,
 ADD FOREIGN KEY(tenant_id,created_by) REFERENCES members(tenant_id,id);
ALTER TABLE portal_settings ADD COLUMN brand_primary text CHECK(brand_primary ~ '^#[0-9a-fA-F]{6}$'),
 ADD COLUMN brand_accent text CHECK(brand_accent ~ '^#[0-9a-fA-F]{6}$');
ALTER TABLE campaign_drafts ADD COLUMN generation_prompt text;
ALTER TABLE social_posts ADD COLUMN generation_prompt text,ADD COLUMN approved_by uuid,
 ADD FOREIGN KEY(tenant_id,approved_by) REFERENCES members(tenant_id,id);
ALTER TABLE marketing_activities ADD COLUMN generation_prompt text, ADD COLUMN brand_version_id uuid,
 ADD FOREIGN KEY(tenant_id,brand_version_id) REFERENCES brand_versions(tenant_id,id);
ALTER TABLE marketing_focus_lines ADD COLUMN revision integer NOT NULL DEFAULT 1 CHECK(revision>0);
ALTER TABLE social_accounts ADD COLUMN display_name text, ADD COLUMN authorized_by uuid,
 ADD FOREIGN KEY(tenant_id,authorized_by) REFERENCES members(tenant_id,id);
ALTER TABLE social_post_media ADD COLUMN source_client_id uuid,ADD COLUMN origin_key text,
 ADD FOREIGN KEY(tenant_id,source_client_id) REFERENCES clients(tenant_id,id);
ALTER TABLE showcase_media ADD COLUMN origin_key text;
CREATE TABLE social_consent_states (
 tenant_id uuid NOT NULL REFERENCES tenants(id), id uuid NOT NULL DEFAULT gen_random_uuid(), member_id uuid NOT NULL,
 driver text NOT NULL CHECK(driver IN ('google','meta')), mode text NOT NULL CHECK(mode IN('production','simulator')),
 state_digest bytea NOT NULL CHECK(octet_length(state_digest)=32), expires_at timestamptz NOT NULL, consumed_at timestamptz,
 PRIMARY KEY(tenant_id,id), UNIQUE(tenant_id,state_digest), FOREIGN KEY(tenant_id,member_id) REFERENCES members(tenant_id,id)
);
CREATE TABLE social_secrets (
 tenant_id uuid NOT NULL REFERENCES tenants(id), id uuid NOT NULL, mode text NOT NULL CHECK(mode IN('production','simulator')),
 cipher bytea NOT NULL, PRIMARY KEY(tenant_id,id),FOREIGN KEY(tenant_id,id) REFERENCES social_accounts(tenant_id,id)
);
CREATE TABLE social_sim_publications (
 tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL,channel text NOT NULL, body text NOT NULL, asset_ids uuid[] NOT NULL,
 public_ref text NOT NULL, published_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(tenant_id,id), FOREIGN KEY(tenant_id,id) REFERENCES social_posts(tenant_id,id)
);
CREATE TABLE social_sim_codes (
 tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL, code_digest bytea NOT NULL UNIQUE CHECK(octet_length(code_digest)=32),
 PRIMARY KEY(tenant_id,id), FOREIGN KEY(tenant_id,id) REFERENCES social_consent_states(tenant_id,id)
);
-- This is the explicitly approved provider-facing derivative. A provider never
-- receives the internal client media/storage URL.
CREATE TABLE social_public_photos (
 tenant_id uuid NOT NULL REFERENCES tenants(id), id uuid NOT NULL DEFAULT gen_random_uuid(), post_id uuid NOT NULL,
 asset_id uuid NOT NULL, token_digest bytea NOT NULL CHECK(octet_length(token_digest)=32), web_jpeg bytea NOT NULL CHECK(octet_length(web_jpeg)<=4194304),
 expires_at timestamptz NOT NULL,
 PRIMARY KEY(tenant_id,id),FOREIGN KEY(tenant_id,post_id) REFERENCES social_posts(tenant_id,id),
 FOREIGN KEY(tenant_id,asset_id) REFERENCES media_assets(tenant_id,id), UNIQUE(tenant_id,token_digest)
);
CREATE INDEX social_photos_expiry ON social_public_photos(tenant_id,expires_at);
DO $$ DECLARE rel text; BEGIN
 FOREACH rel IN ARRAY ARRAY['social_consent_states','social_secrets','social_sim_publications','social_sim_codes','social_public_photos']
 LOOP
 EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',rel);
 EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',rel);
 EXECUTE format('CREATE POLICY tenant_fence ON %I AS RESTRICTIVE USING (tenant_id=fsm.tenant_id()) WITH CHECK (tenant_id=fsm.tenant_id())',rel);
 EXECUTE format('CREATE POLICY tenant_access ON %I USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id())',rel);
 END LOOP;
END $$;
GRANT SELECT,INSERT ON brand_versions TO fsm_app_runtime;
GRANT UPDATE(brand_primary,brand_accent) ON portal_settings TO fsm_app_runtime;
GRANT SELECT,INSERT,UPDATE ON social_consent_states,social_accounts,social_secrets,social_sim_codes,social_posts,marketing_activities,marketing_plans,marketing_focus_lines,marketing_showcases TO fsm_app_runtime;
GRANT SELECT,INSERT,DELETE ON marketing_priorities,social_post_media,showcase_media TO fsm_app_runtime;
GRANT SELECT,UPDATE ON google_reviews,business_profiles TO fsm_app_runtime;
GRANT SELECT ON social_posts,social_accounts,social_post_media,social_secrets,marketing_showcases,showcase_media,brand_versions,brand_image_content TO fsm_worker_runtime;
GRANT UPDATE(status,sent_at,failure_reason,provider_post_id) ON social_posts TO fsm_worker_runtime;
GRANT SELECT,UPDATE(status) ON marketing_activities,marketing_showcases TO fsm_worker_runtime;
GRANT SELECT,INSERT ON social_sim_publications,social_public_photos TO fsm_worker_runtime;
GRANT DELETE ON social_public_photos TO fsm_worker_runtime;
GRANT SELECT ON social_public_photos TO fsm_app_runtime;
CREATE TABLE marketing_draft_refreshes (
 tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL DEFAULT gen_random_uuid(),brand_id uuid NOT NULL,resource text NOT NULL CHECK(resource IN('campaign','post','activity')),
 resource_id uuid NOT NULL,expected_revision int NOT NULL,member_id uuid NOT NULL,processed_at timestamptz,failure text,attempts int NOT NULL DEFAULT 0,available_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(tenant_id,id),UNIQUE(tenant_id,brand_id,resource,resource_id),
 FOREIGN KEY(tenant_id,brand_id) REFERENCES brand_versions(tenant_id,id), FOREIGN KEY(tenant_id,member_id) REFERENCES members(tenant_id,id)
);
ALTER TABLE marketing_draft_refreshes ENABLE ROW LEVEL SECURITY;
ALTER TABLE marketing_draft_refreshes FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON marketing_draft_refreshes AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
CREATE POLICY tenant_access ON marketing_draft_refreshes USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
GRANT SELECT,INSERT ON marketing_draft_refreshes TO fsm_app_runtime;
GRANT SELECT,UPDATE(processed_at,attempts,available_at,failure) ON marketing_draft_refreshes TO fsm_worker_runtime;
GRANT UPDATE(body,brand_version_id,revision) ON social_posts TO fsm_worker_runtime;
GRANT UPDATE(subject,body_blocks,brand_version_id,revision) ON campaign_drafts TO fsm_worker_runtime;
GRANT UPDATE(idea,brand_version_id,version) ON marketing_activities TO fsm_worker_runtime;
ALTER TABLE social_posts ADD COLUMN claim_expires_at timestamptz, ADD COLUMN claim_id uuid;
GRANT UPDATE(claim_expires_at,claim_id) ON social_posts TO fsm_worker_runtime;
