-- Curated registrations have no redirect URIs and cannot issue developer API tokens.
INSERT INTO identities(email) VALUES('provider-registry@fieldwork.invalid') ON CONFLICT(email) DO NOTHING;
INSERT INTO marketplace_provider_listings(provider_key,display_name,feature_id,allowed_regions,connect_route,published_at)
SELECT key,name,feature,regions,'/integrations/'||key,now() FROM (VALUES
 ('docusign','DocuSign','AP-113',ARRAY[]::text[]),
 ('gusto','Gusto','AP-114',ARRAY['US']),
 ('fleetsharp','FleetSharp','AP-120',ARRAY['US','CA']),
 ('force','Force Fleet Tracking','AP-122',ARRAY['US']),
 ('azuga','Azuga Fleet','AP-121',ARRAY['US','CA']),
 ('deep_lawn','Deep Lawn','AP-149',ARRAY['US','CA']),
 ('google_local_services','Google Local Services Ads','AP-150',ARRAY[]::text[]),
 ('callrail','CallRail','AP-115',ARRAY['US','CA','GB','AU']),
 ('yelp','Yelp Leads','AP-127',ARRAY['US','CA']),
 ('angi','Angi','AP-126',ARRAY['US']),
 ('thumbtack','Thumbtack','AP-125',ARRAY['US'])
) listing(key,name,feature,regions);
INSERT INTO oauth_apps(developer_id,slug,display_name,visibility,allowed_scopes,redirect_uris,reviewed_at)
SELECT i.id,'rail-'||key,name,'published',scopes,ARRAY[]::text[],now() FROM identities i CROSS JOIN (VALUES
 ('docusign','DocuSign',ARRAY['client:read','agreement:write']),
 ('gusto','Gusto',ARRAY['payroll:export']),
 ('fleetsharp','FleetSharp',ARRAY['fleet:read']),
 ('force','Force Fleet Tracking',ARRAY['fleet:read','arrival:share']),
 ('azuga','Azuga Fleet',ARRAY['fleet:read']),
 ('deep_lawn','Deep Lawn',ARRAY['property:measure']),
 ('google_local_services','Google Local Services Ads',ARRAY['booking:publish']),
 ('callrail','CallRail',ARRAY['lead:ingest']),
 ('yelp','Yelp Leads',ARRAY['lead:ingest']),
 ('angi','Angi',ARRAY['lead:ingest']),
 ('thumbtack','Thumbtack',ARRAY['lead:ingest'])
) entry(key,name,scopes) WHERE i.email='provider-registry@fieldwork.invalid';

