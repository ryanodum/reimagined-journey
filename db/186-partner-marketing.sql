INSERT INTO marketplace_provider_listings(provider_key,display_name,feature_id,allowed_regions,connect_route,published_at) VALUES
 ('sendjim','SendJim','AP-131',ARRAY['US'],'/integrations/sendjim',now()),
 ('nicejob','NiceJob Reviews and Referrals','AP-132','{}','/integrations/nicejob',now()),
 ('nicejob_sites','NiceJob Sites','AP-133','{}','/integrations/nicejob_sites',now());
INSERT INTO oauth_apps(developer_id,slug,display_name,visibility,allowed_scopes,redirect_uris,reviewed_at)
 SELECT id,'rail-'||k,label,'published',scopes,ARRAY[]::text[],now() FROM identities CROSS JOIN (VALUES
 ('sendjim','SendJim',ARRAY['contact:sync','mail:send']),('nicejob','NiceJob Reviews and Referrals',ARRAY['reviews:enroll']),
 ('nicejob_sites','NiceJob Sites',ARRAY['lead:ingest'])) v(k,label,scopes) WHERE email='provider-registry@fieldwork.invalid';
CREATE UNIQUE INDEX active_partner_marketing ON connector_connections(tenant_id,provider_key) WHERE provider_key IN('sendjim','nicejob','nicejob_sites') AND status<>'disconnected';
CREATE TABLE partner_marketing_rules(
 tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL DEFAULT gen_random_uuid(),connection_id uuid NOT NULL,grant_id uuid NOT NULL,member_id uuid NOT NULL,
 topic text NOT NULL CHECK(topic IN('client.changed','job.closed','payment.settled')),action text NOT NULL CHECK(action IN('contact','customer_mail','neighbor_mail','review')),
 template text NOT NULL DEFAULT '' CHECK(length(template)<=200),recipient_count integer NOT NULL DEFAULT 1 CHECK(recipient_count BETWEEN 1 AND 100),
 active boolean NOT NULL DEFAULT true,PRIMARY KEY(tenant_id,id),UNIQUE(tenant_id,connection_id,topic,action),
 FOREIGN KEY(tenant_id,connection_id) REFERENCES connector_connections(tenant_id,id),FOREIGN KEY(tenant_id,grant_id) REFERENCES oauth_grants(tenant_id,id),FOREIGN KEY(tenant_id,member_id) REFERENCES members(tenant_id,id)
);
CREATE TABLE partner_marketing_deliveries(
 tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL DEFAULT gen_random_uuid(),rule_id uuid NOT NULL,connection_id uuid NOT NULL,grant_id uuid NOT NULL,source_id uuid NOT NULL,event_key uuid NOT NULL,contact_id uuid,
 state text NOT NULL DEFAULT 'queued' CHECK(state IN('queued','dispatching','accepted','enrolled','simulated','review','blocked')),detail text,receipt text,member_id uuid NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),claimed_at timestamptz,campaign text NOT NULL,recipient_count integer NOT NULL,
 PRIMARY KEY(tenant_id,id),UNIQUE NULLS NOT DISTINCT(tenant_id,rule_id,event_key,contact_id),FOREIGN KEY(tenant_id,rule_id) REFERENCES partner_marketing_rules(tenant_id,id),FOREIGN KEY(tenant_id,contact_id) REFERENCES contacts(tenant_id,id),
 FOREIGN KEY(tenant_id,grant_id) REFERENCES oauth_grants(tenant_id,id), FOREIGN KEY(tenant_id,member_id) REFERENCES members(tenant_id,id),
 FOREIGN KEY(tenant_id,connection_id) REFERENCES connector_connections(tenant_id,id)
);
CREATE INDEX partner_marketing_due ON partner_marketing_deliveries(tenant_id,created_at,id) WHERE state='queued';
CREATE TABLE nicejob_site_forms(
 tenant_id uuid NOT NULL REFERENCES tenants(id),connection_id uuid NOT NULL,grant_id uuid NOT NULL,site_origin text NOT NULL,token uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),PRIMARY KEY(tenant_id,connection_id),
 FOREIGN KEY(tenant_id,connection_id) REFERENCES connector_connections(tenant_id,id),FOREIGN KEY(tenant_id,grant_id) REFERENCES oauth_grants(tenant_id,id)
);
DO $$ DECLARE tab text; BEGIN FOREACH tab IN ARRAY ARRAY['partner_marketing_rules','partner_marketing_deliveries','nicejob_site_forms'] LOOP
 EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',tab); EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',tab);
 EXECUTE format('CREATE POLICY tenant_fence ON %I AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id())',tab);
 EXECUTE format('CREATE POLICY tenant_access ON %I USING(true) WITH CHECK(true)',tab);
