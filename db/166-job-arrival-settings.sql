CREATE FUNCTION fsm.visit_arrival_window(t uuid,job uuid) RETURNS integer LANGUAGE sql STABLE SECURITY INVOKER SET search_path=pg_catalog,pg_temp AS $$
 SELECT coalesce(j.arrival_window_minutes,d.arrival_window_minutes)
 FROM public.jobs j LEFT JOIN public.field_settings d ON d.tenant_id=j.tenant_id
 WHERE j.tenant_id=t AND j.id=job AND t=fsm.tenant_id()
$$;
GRANT SELECT(tenant_id,arrival_window_minutes) ON field_settings TO fsm_worker_runtime;
