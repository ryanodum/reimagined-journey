ALTER TABLE marketing_showcases ADD COLUMN revision int NOT NULL DEFAULT 1 CHECK(revision>0),
 ADD COLUMN approved_by uuid,ADD COLUMN approved_at timestamptz,ADD COLUMN website_published_at timestamptz,
 ADD COLUMN public_slug uuid NOT NULL DEFAULT gen_random_uuid(),ADD COLUMN campaign_id uuid,
 ADD FOREIGN KEY(tenant_id,approved_by) REFERENCES members(tenant_id,id),
 ADD FOREIGN KEY(tenant_id,campaign_id) REFERENCES campaign_drafts(tenant_id,id),ADD UNIQUE(tenant_id,public_slug);
CREATE UNIQUE INDEX showcase_source_review ON marketing_showcases(tenant_id,review_id) WHERE review_id IS NOT NULL;
CREATE UNIQUE INDEX showcase_source_job ON marketing_showcases(tenant_id,job_id) WHERE job_id IS NOT NULL;
CREATE TABLE showcase_web_photos (
 tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL DEFAULT gen_random_uuid(),showcase_id uuid NOT NULL,
 source_asset_id uuid NOT NULL,origin_key text NOT NULL,position smallint NOT NULL CHECK(position BETWEEN 0 AND 9),
 photo bytea NOT NULL CHECK(octet_length(photo)<=4194304),PRIMARY KEY(tenant_id,id),UNIQUE(tenant_id,showcase_id,position),
 FOREIGN KEY(tenant_id,showcase_id) REFERENCES marketing_showcases(tenant_id,id),FOREIGN KEY(tenant_id,source_asset_id) REFERENCES media_assets(tenant_id,id)
);
ALTER TABLE showcase_web_photos ENABLE ROW LEVEL SECURITY;
ALTER TABLE showcase_web_photos FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON showcase_web_photos AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
CREATE POLICY tenant_access ON showcase_web_photos USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
GRANT SELECT,INSERT,DELETE ON showcase_web_photos TO fsm_app_runtime;
GRANT UPDATE(usage_approved_at,usage_approved_by) ON showcase_media TO fsm_app_runtime;
