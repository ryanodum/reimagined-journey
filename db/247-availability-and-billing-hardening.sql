-- All recovery paths (including invoice settlement) use the same calendar as the renewal worker.
CREATE FUNCTION fsm.advance_reactivated_membership() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  today date;
  cadence interval;
BEGIN
  SELECT (statement_timestamp() AT TIME ZONE t.timezone)::date, o.renewal_period INTO STRICT today, cadence
    FROM public.tenants t JOIN public.membership_offers o ON o.tenant_id=t.id
    WHERE t.id=NEW.tenant_id AND o.id=NEW.offer_id;
  WHILE NEW.renews_on <= today LOOP
    NEW.renews_on := greatest(NEW.renews_on+1, (NEW.renews_on+cadence)::date);
  END LOOP;
  RETURN NEW;
END $$;

CREATE TRIGGER membership_reactivation BEFORE UPDATE OF state ON service_memberships
  FOR EACH ROW WHEN (NEW.state='active' AND OLD.state IN ('paused','past_due'))
  EXECUTE FUNCTION fsm.advance_reactivated_membership();

-- Existing deliveries are complete. Retried new deliveries can resume after a failed provider call.
ALTER TABLE communication_messages ADD COLUMN inbound_pending boolean NOT NULL DEFAULT false;
GRANT SELECT(inbound_pending), UPDATE(inbound_pending) ON communication_messages TO fsm_app_runtime;
