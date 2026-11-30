-- A console receives an expiring token in a separate workspace with synthetic records and no sign-in password.
ALTER TABLE developer_sandboxes ADD COLUMN sandbox_tenant_id uuid UNIQUE REFERENCES tenants(id);
GRANT SELECT ON developer_sandboxes TO fsm_app_runtime;
CREATE FUNCTION fsm.sandbox_authorizer(t uuid,m uuid,sid uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
 SELECT t=fsm.tenant_id() AND EXISTS(SELECT FROM public.access_sessions a JOIN public.members mbr ON(mbr.tenant_id,mbr.id)=(a.tenant_id,a.member_id)
  JOIN public.tenants tt ON tt.id=mbr.tenant_id WHERE a.tenant_id=t AND a.id=sid AND mbr.id=m AND mbr.state='active' AND mbr.role_key IN('owner','admin')
  AND a.expires_at>clock_timestamp() AND a.revoked_at IS NULL AND tt.access_state='open'
  AND EXISTS(SELECT FROM public.role_capabilities c WHERE c.role_key=mbr.role_key AND c.capability='developers' AND c.action='configure')
  AND NOT EXISTS(SELECT FROM public.member_permissions p WHERE p.tenant_id=t AND p.member_id=m AND p.capability IN('developers','settings') AND p.action='configure' AND p.effect='deny'));
$$;
CREATE FUNCTION fsm.create_app_sandbox(t uuid,m uuid,sid uuid) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE dst uuid := gen_random_uuid(); ident uuid := gen_random_uuid(); actor uuid := gen_random_uuid(); app uuid := gen_random_uuid(); gid uuid := gen_random_uuid(); existing uuid;
 scopes text[] := ARRAY['search_clients','search_properties','search_requests','search_quotes','search_jobs','search_invoices','upsert_client','upsert_property','create_request','create_quote','api:read'];
BEGIN
 IF NOT fsm.sandbox_authorizer(t,m,sid) THEN RAISE EXCEPTION 'Sandbox unavailable' USING ERRCODE='42501'; END IF;
 SELECT id INTO existing FROM public.developer_sandboxes WHERE tenant_id=t AND created_by=m AND expires_at>clock_timestamp() AND sandbox_tenant_id IS NOT NULL LIMIT 1;
 IF FOUND THEN RETURN existing; END IF;
 INSERT INTO public.tenants(id,display_name,country,currency,timezone) SELECT dst,'Developer sandbox',country,currency,timezone FROM public.tenants WHERE id=t;
 INSERT INTO public.subscriptions(tenant_id,plan,state,included_seats,extra_seats,commitment,regular_monthly_equivalent,valid_during) VALUES(dst,'Grow','trial',5,0,'month_to_month',0,tstzrange(now(),now()+interval '14 days','[)'));
 INSERT INTO public.identities(id,email) VALUES(ident,'sandbox-'||ident::text||'@console.invalid');
 INSERT INTO public.members(tenant_id,id,identity_id,display_name,role_key,state,activated_at) VALUES(dst,actor,ident,'Developer console','owner','active',now());
 INSERT INTO public.oauth_apps(id,developer_id,registered_tenant,slug,display_name,visibility,allowed_scopes,redirect_uris) VALUES(app,ident,dst,'console-'||dst::text,'GraphiQL console','private',scopes,ARRAY[]::text[]);
 INSERT INTO public.oauth_grants(tenant_id,id,app_id,member_id,scopes) VALUES(dst,gid,app,actor,scopes);
 INSERT INTO public.assistant_grants(tenant_id,member_id,oauth_grant_id,external_app,selected_tools) VALUES(dst,actor,gid,app,array_remove(scopes,'api:read'));
 INSERT INTO public.clients(tenant_id,kind,display_name,lifecycle,created_by,converted_at) VALUES(dst,'company','Sample service company','client',actor,now());
 INSERT INTO public.developer_sandboxes(tenant_id,app_id,created_by,schema_date,fixture_version,expires_at,sandbox_tenant_id)
 VALUES(t,app,m,'2026-11-01','service-company-1',now()+interval '14 days',dst) RETURNING id INTO existing;
 RETURN existing;
END $$;
CREATE FUNCTION fsm.issue_sandbox_access(t uuid,m uuid,sid uuid,sandbox uuid,token_digest bytea) RETURNS timestamptz LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE row public.developer_sandboxes%ROWTYPE; until timestamptz; active_grant uuid;
BEGIN
 IF NOT fsm.sandbox_authorizer(t,m,sid) OR octet_length(token_digest)<>32 THEN RAISE EXCEPTION 'Sandbox unavailable' USING ERRCODE='42501'; END IF;
 SELECT * INTO STRICT row FROM public.developer_sandboxes WHERE tenant_id=t AND id=sandbox AND created_by=m AND expires_at>clock_timestamp();
 until=least(row.expires_at,clock_timestamp()+interval '15 minutes');
 SELECT id INTO STRICT active_grant FROM public.oauth_grants WHERE tenant_id=row.sandbox_tenant_id AND app_id=row.app_id AND revoked_at IS NULL;
 INSERT INTO public.oauth_tokens(tenant_id,grant_id,family_id,kind,token_digest,expires_at) VALUES(row.sandbox_tenant_id,active_grant,gen_random_uuid(),'access',token_digest,until);RETURN until;
END $$;
CREATE FUNCTION fsm.console_owner_current(t uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
 SELECT NOT EXISTS(SELECT FROM public.developer_sandboxes s WHERE s.sandbox_tenant_id=t AND (s.expires_at<=clock_timestamp() OR NOT EXISTS(
 SELECT FROM public.members m JOIN public.tenants tt ON tt.id=m.tenant_id WHERE (m.tenant_id,m.id)=(s.tenant_id,s.created_by) AND m.role_key IN('owner','admin') AND m.state='active' AND tt.access_state='open' AND NOT EXISTS(
 SELECT FROM public.member_permissions p WHERE(p.tenant_id,p.member_id)=(m.tenant_id,m.id) AND p.capability IN('developers','settings') AND p.action='configure' AND p.effect='deny'))));
$$;
REVOKE ALL ON FUNCTION fsm.sandbox_authorizer(uuid,uuid,uuid),fsm.create_app_sandbox(uuid,uuid,uuid),fsm.issue_sandbox_access(uuid,uuid,uuid,uuid,bytea),fsm.console_owner_current(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fsm.create_app_sandbox(uuid,uuid,uuid),fsm.issue_sandbox_access(uuid,uuid,uuid,uuid,bytea),fsm.console_owner_current(uuid) TO fsm_app_runtime;
