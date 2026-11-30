INSERT INTO marketplace_provider_listings(provider_key,display_name,feature_id,allowed_regions,connect_route,published_at) VALUES
 ('mailchimp','Mailchimp','AP-123',ARRAY[]::text[],'/integrations/mailchimp',now()),
 ('quo','Quo','AP-116',ARRAY[]::text[],'/integrations/quo',now());
INSERT INTO oauth_apps(developer_id,slug,display_name,visibility,allowed_scopes,redirect_uris,reviewed_at)
 SELECT i.id,'rail-'||p.key,p.name,'published',p.scopes,ARRAY[]::text[],now() FROM identities i CROSS JOIN(VALUES
 ('mailchimp','Mailchimp',ARRAY['audience:write']),('quo','Quo',ARRAY['lead:ingest','phone:dial']))p(key,name,scopes) WHERE i.email='provider-registry@fieldwork.invalid';
CREATE TABLE partner_audience_members(
 tenant_id uuid NOT NULL,connection_id uuid NOT NULL,audience_ref text NOT NULL,email text NOT NULL,
 owned_tags text[] NOT NULL DEFAULT '{}',consented boolean NOT NULL,synced_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(tenant_id,connection_id,audience_ref,email),
 FOREIGN KEY(tenant_id,connection_id) REFERENCES connector_connections(tenant_id,id)
);
CREATE TABLE partner_calls(
 tenant_id uuid NOT NULL,connection_id uuid NOT NULL,call_ref text NOT NULL,request_id uuid,client_id uuid,
 from_phone text,to_phone text,direction text,summary text NOT NULL DEFAULT '',transcript text NOT NULL DEFAULT '',
 received_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(tenant_id,connection_id,call_ref),
 FOREIGN KEY(tenant_id,connection_id) REFERENCES connector_connections(tenant_id,id),
 FOREIGN KEY(tenant_id,request_id) REFERENCES requests(tenant_id,id),FOREIGN KEY(tenant_id,client_id) REFERENCES clients(tenant_id,id)
);
DO $$ DECLARE tab text;BEGIN FOREACH tab IN ARRAY ARRAY['partner_audience_members','partner_calls'] LOOP
 EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',tab);EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',tab);
 EXECUTE format('CREATE POLICY tenant_fence ON %I AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id())',tab);
 EXECUTE format('CREATE POLICY tenant_access ON %I USING(true) WITH CHECK(true)',tab);END LOOP;END $$;
GRANT SELECT,INSERT,UPDATE ON partner_audience_members,partner_calls TO fsm_app_runtime,fsm_worker_runtime;
ALTER TABLE partner_calls ADD COLUMN note_id uuid,ADD FOREIGN KEY(tenant_id,note_id) REFERENCES field_notes(tenant_id,id);