CREATE TABLE provider_install_attempts (
 tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL DEFAULT gen_random_uuid(),member_id uuid NOT NULL,
 provider_key text NOT NULL REFERENCES marketplace_provider_listings(provider_key),mode text NOT NULL CHECK(mode IN ('simulator','production')),
 state_hash bytea NOT NULL CHECK(octet_length(state_hash)=32),expires_at timestamptz NOT NULL,consumed_at timestamptz,
 PRIMARY KEY(tenant_id,id),UNIQUE(state_hash),FOREIGN KEY(tenant_id,member_id) REFERENCES members(tenant_id,id)
);
CREATE TABLE provider_settings (
 tenant_id uuid NOT NULL REFERENCES tenants(id),connection_id uuid NOT NULL,credential bytea,sim_hook_key bytea,
 api_base text NOT NULL DEFAULT '',expires_at timestamptz,configuration jsonb NOT NULL DEFAULT '{}',
 PRIMARY KEY(tenant_id,connection_id),FOREIGN KEY(tenant_id,connection_id) REFERENCES connector_connections(tenant_id,id)
);
CREATE TABLE provider_operations (
 tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL,connection_id uuid NOT NULL,member_id uuid NOT NULL,
 inputs jsonb NOT NULL,result jsonb,input_hash bytea NOT NULL CHECK(octet_length(input_hash)=32),
 PRIMARY KEY(tenant_id,id),FOREIGN KEY(tenant_id,id) REFERENCES connector_jobs(tenant_id,id),
 FOREIGN KEY(tenant_id,connection_id) REFERENCES connector_connections(tenant_id,id),
 FOREIGN KEY(tenant_id,member_id) REFERENCES members(tenant_id,id)
);
ALTER TABLE connector_jobs ADD COLUMN lease_until timestamptz;
CREATE INDEX provider_due_jobs ON connector_jobs(tenant_id,run_at,id) WHERE status IN('ready','retry','running');
CREATE TABLE provider_callback_receipts (
 tenant_id uuid NOT NULL REFERENCES tenants(id),connection_id uuid NOT NULL,event_key text NOT NULL,received_at timestamptz NOT NULL DEFAULT now(),
 content_hash bytea NOT NULL,applied_result jsonb NOT NULL,PRIMARY KEY(tenant_id,connection_id,event_key),
 FOREIGN KEY(tenant_id,connection_id) REFERENCES connector_connections(tenant_id,id)
);
CREATE TABLE provider_sim_objects (
 tenant_id uuid NOT NULL REFERENCES tenants(id),connection_id uuid NOT NULL,remote_key text NOT NULL,content jsonb NOT NULL,updated_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(tenant_id,connection_id,remote_key),FOREIGN KEY(tenant_id,connection_id) REFERENCES connector_connections(tenant_id,id)
);
CREATE TABLE provider_member_links (
 tenant_id uuid NOT NULL REFERENCES tenants(id),connection_id uuid NOT NULL,member_id uuid NOT NULL,external_key text NOT NULL,external_job text,
 PRIMARY KEY(tenant_id,connection_id,member_id),UNIQUE(tenant_id,connection_id,external_key),
 FOREIGN KEY(tenant_id,connection_id) REFERENCES connector_connections(tenant_id,id), FOREIGN KEY(tenant_id,member_id) REFERENCES members(tenant_id,id)
);
CREATE TABLE agreement_rules (
 tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL DEFAULT gen_random_uuid(),connection_id uuid NOT NULL,
 trigger_topic text NOT NULL CHECK(trigger_topic IN ('quote.approved','job.created','job.updated')),template_id uuid NOT NULL,
 signer_role text NOT NULL,document_kind text NOT NULL CHECK(document_kind IN ('agreement','service_contract','change_order')),
 include_work_details boolean NOT NULL DEFAULT false,active boolean NOT NULL DEFAULT true,member_id uuid NOT NULL,
 PRIMARY KEY(tenant_id,id),UNIQUE(tenant_id,connection_id,trigger_topic,document_kind),
 FOREIGN KEY(tenant_id,connection_id) REFERENCES connector_connections(tenant_id,id),FOREIGN KEY(tenant_id,member_id) REFERENCES members(tenant_id,id)
);
CREATE UNIQUE INDEX provider_one_connection ON connector_connections(tenant_id,provider_key) WHERE provider_key IN ('docusign','gusto','azuga','fleetsharp','force','thumbtack','angi','callrail','deep_lawn','google_local_services','yelp') AND status<>'disconnected';
CREATE UNIQUE INDEX provider_envelope_revision ON partner_envelopes(tenant_id,connection_id,coalesce(quote_id,job_id),document_kind,scope_revision);
ALTER TABLE partner_envelopes ADD COLUMN snapshot jsonb NOT NULL DEFAULT '{}',ADD COLUMN completed_at timestamptz;
CREATE TABLE provider_signed_files (
 tenant_id uuid NOT NULL REFERENCES tenants(id),envelope_id uuid NOT NULL,document_bytes bytea NOT NULL,
 sha256 bytea NOT NULL CHECK(octet_length(sha256)=32),PRIMARY KEY(tenant_id,envelope_id),
 FOREIGN KEY(tenant_id,envelope_id) REFERENCES partner_envelopes(tenant_id,id)
);
CREATE TABLE provider_lead_reviews (
 tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid PRIMARY KEY DEFAULT gen_random_uuid(),connection_id uuid NOT NULL,
 remote_id text NOT NULL,candidate_ids uuid[] NOT NULL,lead jsonb NOT NULL,request_id uuid,
 UNIQUE(tenant_id,connection_id,remote_id),FOREIGN KEY(tenant_id,connection_id) REFERENCES connector_connections(tenant_id,id),
 FOREIGN KEY(tenant_id,request_id) REFERENCES requests(tenant_id,id)
);
DO $$ DECLARE tab text;BEGIN
 FOREACH tab IN ARRAY ARRAY['provider_install_attempts','provider_settings','provider_operations','provider_callback_receipts','provider_sim_objects','provider_member_links','agreement_rules','provider_signed_files','provider_lead_reviews'] LOOP
 EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',tab);EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',tab);
 EXECUTE format('CREATE POLICY tenant_fence ON %I AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id())',tab);
 EXECUTE format('CREATE POLICY tenant_access ON %I USING(true) WITH CHECK(true)',tab);
 END LOOP;END $$;
