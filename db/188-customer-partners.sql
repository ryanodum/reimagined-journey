INSERT INTO marketplace_provider_listings(provider_key,display_name,feature_id,allowed_regions,connect_route,published_at) VALUES
 ('hatch','Hatch','AP-128',ARRAY['US','CA'],'/integrations/hatch',now()),('loyalas','LoyalAs','AP-129','{}','/integrations/loyalas',now()),('broadly','Broadly','AP-130','{}','/integrations/broadly',now());
INSERT INTO oauth_apps(developer_id,slug,display_name,visibility,allowed_scopes,redirect_uris,reviewed_at)
 SELECT i.id,'rail-'||k,label,'published',scopes,'{}',now() FROM identities i CROSS JOIN (VALUES
 ('hatch','Hatch',ARRAY['contact:sync','history:write']),('loyalas','LoyalAs',ARRAY['lead:ingest']),('broadly','Broadly',ARRAY['reviews:request'])
 )v(k,label,scopes) WHERE i.email='provider-registry@fieldwork.invalid';
CREATE UNIQUE INDEX customer_partner_connections ON connector_connections(tenant_id,provider_key) WHERE provider_key IN('hatch','loyalas','broadly') AND status<>'disconnected';
CREATE TABLE customer_partner_settings(
 tenant_id uuid NOT NULL REFERENCES tenants(id),connection_id uuid NOT NULL,grant_id uuid NOT NULL,member_id uuid NOT NULL,enabled boolean NOT NULL,credential_digest bytea CHECK(octet_length(credential_digest)=32),
 mailbox uuid DEFAULT gen_random_uuid(), PRIMARY KEY(tenant_id,connection_id),FOREIGN KEY(tenant_id,connection_id) REFERENCES connector_connections(tenant_id,id),
 FOREIGN KEY(tenant_id,member_id) REFERENCES members(tenant_id,id),FOREIGN KEY(tenant_id,grant_id) REFERENCES oauth_grants(tenant_id,id)
);
CREATE TABLE customer_partner_activity(
 tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL DEFAULT gen_random_uuid(),connection_id uuid NOT NULL,grant_id uuid NOT NULL,client_id uuid NOT NULL,contact_id uuid,visit_id uuid,event_key text NOT NULL,
 topic text NOT NULL CHECK(topic IN('contact.sync','visit.completed')),occurred_at timestamptz NOT NULL,due_at timestamptz NOT NULL,claimed_at timestamptz,
 state text NOT NULL DEFAULT 'queued' CHECK(state IN('queued','dispatching','accepted','simulated','suppressed','review','blocked')),detail text,receipt text,
 PRIMARY KEY(tenant_id,id),UNIQUE(tenant_id,connection_id,grant_id,event_key),
 FOREIGN KEY(tenant_id,connection_id) REFERENCES connector_connections(tenant_id,id),FOREIGN KEY(tenant_id,grant_id) REFERENCES oauth_grants(tenant_id,id),
 FOREIGN KEY(tenant_id,client_id) REFERENCES clients(tenant_id,id),FOREIGN KEY(tenant_id,client_id,contact_id) REFERENCES contacts(tenant_id,client_id,id),FOREIGN KEY(tenant_id,visit_id) REFERENCES visits(tenant_id,id)
);
CREATE INDEX customer_partner_due ON customer_partner_activity(tenant_id,due_at,id) WHERE state='queued';
CREATE TABLE customer_partner_reviews(
 tenant_id uuid NOT NULL REFERENCES tenants(id),connection_id uuid NOT NULL,client_id uuid NOT NULL,visit_id uuid NOT NULL,activity_id uuid NOT NULL,completed_at timestamptz NOT NULL,
 PRIMARY KEY(tenant_id,activity_id),FOREIGN KEY(tenant_id,connection_id) REFERENCES connector_connections(tenant_id,id),FOREIGN KEY(tenant_id,client_id) REFERENCES clients(tenant_id,id),
 FOREIGN KEY(tenant_id,visit_id) REFERENCES visits(tenant_id,id),FOREIGN KEY(tenant_id,activity_id) REFERENCES customer_partner_activity(tenant_id,id)
);
CREATE TABLE customer_partner_inbound(
 tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL DEFAULT gen_random_uuid(),connection_id uuid NOT NULL,grant_id uuid NOT NULL,event_key text NOT NULL,fingerprint bytea NOT NULL CHECK(octet_length(fingerprint)=32),
 kind text NOT NULL CHECK(kind IN('message','referral','email')),payload jsonb NOT NULL,referrer_id uuid,client_id uuid,request_id uuid,note_id uuid,
 status text NOT NULL CHECK(status IN('review','applied')),created_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(tenant_id,id),UNIQUE(tenant_id,connection_id,event_key,kind),
 FOREIGN KEY(tenant_id,connection_id) REFERENCES connector_connections(tenant_id,id),FOREIGN KEY(tenant_id,grant_id) REFERENCES oauth_grants(tenant_id,id),
 FOREIGN KEY(tenant_id,referrer_id) REFERENCES clients(tenant_id,id),FOREIGN KEY(tenant_id,client_id) REFERENCES clients(tenant_id,id),FOREIGN KEY(tenant_id,request_id) REFERENCES requests(tenant_id,id),FOREIGN KEY(tenant_id,note_id) REFERENCES field_notes(tenant_id,id)
);
DO $$ DECLARE tab text; BEGIN FOREACH tab IN ARRAY ARRAY['customer_partner_settings','customer_partner_activity','customer_partner_reviews','customer_partner_inbound'] LOOP
 EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',tab); EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',tab);
 EXECUTE format('CREATE POLICY tenant_fence ON %I AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id())',tab);
 EXECUTE format('CREATE POLICY tenant_access ON %I USING(true) WITH CHECK(true)',tab);
