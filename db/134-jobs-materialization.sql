ALTER TABLE visit_patterns ADD COLUMN authorized_by uuid,
  ADD FOREIGN KEY(tenant_id,authorized_by) REFERENCES members(tenant_id,id),
  ADD COLUMN fill_retry_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN fill_attempts integer NOT NULL DEFAULT 0 CHECK(fill_attempts>=0),
  ADD COLUMN fill_error text;
UPDATE visit_patterns p SET authorized_by=coalesce(j.created_by,j.salesperson_id,
  (SELECT m.id FROM members m WHERE m.tenant_id=j.tenant_id AND m.state='active' AND m.role_key='owner' ORDER BY m.id LIMIT 1))
FROM jobs j WHERE(j.tenant_id,j.id)=(p.tenant_id,p.job_id);
CREATE INDEX job_recurrence_due ON visit_patterns(tenant_id,fill_retry_at,materialized_until) WHERE retired_at IS NULL;
ALTER TABLE visits ADD UNIQUE(tenant_id,job_id,id);
ALTER TABLE job_visit_earnings ADD FOREIGN KEY(tenant_id,job_id,visit_id) REFERENCES visits(tenant_id,job_id,id);

-- The queue worker can call a narrowly scoped materializer. It cannot directly insert visits or choose a lookahead horizon.
DO $$ BEGIN
  IF NOT EXISTS(SELECT FROM pg_roles WHERE rolname='fsm_job_pattern_writer') THEN
    CREATE ROLE fsm_job_pattern_writer NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  ELSIF EXISTS(SELECT FROM pg_roles WHERE rolname='fsm_job_pattern_writer' AND (rolcanlogin OR rolsuper OR rolbypassrls)) THEN
    RAISE EXCEPTION 'Unsafe job pattern writer role'; END IF;
END $$;
GRANT USAGE ON SCHEMA public,fsm TO fsm_job_pattern_writer;
GRANT SELECT(id,access_state),UPDATE(policy_epoch) ON tenants TO fsm_job_pattern_writer;
GRANT SELECT ON visit_patterns,jobs,members,job_team_members,checklist_versions,job_checklist_defaults,field_notes TO fsm_job_pattern_writer;
GRANT SELECT ON subscriptions,role_capabilities,member_permissions,principal_capabilities,
  fsm.job_access,clients,quotes,schedule_crews,fsm.current_crew_memberships,crew_memberships TO fsm_job_pattern_writer;
GRANT SELECT,INSERT ON visits,schedule_assignments,note_links,checklist_instances,schedule_items TO fsm_job_pattern_writer;
GRANT UPDATE(version) ON jobs,schedule_items TO fsm_job_pattern_writer;
GRANT UPDATE(materialized_until,fill_attempts,fill_retry_at,fill_error) ON visit_patterns TO fsm_job_pattern_writer;
GRANT SELECT,INSERT,DELETE ON worker_reservations TO fsm_job_pattern_writer;
GRANT SELECT,UPDATE(fill_error,fill_attempts,fill_retry_at) ON visit_patterns TO fsm_worker_runtime;
GRANT SELECT(tenant_id,id,kind,status,client_id,created_by,salesperson_id,quote_id) ON jobs TO fsm_worker_runtime;
GRANT SELECT ON subscriptions,member_permissions,role_capabilities,principal_capabilities TO fsm_worker_runtime;
INSERT INTO principal_capabilities(principal,capability,action) VALUES
    ('worker','jobs','edit')
ON CONFLICT DO NOTHING;

CREATE FUNCTION fsm.lock_job_schedule_authority() RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,public,fsm AS $$
BEGIN PERFORM 1 FROM tenants WHERE id=fsm.tenant_id() FOR SHARE; END $$;
ALTER FUNCTION fsm.lock_job_schedule_authority() OWNER TO fsm_job_pattern_writer;
REVOKE ALL ON FUNCTION fsm.lock_job_schedule_authority() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fsm.lock_job_schedule_authority() TO fsm_worker_runtime;

CREATE FUNCTION fsm.apply_job_pattern(request_pattern_id uuid,through_day date) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,fsm AS $$
DECLARE
  account_id uuid:=fsm.tenant_id(); p visit_patterns%ROWTYPE; end_day date;
  frequency text; stride integer:=1; weekdays integer[]:='{}'; token text; component text; v text;