GRANT SELECT,INSERT,UPDATE ON provider_install_attempts,provider_settings,provider_operations,provider_callback_receipts,provider_sim_objects,
 provider_member_links,agreement_rules,provider_lead_reviews,connector_connections,connector_jobs,partner_envelopes,fleet_positions TO fsm_app_runtime;
GRANT SELECT,INSERT ON provider_signed_files TO fsm_app_runtime;
GRANT SELECT,INSERT,UPDATE ON connector_jobs,provider_operations,provider_settings,provider_sim_objects,partner_envelopes,fleet_positions TO fsm_worker_runtime;
GRANT SELECT,INSERT ON provider_signed_files TO fsm_worker_runtime;
GRANT SELECT ON connector_connections,oauth_grants,provider_member_links,agreement_rules,clients,contacts,contact_methods,properties,quotes,jobs,pay_periods,time_entries,payroll_extras,overtime_buckets,expense_categories,expenses TO fsm_worker_runtime;
GRANT SELECT,INSERT ON oauth_grants TO fsm_app_runtime;
GRANT UPDATE(revoked_at,revocation_reason) ON oauth_grants TO fsm_app_runtime;
CREATE FUNCTION fsm.purge_disconnected_provider() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
 IF NEW.status='disconnected' AND OLD.status IS DISTINCT FROM NEW.status THEN
  UPDATE provider_settings SET credential=NULL,sim_hook_key=NULL WHERE tenant_id=NEW.tenant_id AND connection_id=NEW.id;
  UPDATE connector_jobs SET status='dead',lease_until=NULL,last_error_class='authorization',last_error_detail='Installation disconnected.'
   WHERE tenant_id=NEW.tenant_id AND connection_id=NEW.id AND status IN('ready','retry','running')
   AND EXISTS(SELECT FROM provider_operations p WHERE(p.tenant_id,p.id,p.connection_id)=(connector_jobs.tenant_id,connector_jobs.id,connector_jobs.connection_id));
 END IF; RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION fsm.purge_disconnected_provider() FROM PUBLIC;
CREATE TRIGGER purge_disconnected_provider AFTER UPDATE OF status ON connector_connections FOR EACH ROW EXECUTE FUNCTION fsm.purge_disconnected_provider();
CREATE FUNCTION fsm.queue_agreement_milestone() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE rule agreement_rules; work uuid; inputs jsonb;BEGIN
 FOR rule IN SELECT r.* FROM agreement_rules r JOIN connector_connections c ON(c.tenant_id,c.id)=(r.tenant_id,r.connection_id) AND c.status='connected'
  WHERE r.tenant_id=NEW.tenant_id AND r.active AND r.trigger_topic=NEW.topic LOOP
  work=gen_random_uuid();inputs=jsonb_build_object('sourceKind',NEW.aggregate_type,'sourceId',NEW.aggregate_id,'revision',NEW.aggregate_version,
   'documentKind',rule.document_kind,'templateId',rule.template_id,'signerRole',rule.signer_role,'includeWorkDetails',rule.include_work_details);
  INSERT INTO connector_jobs(tenant_id,id,connection_id,operation,idempotency_key,payload_ref,run_at,status)
   VALUES(NEW.tenant_id,work,rule.connection_id,'agreement.draft',NEW.id::text||'/'||rule.id::text,work::text,now(),'ready')
   ON CONFLICT(tenant_id,connection_id,operation,idempotency_key) DO NOTHING;
  IF FOUND THEN INSERT INTO provider_operations(tenant_id,id,connection_id,member_id,inputs,input_hash) VALUES(NEW.tenant_id,work,rule.connection_id,rule.member_id,inputs,public.digest(inputs::text,'sha256')); END IF;
 END LOOP; RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION fsm.queue_agreement_milestone() FROM PUBLIC;
