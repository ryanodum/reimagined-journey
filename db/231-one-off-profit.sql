-- The same cutoff and rounding serve the job, digest, dashboard and report.
CREATE FUNCTION fsm.one_off_profit(t uuid, job uuid, as_of date)
RETURNS TABLE(revenue bigint,material bigint,labor bigint,expenses bigint,threshold_id uuid,threshold_bps integer,below boolean)
LANGUAGE sql STABLE AS $$
  WITH subject AS (
    SELECT j.job_type,((as_of+1)::timestamp AT TIME ZONE a.timezone) until_at
    FROM public.jobs j JOIN public.tenants a ON a.id=j.tenant_id
    WHERE j.tenant_id=t AND j.id=job AND j.kind='one_off'
  ), amounts AS (
    SELECT l.revenue,l.material,
      coalesce((SELECT round(sum(extract(epoch FROM least(e.ended_at,s.until_at)-e.started_at)*e.frozen_hourly_minor/3600))
        FROM public.time_entries e WHERE e.tenant_id=t AND e.job_id=job AND e.is_payable
        AND e.ended_at IS NOT NULL AND e.started_at<s.until_at),0)::bigint labor,
      coalesce((SELECT sum(amount_minor) FROM public.expenses WHERE tenant_id=t AND job_id=job AND expense_on<=as_of),0)::bigint expenses,
      threshold.id threshold_id,threshold.margin_basis_points threshold_bps
    FROM subject s CROSS JOIN LATERAL (
      SELECT coalesce(sum(gross-discount),0)::bigint revenue,coalesce(sum(cost),0)::bigint material FROM fsm.job_pricing_lines(t,job)
    ) l LEFT JOIN LATERAL (
      SELECT id,margin_basis_points FROM public.profit_thresholds p WHERE p.tenant_id=t AND p.enabled
       AND (scope='account' OR (scope='job_type' AND p.job_type=s.job_type) OR (scope='job' AND job_id=job))
      ORDER BY CASE scope WHEN 'job' THEN 1 WHEN 'job_type' THEN 2 ELSE 3 END LIMIT 1
    ) threshold ON true)
  SELECT a.*,coalesce(revenue>0 AND (revenue::numeric-material-labor-expenses)*10000<revenue::numeric*threshold_bps,false)
  FROM amounts a
$$;
REVOKE ALL ON FUNCTION fsm.one_off_profit(uuid,uuid,date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fsm.one_off_profit(uuid,uuid,date) TO fsm_app_runtime,fsm_worker_runtime;
GRANT INSERT ON audit_events TO fsm_worker_runtime;
CREATE FUNCTION fsm.record_profit_alert() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO public.audit_events(tenant_id,actor_type,event_type,object_type,object_id,request_id)
  VALUES(NEW.tenant_id,'worker','job.below_margin','job',NEW.job_id,NEW.id);
  RETURN NEW;
END $$;
CREATE TRIGGER profit_alert_activity AFTER INSERT ON profit_alerts FOR EACH ROW EXECUTE FUNCTION fsm.record_profit_alert();
GRANT EXECUTE ON FUNCTION fsm.one_off_profit(uuid,uuid,date),fsm.job_pricing_lines(uuid,uuid) TO fsm_report_reader;
GRANT SELECT(tenant_id,id,enabled,scope,job_id,job_type,margin_basis_points) ON profit_thresholds TO fsm_report_reader;
GRANT SELECT(tenant_id,job_id,discount_order,effective_rates) ON document_tax_overrides TO fsm_report_reader;
