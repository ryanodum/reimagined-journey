ALTER TABLE retail_rates DROP CONSTRAINT retail_rates_check1,
    ADD CHECK ((plan IN ('Solo','Core') AND included_seats=1)
        OR (plan='Crew' AND included_seats=10)
        OR (plan IN ('Connect','Grow') AND included_seats IN (1,5,10,15))
        OR (plan='Plus' AND included_seats IN (5,10,15)));
INSERT INTO retail_rates VALUES ('Solo',1,3900,3900,3200), ('Crew',10,9900,9900,8200);

ALTER TABLE subscriptions DROP CONSTRAINT subscriptions_plan_check,
    DROP CONSTRAINT subscriptions_check1, DROP CONSTRAINT subscriptions_check3,
    ADD CHECK (plan IN ('Core','Connect','Grow','Plus','Custom','Solo','Crew')),
    ADD CHECK (plan NOT IN ('Solo','Crew') OR commitment IN ('month_to_month','annual_prepaid')),
    ADD CHECK (plan<>'Crew' OR extra_seats=0 OR extra_seat_unit_amount IS NOT DISTINCT FROM 1000),
    ADD CHECK ((plan='Solo' AND included_seats=1 AND extra_seats=0)
        OR (plan='Crew' AND included_seats=10 AND extra_seats<=10)
        OR (plan='Core' AND included_seats=1 AND extra_seats<=1)
        OR (plan IN ('Connect','Grow') AND included_seats IN (1,5,10,15) AND included_seats+extra_seats<=15)
        OR (plan='Plus' AND included_seats IN (5,10,15) AND included_seats+extra_seats<=15)
        OR (plan='Custom' AND included_seats>=16 AND signed_contract_ref IS NOT NULL AND custom_base_plan IS NOT NULL)),
    ADD CHECK (state<>'trial' OR (plan IN ('Grow','Solo','Crew') AND upper(valid_during) IS NOT NULL
        AND upper(valid_during)-lower(valid_during)<=interval '14 days')),
    ADD COLUMN stripe_customer_id text,
    ADD COLUMN stripe_subscription_id text,
    ADD COLUMN stripe_price_id text,
    ADD COLUMN billing_status text CHECK (billing_status IN ('trialing','active','past_due','canceled','incomplete')),
    ADD COLUMN pending_checkout jsonb;
CREATE UNIQUE INDEX billing_subscription ON subscriptions(stripe_subscription_id) WHERE stripe_subscription_id IS NOT NULL;
GRANT UPDATE(stripe_subscription_id,stripe_customer_id,stripe_price_id,pending_checkout,billing_status) ON subscriptions TO fsm_app_runtime;

CREATE FUNCTION fsm.fieldwork_storage_allowance() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
    UPDATE public.tenants SET storage_quota_bytes=(CASE NEW.plan WHEN 'Crew' THEN 25 ELSE 5 END)::bigint * 1073741824
      WHERE id=NEW.tenant_id;
    RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION fsm.fieldwork_storage_allowance() FROM PUBLIC;
CREATE TRIGGER fieldwork_storage_allowance AFTER INSERT ON subscriptions FOR EACH ROW
    WHEN (NEW.plan IN ('Solo','Crew') AND NEW.state IN ('paid','trial') AND NEW.valid_during @> clock_timestamp())
    EXECUTE FUNCTION fsm.fieldwork_storage_allowance();

-- These invoker triggers also run under signup_workspace's restricted search path.
CREATE OR REPLACE FUNCTION public.check_member_capacity() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE seats integer;
BEGIN
    IF NEW.state='deactivated' THEN RETURN NEW; END IF;
    PERFORM id FROM tenants WHERE id=NEW.tenant_id FOR UPDATE;
    -- A new invitation must fit both the current contract and an in-flight paid downgrade.
    SELECT min(least(included_seats+extra_seats, CASE WHEN (pending_checkout->>'expiresAt')::timestamptz>now()
        THEN (pending_checkout->>'capacity')::integer END)) INTO seats
      FROM subscriptions WHERE tenant_id=NEW.tenant_id AND state IN ('paid','trial')
        AND (upper_inf(valid_during) OR upper(valid_during)>statement_timestamp());
    IF (SELECT count(*) FROM members WHERE tenant_id=NEW.tenant_id AND state IN ('invited','active')
        AND id<>NEW.id)>=seats THEN
        RAISE EXCEPTION 'Contract seat capacity exhausted' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