CREATE TRIGGER queue_provider_agreements AFTER INSERT ON outbox_events FOR EACH ROW WHEN(NEW.topic IN('quote.approved','job.created','job.updated')) EXECUTE FUNCTION fsm.queue_agreement_milestone();
GRANT UPDATE(last_sync_at) ON connector_connections TO fsm_worker_runtime;
GRANT SELECT(id,policy_epoch) ON tenants TO fsm_worker_runtime;
ALTER POLICY worker_revoked_jobs ON connector_jobs
 USING((status IN('ready','retry') AND (
   (operation='developer.export' AND EXISTS(SELECT FROM developer_snapshots ds WHERE(ds.tenant_id,ds.job_id)=(connector_jobs.tenant_id,connector_jobs.id)))
   OR EXISTS(SELECT FROM connector_connections c JOIN members m ON(m.tenant_id,m.id)=(c.tenant_id,c.member_id)
   LEFT JOIN oauth_grants g ON(g.tenant_id,g.id,g.member_id)=(c.tenant_id,c.grant_id,c.member_id)
   WHERE(c.tenant_id,c.id)=(connector_jobs.tenant_id,connector_jobs.connection_id) AND c.status='disconnected'
   AND ((c.grant_id IS NULL AND m.state='deactivated') OR (g.revoked_at IS NOT NULL AND g.revocation_reason='member_deactivated'))))) OR (status IN('ready','retry','running') AND EXISTS(SELECT FROM provider_operations o WHERE(o.tenant_id,o.id,o.connection_id)=(connector_jobs.tenant_id,connector_jobs.id,connector_jobs.connection_id))))
 WITH CHECK(((status='dead' AND last_error_class='grant_revoked') OR
   (operation='developer.export' AND ((status='dead' AND last_error_class='authorization_revoked') OR(status='done' AND EXISTS(
    SELECT FROM developer_snapshots ds JOIN connector_connections c ON(c.tenant_id,c.id)=(connector_jobs.tenant_id,connector_jobs.connection_id)
    JOIN oauth_grants g ON(g.tenant_id,g.id)=(c.tenant_id,c.grant_id) JOIN members m ON(m.tenant_id,m.id)=(g.tenant_id,g.member_id)
    WHERE(ds.tenant_id,ds.job_id)=(connector_jobs.tenant_id,connector_jobs.id) AND ds.completed_at IS NOT NULL
    AND c.status='connected' AND g.revoked_at IS NULL AND m.state='active' AND 'sync:export'=ANY(g.scopes) AND ds.selection=ANY(g.scopes)))))) OR (status IN('running','retry','done','dead') AND EXISTS(SELECT FROM provider_operations o WHERE(o.tenant_id,o.id,o.connection_id)=(connector_jobs.tenant_id,connector_jobs.id,connector_jobs.connection_id))));
CREATE TABLE provider_measurement_sets (
 tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL DEFAULT gen_random_uuid(),connection_id uuid NOT NULL,
 property_id uuid NOT NULL,property_revision bigint NOT NULL,source_ref text NOT NULL,measured_at timestamptz NOT NULL,
 lawn_sqft numeric NOT NULL CHECK(lawn_sqft>=0),building_sqft numeric NOT NULL CHECK(building_sqft>=0),
 driveway_sqft numeric NOT NULL CHECK(driveway_sqft>=0),walkway_sqft numeric NOT NULL CHECK(walkway_sqft>=0),
 PRIMARY KEY(tenant_id,id),UNIQUE(tenant_id,connection_id,property_id,property_revision,source_ref),
 FOREIGN KEY(tenant_id,property_id) REFERENCES properties(tenant_id,id),FOREIGN KEY(tenant_id,connection_id) REFERENCES connector_connections(tenant_id,id)
);
CREATE TABLE quote_measurement_links (
 tenant_id uuid NOT NULL REFERENCES tenants(id),quote_id uuid NOT NULL,measurement_id uuid NOT NULL,revision bigint NOT NULL,linked_by uuid NOT NULL,
 PRIMARY KEY(tenant_id,quote_id,measurement_id),FOREIGN KEY(tenant_id,quote_id) REFERENCES quotes(tenant_id,id),
 FOREIGN KEY(tenant_id,measurement_id) REFERENCES provider_measurement_sets(tenant_id,id),FOREIGN KEY(tenant_id,linked_by) REFERENCES members(tenant_id,id)
);
CREATE TABLE google_booking_merchants (
 tenant_id uuid NOT NULL REFERENCES tenants(id),connection_id uuid NOT NULL,form_id uuid NOT NULL,
 display_name text NOT NULL,merchant_ref text NOT NULL,street text NOT NULL,city text NOT NULL,region text NOT NULL,postal_code text NOT NULL,
 country text NOT NULL,point geography(Point,4326) NOT NULL,phone text,updated_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(tenant_id,connection_id),FOREIGN KEY(tenant_id,connection_id) REFERENCES connector_connections(tenant_id,id),
 FOREIGN KEY(tenant_id,form_id) REFERENCES booking_forms(tenant_id,id)
);
DO $$ DECLARE tab text;BEGIN FOREACH tab IN ARRAY ARRAY['provider_measurement_sets','quote_measurement_links','google_booking_merchants'] LOOP
 EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',tab);EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',tab);
 EXECUTE format('CREATE POLICY tenant_fence ON %I AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id())',tab);
 EXECUTE format('CREATE POLICY tenant_access ON %I USING(true) WITH CHECK(true)',tab);
