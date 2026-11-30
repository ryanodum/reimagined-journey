INSERT INTO marketplace_provider_listings(provider_key,display_name,feature_id,connect_route,published_at) VALUES('companycam','CompanyCam','AP-118','/integrations/companycam',now());
INSERT INTO oauth_apps(developer_id,slug,display_name,visibility,allowed_scopes,redirect_uris,reviewed_at) SELECT id,'rail-companycam','CompanyCam','published',ARRAY['project:sync','photos:sync'],ARRAY[]::text[],now() FROM identities WHERE email='provider-registry@fieldwork.invalid';
CREATE TABLE partner_camera_projects(
 tenant_id uuid NOT NULL,connection_id uuid NOT NULL,property_id uuid NOT NULL,remote_id text NOT NULL,
 address_fingerprint bytea NOT NULL,last_synced_at timestamptz,PRIMARY KEY(tenant_id,connection_id,property_id),
 FOREIGN KEY(tenant_id,connection_id) REFERENCES connector_connections(tenant_id,id),FOREIGN KEY(tenant_id,property_id) REFERENCES properties(tenant_id,id)
);
CREATE INDEX camera_project_remote ON partner_camera_projects(tenant_id,connection_id,remote_id);
CREATE TABLE partner_camera_groups(
 tenant_id uuid NOT NULL,connection_id uuid NOT NULL,property_id uuid NOT NULL,parent_kind text NOT NULL CHECK(parent_kind IN('request','quote','job')),
 parent_id uuid NOT NULL,local_day date NOT NULL,note_id uuid NOT NULL,PRIMARY KEY(tenant_id,connection_id,property_id,parent_kind,parent_id,local_day),
 FOREIGN KEY(tenant_id,connection_id,property_id) REFERENCES partner_camera_projects(tenant_id,connection_id,property_id),
 FOREIGN KEY(tenant_id,note_id) REFERENCES field_notes(tenant_id,id)
);
CREATE TABLE partner_camera_files(
 tenant_id uuid NOT NULL,connection_id uuid NOT NULL,property_id uuid NOT NULL,photo_id text NOT NULL,photo_version text NOT NULL,
 note_id uuid NOT NULL,original_id uuid NOT NULL,annotated_id uuid,captured_at timestamptz NOT NULL,capture_position geography(Point,4326),caption text NOT NULL,
 PRIMARY KEY(tenant_id,connection_id,property_id,photo_id,photo_version),
 FOREIGN KEY(tenant_id,connection_id,property_id) REFERENCES partner_camera_projects(tenant_id,connection_id,property_id),
 FOREIGN KEY(tenant_id,note_id) REFERENCES field_notes(tenant_id,id),FOREIGN KEY(tenant_id,original_id) REFERENCES media_assets(tenant_id,id),
 FOREIGN KEY(tenant_id,annotated_id) REFERENCES media_assets(tenant_id,id)
);
DO $$ DECLARE tab text;BEGIN FOREACH tab IN ARRAY ARRAY['partner_camera_projects','partner_camera_groups','partner_camera_files'] LOOP
 EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',tab);EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',tab);
 EXECUTE format('CREATE POLICY tenant_fence ON %I AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id())',tab);
 EXECUTE format('CREATE POLICY tenant_access ON %I USING(true) WITH CHECK(true)',tab);END LOOP;END $$;
GRANT SELECT,INSERT,UPDATE ON partner_camera_projects TO fsm_app_runtime,fsm_worker_runtime;
GRANT SELECT,INSERT ON partner_camera_groups,partner_camera_files TO fsm_app_runtime,fsm_worker_runtime;
GRANT SELECT,INSERT ON field_record_commands,field_asset_uploads,field_asset_chunks,media_assets,note_links,field_attachments TO fsm_worker_runtime;
GRANT SELECT,INSERT,UPDATE(body,version) ON field_notes TO fsm_worker_runtime;
GRANT SELECT ON audit_events TO fsm_worker_runtime;
CREATE FUNCTION fsm.queue_property_camera_sync() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE target uuid;bind record;task uuid;args jsonb;BEGIN
 IF TG_TABLE_NAME='properties' THEN target=NEW.id;ELSE target=NEW.property_id;END IF;
 IF target IS NULL THEN RETURN NULL;END IF;
 FOR bind IN SELECT id,member_id FROM connector_connections WHERE tenant_id=NEW.tenant_id AND provider_key='companycam' AND status='connected' LOOP
  task=gen_random_uuid();args=jsonb_build_object('propertyId',target);
  INSERT INTO connector_jobs(tenant_id,id,connection_id,operation,idempotency_key,payload_ref,run_at,status)
  VALUES(NEW.tenant_id,task,bind.id,'camera.sync',target::text||'/'||txid_current()::text,task::text,now(),'ready') ON CONFLICT(tenant_id,connection_id,operation,idempotency_key) DO NOTHING;
  IF FOUND THEN INSERT INTO provider_operations(tenant_id,id,connection_id,member_id,inputs,input_hash) VALUES(NEW.tenant_id,task,bind.id,bind.member_id,args,public.digest(args::text,'sha256'));END IF;
 END LOOP;RETURN NULL;END $$;
REVOKE ALL ON FUNCTION fsm.queue_property_camera_sync() FROM PUBLIC;
CREATE TRIGGER camera_property_save AFTER INSERT OR UPDATE OF address_line,city,region,postal_code,country_code ON properties FOR EACH ROW EXECUTE FUNCTION fsm.queue_property_camera_sync();
CREATE TRIGGER camera_request_save AFTER INSERT OR UPDATE OF status ON requests FOR EACH ROW EXECUTE FUNCTION fsm.queue_property_camera_sync();
CREATE TRIGGER camera_quote_save AFTER INSERT OR UPDATE OF status ON quotes FOR EACH ROW EXECUTE FUNCTION fsm.queue_property_camera_sync();
CREATE TRIGGER camera_job_save AFTER INSERT OR UPDATE OF status ON jobs FOR EACH ROW EXECUTE FUNCTION fsm.queue_property_camera_sync();