END $$;
ALTER FUNCTION public.check_contract_capacity() SET search_path=pg_catalog,public,pg_temp;

CREATE FUNCTION fsm.signup_workspace(business_name text, owner_name text, owner_email text,
    password_hash text, plan_key text, country_code text, currency_code text, tz text, bearer_digest bytea, device text)
RETURNS TABLE(tenant_id uuid, member_id uuid, identity_id uuid, expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
    IF plan_key IS NULL OR plan_key NOT IN ('Solo','Crew')
        OR country_code IS NULL OR country_code NOT IN ('CA','US')
        OR currency_code IS DISTINCT FROM (CASE country_code WHEN 'CA' THEN 'CAD'::text ELSE 'USD'::text END)
        OR nullif(trim(business_name),'') IS NULL OR nullif(trim(owner_name),'') IS NULL
        OR nullif(trim(owner_email),'') IS NULL OR password_hash IS NULL
        OR bearer_digest IS NULL OR octet_length(bearer_digest)<>32 THEN
        RAISE EXCEPTION 'Invalid workspace details' USING ERRCODE='22023';
    END IF;
    -- The bearer digest includes its tenant prefix. The identity service chooses a fresh
    -- UUID and binds it transaction-locally before calling this insert-only function.
    tenant_id := coalesce(fsm.tenant_id(), gen_random_uuid());
    PERFORM set_config('fsm.tenant_id',tenant_id::text,true);
    INSERT INTO public.identities(email,password_hash) VALUES(lower(trim(owner_email)),password_hash)
        RETURNING id INTO identity_id;
    INSERT INTO public.tenants(id,display_name,country,currency,timezone)
        VALUES(tenant_id,trim(business_name),country_code,currency_code,tz);
    INSERT INTO public.subscriptions(tenant_id,plan,included_seats,extra_seats,state,commitment,
        valid_during,regular_monthly_equivalent,extra_seat_unit_amount)
        VALUES(tenant_id,plan_key,CASE plan_key WHEN 'Solo' THEN 1 ELSE 10 END,0,'trial','month_to_month',
            tstzrange(now(),now()+interval '14 days','[)'),CASE plan_key WHEN 'Solo' THEN 3900 ELSE 9900 END,1000);
    INSERT INTO public.members(tenant_id,identity_id,display_name,role_key,state,activated_at)
        VALUES(tenant_id,identity_id,trim(owner_name),'owner','active',now()) RETURNING id INTO member_id;
    SELECT s.expires_at INTO STRICT expires_at FROM fsm.issue_password_session(tenant_id,identity_id,password_hash,bearer_digest,device) s;
    RETURN NEXT;
END $$;
REVOKE ALL ON FUNCTION fsm.signup_workspace(text,text,text,text,text,text,text,text,bytea,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fsm.signup_workspace(text,text,text,text,text,text,text,text,bytea,text) TO fsm_identity_runtime;

CREATE FUNCTION fsm.find_tenant_by_stripe_subscription(sub_id text,cust_id text) RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT tenant_id FROM public.subscriptions WHERE stripe_subscription_id=sub_id AND stripe_customer_id=cust_id
$$;
REVOKE ALL ON FUNCTION fsm.find_tenant_by_stripe_subscription(text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fsm.find_tenant_by_stripe_subscription(text,text) TO fsm_app_runtime;

CREATE OR REPLACE FUNCTION fsm.auto_checklist_access(account_id uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog', 'public'
AS $function$
 SELECT EXISTS(
   SELECT FROM tenants t JOIN subscriptions s ON s.tenant_id=t.id
   WHERE t.id=account_id AND t.access_state='open' AND s.valid_during @> statement_timestamp()
     AND (s.state='paid' OR (s.state='trial' AND s.plan IN ('Grow','Solo','Crew') AND upper(s.valid_during) IS NOT NULL
           AND upper(s.valid_during)-lower(s.valid_during)<=interval '14 days'))
     AND (s.plan IN ('Connect','Grow','Plus','Solo','Crew') OR (s.plan='Custom' AND s.signed_contract_ref IS NOT NULL
          AND s.included_seats>=16 AND s.custom_base_plan IN('Connect','Grow','Plus')))
 )
$function$;

CREATE OR REPLACE FUNCTION fsm.custom_fields_enabled(t uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE
AS $function$
    SELECT EXISTS(SELECT FROM subscriptions s JOIN tenants a ON a.id=s.tenant_id
    WHERE a.id=t AND a.access_state='open' AND s.valid_during @> statement_timestamp() AND
    ((s.state='paid' AND (s.plan IN ('Connect','Grow','Plus','Solo','Crew') OR (s.plan='Custom' AND s.custom_base_plan IN ('Connect','Grow','Plus')
        AND s.included_seats>=16 AND s.signed_contract_ref IS NOT NULL))) OR
      (s.state='trial' AND s.plan IN ('Grow','Solo','Crew') AND upper(s.valid_during)-lower(s.valid_during)<=interval '14 days')))
$function$;

CREATE OR REPLACE FUNCTION fsm.fill_due_job_pattern(pattern_id uuid)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'fsm', 'pg_temp'
AS $function$
DECLARE p visit_patterns%ROWTYPE; horizon date; result boolean;
BEGIN
  SELECT vp.* INTO STRICT p FROM visit_patterns vp WHERE vp.tenant_id=fsm.tenant_id() AND vp.id=pattern_id AND vp.retired_at IS NULL;
  -- Bind the privileged write to the original, still-authorized scheduler, even if
  -- a worker invokes this stored procedure directly. Overrides replace presets.
  IF NOT EXISTS(
      SELECT FROM members m JOIN tenants t ON t.id=m.tenant_id AND t.access_state='open'
      JOIN subscriptions s ON s.tenant_id=t.id AND s.valid_during @> statement_timestamp()
      JOIN fsm.job_access a ON a.tenant_id=t.id AND a.id=p.job_id
      LEFT JOIN role_capabilities r ON r.role_key=m.role_key AND r.capability='jobs' AND r.action='edit'
      LEFT JOIN member_permissions o ON o.tenant_id=t.id AND o.member_id=m.id AND o.capability='jobs' AND o.action='edit'
      WHERE m.tenant_id=p.tenant_id AND m.id=p.authorized_by AND m.state='active' AND o.effect IS DISTINCT FROM 'deny'
        AND (s.state='paid' OR (s.state='trial' AND s.plan IN ('Grow','Solo','Crew') AND upper(s.valid_during)-lower(s.valid_during)<=interval '14 days'))
        AND (s.plan<>'Custom' OR (s.signed_contract_ref IS NOT NULL AND s.custom_base_plan IS NOT NULL AND s.included_seats>=16))
        AND EXISTS(SELECT FROM principal_capabilities WHERE principal='worker' AND capability='jobs' AND action='edit')
        AND (coalesce(o.scope,r.scope)='all'
          OR (coalesce(o.scope,r.scope) IN('own','assigned','crew') AND a.owner_id=m.id)
          OR (coalesce(o.scope,r.scope) IN('assigned','crew') AND m.id=ANY(a.member_ids))
          OR (coalesce(o.scope,r.scope)='crew' AND EXISTS(SELECT FROM fsm.current_crew_memberships c
             WHERE c.tenant_id=m.tenant_id AND c.member_id=m.id AND c.crew_id=ANY(a.crew_ids))))
    ) THEN RETURN false; END IF;
  horizon:=least((statement_timestamp() AT TIME ZONE p.tzid)::date + 60,coalesce(p.materialized_until,p.starts_on-1)+90,coalesce(p.ends_on,'infinity'::date));
  IF p.fill_retry_at>statement_timestamp() OR horizon<p.starts_on OR p.materialized_until>=horizon THEN RETURN false; END IF;
  result:=fsm.apply_job_pattern(pattern_id,horizon);
  IF result THEN UPDATE jobs SET version=version+1 WHERE tenant_id=p.tenant_id AND id=p.job_id; END IF;
  RETURN result;
END $function$;

CREATE OR REPLACE FUNCTION fsm.live_arrival(token bytea)
 RETURNS TABLE(latitude double precision, longitude double precision, motion text, "observedAt" timestamp with time zone, "expiresAt" timestamp with time zone, "etaMinutes" integer)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
 SELECT ST_Y(f.point::geometry),ST_X(f.point::geometry),f.motion_state,f.observed_at,a.expires_at,a.eta_minutes FROM public.provider_arrival_shares a
 JOIN public.connector_connections c ON(c.tenant_id,c.id)=(a.tenant_id,a.connection_id) AND c.status='connected' AND c.provider_key='force'
 JOIN public.oauth_grants g ON(g.tenant_id,g.id)=(c.tenant_id,c.grant_id) AND g.revoked_at IS NULL
 JOIN public.tenants t ON t.id=c.tenant_id AND t.access_state='open' AND t.country='US'
 JOIN public.members m ON(m.tenant_id,m.id)=(c.tenant_id,c.member_id) AND m.state='active'
 JOIN public.visits v ON(v.tenant_id,v.id)=(a.tenant_id,a.visit_id) JOIN public.schedule_items s ON(s.tenant_id,s.id,s.version)=(v.tenant_id,v.schedule_item_id,a.schedule_revision) AND s.state='open'
 JOIN public.schedule_assignments sa ON(sa.tenant_id,sa.schedule_item_id,sa.member_id)=(s.tenant_id,s.id,a.member_id)
 JOIN public.provider_member_links l ON(l.tenant_id,l.connection_id,l.member_id,l.external_key)=(a.tenant_id,a.connection_id,a.member_id,a.vehicle_key)
 JOIN public.fleet_positions f ON(f.tenant_id,f.connection_id,f.vehicle_key)=(a.tenant_id,a.connection_id,a.vehicle_key)
 WHERE a.token_digest=token AND a.expires_at>now() AND f.observed_at BETWEEN now()-interval '15 minutes' AND now()+interval '30 seconds'
 AND EXISTS(SELECT FROM public.subscriptions u WHERE u.tenant_id=t.id AND (u.state='paid' OR (u.state='trial' AND u.plan IN ('Solo','Crew'))) AND u.valid_during @> now() AND coalesce(u.custom_base_plan,u.plan) IN ('Connect','Grow','Plus','Solo','Crew'))
 ORDER BY f.observed_at DESC LIMIT 1;
$function$;

CREATE OR REPLACE FUNCTION fsm.technician_position(t uuid, m uuid)
 RETURNS TABLE(latitude double precision, longitude double precision, motion text, observed_at timestamp with time zone)
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
 SELECT * FROM (
  SELECT l.latitude,l.longitude,CASE WHEN speed_mps>0 THEN 'moving' ELSE 'located' END,l.observed_at
    FROM member_live_locations l WHERE (tenant_id,member_id)=(t,m) AND l.source='mobile_gps'
  UNION ALL SELECT ST_Y(f.point::geometry),ST_X(f.point::geometry),f.motion_state,f.observed_at
    FROM provider_member_links l JOIN connector_connections c ON(c.tenant_id,c.id)=(l.tenant_id,l.connection_id)
    JOIN oauth_grants g ON(g.tenant_id,g.id)=(c.tenant_id,c.grant_id) AND g.revoked_at IS NULL
    JOIN fleet_positions f ON(f.tenant_id,f.connection_id,f.vehicle_key)=(l.tenant_id,l.connection_id,l.external_key)
    JOIN members author ON(author.tenant_id,author.id)=(c.tenant_id,c.member_id) AND author.state='active'
    JOIN tenants org ON org.id=c.tenant_id AND org.access_state='open'
    JOIN subscriptions sub ON sub.tenant_id=org.id AND sub.valid_during @> now()
    WHERE (l.tenant_id,l.member_id)=(t,m) AND c.status='connected' AND 'fleet:read'=ANY(c.authorization_scopes)
      AND coalesce(sub.custom_base_plan,sub.plan) IN ('Connect','Grow','Plus','Solo','Crew')
      AND (sub.state='paid' OR (sub.state='trial' AND sub.plan IN ('Grow','Solo','Crew') AND upper(sub.valid_during)-lower(sub.valid_during)<=interval '14 days'))
      AND c.provider_key='force' AND org.country='US' AND (sub.state='paid' OR sub.plan IN ('Solo','Crew'))
      AND 'arrival:share'=ANY(c.authorization_scopes)
 ) observation WHERE observed_at BETWEEN now()-interval '15 minutes' AND now()+interval '30 seconds'
 ORDER BY observed_at DESC LIMIT 1
$function$;
