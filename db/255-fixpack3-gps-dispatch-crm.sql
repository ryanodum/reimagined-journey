ALTER TABLE properties ADD COLUMN archived_at timestamptz;
ALTER TABLE clients ADD COLUMN business_unit_id uuid, ADD FOREIGN KEY(tenant_id,business_unit_id) REFERENCES business_units(tenant_id,id);
GRANT UPDATE(business_unit_id) ON clients TO fsm_app_runtime;
ALTER TABLE tenants ADD COLUMN route_depot geography(Point,4326), ADD COLUMN route_depot_address text;
GRANT UPDATE(route_depot,route_depot_address) ON tenants TO fsm_app_runtime;
ALTER TABLE property_equipment ALTER COLUMN serial_number DROP NOT NULL,
 DROP CONSTRAINT property_equipment_tenant_id_property_id_serial_number_key;
CREATE UNIQUE INDEX property_equipment_serial ON property_equipment(tenant_id,property_id,serial_number)
 WHERE serial_number IS NOT NULL;

CREATE TABLE member_live_locations (
 tenant_id uuid NOT NULL REFERENCES tenants(id), member_id uuid NOT NULL,
 latitude double precision NOT NULL CHECK(latitude BETWEEN -90 AND 90),
 longitude double precision NOT NULL CHECK(longitude BETWEEN -180 AND 180),
 heading_deg double precision CHECK(heading_deg>=0 AND heading_deg<360),
 speed_mps double precision CHECK(speed_mps>=0 AND speed_mps<'Infinity'),
 accuracy_meters double precision CHECK(accuracy_meters>=0 AND accuracy_meters<'Infinity'),
 source text NOT NULL CHECK(source IN ('mobile_gps','telematics')),
 observed_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(tenant_id,member_id), FOREIGN KEY(tenant_id,member_id) REFERENCES members(tenant_id,id)
);
CREATE TABLE visit_arrival_shares (
 tenant_id uuid NOT NULL REFERENCES tenants(id), id uuid NOT NULL DEFAULT gen_random_uuid(),
 visit_id uuid NOT NULL, member_id uuid NOT NULL, schedule_revision bigint NOT NULL,
 token_digest bytea NOT NULL UNIQUE, eta_minutes integer NOT NULL CHECK(eta_minutes>0),
 expires_at timestamptz NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(tenant_id,id), FOREIGN KEY(tenant_id,visit_id) REFERENCES visits(tenant_id,id),
 FOREIGN KEY(tenant_id,member_id) REFERENCES members(tenant_id,id)
);
DO $$
DECLARE rel text;
BEGIN
 FOREACH rel IN ARRAY ARRAY['member_live_locations','visit_arrival_shares'] LOOP
  EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',rel);
  EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',rel);
  EXECUTE format('CREATE POLICY tenant_fence ON %I AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id())',rel);
  EXECUTE format('CREATE POLICY tenant_access ON %I USING(true) WITH CHECK(true)',rel);
 END LOOP;
END $$;
GRANT SELECT,INSERT,UPDATE ON member_live_locations TO fsm_app_runtime;
GRANT SELECT,INSERT ON visit_arrival_shares TO fsm_app_runtime;
ALTER TABLE appointment_notices DROP CONSTRAINT appointment_notices_eta_minutes_check,
 ALTER COLUMN eta_minutes TYPE integer, ADD CHECK(eta_minutes>0);
ALTER TABLE communication_settings DROP CONSTRAINT communication_settings_last_eta_minutes_check,
 ALTER COLUMN last_eta_minutes TYPE integer, ADD CHECK(last_eta_minutes>0);

-- Both the public token and the staff preview use the freshest eligible observation.
CREATE FUNCTION fsm.technician_position(t uuid,m uuid)
RETURNS TABLE(latitude float8,longitude float8,motion text,observed_at timestamptz)
LANGUAGE sql STABLE SET search_path=pg_catalog,public,pg_temp AS $$
 SELECT * FROM (
  SELECT l.latitude,l.longitude,CASE WHEN speed_mps>0 THEN 'moving' ELSE 'located' END,l.observed_at
    FROM member_live_locations l WHERE (tenant_id,member_id)=(t,m)
  UNION ALL SELECT ST_Y(w.point),ST_X(w.point),w.kind,w.observed_at FROM field_waypoints w
    WHERE (w.tenant_id,w.member_id)=(t,m)
  UNION ALL SELECT ST_Y(f.point::geometry),ST_X(f.point::geometry),f.motion_state,f.observed_at
    FROM provider_member_links l JOIN connector_connections c ON(c.tenant_id,c.id)=(l.tenant_id,l.connection_id)
    JOIN oauth_grants g ON(g.tenant_id,g.id)=(c.tenant_id,c.grant_id) AND g.revoked_at IS NULL
    JOIN fleet_positions f ON(f.tenant_id,f.connection_id,f.vehicle_key)=(l.tenant_id,l.connection_id,l.external_key)
    JOIN members author ON(author.tenant_id,author.id)=(c.tenant_id,c.member_id) AND author.state='active'
    JOIN tenants org ON org.id=c.tenant_id AND org.access_state='open'
    JOIN subscriptions sub ON sub.tenant_id=org.id AND sub.valid_during @> now()
    WHERE (l.tenant_id,l.member_id)=(t,m) AND c.status='connected' AND 'fleet:read'=ANY(c.authorization_scopes)
      AND coalesce(sub.custom_base_plan,sub.plan) IN ('Connect','Grow','Plus')
      AND (sub.state='paid' OR (sub.state='trial' AND sub.plan='Grow' AND upper(sub.valid_during)-lower(sub.valid_during)<=interval '14 days'))
      AND ((c.provider_key IN ('fleetsharp','azuga') AND org.country IN ('US','CA'))
        OR (c.provider_key='force' AND org.country='US' AND sub.state='paid' AND 'arrival:share'=ANY(c.authorization_scopes)))
 ) observation WHERE observed_at BETWEEN now()-interval '15 minutes' AND now()+interval '30 seconds'
 ORDER BY observed_at DESC LIMIT 1