END LOOP;END $$;
GRANT SELECT ON provider_measurement_sets,google_booking_merchants TO fsm_app_runtime,fsm_worker_runtime;
GRANT INSERT ON provider_measurement_sets TO fsm_worker_runtime;
GRANT SELECT,INSERT ON quote_measurement_links TO fsm_app_runtime;
GRANT SELECT,INSERT,UPDATE ON google_booking_merchants TO fsm_app_runtime;
-- Only enrolled public listings and published booking links leave this function. Vendor inventory is a full feed.
CREATE FUNCTION fsm.google_live_inventory() RETURNS TABLE(id text,name text,line text,city text,state text,"postalCode" text,country text,latitude float8,longitude float8,phone text,token text)
 LANGUAGE sql SECURITY DEFINER STABLE SET search_path=pg_catalog,public,pg_temp AS $$
 SELECT b.merchant_ref,b.display_name,b.street,b.city,b.region,b.postal_code,b.country,ST_Y(b.point::geometry),ST_X(b.point::geometry),b.phone,l.public_token
 FROM public.google_booking_merchants b JOIN public.connector_connections c ON(c.tenant_id,c.id)=(b.tenant_id,b.connection_id)
 JOIN public.members m ON(m.tenant_id,m.id)=(c.tenant_id,c.member_id) AND m.state='active' AND m.role_key IN('admin','owner')
 JOIN public.tenants t ON t.id=c.tenant_id AND t.access_state='open'
 JOIN public.oauth_grants g ON(g.tenant_id,g.id,g.member_id)=(c.tenant_id,c.grant_id,c.member_id) AND g.revoked_at IS NULL
 JOIN public.booking_forms f ON(f.tenant_id,f.id)=(b.tenant_id,b.form_id) AND f.status='published'
 JOIN public.intake_links l ON(l.tenant_id,l.form_id)=(f.tenant_id,f.id)
 WHERE c.provider_key='google_local_services' AND c.mode='production' AND c.status='connected' AND c.external_account=b.merchant_ref
 AND EXISTS(SELECT FROM public.subscriptions s WHERE s.tenant_id=b.tenant_id AND s.state IN('paid','trial') AND s.valid_during @> now())
 AND NOT EXISTS(SELECT FROM public.member_permissions p WHERE(p.tenant_id,p.member_id)=(c.tenant_id,m.id) AND p.effect='deny' AND p.capability IN('marketplace','integrations','requests','settings'))
 ORDER BY b.merchant_ref;
