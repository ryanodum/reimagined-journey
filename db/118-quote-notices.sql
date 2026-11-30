CREATE TABLE quote_notices (
  tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL DEFAULT gen_random_uuid(),
  recipient_id uuid NOT NULL,quote_id uuid NOT NULL,revision integer NOT NULL,
  kind text NOT NULL CHECK(kind IN ('approved','changes_requested')),created_at timestamptz NOT NULL DEFAULT now(),read_at timestamptz,
  PRIMARY KEY(tenant_id,id),UNIQUE(tenant_id,recipient_id,quote_id,revision,kind),
  FOREIGN KEY(tenant_id,recipient_id) REFERENCES members(tenant_id,id),
  FOREIGN KEY(tenant_id,quote_id,revision) REFERENCES quote_revisions(tenant_id,quote_id,revision)
);
CREATE INDEX quote_notices_recipient ON quote_notices(tenant_id,recipient_id,created_at DESC,id);
ALTER TABLE quote_notices ENABLE ROW LEVEL SECURITY; ALTER TABLE quote_notices FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON quote_notices AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
CREATE POLICY tenant_access ON quote_notices USING(true) WITH CHECK(true);
GRANT SELECT,INSERT,UPDATE(read_at) ON quote_notices TO fsm_app_runtime;
CREATE FUNCTION fsm.notify_quote_response() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    INSERT INTO quote_notices(tenant_id,recipient_id,quote_id,revision,kind)
    SELECT m.tenant_id,m.id,NEW.id,NEW.revision,NEW.status FROM members m WHERE m.tenant_id=NEW.tenant_id AND m.state='active'
      AND (m.role_key IN('owner','admin') OR m.id IN(NEW.salesperson_id,NEW.created_by))
      AND EXISTS(SELECT FROM quote_revisions r WHERE r.tenant_id=NEW.tenant_id AND r.quote_id=NEW.id AND r.revision=NEW.revision)
      AND NOT EXISTS(SELECT FROM member_notification_preferences p WHERE p.tenant_id=m.tenant_id AND p.member_id=m.id
        AND p.event_type='quote.'||NEW.status AND NOT p.show_in_feed)
    ON CONFLICT DO NOTHING;
    RETURN NEW;
END $$;
CREATE TRIGGER notify_quote_response AFTER UPDATE OF status ON quotes FOR EACH ROW
WHEN(NEW.status IN ('approved','changes_requested') AND NEW.status IS DISTINCT FROM OLD.status)
EXECUTE FUNCTION fsm.notify_quote_response();
