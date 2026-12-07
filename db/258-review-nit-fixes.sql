CREATE OR REPLACE FUNCTION fsm.commission_on_transition() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE earned date; source_job uuid;
BEGIN
  SELECT (now() AT TIME ZONE timezone)::date INTO earned FROM tenants WHERE id=NEW.tenant_id;
  IF TG_TABLE_NAME='jobs' THEN
    PERFORM fsm.earn_commissions(NEW.tenant_id,NEW.id,NULL,earned);
  ELSE
    PERFORM fsm.earn_commissions(NEW.tenant_id,NULL,NEW.id,earned);
    FOR source_job IN
      SELECT j.id FROM jobs j
      WHERE j.tenant_id=NEW.tenant_id
        AND (j.status='closed' OR (j.kind='one_off' AND j.status='requires_invoicing'))
        AND j.id IN (
          SELECT job_id FROM invoice_sources WHERE tenant_id=j.tenant_id AND invoice_id=NEW.id
          UNION
          SELECT job_id FROM invoice_lines WHERE tenant_id=j.tenant_id AND invoice_id=NEW.id AND job_id IS NOT NULL
        )
        AND EXISTS (
          SELECT FROM commission_entries e
          WHERE (e.tenant_id,e.job_id)=(j.tenant_id,j.id)
            AND e.invoice_id IS NULL AND e.status='void'
        )
        AND NOT EXISTS (
          SELECT FROM invoices i
          WHERE i.tenant_id=j.tenant_id
            AND i.state NOT IN ('paid','void','reverted')
            AND (
              EXISTS (SELECT FROM invoice_sources s WHERE (s.tenant_id,s.invoice_id,s.job_id)=(i.tenant_id,i.id,j.id))
              OR EXISTS (SELECT FROM invoice_lines l WHERE (l.tenant_id,l.invoice_id,l.job_id)=(i.tenant_id,i.id,j.id))
            )
        )
    LOOP
      PERFORM fsm.earn_commissions(NEW.tenant_id,source_job,NULL,earned);
    END LOOP;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION fsm.commission_on_transition() FROM PUBLIC;