END LOOP; END $$;
GRANT SELECT,INSERT,UPDATE ON partner_marketing_rules,nicejob_site_forms TO fsm_app_runtime;
GRANT SELECT,INSERT ON partner_marketing_deliveries TO fsm_app_runtime;
GRANT SELECT ON partner_marketing_rules,channel_suppressions,contacts,contact_methods,clients,properties,jobs,payments,payment_allocations,invoices,provider_sim_objects TO fsm_worker_runtime;
GRANT SELECT,UPDATE ON partner_marketing_deliveries TO fsm_worker_runtime;
CREATE FUNCTION fsm.nicejob_form_binding(token_id uuid) RETURNS TABLE(tenant uuid,connection uuid,origin text) LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT s.tenant_id,s.connection_id,s.site_origin FROM public.nicejob_site_forms s
 JOIN public.connector_connections c ON(c.tenant_id,c.id,c.grant_id)=(s.tenant_id,s.connection_id,s.grant_id)
 JOIN public.oauth_grants g ON(g.tenant_id,g.id)=(c.tenant_id,c.grant_id)
 JOIN public.members m ON(m.tenant_id,m.id)=(c.tenant_id,g.member_id)
 WHERE s.token=token_id AND c.status='connected' AND g.revoked_at IS NULL AND m.state='active'
$$;
REVOKE ALL ON FUNCTION fsm.nicejob_form_binding(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fsm.nicejob_form_binding(uuid) TO fsm_app_runtime;
CREATE FUNCTION fsm.partner_marketing_event() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE event_topic text;source uuid;event uuid;
BEGIN
 IF TG_TABLE_NAME='audit_events' THEN
   IF NEW.object_type<>'client' OR NEW.event_type NOT IN ('client.created','client.edited','contact.edited') THEN RETURN NULL; END IF;
   event_topic='client.changed';source=NEW.object_id;event=NEW.id;
 ELSE
   event_topic=NEW.topic;
   IF event_topic NOT IN('payment.settled','job.closed') THEN RETURN NULL; END IF;
   source=COALESCE((NEW.payload->>CASE WHEN event_topic='payment.settled' THEN 'paymentId' ELSE 'jobId' END)::uuid,NEW.aggregate_id);event=source;
 END IF;
 INSERT INTO public.partner_marketing_deliveries(tenant_id,rule_id,connection_id,grant_id,source_id,event_key,member_id,campaign,recipient_count,contact_id)
 SELECT r.tenant_id,r.id,r.connection_id,r.grant_id,source,event,r.member_id,r.template,r.recipient_count,p.id
 FROM public.partner_marketing_rules r JOIN public.connector_connections c ON(c.tenant_id,c.id,c.grant_id)=(r.tenant_id,r.connection_id,r.grant_id)
 JOIN public.oauth_grants g ON(g.tenant_id,g.id)=(r.tenant_id,r.grant_id)
 LEFT JOIN public.contacts p ON r.action='contact' AND(p.tenant_id,p.client_id)=(r.tenant_id,source)
 WHERE (r.action<>'contact' OR p.id IS NOT NULL) AND r.tenant_id=NEW.tenant_id AND r.topic=event_topic AND r.active AND c.status='connected' AND g.revoked_at IS NULL
 ON CONFLICT(tenant_id,rule_id,event_key,contact_id) DO NOTHING; RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION fsm.partner_marketing_event() FROM PUBLIC;
CREATE TRIGGER partner_mail_after_crm AFTER INSERT ON audit_events FOR EACH ROW EXECUTE FUNCTION fsm.partner_marketing_event();
CREATE TRIGGER partner_campaign_after_work AFTER INSERT ON outbox_events FOR EACH ROW EXECUTE FUNCTION fsm.partner_marketing_event();
ALTER TABLE nicejob_site_forms ADD COLUMN bucket_minute timestamptz,ADD COLUMN bucket_count integer NOT NULL DEFAULT 0;
CREATE TABLE partner_person_mappings(
 tenant_id uuid NOT NULL REFERENCES tenants(id),connection_id uuid NOT NULL,contact_id uuid NOT NULL,external_id text NOT NULL,
 PRIMARY KEY(tenant_id,connection_id,contact_id),FOREIGN KEY(tenant_id,connection_id) REFERENCES connector_connections(tenant_id,id),FOREIGN KEY(tenant_id,contact_id) REFERENCES contacts(tenant_id,id)
);
ALTER TABLE partner_person_mappings ENABLE ROW LEVEL SECURITY;ALTER TABLE partner_person_mappings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON partner_person_mappings AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
CREATE POLICY tenant_access ON partner_person_mappings USING(true) WITH CHECK(true);
GRANT SELECT,INSERT,UPDATE ON partner_person_mappings TO fsm_worker_runtime;
