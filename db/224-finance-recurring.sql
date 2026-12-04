ALTER TABLE billing_reminders ADD COLUMN schedule_id uuid,
 ADD FOREIGN KEY (tenant_id,schedule_id) REFERENCES billing_schedules(tenant_id,id);

-- The invoice of an automatically charged cycle belongs to only that cycle. Manual
-- cycles may share a consolidated invoice but cannot initiate an automatic retry.
ALTER TABLE recurring_invoice_cycles ADD COLUMN manual boolean NOT NULL DEFAULT false;
ALTER TABLE recurring_invoice_cycles DROP CONSTRAINT recurring_invoice_cycles_tenant_id_invoice_id_key;
CREATE UNIQUE INDEX recurring_automatic_invoice ON recurring_invoice_cycles(tenant_id,invoice_id) WHERE NOT manual;
CREATE INDEX recurring_manual_invoice ON recurring_invoice_cycles(tenant_id,invoice_id) WHERE manual;

CREATE FUNCTION fsm.manual_period_reminder() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NOT NEW.autocollect AND NEW.mode='periodic' AND NEW.next_bill_at IS NOT NULL AND NEW.stopped_at IS NULL THEN
  INSERT INTO billing_reminders(tenant_id,job_id,schedule_id,due_at,kind,occurrence_key)
  VALUES(NEW.tenant_id,NEW.job_id,NEW.id,NEW.next_bill_at,'billing_schedule',
    NEW.id::text||'/period/'||(NEW.next_bill_at AT TIME ZONE NEW.tzid)::date)
  ON CONFLICT (tenant_id,occurrence_key) DO NOTHING;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER billing_schedule_reminder AFTER INSERT OR UPDATE OF next_bill_at,autocollect ON billing_schedules
 FOR EACH ROW EXECUTE FUNCTION fsm.manual_period_reminder();

CREATE FUNCTION fsm.manual_visit_reminder() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 INSERT INTO billing_reminders(tenant_id,job_id,schedule_id,visit_id,due_at,kind,occurrence_key)
 SELECT b.tenant_id,b.job_id,b.id,NEW.visit_id,NEW.completed_at,'billing_schedule',b.id::text||'/visit/'||NEW.visit_id
 FROM billing_schedules b WHERE (b.tenant_id,b.job_id)=(NEW.tenant_id,NEW.job_id) AND b.mode='per_visit'
 AND b.stopped_at IS NULL AND NOT b.autocollect AND NEW.completed_at>=b.configured_at
 AND (NEW.completed_at AT TIME ZONE b.tzid)::date>=b.anchor_date
 ON CONFLICT (tenant_id,occurrence_key) DO NOTHING;
 RETURN NEW;
END $$;
CREATE TRIGGER completed_visit_billing_reminder AFTER INSERT ON job_visit_earnings
 FOR EACH ROW EXECUTE FUNCTION fsm.manual_visit_reminder();

INSERT INTO billing_reminders(tenant_id,job_id,schedule_id,due_at,kind,occurrence_key)
 SELECT tenant_id,job_id,id,next_bill_at,'billing_schedule',id::text||'/period/'||(next_bill_at AT TIME ZONE tzid)::date
 FROM billing_schedules WHERE stopped_at IS NULL AND NOT autocollect AND mode='periodic' AND next_bill_at IS NOT NULL
 ON CONFLICT (tenant_id,occurrence_key) DO NOTHING;
INSERT INTO billing_reminders(tenant_id,job_id,schedule_id,visit_id,due_at,kind,occurrence_key)
 SELECT b.tenant_id,b.job_id,b.id,e.visit_id,e.completed_at,'billing_schedule',b.id::text||'/visit/'||e.visit_id
 FROM billing_schedules b JOIN job_visit_earnings e ON(e.tenant_id,e.job_id)=(b.tenant_id,b.job_id)
 WHERE b.stopped_at IS NULL AND NOT b.autocollect AND b.mode='per_visit' AND e.completed_at>=b.configured_at
 AND (e.completed_at AT TIME ZONE b.tzid)::date>=b.anchor_date
 ON CONFLICT (tenant_id,occurrence_key) DO NOTHING;