$$;
REVOKE ALL ON FUNCTION fsm.google_live_inventory() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fsm.google_live_inventory() TO fsm_worker_runtime;
CREATE UNIQUE INDEX google_lsa_merchant_owner ON connector_connections(external_account) WHERE provider_key='google_local_services' AND mode='production' AND status='connected';
GRANT SELECT ON booking_forms,intake_links TO fsm_worker_runtime;
GRANT INSERT ON property_measurements TO fsm_worker_runtime;
ALTER TABLE provider_install_attempts ADD COLUMN pkce_verifier text;
-- Partner estimates can attach to a property on Core. The manual mapping workflow retains its typed custom-field requirement.
ALTER TABLE property_measurements ALTER COLUMN field_value_id DROP NOT NULL;
ALTER TABLE property_measurements ADD CONSTRAINT measurement_field_provenance CHECK(field_value_id IS NOT NULL OR (source LIKE 'deep_lawn/%' AND unit='sq_ft' AND kind='area' AND custom_field_key IN('lawn','building','driveway','walkway')));
ALTER TABLE provider_settings ADD COLUMN share_key bytea NOT NULL DEFAULT gen_random_bytes(32);
CREATE TABLE provider_arrival_shares (
 tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL,connection_id uuid NOT NULL,visit_id uuid NOT NULL,
 schedule_revision bigint NOT NULL,contact_id uuid NOT NULL,member_id uuid NOT NULL,vehicle_key text NOT NULL,
 token_digest bytea NOT NULL UNIQUE,expires_at timestamptz NOT NULL,eta_minutes integer NOT NULL CHECK(eta_minutes BETWEEN 5 AND 60),
 PRIMARY KEY(tenant_id,id),FOREIGN KEY(tenant_id,connection_id) REFERENCES connector_connections(tenant_id,id),
 FOREIGN KEY(tenant_id,member_id) REFERENCES members(tenant_id,id),FOREIGN KEY(tenant_id,visit_id) REFERENCES visits(tenant_id,id),
 FOREIGN KEY(tenant_id,contact_id) REFERENCES contacts(tenant_id,id)
);
ALTER TABLE provider_arrival_shares ENABLE ROW LEVEL SECURITY;ALTER TABLE provider_arrival_shares FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON provider_arrival_shares AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
CREATE POLICY tenant_access ON provider_arrival_shares USING(true) WITH CHECK(true);
GRANT SELECT,INSERT ON provider_arrival_shares TO fsm_app_runtime;
CREATE FUNCTION fsm.live_arrival(token bytea) RETURNS TABLE(latitude float8,longitude float8,motion text,"observedAt" timestamptz,"expiresAt" timestamptz,"etaMinutes" int)
 LANGUAGE sql SECURITY DEFINER STABLE SET search_path=pg_catalog,public,pg_temp AS $$
 SELECT ST_Y(f.point::geometry),ST_X(f.point::geometry),f.motion_state,f.observed_at,a.expires_at,a.eta_minutes FROM public.provider_arrival_shares a
 JOIN public.connector_connections c ON(c.tenant_id,c.id)=(a.tenant_id,a.connection_id) AND c.status='connected' AND c.provider_key='force'
 JOIN public.oauth_grants g ON(g.tenant_id,g.id)=(c.tenant_id,c.grant_id) AND g.revoked_at IS NULL
 JOIN public.tenants t ON t.id=c.tenant_id AND t.access_state='open' AND t.country='US'
 JOIN public.members m ON(m.tenant_id,m.id)=(c.tenant_id,c.member_id) AND m.state='active'
 JOIN public.visits v ON(v.tenant_id,v.id)=(a.tenant_id,a.visit_id) JOIN public.schedule_items s ON(s.tenant_id,s.id,s.version)=(v.tenant_id,v.schedule_item_id,a.schedule_revision) AND s.state='open'
 JOIN public.schedule_assignments sa ON(sa.tenant_id,sa.schedule_item_id,sa.member_id)=(s.tenant_id,s.id,a.member_id)
 JOIN public.provider_member_links l ON(l.tenant_id,l.connection_id,l.member_id,l.external_key)=(a.tenant_id,a.connection_id,a.member_id,a.vehicle_key)
 JOIN public.fleet_positions f ON(f.tenant_id,f.connection_id,f.vehicle_key)=(a.tenant_id,a.connection_id,a.vehicle_key)
 WHERE a.token_digest=token AND a.expires_at>now() AND f.observed_at BETWEEN now()-interval '15 minutes' AND now()+interval '30 seconds'
 AND EXISTS(SELECT FROM public.subscriptions u WHERE u.tenant_id=t.id AND u.state='paid' AND u.valid_during @> now() AND coalesce(u.custom_base_plan,u.plan) IN('Connect','Grow','Plus'))
 ORDER BY f.observed_at DESC LIMIT 1;
$$;
REVOKE ALL ON FUNCTION fsm.live_arrival(bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fsm.live_arrival(bytea) TO fsm_app_runtime;