END LOOP; END $$;
GRANT SELECT,INSERT,UPDATE ON customer_partner_settings,customer_partner_activity,customer_partner_inbound TO fsm_app_runtime;
GRANT SELECT ON customer_partner_settings,visits TO fsm_worker_runtime;
GRANT SELECT,UPDATE ON customer_partner_activity TO fsm_worker_runtime;
GRANT SELECT,INSERT,UPDATE ON customer_partner_reviews TO fsm_worker_runtime;
CREATE FUNCTION fsm.enqueue_customer_partner() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 IF TG_TABLE_NAME='audit_events' THEN
  IF NEW.object_type='client' AND NEW.event_type IN('client.created','client.edited','contact.edited') THEN
   INSERT INTO public.customer_partner_activity(tenant_id,connection_id,grant_id,client_id,contact_id,event_key,topic,occurred_at,due_at)
   SELECT s.tenant_id,s.connection_id,s.grant_id,p.client_id,p.id,NEW.id::text||'/'||p.id::text,'contact.sync',NEW.happened_at,NEW.happened_at
   FROM public.customer_partner_settings s JOIN public.connector_connections c ON(c.tenant_id,c.id,c.grant_id)=(s.tenant_id,s.connection_id,s.grant_id)
   JOIN public.contacts p ON(p.tenant_id,p.client_id)=(s.tenant_id,NEW.object_id) WHERE s.tenant_id=NEW.tenant_id AND c.provider_key='hatch' AND c.status='connected' AND s.enabled ON CONFLICT DO NOTHING;
  END IF;
 ELSIF NEW.topic='visit.completed' THEN
  INSERT INTO public.customer_partner_activity(tenant_id,connection_id,grant_id,client_id,visit_id,event_key,topic,occurred_at,due_at)
  SELECT s.tenant_id,s.connection_id,s.grant_id,j.client_id,v.id,v.id::text,'visit.completed',v.completed_at,date_trunc('hour',v.completed_at)+interval '1 hour'
  FROM public.customer_partner_settings s JOIN public.connector_connections c ON(c.tenant_id,c.id,c.grant_id)=(s.tenant_id,s.connection_id,s.grant_id)
  JOIN public.visits v ON(v.tenant_id,v.id)=(s.tenant_id,NEW.aggregate_id) JOIN public.jobs j ON(j.tenant_id,j.id)=(v.tenant_id,v.job_id)
  WHERE s.tenant_id=NEW.tenant_id AND c.provider_key='broadly' AND c.status='connected' AND s.enabled AND v.completed_at IS NOT NULL ON CONFLICT DO NOTHING;
 END IF; RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION fsm.enqueue_customer_partner() FROM PUBLIC;
CREATE TRIGGER customer_partner_activity_event AFTER INSERT ON audit_events FOR EACH ROW EXECUTE FUNCTION fsm.enqueue_customer_partner();
CREATE TRIGGER customer_partner_completed_visit AFTER INSERT ON outbox_events FOR EACH ROW EXECUTE FUNCTION fsm.enqueue_customer_partner();
GRANT DELETE ON customer_partner_reviews TO fsm_worker_runtime;

CREATE INDEX customer_partner_review_history ON customer_partner_reviews(tenant_id,connection_id,client_id,completed_at DESC);
