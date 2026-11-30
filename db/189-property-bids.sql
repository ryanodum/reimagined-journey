INSERT INTO marketplace_provider_listings(provider_key,display_name,feature_id,allowed_regions,connect_route,published_at) VALUES
 ('eagleview','EagleView roof measurements','AP-119',ARRAY['US','CA'],'/integrations/eagleview',now()),
 ('responsibid','ResponsiBid and CrewCal','AP-124',ARRAY['US','CA','GB','AU'],'/integrations/responsibid',now());
INSERT INTO oauth_apps(developer_id,slug,display_name,visibility,allowed_scopes,redirect_uris,reviewed_at)
 SELECT i.id,'rail-'||p.key,p.name,'published',p.scopes,ARRAY[]::text[],now() FROM identities i CROSS JOIN(VALUES
 ('eagleview','EagleView',ARRAY['roof:order','roof:read']),('responsibid','ResponsiBid',ARRAY['bid:import','contact:sync','crew:schedule']))p(key,name,scopes)
 WHERE i.email='provider-registry@fieldwork.invalid';
CREATE TABLE roof_orders(
 tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL DEFAULT gen_random_uuid(),connection_id uuid NOT NULL,
 property_id uuid NOT NULL,property_revision integer NOT NULL,requested_by uuid NOT NULL,consented_by uuid,
 address jsonb NOT NULL,product integer NOT NULL CHECK(product>0),delivery integer NOT NULL CHECK(delivery>0),
 currency char(3) NOT NULL,price_min_minor bigint NOT NULL CHECK(price_min_minor>=0),
 price_max_minor bigint NOT NULL CHECK(price_max_minor>=price_min_minor),expires_at timestamptz NOT NULL,
 phase text NOT NULL DEFAULT 'estimate' CHECK(phase IN('estimate','ready','sending','unknown','ordered','complete','stale','failed')),
 consented_at timestamptz,report_ref text,provider_status text,roof_data jsonb NOT NULL DEFAULT '{}',
 check_after timestamptz NOT NULL DEFAULT now(),created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(tenant_id,id),UNIQUE(tenant_id,connection_id,report_ref),
 FOREIGN KEY(tenant_id,connection_id) REFERENCES connector_connections(tenant_id,id),FOREIGN KEY(tenant_id,property_id) REFERENCES properties(tenant_id,id),
 FOREIGN KEY(tenant_id,requested_by) REFERENCES members(tenant_id,id),FOREIGN KEY(tenant_id,consented_by) REFERENCES members(tenant_id,id));
CREATE INDEX due_roof_orders ON roof_orders(tenant_id,check_after) WHERE phase IN('ready','ordered','sending');
CREATE TABLE responsibid_feeds(
 tenant_id uuid NOT NULL REFERENCES tenants(id),connection_id uuid NOT NULL,token_hash bytea NOT NULL,rotated_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(tenant_id,connection_id),FOREIGN KEY(tenant_id,connection_id) REFERENCES connector_connections(tenant_id,id));
CREATE TABLE responsibid_bids(
 tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL DEFAULT gen_random_uuid(),connection_id uuid NOT NULL,bid_ref text NOT NULL,
 remote_contact text NOT NULL,remote_property text NOT NULL,payload jsonb NOT NULL,content_hash bytea NOT NULL,
 version integer NOT NULL DEFAULT 1,job_id uuid,received_at timestamptz NOT NULL DEFAULT now(),transferred_at timestamptz,
 PRIMARY KEY(tenant_id,id),UNIQUE(tenant_id,connection_id,bid_ref),FOREIGN KEY(tenant_id,connection_id) REFERENCES connector_connections(tenant_id,id),
 FOREIGN KEY(tenant_id,job_id) REFERENCES jobs(tenant_id,id));
CREATE TABLE responsibid_contact_links(
 tenant_id uuid NOT NULL REFERENCES tenants(id),connection_id uuid NOT NULL,remote_contact text NOT NULL,
 contact_id uuid NOT NULL,local_hash bytea NOT NULL,remote_hash bytea NOT NULL,linked_by uuid NOT NULL,
 PRIMARY KEY(tenant_id,connection_id,remote_contact),UNIQUE(tenant_id,connection_id,contact_id),
 FOREIGN KEY(tenant_id,connection_id) REFERENCES connector_connections(tenant_id,id),
 FOREIGN KEY(tenant_id,contact_id) REFERENCES contacts(tenant_id,id),FOREIGN KEY(tenant_id,linked_by) REFERENCES members(tenant_id,id));
DO $$ DECLARE tab text;BEGIN FOREACH tab IN ARRAY ARRAY['roof_orders','responsibid_feeds','responsibid_bids','responsibid_contact_links'] LOOP
 EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',tab);EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',tab);
 EXECUTE format('CREATE POLICY tenant_fence ON %I AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id())',tab);
 EXECUTE format('CREATE POLICY tenant_access ON %I USING(true) WITH CHECK(true)',tab);END LOOP;END $$;
