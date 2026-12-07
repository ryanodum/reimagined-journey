ALTER TABLE signed_service_waivers
  ADD COLUMN terms_snapshot text,
  ADD COLUMN signer_contact_id uuid,
  ADD COLUMN signed_by_contact_id uuid,
  ADD FOREIGN KEY (tenant_id,signer_contact_id) REFERENCES contacts(tenant_id,id),
  ADD FOREIGN KEY (tenant_id,signed_by_contact_id) REFERENCES contacts(tenant_id,id),
  ADD CHECK (signer_contact_id IS NULL OR signed_by_contact_id IS NULL OR signer_contact_id=signed_by_contact_id);

ALTER TABLE project_lien_waivers
  ADD COLUMN terms_snapshot text,
  ADD COLUMN project_name_snapshot text,
  ADD COLUMN invoice_number_snapshot text,
  ADD COLUMN signed_by_member_id uuid,
  ADD COLUMN signer_contact_id uuid CHECK (signer_contact_id IS NULL),
  ADD COLUMN signed_by_contact_id uuid CHECK (signed_by_contact_id IS NULL),
  ADD FOREIGN KEY (tenant_id,signed_by_member_id) REFERENCES members(tenant_id,id),
  ADD FOREIGN KEY (tenant_id,signer_contact_id) REFERENCES contacts(tenant_id,id),
  ADD FOREIGN KEY (tenant_id,signed_by_contact_id) REFERENCES contacts(tenant_id,id);

-- Delivery is independent of the immutable contractor signature.
CREATE TABLE project_lien_waiver_deliveries (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  waiver_id uuid NOT NULL,
  contact_id uuid NOT NULL,
  delivered_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id,waiver_id,contact_id),
  FOREIGN KEY (tenant_id,waiver_id) REFERENCES project_lien_waivers(tenant_id,id),
  FOREIGN KEY (tenant_id,contact_id) REFERENCES contacts(tenant_id,id)
);
ALTER TABLE project_lien_waiver_deliveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE project_lien_waiver_deliveries FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON project_lien_waiver_deliveries AS RESTRICTIVE USING (tenant_id=fsm.tenant_id()) WITH CHECK (tenant_id=fsm.tenant_id());
CREATE POLICY tenant_access ON project_lien_waiver_deliveries USING (true) WITH CHECK (true);
GRANT SELECT,INSERT ON project_lien_waiver_deliveries TO fsm_app_runtime;

GRANT UPDATE(expires_at) ON visit_arrival_shares TO fsm_app_runtime;
CREATE INDEX visit_arrival_shares_member ON visit_arrival_shares(tenant_id,member_id,expires_at);
ALTER TABLE recurring_invoice_cycles ADD COLUMN hold_reason text;
ALTER TABLE wallet_changes ADD COLUMN source_method_id uuid,
  ADD FOREIGN KEY (tenant_id,source_method_id) REFERENCES payment_methods(tenant_id,id);

ALTER TABLE saved_invoice_charges ADD COLUMN send_started_at timestamptz;
-- Existing reservations predate dispatch markers. Preserve any potentially submitted attempt.
UPDATE saved_invoice_charges SET send_started_at=issued_at;
GRANT UPDATE(send_started_at) ON saved_invoice_charges TO fsm_app_runtime;

-- Serialize native and provider trip handoffs. Replaying a command that did not insert
-- a row cannot revoke a subsequent trip.
GRANT UPDATE(expires_at) ON provider_arrival_shares TO fsm_app_runtime;
CREATE FUNCTION fsm.revoke_previous_arrival() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(NEW.tenant_id::text||'/arrival/'||NEW.member_id::text,0));
  UPDATE visit_arrival_shares SET expires_at=clock_timestamp()
    WHERE tenant_id=NEW.tenant_id AND member_id=NEW.member_id AND visit_id<>NEW.visit_id AND expires_at>now();
  UPDATE provider_arrival_shares SET expires_at=clock_timestamp()
    WHERE tenant_id=NEW.tenant_id AND member_id=NEW.member_id AND visit_id<>NEW.visit_id AND expires_at>now();
  RETURN NEW;
END $$;
CREATE TRIGGER revoke_previous_trip AFTER INSERT ON visit_arrival_shares FOR EACH ROW EXECUTE FUNCTION fsm.revoke_previous_arrival();
CREATE TRIGGER revoke_previous_trip AFTER INSERT ON provider_arrival_shares FOR EACH ROW EXECUTE FUNCTION fsm.revoke_previous_arrival();
REVOKE ALL ON FUNCTION fsm.revoke_previous_arrival() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fsm.revoke_previous_arrival() TO fsm_app_runtime;

-- Reveal only whether the bearer can wait for another observation, never a stale position.
CREATE FUNCTION fsm.arrival_share_open(token bytea) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path=pg_catalog,public,pg_temp AS $$
 SELECT EXISTS(SELECT FROM (
   SELECT tenant_id,visit_id,member_id,schedule_revision FROM visit_arrival_shares WHERE token_digest=token AND expires_at>now()
   UNION ALL SELECT tenant_id,visit_id,member_id,schedule_revision FROM provider_arrival_shares WHERE token_digest=token AND expires_at>now()
 ) a JOIN visits v ON(v.tenant_id,v.id)=(a.tenant_id,a.visit_id) AND v.completed_at IS NULL
 JOIN tenants t ON t.id=a.tenant_id AND t.access_state='open'
 JOIN schedule_items s ON(s.tenant_id,s.id,s.version)=(a.tenant_id,v.schedule_item_id,a.schedule_revision) AND s.state='open'
 JOIN schedule_assignments sa ON(sa.tenant_id,sa.schedule_item_id,sa.member_id)=(s.tenant_id,s.id,a.member_id))
$$;
REVOKE ALL ON FUNCTION fsm.arrival_share_open(bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fsm.arrival_share_open(bytea) TO fsm_app_runtime;
