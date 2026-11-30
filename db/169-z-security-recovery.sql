-- Identity recovery survives subscription changes. A workspace-issued challenge retains
-- its originating account, even when the identity belongs to several business locations.
ALTER TABLE credential_recovery ADD COLUMN issuing_tenant_id uuid REFERENCES tenants(id);
CREATE OR REPLACE FUNCTION fsm.mint_queued_recovery(t uuid,request uuid,token bytea) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE a public.identities;
BEGIN
 IF t IS DISTINCT FROM fsm.tenant_id() OR octet_length(token)<>32 THEN RETURN NULL; END IF;
 SELECT i.* INTO a FROM public.identities i JOIN public.security_recovery_requests r ON r.email=i.email AND r.tenant_id=t AND r.id=request AND r.completed_at IS NULL
 WHERE i.password_hash IS NOT NULL AND EXISTS(SELECT FROM public.members m WHERE m.tenant_id=t AND m.state='active' AND m.identity_id=i.id) FOR UPDATE OF i;
 IF NOT FOUND OR EXISTS(SELECT FROM public.credential_recovery cr WHERE cr.identity_id=a.id AND cr.used_at IS NULL AND cr.created_at>clock_timestamp()-interval '1 minute') THEN RETURN NULL;END IF;
 UPDATE public.credential_recovery SET used_at=now() WHERE identity_id=a.id AND used_at IS NULL;
 INSERT INTO public.credential_recovery(token_digest,identity_id,expires_at,issuing_tenant_id) VALUES(token,a.id,now()+interval '15 minutes',t);
 RETURN a.email;
END $$;
CREATE FUNCTION fsm.recovery_policy(digest bytea) RETURNS TABLE(
  identity_id uuid,account_id uuid,access text,country text,channel text,expires_at timestamptz,at timestamptz,grants jsonb
) LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT c.identity_id,t.id,t.access_state,t.country,t.channel,c.expires_at,clock_timestamp(),
  coalesce((SELECT jsonb_agg(jsonb_build_object('resource',v.capability,'action',v.action,'scope','own','effect','allow')) FROM public.principal_capabilities v WHERE v.principal='password_recovery'),'[]'::jsonb)
 FROM public.credential_recovery c JOIN public.tenants t ON t.id=c.issuing_tenant_id
 WHERE c.token_digest=digest AND c.used_at IS NULL AND c.expires_at>clock_timestamp()
$$;
REVOKE ALL ON FUNCTION fsm.recovery_policy(bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fsm.recovery_policy(bytea) TO fsm_identity_runtime;
