-- Only normalized brand assets are eligible for a published logo or verified Hub header.
CREATE TABLE brand_image_content (
    tenant_id uuid NOT NULL,
    id uuid NOT NULL,
    png bytea NOT NULL CHECK (octet_length(png) BETWEEN 1 AND 1048576),
    PRIMARY KEY (tenant_id,id),
    FOREIGN KEY (tenant_id,id) REFERENCES media_assets(tenant_id,id)
);
ALTER TABLE brand_image_content ENABLE ROW LEVEL SECURITY;
ALTER TABLE brand_image_content FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON brand_image_content AS RESTRICTIVE
  USING (tenant_id=fsm.tenant_id()) WITH CHECK (tenant_id=fsm.tenant_id());
CREATE POLICY tenant_access ON brand_image_content USING (true) WITH CHECK (true);
GRANT SELECT,INSERT ON brand_image_content TO fsm_app_runtime;
