CREATE TABLE staff_invitations (
 tenant_id uuid NOT NULL REFERENCES tenants(id), id uuid NOT NULL,
 member_id uuid NOT NULL, issued_by uuid NOT NULL, recipient text NOT NULL CHECK(recipient=lower(btrim(recipient))), request_hash bytea NOT NULL CHECK(octet_length(request_hash)=32),
 token_hash bytea NOT NULL CHECK(octet_length(token_hash)=32), locale text NOT NULL CHECK(locale IN ('en','es')),
 expires_at timestamptz NOT NULL, issued_at timestamptz NOT NULL DEFAULT now(), accepted_at timestamptz, revoked_at timestamptz,
 PRIMARY KEY(tenant_id,id), UNIQUE(tenant_id,token_hash),
 FOREIGN KEY(tenant_id,member_id) REFERENCES members(tenant_id,id),
 FOREIGN KEY(tenant_id,issued_by) REFERENCES members(tenant_id,id),
 CHECK(expires_at>issued_at), CHECK(accepted_at IS NULL OR revoked_at IS NULL)
);
CREATE UNIQUE INDEX one_pending_staff_invitation ON staff_invitations(tenant_id,member_id)
 WHERE accepted_at IS NULL AND revoked_at IS NULL;
ALTER TABLE staff_invitations ENABLE ROW LEVEL SECURITY;
ALTER TABLE staff_invitations FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON staff_invitations AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
CREATE POLICY tenant_access ON staff_invitations USING(true) WITH CHECK(true);
GRANT SELECT,INSERT,UPDATE(revoked_at) ON staff_invitations TO fsm_app_runtime;

CREATE TABLE fsm_hub_mail.local_staff_mailbox (
 tenant_id uuid NOT NULL REFERENCES tenants(id), invitation_id uuid NOT NULL, recipient text NOT NULL,
 subject text NOT NULL, body_text text NOT NULL, delivered_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(tenant_id,invitation_id), FOREIGN KEY(tenant_id,invitation_id) REFERENCES public.staff_invitations(tenant_id,id)
);
ALTER TABLE fsm_hub_mail.local_staff_mailbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE fsm_hub_mail.local_staff_mailbox FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON fsm_hub_mail.local_staff_mailbox AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
CREATE POLICY tenant_access ON fsm_hub_mail.local_staff_mailbox USING(true) WITH CHECK(true);
GRANT INSERT ON fsm_hub_mail.local_staff_mailbox TO fsm_app_runtime;

-- Staff account operators never receive general access to the global password directory.
CREATE FUNCTION fsm.prepare_invited_member(account uuid,operator uuid,sess uuid,mail text,staff_name text,new_role text,lang text)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE actual_role text; subject uuid; target public.members%ROWTYPE;
BEGIN
 IF account IS DISTINCT FROM fsm.tenant_id() THEN RETURN NULL; END IF;
 SELECT m.role_key INTO actual_role FROM public.members m JOIN public.access_sessions a ON(a.tenant_id,a.member_id)=(m.tenant_id,m.id)
 JOIN public.tenants t ON t.id=m.tenant_id AND t.access_state='open'
 JOIN public.role_capabilities r ON(r.role_key,r.capability,r.action)=(m.role_key,'team','configure')
 WHERE m.tenant_id=account AND m.id=operator AND m.state='active' AND a.id=sess
 AND a.revoked_at IS NULL AND a.expires_at>clock_timestamp() AND m.role_key IN ('owner','admin')
 AND EXISTS(SELECT FROM public.subscriptions sub WHERE sub.tenant_id=account AND sub.state IN ('paid','trial') AND sub.valid_during @> clock_timestamp())
 AND NOT EXISTS(SELECT FROM public.member_permissions p WHERE (p.tenant_id,p.member_id,p.capability,p.action,p.effect)=(account,operator,'team','configure','deny'))
 FOR UPDATE OF t;
 IF actual_role IS NULL OR new_role NOT IN ('admin','manager','crew_lead','senior_field_crew','field_crew') OR (new_role='admin' AND actual_role<>'owner')
 OR lang NOT IN ('en','es') OR mail IS DISTINCT FROM lower(btrim(mail)) OR length(mail)>254 OR position('@' in mail)<2 OR btrim(staff_name)='' THEN RETURN NULL; END IF;
 INSERT INTO public.identities(email) VALUES(mail) ON CONFLICT(email) DO NOTHING;
 SELECT id INTO STRICT subject FROM public.identities WHERE email=mail;
 SELECT * INTO target FROM public.members WHERE tenant_id=account AND identity_id=subject FOR UPDATE;
 IF FOUND THEN
   IF target.state<>'invited' OR target.role_key<>new_role OR target.display_name<>staff_name THEN
    RAISE EXCEPTION 'This membership already exists. Review the roster before issuing an invitation.' USING ERRCODE='23514'; END IF;
   UPDATE public.members SET preferred_locale=lang WHERE (tenant_id,id)=(account,target.id);
   RETURN target.id;
 END IF;
 INSERT INTO public.members(tenant_id,identity_id,display_name,role_key,state,preferred_locale)
 VALUES(account,subject,staff_name,new_role,'invited',lang) RETURNING * INTO target;
 RETURN target.id;
