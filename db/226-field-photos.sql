-- Each edit belongs to the source business record, even when two quotes reuse a catalog photo.
CREATE TABLE record_photo_edits (
  tenant_id uuid NOT NULL, record_kind text NOT NULL CHECK(record_kind IN ('quote','request','receipt','expense')),
  record_id uuid NOT NULL, original_id uuid NOT NULL, revision int NOT NULL CHECK(revision>0),
  author_id uuid NOT NULL, rendered_id uuid NOT NULL, drawing jsonb NOT NULL,
  png bytea, created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(tenant_id,record_kind,record_id,original_id,revision), UNIQUE(tenant_id,rendered_id),
  FOREIGN KEY(tenant_id,original_id) REFERENCES media_assets(tenant_id,id),
  FOREIGN KEY(tenant_id,author_id) REFERENCES members(tenant_id,id),
  CHECK ((record_kind='quote')=(png IS NULL))
);
ALTER TABLE record_photo_edits ENABLE ROW LEVEL SECURITY;
ALTER TABLE record_photo_edits FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_access ON record_photo_edits USING(true) WITH CHECK(true);
CREATE POLICY tenant_fence ON record_photo_edits AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
GRANT SELECT,INSERT ON record_photo_edits TO fsm_app_runtime;