GRANT SELECT,INSERT,UPDATE ON roof_orders,responsibid_feeds,responsibid_bids,responsibid_contact_links TO fsm_app_runtime;
GRANT SELECT,UPDATE ON roof_orders TO fsm_worker_runtime;
GRANT SELECT,INSERT ON property_measurements TO fsm_worker_runtime;
ALTER TABLE responsibid_contact_links ADD COLUMN last_error text,ADD COLUMN next_attempt_at timestamptz NOT NULL DEFAULT now();
GRANT SELECT ON responsibid_contact_links TO fsm_worker_runtime;
GRANT UPDATE(local_hash,remote_hash,last_error,next_attempt_at) ON responsibid_contact_links TO fsm_worker_runtime;
ALTER TABLE responsibid_contact_links ADD COLUMN outbound_due boolean NOT NULL DEFAULT false;
CREATE INDEX responsibid_outbound_due ON responsibid_contact_links(tenant_id,next_attempt_at) WHERE outbound_due AND last_error IS NULL;
GRANT UPDATE(outbound_due) ON responsibid_contact_links TO fsm_worker_runtime;
CREATE FUNCTION fsm.flag_responsibid_contact() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE t uuid; k uuid;
BEGIN
 IF TG_TABLE_NAME='contacts' THEN t:=NEW.tenant_id;k:=NEW.id;
 ELSIF TG_OP='DELETE' THEN t:=OLD.tenant_id;k:=OLD.contact_id;
 ELSE t:=NEW.tenant_id;k:=NEW.contact_id; END IF;
 UPDATE responsibid_contact_links SET outbound_due=true,next_attempt_at=now() WHERE tenant_id=t AND contact_id=k;
 RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION fsm.flag_responsibid_contact() FROM PUBLIC;
CREATE TRIGGER track_responsibid_name AFTER UPDATE OF display_name ON contacts FOR EACH ROW EXECUTE FUNCTION fsm.flag_responsibid_contact();
CREATE TRIGGER track_responsibid_channel AFTER INSERT OR UPDATE OR DELETE ON contact_methods FOR EACH ROW EXECUTE FUNCTION fsm.flag_responsibid_contact();
CREATE FUNCTION fsm.lock_roof_order_property(account_id uuid,order_id uuid) RETURNS integer
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,public,fsm AS $$
 SELECT p.revision FROM roof_orders r JOIN properties p ON(p.tenant_id,p.id)=(r.tenant_id,r.property_id)
 WHERE r.tenant_id=account_id AND account_id=fsm.tenant_id() AND r.id=order_id AND r.phase IN('sending','ordered')
 AND p.merged_into IS NULL FOR SHARE OF p
$$;
REVOKE ALL ON FUNCTION fsm.lock_roof_order_property(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fsm.lock_roof_order_property(uuid,uuid) TO fsm_worker_runtime;
ALTER TABLE property_measurements ADD COLUMN eagleview_order_id uuid,
 ADD FOREIGN KEY(tenant_id,eagleview_order_id) REFERENCES roof_orders(tenant_id,id),
 DROP CONSTRAINT measurement_field_provenance,
 ADD CONSTRAINT measurement_field_provenance CHECK(
 field_value_id IS NOT NULL OR (source LIKE 'deep_lawn/%' AND unit='sq_ft' AND kind='area' AND custom_field_key IN('lawn','building','driveway','walkway')) OR
 (eagleview_order_id IS NOT NULL AND source ~ '^eagleview/[0-9]+$' AND
  ((custom_field_key='roof_area' AND kind='area' AND unit='sq_ft') OR
   (custom_field_key IN('ridge_length','valley_length','eave_length','rake_length') AND kind='distance' AND unit='ft'))));
CREATE UNIQUE INDEX eagleview_value_per_report ON property_measurements(tenant_id,eagleview_order_id,custom_field_key) WHERE eagleview_order_id IS NOT NULL;
CREATE TABLE responsibid_receipts(
 tenant_id uuid NOT NULL REFERENCES tenants(id),bid_id uuid NOT NULL,payload_hash bytea NOT NULL,received_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(tenant_id,bid_id,payload_hash),FOREIGN KEY(tenant_id,bid_id) REFERENCES responsibid_bids(tenant_id,id));
ALTER TABLE responsibid_receipts ENABLE ROW LEVEL SECURITY;ALTER TABLE responsibid_receipts FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON responsibid_receipts AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
CREATE POLICY tenant_access ON responsibid_receipts USING(true) WITH CHECK(true);
GRANT SELECT,INSERT ON responsibid_receipts TO fsm_app_runtime;