END $$;
REVOKE ALL ON FUNCTION fsm.prepare_invited_member(uuid,uuid,uuid,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fsm.prepare_invited_member(uuid,uuid,uuid,text,text,text,text) TO fsm_app_runtime;

CREATE FUNCTION fsm.preview_staff_invitation(account uuid, proof bytea)
RETURNS TABLE (member_id uuid,identity_id uuid,credential text,email text,staff_name text,workspace_name text,locale text,role_key text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
 SELECT m.id,person.id,person.password_hash,person.email,m.display_name,t.display_name,i.locale,m.role_key
 FROM public.staff_invitations i JOIN public.members m ON(m.tenant_id,m.id)=(i.tenant_id,i.member_id)
 JOIN public.tenants t ON t.id=i.tenant_id JOIN public.identities person ON person.id=m.identity_id
 WHERE i.tenant_id=account AND i.token_hash=proof AND m.state='invited' AND t.access_state='open'
 AND i.accepted_at IS NULL AND i.revoked_at IS NULL AND i.expires_at>statement_timestamp()
 AND EXISTS(SELECT FROM public.subscriptions sub WHERE sub.tenant_id=account AND sub.state IN ('paid','trial') AND sub.valid_during @> statement_timestamp())
$$;
REVOKE ALL ON FUNCTION fsm.preview_staff_invitation(uuid,bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fsm.preview_staff_invitation(uuid,bytea) TO fsm_identity_runtime;

CREATE FUNCTION fsm.accept_staff_invitation(account uuid,proof bytea,old_hash text,new_hash text,session_hash bytea)
RETURNS TABLE(expires_at timestamptz,member_id uuid,locale text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE invitation public.staff_invitations%ROWTYPE; person uuid; password_record text; actual_hash text;
BEGIN
 IF account IS DISTINCT FROM fsm.tenant_id() THEN RETURN; END IF;
 PERFORM id FROM public.tenants WHERE id=account AND access_state='open' FOR UPDATE;
 IF NOT FOUND THEN RETURN; END IF;
 SELECT * INTO invitation FROM public.staff_invitations i WHERE i.tenant_id=account AND i.token_hash=proof
  AND i.revoked_at IS NULL AND i.accepted_at IS NULL AND i.expires_at>clock_timestamp() FOR UPDATE;
 IF NOT FOUND OR NOT EXISTS(SELECT FROM public.subscriptions sub WHERE sub.tenant_id=account AND sub.state IN ('paid','trial') AND sub.valid_during @> clock_timestamp()) THEN RETURN; END IF;
 SELECT m.identity_id INTO person FROM public.members m WHERE (m.tenant_id,m.id)=(account,invitation.member_id) AND m.state='invited' FOR UPDATE;
 IF NOT FOUND THEN RETURN; END IF;
 SELECT x.password_hash INTO password_record FROM public.identities x WHERE x.id=person FOR UPDATE;
 IF password_record IS DISTINCT FROM old_hash OR (new_hash IS NOT NULL AND password_record IS NOT NULL) OR (password_record IS NULL AND new_hash IS NULL) THEN RETURN; END IF;
 actual_hash=coalesce(password_record,new_hash);
 IF password_record IS NULL THEN UPDATE public.identities SET password_hash=actual_hash WHERE id=person; END IF;
 UPDATE public.members SET state='active',activated_at=clock_timestamp(),preferred_locale=invitation.locale WHERE (tenant_id,id)=(account,invitation.member_id);
 UPDATE public.staff_invitations SET accepted_at=clock_timestamp() WHERE (tenant_id,id)=(account,invitation.id);
 UPDATE public.tenants SET policy_epoch=policy_epoch+1 WHERE id=account;
 INSERT INTO public.audit_events(tenant_id,actor_type,actor_id,event_type,object_type,object_id,safe_diff,request_id)
 VALUES(account,'member',invitation.member_id,'member.invitation_accepted','member',invitation.member_id,jsonb_build_object('locale',invitation.locale),gen_random_uuid());
 RETURN QUERY SELECT s.expires_at,invitation.member_id,invitation.locale FROM fsm.issue_password_session(account,person,actual_hash,session_hash,'staff-invitation') s;
 IF NOT FOUND THEN RAISE EXCEPTION 'Session issuance failed'; END IF;
END $$;
REVOKE ALL ON FUNCTION fsm.accept_staff_invitation(uuid,bytea,text,text,bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fsm.accept_staff_invitation(uuid,bytea,text,text,bytea) TO fsm_identity_runtime;

CREATE FUNCTION fsm.revoke_member_invitations() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
 UPDATE public.staff_invitations SET revoked_at=clock_timestamp() WHERE (tenant_id,member_id)=(NEW.tenant_id,NEW.id) AND accepted_at IS NULL AND revoked_at IS NULL;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION fsm.revoke_member_invitations() FROM PUBLIC;
CREATE TRIGGER close_pending_staff_invites AFTER UPDATE OF state ON members
 FOR EACH ROW WHEN(NEW.state='deactivated' AND OLD.state<>'deactivated') EXECUTE FUNCTION fsm.revoke_member_invitations();