BEGIN
  SELECT vp.* INTO STRICT p FROM visit_patterns vp JOIN jobs j ON(j.tenant_id,j.id)=(vp.tenant_id,vp.job_id)
   WHERE vp.tenant_id=account_id AND vp.id=request_pattern_id AND vp.retired_at IS NULL AND j.kind='recurring' AND j.status NOT IN ('closed','archived')
   FOR UPDATE OF vp,j;
  end_day:=least(through_day,coalesce(p.ends_on,through_day));
  IF end_day<p.starts_on OR p.materialized_until>=end_day THEN RETURN false; END IF;
  FOREACH token IN ARRAY string_to_array(p.rrule,';') LOOP
    component:=split_part(token,'=',1); v:=split_part(token,'=',2);
    CASE component WHEN 'FREQ' THEN frequency:=v;
      WHEN 'INTERVAL' THEN stride:=v::integer;
      WHEN 'BYDAY' THEN SELECT array_agg(array_position(ARRAY['MO','TU','WE','TH','FR','SA','SU'],d)) INTO weekdays FROM unnest(string_to_array(v,',')) d;
      ELSE RAISE EXCEPTION 'Unsupported recurrence component' USING ERRCODE='22023';
    END CASE;
  END LOOP;
  IF frequency IS NULL OR frequency NOT IN('DAILY','WEEKLY','MONTHLY','YEARLY') OR stride<1 OR
    (cardinality(weekdays)>0 AND frequency<>'WEEKLY') OR array_position(weekdays,NULL) IS NOT NULL THEN
    RAISE EXCEPTION 'Unsupported recurrence rule' USING ERRCODE='22023';
  END IF;
  WITH days AS (
    SELECT day::date d,p.starts_on::date anchor FROM generate_series(greatest(p.starts_on::date,coalesce(p.materialized_until::date+1,p.starts_on::date))::timestamp,end_day::date::timestamp,interval '1 day') day
  ), matching AS (
    SELECT d FROM days WHERE CASE frequency::text
     WHEN 'DAILY' THEN (d-anchor)%stride=0
     WHEN 'WEEKLY' THEN (((d-extract(isodow FROM d)::int)-(anchor-extract(isodow FROM anchor)::int))/7)%stride=0
       AND CASE WHEN cardinality(weekdays::int[])>0 THEN extract(isodow FROM d)::int=ANY(weekdays) ELSE extract(isodow FROM d)=extract(isodow FROM anchor) END
     WHEN 'MONTHLY' THEN ((extract(year FROM d)::int-extract(year FROM anchor)::int)*12+extract(month FROM d)::int-extract(month FROM anchor)::int)%stride=0
       AND extract(day FROM d)=least(extract(day FROM anchor),extract(day FROM (date_trunc('month',d)+interval '1 month - 1 day')))
     WHEN 'YEARLY' THEN (extract(year FROM d)::int-extract(year FROM anchor)::int)%stride=0 AND extract(month FROM d)=extract(month FROM anchor)
       AND extract(day FROM d)=least(extract(day FROM anchor),extract(day FROM (date_trunc('month',d)+interval '1 month - 1 day')))
    END
  ), batch AS MATERIALIZED(
    SELECT gen_random_uuid() item, d,(d+p.local_time::time) AT TIME ZONE p.tzid AS at FROM matching
    WHERE NOT EXISTS(SELECT FROM visits v JOIN schedule_items s ON(s.tenant_id,s.id)=(v.tenant_id,v.schedule_item_id)
      WHERE v.tenant_id=account_id AND v.job_id=p.job_id AND v.occurrence_key=d::text AND (v.pattern_id=p.id OR s.state<>'cancelled'))
  ), items AS(
    INSERT INTO schedule_items(tenant_id,id,kind,title,property_id,local_day,starts_at,ends_at,duration_minutes,tzid,state,created_by)
    SELECT account_id,b.item,'visit',j.title,j.property_id,b.d,b.at,b.at+make_interval(mins=>p.duration_minutes),p.duration_minutes,p.tzid,'open',j.created_by FROM batch b,public.jobs j WHERE j.tenant_id=account_id AND j.id=p.job_id RETURNING id
  ) INSERT INTO visits(tenant_id,job_id,schedule_item_id,pattern_id,occurrence_key)
  SELECT account_id,p.job_id,i.id,p.id,b.d::text FROM items i JOIN batch b ON i.id=b.item;
  INSERT INTO schedule_assignments(tenant_id,schedule_item_id,member_id)
    SELECT account_id,v.schedule_item_id,a.member_id FROM visits v JOIN job_team_members a ON(a.tenant_id,a.job_id)=(v.tenant_id,v.job_id)
    JOIN members m ON(m.tenant_id,m.id)=(a.tenant_id,a.member_id) AND m.state='active'
    WHERE v.tenant_id=account_id AND v.pattern_id=p.id AND v.occurrence_key::date BETWEEN greatest(p.starts_on::date,coalesce(p.materialized_until::date+1,p.starts_on::date)) AND end_day::date
    ORDER BY v.occurrence_key,a.member_id ON CONFLICT DO NOTHING;

  UPDATE visit_patterns SET materialized_until=end_day,fill_attempts=0,fill_error=NULL,
    fill_retry_at=clock_timestamp() WHERE tenant_id=account_id AND id=p.id;
  RETURN true;
END $$;
ALTER FUNCTION fsm.apply_job_pattern(uuid,date) OWNER TO fsm_job_pattern_writer;
REVOKE ALL ON FUNCTION fsm.apply_job_pattern(uuid,date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fsm.apply_job_pattern(uuid,date) TO fsm_app_runtime;

-- Worker lookahead is bounded in local calendar days. Staff can explicitly extend a contract further.
CREATE FUNCTION fsm.fill_due_job_pattern(pattern_id uuid) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,public,fsm AS $$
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
        AND (s.state='paid' OR (s.state='trial' AND s.plan='Grow' AND upper(s.valid_during)-lower(s.valid_during)<=interval '14 days'))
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
END $$;
ALTER FUNCTION fsm.fill_due_job_pattern(uuid) OWNER TO fsm_job_pattern_writer;
REVOKE ALL ON FUNCTION fsm.fill_due_job_pattern(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fsm.fill_due_job_pattern(uuid) TO fsm_worker_runtime;
