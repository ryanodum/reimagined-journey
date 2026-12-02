CREATE INDEX service_notice_job_close_history
    ON service_notice_events (tenant_id, target_id, record_version DESC) WHERE kind = 'job_closed';

-- A scheduled calendar activity and its linked public post change in the same transaction.
CREATE FUNCTION fsm.reflect_calendar_post() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
    IF NEW.status IN ('sent', 'cancelled', 'missed') THEN
        UPDATE public.marketing_activities SET
            status = CASE NEW.status WHEN 'sent' THEN 'published' ELSE NEW.status END,
            version = version + 1
        WHERE tenant_id = NEW.tenant_id AND post_id = NEW.id AND status = 'scheduled';
    ELSIF NEW.status = 'scheduled' THEN
        UPDATE public.marketing_activities SET status = 'scheduled', due_at = NEW.scheduled_at,
            idea = NEW.body, approved_by = NEW.approved_by, approved_at = statement_timestamp(), version = version + 1
        WHERE tenant_id = NEW.tenant_id AND post_id = NEW.id AND status IN ('draft', 'missed', 'scheduled')
            AND (status, due_at, idea, approved_by) IS DISTINCT FROM ('scheduled'::text, NEW.scheduled_at, NEW.body, NEW.approved_by);
    ELSIF NEW.status = 'draft' THEN
        UPDATE public.marketing_activities SET status = 'draft', idea = NEW.body,
            approved_by = NULL, approved_at = NULL, version = version + 1
        WHERE tenant_id = NEW.tenant_id AND post_id = NEW.id AND status IN ('scheduled','draft','missed')
            AND (status, idea) IS DISTINCT FROM ('draft'::text, NEW.body);
    END IF;
    RETURN NULL;
END $$;

CREATE TRIGGER reflect_calendar_post AFTER UPDATE OF status ON social_posts
    FOR EACH ROW EXECUTE FUNCTION fsm.reflect_calendar_post();

-- Reconcile projections written before every publisher path maintained the calendar.
UPDATE marketing_activities a SET status = CASE p.status WHEN 'sent' THEN 'published' ELSE p.status END,
    version = a.version + 1
FROM social_posts p WHERE (a.tenant_id,a.post_id) = (p.tenant_id,p.id) AND a.status='scheduled'
    AND p.status IN ('sent','cancelled','missed');

UPDATE marketing_activities a SET status='draft', idea=p.body, approved_by=NULL, approved_at=NULL,
    version = a.version + 1
FROM social_posts p WHERE (a.tenant_id,a.post_id)=(p.tenant_id,p.id) AND a.status='scheduled' AND p.status='draft';

UPDATE marketing_activities a SET due_at=p.scheduled_at, version=a.version+1
FROM social_posts p WHERE (a.tenant_id,a.post_id)=(p.tenant_id,p.id) AND a.status='scheduled'
    AND p.status='scheduled' AND a.due_at IS DISTINCT FROM p.scheduled_at;

UPDATE retention_deliveries d SET state='delivered',last_error=NULL
WHERE d.state='failed' AND EXISTS (SELECT FROM retention_receipts r
    WHERE r.tenant_id=d.tenant_id AND r.delivery_id=d.id AND r.event_type='delivered');
