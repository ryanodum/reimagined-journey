ALTER TABLE marketplace_provider_listings DROP CONSTRAINT marketplace_provider_listings_feature_id_check;
ALTER TABLE marketplace_provider_listings ADD CHECK(feature_id~'^AP-[0-9]{3}$' OR feature_id='GAP-002');
INSERT INTO marketplace_provider_listings(provider_key,display_name,feature_id,allowed_regions,connect_route,published_at) VALUES
 ('home_depot','The Home Depot','AP-134',ARRAY['US'],'/integrations/home_depot',now()),
 ('ply','Ply','GAP-002',ARRAY[]::text[],'/integrations/ply',now());
INSERT INTO oauth_apps(developer_id,slug,display_name,visibility,allowed_scopes,redirect_uris,reviewed_at)
 SELECT id,'rail-'||k,label,'published',scopes,ARRAY[]::text[],now() FROM identities CROSS JOIN (VALUES
 ('home_depot','The Home Depot',ARRAY['materials:read','quote:write']),
 ('ply','Ply',ARRAY['materials:read','quote:write','stock:reserve','stock:receive'])
 ) AS v(k,label,scopes) WHERE email='provider-registry@fieldwork.invalid';
CREATE TABLE supplier_buying_locations(
 tenant_id uuid PRIMARY KEY REFERENCES tenants(id), address text NOT NULL CHECK(length(address) BETWEEN 3 AND 600),
 point geography(Point,4326) NOT NULL,updated_by uuid NOT NULL,updated_at timestamptz NOT NULL DEFAULT now(),
 FOREIGN KEY(tenant_id,updated_by) REFERENCES members(tenant_id,id)
);
ALTER TABLE supplier_offers ADD COLUMN catalog_active boolean NOT NULL DEFAULT true;
ALTER TABLE supplier_offers ADD COLUMN location_kind text NOT NULL DEFAULT 'store' CHECK(location_kind IN('store','warehouse','truck','online'));
ALTER TABLE supplier_offers ADD COLUMN stock_reserved numeric(14,4) NOT NULL DEFAULT 0 CHECK(stock_reserved>=0);
ALTER TABLE supplier_offers ADD CHECK(on_hand>=0 AND unit_price_minor>=0);
CREATE INDEX supplier_geo ON supplier_offers USING gist(store_location);
CREATE INDEX supplier_catalog ON supplier_offers(tenant_id,connection_id,supplier_sku) WHERE catalog_active;
-- Draft line editing rewrites lines with stable UUIDs. Keep the original provider snapshot
-- across that rewrite and require the same quote and line when it becomes a job.
CREATE TABLE supplier_quote_lines(
 tenant_id uuid NOT NULL,quote_id uuid NOT NULL,line_id uuid NOT NULL,offer_id uuid NOT NULL,sku text NOT NULL,
 unit_price_minor bigint NOT NULL,source_location text NOT NULL,source_kind text NOT NULL,observed_at timestamptz NOT NULL,
 PRIMARY KEY(tenant_id,quote_id,line_id),FOREIGN KEY(tenant_id,quote_id) REFERENCES quotes(tenant_id,id),
 FOREIGN KEY(tenant_id,offer_id) REFERENCES supplier_offers(tenant_id,id)
);
CREATE TABLE supplier_commands(
 tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL,member_id uuid NOT NULL,operation text NOT NULL,
 fingerprint bytea NOT NULL,result jsonb NOT NULL,PRIMARY KEY(tenant_id,id),FOREIGN KEY(tenant_id,member_id) REFERENCES members(tenant_id,id)
);
ALTER TABLE material_reservations DROP CONSTRAINT material_reservations_tenant_id_offer_id_job_id_key;
ALTER TABLE material_reservations ADD COLUMN job_line_id uuid,ADD FOREIGN KEY(tenant_id,job_line_id) REFERENCES job_lines(tenant_id,id),ADD UNIQUE(tenant_id,job_line_id);
CREATE TABLE supplier_sim_movements(
 tenant_id uuid NOT NULL,command_id uuid NOT NULL,offer_id uuid NOT NULL,kind text NOT NULL CHECK(kind IN('reserve','release','consume','receive')),
 quantity numeric(14,4) NOT NULL CHECK(quantity>0),accepted boolean NOT NULL,PRIMARY KEY(tenant_id,command_id),
 FOREIGN KEY(tenant_id,offer_id) REFERENCES supplier_offers(tenant_id,id)
);
DO $$ DECLARE tab text;BEGIN
 FOREACH tab IN ARRAY ARRAY['supplier_buying_locations','supplier_quote_lines','supplier_commands','supplier_sim_movements'] LOOP
 EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',tab);EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',tab);
 EXECUTE format('CREATE POLICY tenant_fence ON %I AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id())',tab);
 EXECUTE format('CREATE POLICY tenant_access ON %I USING(true) WITH CHECK(true)',tab);
 END LOOP;END $$;
GRANT SELECT,INSERT,UPDATE ON supplier_buying_locations,supplier_offers,material_reservations,purchase_orders,purchase_order_lines TO fsm_app_runtime,fsm_worker_runtime;
GRANT SELECT,INSERT ON supplier_quote_lines,supplier_commands,supplier_sim_movements,stock_receipts TO fsm_app_runtime,fsm_worker_runtime;
CREATE FUNCTION fsm.reserve_booked_material() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE rec record;work uuid := gen_random_uuid();inputs jsonb;
BEGIN
 SELECT o.id,o.connection_id,c.member_id INTO rec FROM public.jobs j JOIN public.supplier_quote_lines l ON (l.tenant_id,l.quote_id,l.line_id)=(j.tenant_id,j.quote_id,NEW.source_quote_line_id)
 JOIN public.supplier_offers o ON(o.tenant_id,o.id)=(l.tenant_id,l.offer_id)
 JOIN public.connector_connections c ON(c.tenant_id,c.id)=(o.tenant_id,o.connection_id)
 WHERE j.tenant_id=NEW.tenant_id AND j.id=NEW.job_id AND c.provider_key='ply' AND c.status='connected';
 IF NOT FOUND THEN RETURN NEW;END IF;
 INSERT INTO public.material_reservations(tenant_id,id,offer_id,job_id,job_line_id,quantity,state)
 VALUES(NEW.tenant_id,work,rec.id,NEW.job_id,NEW.id,NEW.quantity,'pending');
 inputs=jsonb_build_object('reservationId',work,'sourceId',NEW.job_id);
 INSERT INTO public.connector_jobs(tenant_id,id,connection_id,operation,idempotency_key,payload_ref,run_at,status)
 VALUES(NEW.tenant_id,work,rec.connection_id,'ply.reserve',NEW.id::text,work::text,now(),'ready');
 INSERT INTO public.provider_operations(tenant_id,id,connection_id,member_id,inputs,input_hash)
 VALUES(NEW.tenant_id,work,rec.connection_id,rec.member_id,inputs,public.digest(inputs::text,'sha256'));
 RETURN NEW;END $$;
REVOKE ALL ON FUNCTION fsm.reserve_booked_material() FROM PUBLIC;
CREATE TRIGGER reserve_material_on_booking AFTER INSERT ON job_lines FOR EACH ROW WHEN(NEW.source_quote_line_id IS NOT NULL) EXECUTE FUNCTION fsm.reserve_booked_material();
