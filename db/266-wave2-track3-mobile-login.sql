-- Password verification happens in the identity runtime before workspace discovery.
CREATE FUNCTION fsm.password_workspaces(subject uuid, verified_hash text)
RETURNS TABLE(id uuid, "displayName" text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT t.id,t.display_name FROM public.identities i
  JOIN public.members m ON m.identity_id=i.id AND m.state='active'
  JOIN public.tenants t ON t.id=m.tenant_id AND t.access_state='open'
  WHERE i.id=subject AND i.password_hash=verified_hash ORDER BY t.display_name,t.id
$$;
REVOKE ALL ON FUNCTION fsm.password_workspaces(uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fsm.password_workspaces(uuid,text) TO fsm_identity_runtime;

-- One eligible workspace is enough to deliver a reset for this shared identity.
-- Return no account information to the public recovery handler.
CREATE FUNCTION fsm.queue_email_recovery(address text) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  INSERT INTO public.security_recovery_requests(tenant_id,email)
  SELECT m.tenant_id,i.email FROM public.identities i
  JOIN public.members m ON m.identity_id=i.id AND m.state='active'
  JOIN public.tenants t ON t.id=m.tenant_id
  WHERE i.email=address AND i.password_hash IS NOT NULL
  ORDER BY (t.access_state='open') DESC,m.tenant_id LIMIT 1
$$;
REVOKE ALL ON FUNCTION fsm.queue_email_recovery(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fsm.queue_email_recovery(text) TO fsm_identity_runtime;