$$;
REVOKE ALL ON FUNCTION fsm.technician_position(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fsm.technician_position(uuid,uuid) TO fsm_app_runtime;

CREATE OR REPLACE FUNCTION fsm.arrival_status(token bytea) RETURNS TABLE(latitude float8,longitude float8,motion text,"observedAt" timestamptz,
 "expiresAt" timestamptz,"etaMinutes" integer,technician jsonb,destination jsonb,"arrivalWindowMinutes" integer,"scheduledStart" timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
 WITH share AS (
   SELECT a.tenant_id,a.visit_id,a.member_id,live.* FROM fsm.live_arrival(token) live
   JOIN provider_arrival_shares a ON a.token_digest=token
   UNION ALL
   SELECT a.tenant_id,a.visit_id,a.member_id,l.latitude,l.longitude,l.motion,l.observed_at,a.expires_at,a.eta_minutes
   FROM visit_arrival_shares a JOIN tenants t ON t.id=a.tenant_id AND t.access_state='open'
   JOIN visits v ON(v.tenant_id,v.id)=(a.tenant_id,a.visit_id)
   JOIN schedule_items s ON(s.tenant_id,s.id,s.version)=(a.tenant_id,v.schedule_item_id,a.schedule_revision) AND s.state='open'
   JOIN schedule_assignments sa ON(sa.tenant_id,sa.schedule_item_id,sa.member_id)=(s.tenant_id,s.id,a.member_id)
   CROSS JOIN LATERAL fsm.technician_position(a.tenant_id,a.member_id) l
   WHERE a.token_digest=token AND a.expires_at>now()
 )
 SELECT a.latitude,a.longitude,a.motion,a."observedAt",a."expiresAt",a."etaMinutes",jsonb_build_object('displayName',m.display_name,'bio',m.technician_bio,'photoRef',asset.id,
   'avatarUrl',CASE WHEN asset.id IS NOT NULL AND m.avatar_preview IS NOT NULL THEN 'data:image/jpeg;base64,'||replace(encode(m.avatar_preview,'base64'),E'\n','') END),
   CASE WHEN p.location IS NOT NULL THEN jsonb_build_object('latitude',ST_Y(p.location::geometry),'longitude',ST_X(p.location::geometry)) END,
   coalesce(j.arrival_window_minutes,fs.arrival_window_minutes),s.starts_at
 FROM share a
 JOIN members m ON(m.tenant_id,m.id)=(a.tenant_id,a.member_id) AND m.state='active'
 JOIN visits v ON(v.tenant_id,v.id)=(a.tenant_id,a.visit_id) JOIN jobs j ON(j.tenant_id,j.id)=(v.tenant_id,v.job_id)
 JOIN schedule_items s ON(s.tenant_id,s.id)=(v.tenant_id,v.schedule_item_id)
 JOIN properties p ON(p.tenant_id,p.id)=(j.tenant_id,j.property_id)
 LEFT JOIN field_settings fs ON fs.tenant_id=a.tenant_id
 LEFT JOIN media_assets asset ON(asset.tenant_id,asset.id)=(m.tenant_id,m.avatar_asset_id) AND asset.scan_state='ready' AND asset.mime_type IN ('image/png','image/jpeg','image/webp')

$$;
REVOKE ALL ON FUNCTION fsm.arrival_status(bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fsm.arrival_status(bytea) TO fsm_app_runtime;

CREATE OR REPLACE FUNCTION fsm.reverse_invoice_commissions() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,public,pg_temp SET fsm.tenant_id='' AS $$
DECLARE entry uuid;
BEGIN
 PERFORM set_config('fsm.tenant_id',NEW.tenant_id::text,true);
 FOR entry IN UPDATE commission_entries e SET status='void',pay_period_id=NULL,updated_at=now()
   WHERE e.tenant_id=NEW.tenant_id AND e.status IN ('pending','approved') AND
    (e.invoice_id=NEW.id OR (e.invoice_id IS NULL AND EXISTS (
      SELECT FROM invoice_sources s WHERE (s.tenant_id,s.invoice_id,s.job_id)=(e.tenant_id,NEW.id,e.job_id))))
   RETURNING e.id LOOP
   DELETE FROM payroll_extras WHERE tenant_id=NEW.tenant_id AND source_id=entry AND kind='commission' AND paid_at IS NULL;
 END LOOP;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION fsm.reverse_invoice_commissions() FROM PUBLIC;
