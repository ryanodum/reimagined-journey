-- A private app belongs to its registering workspace. Public registry entries are visible after marketplace review.
ALTER TABLE oauth_apps ADD COLUMN registered_tenant uuid REFERENCES tenants(id);
ALTER TABLE oauth_apps ENABLE ROW LEVEL SECURITY;
ALTER TABLE oauth_apps FORCE ROW LEVEL SECURITY;
CREATE POLICY registry_visibility ON oauth_apps FOR SELECT TO fsm_app_runtime,fsm_worker_runtime USING(visibility='published' OR registered_tenant=fsm.tenant_id());
CREATE POLICY registry_create ON oauth_apps FOR INSERT TO fsm_app_runtime WITH CHECK(registered_tenant=fsm.tenant_id() AND visibility='private');
CREATE POLICY registry_edit ON oauth_apps FOR UPDATE TO fsm_app_runtime USING(registered_tenant=fsm.tenant_id()) WITH CHECK(registered_tenant=fsm.tenant_id() AND visibility IN('private','pending'));
GRANT SELECT,INSERT,UPDATE ON oauth_apps TO fsm_app_runtime;
GRANT SELECT ON oauth_apps TO fsm_worker_runtime;
GRANT SELECT,INSERT,UPDATE ON oauth_codes,oauth_tokens,oauth_grants,connector_connections,connector_jobs,assistant_grants,ai_sessions,ai_exchanges,ai_tool_calls,api_usage_windows TO fsm_app_runtime;
GRANT SELECT,UPDATE ON connector_jobs TO fsm_worker_runtime;
GRANT SELECT ON assistant_grants,oauth_grants,oauth_tokens TO fsm_worker_runtime;
CREATE UNIQUE INDEX one_authorizer_connector ON connector_connections(tenant_id,grant_id) WHERE grant_id IS NOT NULL;
CREATE TABLE developer_snapshots(
 tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL DEFAULT gen_random_uuid(),job_id uuid NOT NULL,selection text NOT NULL,
 result jsonb,completed_at timestamptz,PRIMARY KEY(tenant_id,id),UNIQUE(tenant_id,job_id),FOREIGN KEY(tenant_id,job_id) REFERENCES connector_jobs(tenant_id,id));
CREATE TABLE assistant_command_previews(
 tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL DEFAULT gen_random_uuid(),member_id uuid NOT NULL,purpose text NOT NULL CHECK(purpose='business_voice'),
 operation text NOT NULL,arguments jsonb NOT NULL,expires_at timestamptz NOT NULL,consumed_at timestamptz,result jsonb,
 PRIMARY KEY(tenant_id,id),FOREIGN KEY(tenant_id,member_id) REFERENCES members(tenant_id,id));
CREATE TABLE api_usage_events(
 tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL DEFAULT gen_random_uuid(),app_id uuid NOT NULL REFERENCES oauth_apps(id),
 occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),cost integer NOT NULL CHECK(cost>0),PRIMARY KEY(tenant_id,id));
CREATE INDEX api_sliding_window ON api_usage_events(tenant_id,app_id,occurred_at);
DO $$DECLARE rel text;BEGIN
FOREACH rel IN ARRAY ARRAY['developer_snapshots','assistant_command_previews','api_usage_events'] LOOP
 EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',rel);EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',rel);
 EXECUTE format('CREATE POLICY tenant_fence ON %I AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id())',rel);
 EXECUTE format('CREATE POLICY tenant_member ON %I USING(true) WITH CHECK(true)',rel);
END LOOP;END $$;
GRANT SELECT,INSERT,UPDATE ON developer_snapshots,assistant_command_previews TO fsm_app_runtime;
GRANT SELECT,UPDATE ON developer_snapshots TO fsm_worker_runtime;
GRANT SELECT,INSERT,DELETE ON api_usage_events TO fsm_app_runtime;
GRANT SELECT,INSERT ON deletion_events TO fsm_app_runtime;
-- Revocation also invalidates assistant discovery, all retained refresh families and any pending outbound work.
CREATE FUNCTION fsm.revoke_assistant_grant() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,fsm AS $$
BEGIN IF NEW.revoked_at IS NOT NULL AND OLD.revoked_at IS NULL THEN
 UPDATE assistant_grants SET revoked_at=NEW.revoked_at WHERE tenant_id=NEW.tenant_id AND oauth_grant_id=NEW.id AND revoked_at IS NULL;
 UPDATE oauth_tokens SET revoked_at=NEW.revoked_at WHERE tenant_id=NEW.tenant_id AND grant_id=NEW.id AND revoked_at IS NULL;
 UPDATE connector_connections SET status='disconnected',credential_vault_ref=NULL WHERE tenant_id=NEW.tenant_id AND grant_id=NEW.id;
 UPDATE connector_jobs j SET status='dead',last_error_class='authorization_revoked' FROM connector_connections c WHERE (j.tenant_id,j.connection_id)=(c.tenant_id,c.id) AND c.tenant_id=NEW.tenant_id AND c.grant_id=NEW.id AND j.status IN('ready','retry','running');
