ALTER TABLE site_visits ADD COLUMN view_id uuid,ADD COLUMN release_id uuid,
 ADD COLUMN visit_digest bytea CHECK(octet_length(visit_digest)=32),ADD COLUMN consent_at timestamptz,
 ADD FOREIGN KEY(tenant_id,release_id) REFERENCES site_releases(tenant_id,id);
CREATE UNIQUE INDEX site_consent_view_id ON site_visits(tenant_id,site_id,view_id) WHERE view_id IS NOT NULL;
CREATE UNIQUE INDEX site_attributed_request ON site_visits(tenant_id,request_id) WHERE request_id IS NOT NULL;
GRANT SELECT,INSERT,UPDATE(request_id) ON site_visits TO fsm_app_runtime;
