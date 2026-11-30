ALTER TABLE field_terminal_devices
 ADD COLUMN gateway_id uuid,
 ADD COLUMN revision integer NOT NULL DEFAULT 1 CHECK (revision>0),
 ADD COLUMN enrolled_by uuid,
 ADD FOREIGN KEY(tenant_id,gateway_id) REFERENCES payment_gateways(tenant_id,id),
 ADD FOREIGN KEY(tenant_id,enrolled_by) REFERENCES members(tenant_id,id);
-- A legacy device with a collection history can be bound to the merchant that actually processed its work.
UPDATE field_terminal_devices d SET gateway_id=h.gateway
FROM (SELECT tenant_id,device_id,(array_agg(DISTINCT gateway_id))[1] AS gateway
      FROM field_terminal_collections GROUP BY tenant_id,device_id HAVING count(DISTINCT gateway_id)=1) h
WHERE (d.tenant_id,d.device_id)=(h.tenant_id,h.device_id);
-- Unverified legacy devices re-enter the normal enrollment flow. Their collection history is retained.
UPDATE field_terminal_devices SET approved=false WHERE gateway_id IS NULL OR location_ref IS NULL;
ALTER TABLE field_terminal_devices ADD CONSTRAINT verified_terminal_registration
 CHECK(NOT approved OR (gateway_id IS NOT NULL AND location_ref IS NOT NULL));

CREATE FUNCTION fsm.protect_terminal_enrollment() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW IS DISTINCT FROM OLD AND EXISTS (
   SELECT 1 FROM field_terminal_collections c WHERE (c.tenant_id,c.device_id)=(OLD.tenant_id,OLD.device_id)
   AND c.finished_at IS NULL
 ) THEN RAISE EXCEPTION 'Finish or reconcile pending terminal collections before changing enrollment' USING ERRCODE='55000';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER guard_terminal_enrollment BEFORE UPDATE ON field_terminal_devices FOR EACH ROW EXECUTE FUNCTION fsm.protect_terminal_enrollment();

-- Taking a shared row lock also closes the check/prepare race for collection paths outside staff transactions.
CREATE FUNCTION fsm.require_terminal_enrollment() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 PERFORM 1 FROM field_terminal_devices e JOIN field_devices d ON(d.tenant_id,d.id)=(e.tenant_id,e.device_id)
 JOIN members m ON(m.tenant_id,m.id)=(d.tenant_id,d.member_id)
 JOIN payment_gateways g ON(g.tenant_id,g.id)=(e.tenant_id,e.gateway_id)
 WHERE (e.tenant_id,e.device_id,e.gateway_id)=(NEW.tenant_id,NEW.device_id,NEW.gateway_id)
 AND m.id=NEW.member_id AND e.approved AND d.revoked_at IS NULL AND m.state='active' AND g.enabled AND g.provider='stripe_connect'
 FOR SHARE OF e;
 IF NOT FOUND THEN RAISE EXCEPTION 'An active matching device and merchant enrollment is required' USING ERRCODE='42501'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER guard_terminal_collection BEFORE INSERT ON field_terminal_collections FOR EACH ROW EXECUTE FUNCTION fsm.require_terminal_enrollment();
