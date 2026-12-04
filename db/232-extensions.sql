CREATE INDEX service_memberships_renewal_due ON service_memberships(tenant_id,renews_on,id)
 WHERE state='active' AND auto_renew;
GRANT SELECT, INSERT ON equipment_history, property_equipment TO fsm_app_runtime;

CREATE TABLE membership_renewal_events (
  tenant_id uuid NOT NULL,
  membership_id uuid NOT NULL,
  renewal_date date NOT NULL,
  next_renewal_date date NOT NULL CHECK(next_renewal_date>renewal_date),
  event_id uuid NOT NULL DEFAULT gen_random_uuid(),
  PRIMARY KEY(tenant_id,membership_id,renewal_date),
  UNIQUE(tenant_id,event_id),
  FOREIGN KEY(tenant_id,membership_id) REFERENCES service_memberships(tenant_id,id)
);
ALTER TABLE membership_renewal_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE membership_renewal_events FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON membership_renewal_events AS RESTRICTIVE
 USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
CREATE POLICY tenant_access ON membership_renewal_events USING(true) WITH CHECK(true);

-- This writer derives the topic, client, date and new term from locked live agreements.
-- Its only caller is the worker role, which cannot insert an arbitrary outbox event.
CREATE FUNCTION fsm.process_membership_renewals() RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
  t uuid := fsm.tenant_id();
  today date;
  agreement record;
  next_date date;
  event uuid;
  count_events integer := 0;
BEGIN
  SELECT (statement_timestamp() AT TIME ZONE timezone)::date INTO today
    FROM public.tenants WHERE id=t AND access_state='open';
  IF today IS NULL THEN RETURN 0; END IF;
  FOR agreement IN
    SELECT m.id,m.client_id,m.renews_on,o.renewal_period
    FROM public.service_memberships m JOIN public.membership_offers o ON(o.tenant_id,o.id)=(m.tenant_id,m.offer_id)
    WHERE m.tenant_id=t AND m.state='active' AND m.auto_renew AND m.renews_on<=today
    ORDER BY m.renews_on,m.id LIMIT 64 FOR UPDATE OF m SKIP LOCKED
  LOOP
    next_date := greatest(agreement.renews_on + 1,(agreement.renews_on + agreement.renewal_period)::date);
    INSERT INTO public.membership_renewal_events(tenant_id,membership_id,renewal_date,next_renewal_date)
      VALUES(t,agreement.id,agreement.renews_on,next_date) RETURNING event_id INTO event;
    INSERT INTO public.outbox_events(tenant_id,id,topic,aggregate_type,aggregate_id,aggregate_version,correlation_id,payload)
      VALUES(t,event,'membership.renewed','service_membership',agreement.id,
        (agreement.renews_on - DATE '0001-01-01')::bigint+1,event,jsonb_build_object(
          'membershipId',agreement.id,'clientId',agreement.client_id,'renewalDate',agreement.renews_on,'nextRenewalDate',next_date));
    UPDATE public.service_memberships SET renews_on=next_date WHERE tenant_id=t AND id=agreement.id;
    count_events := count_events + 1;
  END LOOP;
  RETURN count_events;
END $$;
REVOKE ALL ON FUNCTION fsm.process_membership_renewals() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fsm.process_membership_renewals() TO fsm_worker_runtime;

-- A due agreement is work even when no integration event is already queued.
ALTER FUNCTION fsm.worker_batch_ready(uuid,text) RENAME TO worker_batch_ready_before_memberships;
GRANT SELECT(tenant_id,id,renews_on,auto_renew,state) ON service_memberships TO fsm_worker_runtime;
CREATE FUNCTION fsm.worker_batch_ready(assignment uuid,batch text) RETURNS boolean
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,public,pg_temp SET fsm.tenant_id='' AS $$
BEGIN
  IF fsm.worker_batch_ready_before_memberships(assignment,batch) THEN RETURN true; END IF;
  IF batch<>'integrations' THEN RETURN false; END IF;
  PERFORM set_config('fsm.tenant_id',assignment::text,true);
  RETURN EXISTS(SELECT FROM public.service_memberships m JOIN public.tenants t ON t.id=m.tenant_id
    WHERE m.tenant_id=assignment AND t.access_state='open' AND m.state='active' AND m.auto_renew
    AND m.renews_on <= (statement_timestamp() AT TIME ZONE t.timezone)::date);
END $$;
REVOKE ALL ON FUNCTION fsm.worker_batch_ready(uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fsm.worker_batch_ready(uuid,text) TO fsm_worker_runtime;
