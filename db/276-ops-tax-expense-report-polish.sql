ALTER TABLE jobs ADD COLUMN closed_at timestamptz;
UPDATE jobs j SET closed_at=e.closed_at
FROM (SELECT tenant_id,aggregate_id,max(recorded_at) closed_at FROM outbox_events
      WHERE topic='job.closed' GROUP BY tenant_id,aggregate_id) e
WHERE (j.tenant_id,j.id)=(e.tenant_id,e.aggregate_id) AND j.status IN ('closed','archived');
CREATE INDEX IF NOT EXISTS jobs_tenant_closed_at_idx ON jobs(tenant_id, closed_at) WHERE closed_at IS NOT NULL;
GRANT SELECT(closed_at), UPDATE(closed_at) ON jobs TO fsm_app_runtime, fsm_worker_runtime;
GRANT SELECT(closed_at) ON jobs TO fsm_report_reader;

ALTER TABLE tax_profiles ALTER COLUMN discount_order SET DEFAULT 'proportional';
ALTER TABLE invoices ALTER COLUMN discount_order SET DEFAULT 'proportional';

CREATE OR REPLACE FUNCTION fsm.capture_initial_taxes() RETURNS trigger LANGUAGE plpgsql
SECURITY DEFINER SET search_path=pg_catalog,public,fsm AS $$
DECLARE choice uuid; rates jsonb; ordering text; local_day date;
BEGIN
  IF TG_TABLE_NAME='jobs' THEN
    SELECT tax_profile_id,effective_rates,discount_order INTO choice,rates,ordering
    FROM document_tax_overrides WHERE tenant_id=NEW.tenant_id AND quote_id=NEW.quote_id;
  END IF;
  IF rates IS NULL THEN
    SELECT id,discount_order INTO choice,ordering FROM tax_profiles
    WHERE tenant_id=NEW.tenant_id AND retired_at IS NULL AND (is_default OR id=(
      SELECT tax_profile_id FROM property_tax_settings WHERE tenant_id=NEW.tenant_id AND property_id=NEW.property_id))
    ORDER BY is_default ASC LIMIT 1;
    SELECT (NEW.created_at AT TIME ZONE timezone)::date INTO local_day FROM tenants WHERE id=NEW.tenant_id;
    rates:=fsm.tax_rates_on(NEW.tenant_id,choice,local_day);
  END IF;
  INSERT INTO document_tax_overrides(tenant_id,quote_id,job_id,tax_profile_id,effective_rates,discount_order,explicit_choice)
  VALUES(NEW.tenant_id,CASE WHEN TG_TABLE_NAME='quotes' THEN NEW.id END,
    CASE WHEN TG_TABLE_NAME='jobs' THEN NEW.id END,choice,rates,coalesce(ordering,'proportional'),false);
  RETURN NEW;
END $$;

ALTER TABLE visits ADD COLUMN conflict_exception boolean NOT NULL DEFAULT false,
  ADD COLUMN conflict_note text, ADD CHECK (conflict_exception=(conflict_note IS NOT NULL));
GRANT UPDATE(conflict_exception,conflict_note) ON visits TO fsm_job_pattern_writer;

-- A dispatcher can resolve an exception through any existing assignment path.
CREATE FUNCTION fsm.resolve_visit_conflict() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
  UPDATE visits SET conflict_exception=false,conflict_note=NULL
    WHERE tenant_id=NEW.tenant_id AND schedule_item_id=NEW.schedule_item_id AND conflict_exception;
  RETURN NULL;
END $$;
ALTER FUNCTION fsm.resolve_visit_conflict() OWNER TO fsm_job_pattern_writer;
REVOKE ALL ON FUNCTION fsm.resolve_visit_conflict() FROM PUBLIC;
CREATE TRIGGER resolve_visit_conflict AFTER INSERT ON schedule_assignments
  FOR EACH ROW EXECUTE FUNCTION fsm.resolve_visit_conflict();

CREATE OR REPLACE FUNCTION fsm.apply_job_pattern(request_pattern_id uuid,through_day date) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,fsm AS $$
DECLARE
  account_id uuid:=fsm.tenant_id(); p visit_patterns%ROWTYPE; end_day date;
  item_id uuid; team uuid[]; violated text;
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
  SELECT array_agg(a.member_id ORDER BY a.member_id) INTO team
    FROM job_team_members a JOIN members m ON (m.tenant_id,m.id)=(a.tenant_id,a.member_id)
    WHERE a.tenant_id=account_id AND a.job_id=p.job_id AND m.state='active';
  SET CONSTRAINTS worker_reservations_no_overlap IMMEDIATE;
  FOR item_id IN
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
  ), inserted AS (
    INSERT INTO visits(tenant_id,job_id,schedule_item_id,pattern_id,occurrence_key)
    SELECT account_id,p.job_id,i.id,p.id,b.d::text FROM items i JOIN batch b ON i.id=b.item
    RETURNING schedule_item_id,occurrence_key
  ) SELECT schedule_item_id FROM inserted ORDER BY occurrence_key
  LOOP
    -- The exception block is a savepoint around the whole team's assignment.
    -- A reservation overlap leaves the occurrence open with no partial assignments.
    BEGIN
      INSERT INTO schedule_assignments(tenant_id,schedule_item_id,member_id)
        SELECT account_id,item_id,member FROM unnest(team) member ORDER BY member;
    EXCEPTION WHEN exclusion_violation THEN
      GET STACKED DIAGNOSTICS violated = CONSTRAINT_NAME;
      IF violated <> 'worker_reservations_no_overlap' THEN RAISE; END IF;
      UPDATE visits SET conflict_exception=true,
        conflict_note='Assigned worker scheduling conflict - requires dispatcher reassignment'
        WHERE tenant_id=account_id AND schedule_item_id=item_id;
    END;
  END LOOP;
  UPDATE visit_patterns SET materialized_until=end_day,fill_attempts=0,fill_error=NULL,
    fill_retry_at=clock_timestamp() WHERE tenant_id=account_id AND id=p.id;
  RETURN true;
END $$;

-- The command retains its immutable replay receipt. These separate fields hold
-- the validated submission until review creates its mandatory posted expense.
ALTER TABLE workforce_commands ADD COLUMN expense_submission jsonb,
  ADD COLUMN expense_review_state text CHECK (expense_review_state IN ('pending','approved','rejected')),
  ADD CHECK ((expense_review_state IS NULL)=(expense_submission IS NULL));
CREATE INDEX workforce_pending_expenses ON workforce_commands(tenant_id)
  WHERE expense_review_state='pending';
GRANT UPDATE(expense_submission,expense_review_state) ON workforce_commands TO fsm_app_runtime;