CREATE VIEW fsm.ready_billing_reminders WITH (security_invoker=true) AS
 SELECT r.* FROM billing_reminders r JOIN jobs j ON (j.tenant_id,j.id)=(r.tenant_id,r.job_id)
 LEFT JOIN billing_schedules b ON(b.tenant_id,b.id,b.job_id)=(r.tenant_id,r.schedule_id,r.job_id)
 WHERE r.dismissed_at IS NULL AND r.invoice_id IS NULL AND r.due_at<=statement_timestamp()
 AND ((r.kind='job_complete' AND j.kind='one_off' AND j.status<>'archived'
 AND NOT EXISTS(SELECT FROM progress_contracts x WHERE(x.tenant_id,x.job_id)=(r.tenant_id,j.id))
 AND NOT EXISTS(SELECT FROM invoice_sources s JOIN invoices n ON(n.tenant_id,n.id)=(s.tenant_id,s.invoice_id)
 WHERE(s.tenant_id,s.job_id)=(r.tenant_id,j.id) AND n.state NOT IN('reverted','void')))
 OR (r.kind='billing_schedule' AND j.kind IN ('recurring','as_needed') AND j.status NOT IN('closed','archived')
 AND b.stopped_at IS NULL AND NOT b.autocollect AND (j.ends_on IS NULL OR (r.due_at AT TIME ZONE b.tzid)::date<=j.ends_on)
 AND ((b.mode='periodic' AND r.visit_id IS NULL AND b.next_bill_at=r.due_at) OR (b.mode='per_visit' AND r.visit_id IS NOT NULL))
 AND NOT EXISTS(SELECT FROM recurring_invoice_cycles h WHERE(h.tenant_id,h.job_id)=(r.tenant_id,r.job_id)
 AND h.source_key=CASE WHEN r.visit_id IS NULL THEN 'period/'||(r.due_at AT TIME ZONE b.tzid)::date ELSE 'visit/'||r.visit_id END)));
GRANT SELECT ON fsm.ready_billing_reminders TO fsm_app_runtime;
GRANT INSERT ON billing_reminders TO fsm_worker_runtime;

CREATE FUNCTION fsm.next_billing_date(anchor date,due date,rule text) RETURNS date
LANGUAGE plpgsql IMMUTABLE STRICT AS $$
DECLARE parts text[]; frequency text; stride int; target date;
BEGIN
 parts:=regexp_match(rule,'^FREQ=(DAILY|WEEKLY|MONTHLY|YEARLY)(?:;INTERVAL=([1-9][0-9]*))?$');
 IF parts IS NULL THEN RAISE EXCEPTION 'Unsupported billing cadence.'; END IF;
 frequency:=parts[1]; stride:=coalesce(parts[2],'1')::int;
 IF frequency='DAILY' THEN RETURN due+stride; END IF;
 IF frequency='WEEKLY' THEN RETURN due+7*stride; END IF;
 target:=(date_trunc('month',due)+make_interval(months=>stride*CASE WHEN frequency='YEARLY' THEN 12 ELSE 1 END))::date;
 RETURN least((target+interval '1 month - 1 day')::date,target+extract(day FROM anchor)::int-1);
END $$;

CREATE FUNCTION fsm.skip_realized_manual_periods() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE due date;
BEGIN
 IF NOT NEW.autocollect AND NEW.mode='periodic' AND NEW.next_bill_at IS NOT NULL AND NEW.stopped_at IS NULL THEN
  due:=(NEW.next_bill_at AT TIME ZONE NEW.tzid)::date;
  WHILE EXISTS(SELECT FROM recurring_invoice_cycles r WHERE (r.tenant_id,r.job_id,r.source_key)=
     (NEW.tenant_id,NEW.job_id,'period/'||due)) LOOP
    due:=fsm.next_billing_date(NEW.anchor_date,due,NEW.rrule);
    NEW.next_bill_at:=due::timestamp AT TIME ZONE NEW.tzid;
  END LOOP;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER skip_realized_manual_periods BEFORE INSERT OR UPDATE OF next_bill_at,autocollect ON billing_schedules
 FOR EACH ROW EXECUTE FUNCTION fsm.skip_realized_manual_periods();
UPDATE billing_schedules b SET next_bill_at=b.next_bill_at WHERE b.stopped_at IS NULL AND b.mode='periodic' AND NOT b.autocollect
 AND EXISTS(SELECT FROM recurring_invoice_cycles r WHERE (r.tenant_id,r.job_id,r.source_key)=
 (b.tenant_id,b.job_id,'period/'||(b.next_bill_at AT TIME ZONE b.tzid)::date));
