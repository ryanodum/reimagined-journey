ALTER TABLE booking_forms
  ADD COLUMN service_radius_miles numeric(6,2) CHECK (service_radius_miles > 0 AND service_radius_miles <= 250),
  ADD COLUMN service_center_lat double precision CHECK (service_center_lat BETWEEN -90 AND 90),
  ADD COLUMN service_center_lng double precision CHECK (service_center_lng BETWEEN -180 AND 180);

-- PostGIS buffers are geodetic, while booking forms store planar GeoJSON polygons.
-- Split a date-line crossing, and close a polar cap along the edge of the map.
CREATE FUNCTION fsm.booking_radius_polygon(lat double precision,lng double precision,miles double precision)
RETURNS geometry LANGUAGE plpgsql IMMUTABLE STRICT SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
  center geography := ST_SetSRID(ST_MakePoint(lng,lat),4326)::geography;
  meters double precision := miles*1609.344;
  boundary geometry := ST_Buffer(center,meters)::geometry;
  pole double precision := CASE WHEN lat>=0 THEN 90 ELSE -90 END;
  ring geometry[];
  first_point geometry;
  last_point geometry;
  seam_lat double precision;
BEGIN
  IF ST_DWithin(center,ST_SetSRID(ST_MakePoint(0,pole),4326)::geography,meters) THEN
    SELECT array_agg(point ORDER BY ST_X(point)) INTO ring FROM (
      SELECT DISTINCT ON (ST_X(geom)) ST_SetSRID(geom,0) AS point FROM ST_DumpPoints(boundary)
      ORDER BY ST_X(geom),ST_Y(geom)
    ) vertices;
    first_point := ring[1];
    last_point := ring[cardinality(ring)];
    seam_lat := ST_Y(last_point) + (ST_Y(first_point)-ST_Y(last_point)) *
      (180-ST_X(last_point))/nullif(360+ST_X(first_point)-ST_X(last_point),0);
    seam_lat := coalesce(seam_lat,ST_Y(last_point));
    boundary := ST_SetSRID(ST_MakePolygon(ST_MakeLine(
      ARRAY[ST_MakePoint(-180,seam_lat)] || ring ||
      ARRAY[ST_MakePoint(180,seam_lat),ST_MakePoint(180,pole),ST_MakePoint(-180,pole),ST_MakePoint(-180,seam_lat)]
    )),4326);
  ELSIF ST_XMax(boundary)-ST_XMin(boundary)>180 THEN
    boundary := ST_WrapX(ST_ShiftLongitude(boundary),180,-360);
  END IF;
  RETURN ST_Multi(boundary);
END $$;
REVOKE ALL ON FUNCTION fsm.booking_radius_polygon(double precision,double precision,double precision) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fsm.booking_radius_polygon(double precision,double precision,double precision) TO fsm_app_runtime;

ALTER TABLE quote_signatures
  ADD COLUMN signer_ip inet,
  ADD COLUMN signer_user_agent text CHECK (length(signer_user_agent) <= 512);
GRANT SELECT(signer_ip, signer_user_agent), INSERT(signer_ip, signer_user_agent)
  ON quote_signatures TO fsm_app_runtime;

-- Pending tickets already submitted to Expo retain their receipt lifecycle.
LOCK TABLE outbox_events IN SHARE ROW EXCLUSIVE MODE;
WITH pending AS (
  SELECT tenant_id,id,row_number() OVER (
    PARTITION BY tenant_id,payload->>'memberId',payload->>'jobId' ORDER BY recorded_at DESC,id DESC
  ) AS position FROM outbox_events
  WHERE topic='field_reschedule' AND published_at IS NULL AND dead_at IS NULL AND push_ticket IS NULL
)
UPDATE outbox_events e SET dead_at=now(),last_error_code='superseded'
FROM pending p WHERE (e.tenant_id,e.id)=(p.tenant_id,p.id) AND p.position>1;

CREATE UNIQUE INDEX queued_field_reschedule_per_job
  ON outbox_events(tenant_id,(payload->>'memberId'),(payload->>'jobId'))
  WHERE topic='field_reschedule' AND published_at IS NULL AND dead_at IS NULL AND push_ticket IS NULL;

CREATE UNIQUE INDEX field_lead_alert_per_device
  ON outbox_events(tenant_id,(payload->>'requestId'),(payload->>'deviceId')) WHERE topic='field_lead';
CREATE OR REPLACE VIEW fsm.field_dispatch_jobs WITH(security_barrier=true) AS
  SELECT * FROM public.outbox_events WHERE tenant_id=fsm.tenant_id()
    AND topic IN ('field_dispatch','field_reschedule','field_lead') WITH LOCAL CHECK OPTION;
CREATE INDEX field_lead_due ON outbox_events(tenant_id,next_attempt_at,id)
  WHERE topic='field_lead' AND published_at IS NULL AND dead_at IS NULL;
