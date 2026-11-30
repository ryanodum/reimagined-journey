ALTER TABLE site_releases ADD COLUMN edit_version integer NOT NULL DEFAULT 1 CHECK(edit_version>0),ADD COLUMN published_theme jsonb NOT NULL DEFAULT '{}',ADD COLUMN chat_enabled boolean NOT NULL DEFAULT false,ADD COLUMN submitted_by uuid,ADD COLUMN review_result jsonb;
ALTER TABLE site_releases ADD FOREIGN KEY(tenant_id,submitted_by) REFERENCES members(tenant_id,id);
CREATE UNIQUE INDEX website_single_draft ON site_releases(tenant_id,site_id) WHERE state='draft';
CREATE UNIQUE INDEX website_single_review ON site_releases(tenant_id,site_id) WHERE state='review';
CREATE INDEX website_review_queue ON site_releases(tenant_id,submitted_at) WHERE state='review';
CREATE TABLE site_editor_commands(tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL,member_id uuid NOT NULL,input_hash bytea NOT NULL,result jsonb NOT NULL,PRIMARY KEY(tenant_id,id),FOREIGN KEY(tenant_id,member_id) REFERENCES members(tenant_id,id));
CREATE TABLE site_image_assets(tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL DEFAULT gen_random_uuid(),site_id uuid NOT NULL,created_by uuid NOT NULL,alt_text text NOT NULL,webp bytea NOT NULL CHECK(octet_length(webp) BETWEEN 1 AND 3000000),PRIMARY KEY(tenant_id,id),FOREIGN KEY(tenant_id,site_id) REFERENCES business_sites(tenant_id,id),FOREIGN KEY(tenant_id,created_by) REFERENCES members(tenant_id,id));
CREATE TABLE site_domain_events(tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL DEFAULT gen_random_uuid(),domain_id uuid NOT NULL,provider_event text NOT NULL,event_type text NOT NULL,observed_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(tenant_id,id),UNIQUE(tenant_id,domain_id,provider_event),FOREIGN KEY(tenant_id,domain_id) REFERENCES site_domains(tenant_id,id));
CREATE TABLE site_sim_dns(tenant_id uuid NOT NULL REFERENCES tenants(id),domain_id uuid NOT NULL,record_verified boolean NOT NULL DEFAULT false,certificate_valid boolean NOT NULL DEFAULT false,order_completed boolean NOT NULL DEFAULT false,PRIMARY KEY(tenant_id,domain_id),FOREIGN KEY(tenant_id,domain_id) REFERENCES site_domains(tenant_id,id));
ALTER TABLE site_domains ADD COLUMN authorized_by uuid,ADD COLUMN order_consent_at timestamptz,ADD COLUMN last_check timestamptz;
ALTER TABLE site_domains ADD FOREIGN KEY(tenant_id,authorized_by) REFERENCES members(tenant_id,id);
DO $$ DECLARE n text; BEGIN FOREACH n IN ARRAY ARRAY['site_editor_commands','site_image_assets','site_domain_events','site_sim_dns'] LOOP
 EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',n); EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',n);
 EXECUTE format('CREATE POLICY tenant_fence ON %I AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id())',n);EXECUTE format('CREATE POLICY tenant_access ON %I USING(true) WITH CHECK(true)',n);
END LOOP; END $$;
CREATE FUNCTION fsm.website_locator(p_host text,p_suffix text) RETURNS TABLE(tenant_id uuid,site_id uuid,release_id uuid) LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT b.tenant_id,b.id,r.id FROM public.business_sites b JOIN public.site_releases r ON(r.tenant_id,r.site_id)=(b.tenant_id,b.id) JOIN public.tenants t ON t.id=b.tenant_id JOIN public.subscriptions s ON s.tenant_id=t.id WHERE r.state='live' AND t.access_state='open' AND s.state='paid' AND s.valid_during @> statement_timestamp() AND (b.subdomain||'.'||p_suffix=p_host OR EXISTS(SELECT FROM public.site_domains d WHERE (d.tenant_id,d.site_id)=(b.tenant_id,b.id) AND d.hostname=p_host AND d.state='active')) LIMIT 1
$$;
REVOKE ALL ON FUNCTION fsm.website_locator(text,text) FROM PUBLIC;GRANT EXECUTE ON FUNCTION fsm.website_locator(text,text) TO fsm_app_runtime;
GRANT SELECT,INSERT,UPDATE ON business_sites,site_releases,site_domains,site_sim_dns TO fsm_app_runtime;
GRANT SELECT,INSERT,UPDATE,DELETE ON site_pages,site_sections TO fsm_app_runtime;
GRANT SELECT,INSERT ON site_editor_commands,site_image_assets,site_domain_events TO fsm_app_runtime;
GRANT SELECT ON google_reviews,social_accounts,business_profiles TO fsm_app_runtime;
GRANT SELECT,UPDATE ON site_releases TO fsm_worker_runtime;
GRANT SELECT ON business_sites,site_pages,site_sections,site_image_assets TO fsm_worker_runtime;
ALTER TABLE site_releases ADD COLUMN next_review_at timestamptz NOT NULL DEFAULT now(), ADD COLUMN review_attempts int NOT NULL DEFAULT 0;
CREATE TABLE site_chat_sessions(tenant_id uuid NOT NULL REFERENCES tenants(id),conversation_id uuid NOT NULL,site_id uuid NOT NULL,release_id uuid NOT NULL,secret_hash bytea NOT NULL CHECK(octet_length(secret_hash)=32),expires_at timestamptz NOT NULL,PRIMARY KEY(tenant_id,conversation_id),UNIQUE(tenant_id,secret_hash),FOREIGN KEY(tenant_id,conversation_id) REFERENCES receptionist_conversations(tenant_id,id),FOREIGN KEY(tenant_id,site_id) REFERENCES business_sites(tenant_id,id),FOREIGN KEY(tenant_id,release_id) REFERENCES site_releases(tenant_id,id));
ALTER TABLE site_chat_sessions ENABLE ROW LEVEL SECURITY;ALTER TABLE site_chat_sessions FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON site_chat_sessions AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());CREATE POLICY tenant_access ON site_chat_sessions USING(true) WITH CHECK(true);
GRANT SELECT,INSERT ON site_chat_sessions TO fsm_app_runtime;
CREATE FUNCTION fsm.site_domain_event_target(p_id uuid,p_hostname text) RETURNS uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$ SELECT tenant_id FROM public.site_domains WHERE id=p_id AND hostname=p_hostname $$;
REVOKE ALL ON FUNCTION fsm.site_domain_event_target(uuid,text) FROM PUBLIC;GRANT EXECUTE ON FUNCTION fsm.site_domain_event_target(uuid,text) TO fsm_app_runtime;

ALTER TABLE site_domains ADD COLUMN registered_at timestamptz;
