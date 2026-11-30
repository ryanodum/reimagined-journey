CREATE TABLE quote_asset_content (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  preview bytea,
  preview_mime text CHECK(preview_mime IN ('image/png','image/jpeg')),
  PRIMARY KEY (tenant_id,id),
  FOREIGN KEY (tenant_id,id) REFERENCES media_assets(tenant_id,id),
  CHECK ((preview IS NULL)=(preview_mime IS NULL))
);
CREATE TABLE quote_asset_parts (
  tenant_id uuid NOT NULL,
  asset_id uuid NOT NULL,
  part integer NOT NULL CHECK(part>=0),
  content bytea NOT NULL CHECK(octet_length(content) BETWEEN 1 AND 1048576),
  PRIMARY KEY (tenant_id,asset_id,part),
  FOREIGN KEY (tenant_id,asset_id) REFERENCES quote_asset_content(tenant_id,id)
);
CREATE TABLE quote_asset_links (
  tenant_id uuid NOT NULL,
  quote_id uuid NOT NULL,
  asset_id uuid NOT NULL,
  kind text NOT NULL CHECK(kind IN ('line','intro','gallery','attachment')),
  member_id uuid NOT NULL,
  command_id uuid NOT NULL,
  PRIMARY KEY (tenant_id,quote_id,asset_id,kind),
  UNIQUE (tenant_id,command_id),
  FOREIGN KEY (tenant_id,member_id) REFERENCES members(tenant_id,id),
  FOREIGN KEY (tenant_id,quote_id) REFERENCES quotes(tenant_id,id),
  FOREIGN KEY (tenant_id,asset_id) REFERENCES quote_asset_content(tenant_id,id)
);
DO $$
DECLARE tab text;
BEGIN
  FOREACH tab IN ARRAY ARRAY['quote_asset_content','quote_asset_parts','quote_asset_links'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',tab);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',tab);
    EXECUTE format('CREATE POLICY tenant_fence ON %I AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id())',tab);
    EXECUTE format('CREATE POLICY tenant_access ON %I USING(true) WITH CHECK(true)',tab);
    EXECUTE format('GRANT SELECT,INSERT ON %I TO fsm_app_runtime',tab);
  END LOOP;
END $$;
