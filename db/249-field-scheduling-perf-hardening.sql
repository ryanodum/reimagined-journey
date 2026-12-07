CREATE INDEX time_entries_tenant_job ON time_entries(tenant_id,job_id) WHERE job_id IS NOT NULL;

ALTER TABLE schedule_items ADD COLUMN cancelled_by_job boolean NOT NULL DEFAULT false;
ALTER TABLE billing_schedules ADD COLUMN stopped_by_job boolean NOT NULL DEFAULT false;

-- Before closure provenance was recorded explicitly, both history events used the same transaction timestamp.
UPDATE schedule_items s SET cancelled_by_job=true
FROM visits v JOIN jobs j ON (j.tenant_id,j.id)=(v.tenant_id,v.job_id)
WHERE (s.tenant_id,s.id)=(v.tenant_id,v.schedule_item_id) AND s.state='cancelled'
 AND j.kind='recurring' AND j.status IN ('closed','archived') AND EXISTS (
 SELECT FROM audit_events a JOIN audit_events b USING(tenant_id,happened_at)
 WHERE a.tenant_id=j.tenant_id AND a.object_id=j.id AND a.event_type='job.updated' AND a.safe_diff#>>'{status,to}'='closed'
 AND b.object_id=s.id AND b.event_type='schedule.updated' AND b.safe_diff#>>'{state,to}'='cancelled');
UPDATE billing_schedules b SET stopped_by_job=true
FROM jobs j WHERE (j.tenant_id,j.id)=(b.tenant_id,b.job_id) AND j.kind='recurring' AND j.status IN ('closed','archived')
 AND EXISTS (SELECT FROM audit_events a WHERE a.tenant_id=j.tenant_id AND a.object_id=j.id
 AND a.event_type='job.updated' AND a.safe_diff#>>'{status,to}'='closed' AND a.happened_at=b.stopped_at);

CREATE FUNCTION fsm.resume_billing_at(anchor date, due timestamptz, rule text, zone text, reopened timestamptz)
RETURNS timestamptz LANGUAGE plpgsql STABLE STRICT SET search_path=pg_catalog,pg_temp AS $$
DECLARE d date := (due AT TIME ZONE zone)::date;
BEGIN
  WHILE (d::timestamp AT TIME ZONE zone) < reopened LOOP
    d := fsm.next_billing_date(anchor,d,rule);
  END LOOP;
  RETURN d::timestamp AT TIME ZONE zone;
END $$;

ALTER TABLE site_domains ADD COLUMN claimed_at timestamptz NOT NULL DEFAULT now(),
 ADD COLUMN verified_at timestamptz, ADD COLUMN expired_hostname text;
UPDATE site_domains SET verified_at=coalesce(last_check,claimed_at) WHERE state IN ('active','verified');
-- Release just the requested stale name across RLS boundaries, retaining the former owner's history.
CREATE FUNCTION fsm.expire_site_claim(host text) RETURNS void LANGUAGE sql SECURITY DEFINER
SET search_path=pg_catalog,public,pg_temp AS $$
 -- Keep the global UNIQUE(hostname) invariant. The archival key cannot be submitted as a DNS name.
 UPDATE site_domains SET state='expired',expired_hostname=hostname,hostname='expired/'||tenant_id||'/'||id
 WHERE hostname=host AND state IN ('requested','verifying','failed') AND verified_at IS NULL
   AND registered_at IS NULL AND registrar_order_key IS NULL AND claimed_at<=now()-interval '7 days'
$$;
REVOKE ALL ON FUNCTION fsm.expire_site_claim(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fsm.expire_site_claim(text) TO fsm_app_runtime;

CREATE FUNCTION fsm.reserved_site_subdomain(name text) RETURNS boolean LANGUAGE sql IMMUTABLE STRICT AS $$
 SELECT lower(name) IN ('www','api','app','admin','login','auth','billing','support','portal','mail','status','help','central','backoffice')
$$;
CREATE FUNCTION fsm.check_site_subdomain() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF fsm.reserved_site_subdomain(NEW.subdomain) THEN RAISE EXCEPTION 'That website address is reserved.' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER guard_site_subdomain BEFORE INSERT OR UPDATE OF subdomain ON business_sites
 FOR EACH ROW EXECUTE FUNCTION fsm.check_site_subdomain();

-- A prepared period may contain unpaid commissions. Retract its extra only for an actual invoice reversal.
CREATE OR REPLACE FUNCTION fsm.retract_commission_extra(entry uuid) RETURNS void LANGUAGE sql SECURITY DEFINER
SET search_path=pg_catalog,pg_temp AS $$
 DELETE FROM public.payroll_extras x WHERE x.tenant_id=fsm.tenant_id() AND x.kind='commission' AND x.source_id=entry AND x.paid_at IS NULL
   AND (x.pay_period_id IS NULL OR EXISTS (
     SELECT FROM public.commission_entries e JOIN public.invoices i ON (i.tenant_id,i.id)=(e.tenant_id,e.invoice_id)
     WHERE (e.tenant_id,e.id)=(x.tenant_id,x.source_id) AND e.status='void' AND i.state<>'paid'))
$$;
CREATE FUNCTION fsm.reverse_invoice_commissions() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,public,pg_temp SET fsm.tenant_id='' AS $$
DECLARE entry uuid;
BEGIN
 PERFORM set_config('fsm.tenant_id',NEW.tenant_id::text,true);
 FOR entry IN UPDATE commission_entries SET status='void',pay_period_id=NULL,updated_at=now()
   WHERE tenant_id=NEW.tenant_id AND invoice_id=NEW.id AND status IN ('pending','approved') RETURNING id LOOP
   PERFORM fsm.retract_commission_extra(entry);
 END LOOP;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION fsm.reverse_invoice_commissions() FROM PUBLIC;
CREATE TRIGGER reverse_paid_invoice_commission AFTER UPDATE OF state ON invoices FOR EACH ROW
 WHEN (OLD.state='paid' AND NEW.state<>'paid') EXECUTE FUNCTION fsm.reverse_invoice_commissions();

CREATE FUNCTION fsm.next_membership_date(anchor date, due date, cadence interval) RETURNS date
LANGUAGE sql IMMUTABLE STRICT SET search_path=pg_catalog,pg_temp AS $$
 SELECT CASE WHEN extract(day FROM cadence)=0 AND cadence=date_trunc('month',cadence)
   THEN least((target+interval '1 month - 1 day')::date,target+extract(day FROM anchor)::int-1)
   ELSE greatest(due+1,(due+cadence)::date) END
 FROM (SELECT date_trunc('month',due::timestamp+cadence)::date target) month_start
$$;


CREATE OR REPLACE FUNCTION fsm.process_membership_renewals() RETURNS integer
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
    SELECT m.id,m.client_id,m.starts_on,m.renews_on,o.renewal_period
    FROM public.service_memberships m JOIN public.membership_offers o ON(o.tenant_id,o.id)=(m.tenant_id,m.offer_id)
    WHERE m.tenant_id=t AND m.state='active' AND m.auto_renew AND m.renews_on<=today
    ORDER BY m.renews_on,m.id LIMIT 64 FOR UPDATE OF m SKIP LOCKED
  LOOP
    next_date := fsm.next_membership_date(agreement.starts_on,agreement.renews_on,agreement.renewal_period);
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

CREATE OR REPLACE FUNCTION fsm.advance_reactivated_membership() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  today date;
  cadence interval;
BEGIN
  SELECT (statement_timestamp() AT TIME ZONE t.timezone)::date, o.renewal_period INTO STRICT today, cadence
    FROM public.tenants t JOIN public.membership_offers o ON o.tenant_id=t.id
    WHERE t.id=NEW.tenant_id AND o.id=NEW.offer_id;
  WHILE NEW.renews_on <= today LOOP
    NEW.renews_on := fsm.next_membership_date(NEW.starts_on,NEW.renews_on,cadence);
  END LOOP;
  RETURN NEW;
END $$;

-- Preserve each definer's trusted schema order and resolve temporary objects last.
DO $$
DECLARE routine record;
BEGIN
 FOR routine IN SELECT p.oid::regprocedure AS signature,
   (SELECT substr(c,length('search_path=')+1) FROM unnest(p.proconfig) c WHERE c LIKE 'search_path=%') AS path
   FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
   WHERE p.prosecdef AND n.nspname IN ('public','fsm')
 LOOP
   IF routine.path IS NULL OR 'pg_temp' <> ALL(regexp_split_to_array(routine.path,'\s*,\s*')) THEN
     EXECUTE format('ALTER FUNCTION %s SET search_path = %s, pg_temp', routine.signature,
       coalesce(nullif(routine.path,''),'pg_catalog, public, fsm'));
   END IF;
 END LOOP;
END $$;
