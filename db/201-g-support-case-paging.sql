-- Apply roster and session checks before looking up a case or paging its assignment history.
CREATE FUNCTION fsm.support_case_page(
  session_digest bytea, wanted uuid, before_time timestamptz, before_id uuid, page_size integer
) RETURNS TABLE (
  id uuid, tenant_id uuid, business text, operator_id uuid, operator_session uuid,
  expires_at timestamptz, queue text, summary text, status text, sort_time text
) LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
  SELECT c.id, c.tenant_id, t.display_name, s.operator_id, s.id, s.expires_at,
         c.queue, c.summary, c.status, c.created_at::text
  FROM fsm.support_sessions s
  JOIN fsm.support_operators o ON o.identity_id=s.operator_id AND o.active
  JOIN public.support_cases c ON c.assigned_specialist=o.identity_id AND c.queue=ANY(o.queues)
  JOIN public.tenants t ON t.id=c.tenant_id AND t.access_state='open'
  WHERE s.token_digest=session_digest AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()
    AND (wanted IS NULL OR c.id=wanted)
    AND (before_time IS NULL OR (c.created_at,c.id)<(before_time,before_id))
  ORDER BY c.created_at DESC, c.id DESC
  LIMIT least(greatest(page_size,1),500)
$$;
REVOKE ALL ON FUNCTION fsm.support_case_page(bytea,uuid,timestamptz,uuid,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fsm.support_case_page(bytea,uuid,timestamptz,uuid,integer)
  TO fsm_identity_runtime,fsm_app_runtime;
CREATE INDEX support_case_assignment_page ON support_cases(assigned_specialist,created_at DESC,id DESC);