END IF;RETURN NEW;END $$;
REVOKE ALL ON FUNCTION fsm.revoke_assistant_grant() FROM PUBLIC;
CREATE TRIGGER revoke_assistant_grant AFTER UPDATE OF revoked_at ON oauth_grants FOR EACH ROW EXECUTE FUNCTION fsm.revoke_assistant_grant();
-- CRM/intake verify either the ordinary staff session or the exact live access-token row and its narrow tool scope.
CREATE FUNCTION fsm.domain_credential_permits(t uuid,m uuid,credential uuid,resource text,action text) RETURNS boolean
LANGUAGE sql STABLE SECURITY INVOKER SET search_path=pg_catalog,public,fsm AS $$
 SELECT t=fsm.tenant_id() AND (
 EXISTS(SELECT FROM access_sessions s WHERE (s.tenant_id,s.member_id,s.id)=(t,m,credential) AND s.revoked_at IS NULL AND s.expires_at>statement_timestamp())
 OR EXISTS(SELECT FROM oauth_tokens k JOIN oauth_grants g ON(g.tenant_id,g.id)=(k.tenant_id,k.grant_id)
 JOIN assistant_grants a ON(a.tenant_id,a.oauth_grant_id)=(g.tenant_id,g.id) JOIN oauth_apps app ON app.id=g.app_id JOIN members subject ON(subject.tenant_id,subject.id)=(g.tenant_id,g.member_id)
 WHERE (k.tenant_id,k.id,g.member_id)=(t,credential,m) AND k.kind='access' AND k.expires_at>statement_timestamp() AND k.revoked_at IS NULL AND g.revoked_at IS NULL AND a.revoked_at IS NULL
 AND app.visibility<>'suspended' AND subject.state='active' AND subject.role_key IN('admin','owner')
 AND EXISTS(SELECT FROM unnest(a.selected_tools) tool WHERE tool=ANY(g.scopes) AND tool=ANY(app.allowed_scopes)
 AND (tool='upsert_client' AND resource='clients' AND action IN('create','edit')
 OR tool='upsert_property' AND resource='properties' AND action IN('create','edit')
 OR tool='create_request' AND resource='requests' AND action='create'
 OR tool='create_quote' AND resource='quotes' AND action='create'
 OR tool='search_'||resource AND action='read'))));
$$;
REVOKE ALL ON FUNCTION fsm.domain_credential_permits(uuid,uuid,uuid,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fsm.domain_credential_permits(uuid,uuid,uuid,text,text) TO fsm_app_runtime;
CREATE TABLE assistant_local_keys (tenant_id uuid NOT NULL PRIMARY KEY REFERENCES tenants(id),key_bytes bytea NOT NULL DEFAULT gen_random_bytes(32));
ALTER TABLE assistant_local_keys ENABLE ROW LEVEL SECURITY; ALTER TABLE assistant_local_keys FORCE ROW LEVEL SECURITY;
CREATE POLICY local_keys_tenant ON assistant_local_keys USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
GRANT SELECT,INSERT ON assistant_local_keys TO fsm_app_runtime;
ALTER TABLE field_notes ADD COLUMN draft boolean NOT NULL DEFAULT false;
GRANT DELETE ON field_notes TO fsm_app_runtime;
GRANT SELECT ON audit_events TO fsm_app_runtime;
ALTER POLICY worker_revoked_jobs ON connector_jobs
 USING(status IN('ready','retry') AND (
   (operation='developer.export' AND EXISTS(SELECT FROM developer_snapshots ds WHERE(ds.tenant_id,ds.job_id)=(connector_jobs.tenant_id,connector_jobs.id)))
   OR EXISTS(SELECT FROM connector_connections c JOIN members m ON(m.tenant_id,m.id)=(c.tenant_id,c.member_id)
   LEFT JOIN oauth_grants g ON(g.tenant_id,g.id,g.member_id)=(c.tenant_id,c.grant_id,c.member_id)
   WHERE(c.tenant_id,c.id)=(connector_jobs.tenant_id,connector_jobs.connection_id) AND c.status='disconnected'
   AND ((c.grant_id IS NULL AND m.state='deactivated') OR (g.revoked_at IS NOT NULL AND g.revocation_reason='member_deactivated')))))
 WITH CHECK((status='dead' AND last_error_class='grant_revoked') OR
   (operation='developer.export' AND ((status='dead' AND last_error_class='authorization_revoked') OR(status='done' AND EXISTS(
    SELECT FROM developer_snapshots ds JOIN connector_connections c ON(c.tenant_id,c.id)=(connector_jobs.tenant_id,connector_jobs.connection_id)
    JOIN oauth_grants g ON(g.tenant_id,g.id)=(c.tenant_id,c.grant_id) JOIN members m ON(m.tenant_id,m.id)=(g.tenant_id,g.member_id)
    WHERE(ds.tenant_id,ds.job_id)=(connector_jobs.tenant_id,connector_jobs.id) AND ds.completed_at IS NOT NULL
    AND c.status='connected' AND g.revoked_at IS NULL AND m.state='active' AND 'sync:export'=ANY(g.scopes) AND ds.selection=ANY(g.scopes))))));
