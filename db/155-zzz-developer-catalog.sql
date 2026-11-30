ALTER TABLE oauth_apps ADD COLUMN invited_tenants uuid[] NOT NULL DEFAULT ARRAY[]::uuid[];
ALTER POLICY registry_visibility ON oauth_apps USING(visibility='published' OR registered_tenant=fsm.tenant_id() OR fsm.tenant_id()=ANY(invited_tenants));
CREATE TABLE developer_marketplace_reviewers(identity_id uuid PRIMARY KEY REFERENCES identities(id),enabled boolean NOT NULL DEFAULT true);
CREATE TABLE marketplace_review_events(tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL DEFAULT gen_random_uuid(),
 app_id uuid NOT NULL REFERENCES oauth_apps(id),reviewer_identity uuid NOT NULL REFERENCES identities(id),decision text NOT NULL CHECK(decision IN('published','private')),
 note text NOT NULL CHECK(length(note) BETWEEN 1 AND 1000),reviewed_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(tenant_id,id));
ALTER TABLE marketplace_review_events ENABLE ROW LEVEL SECURITY; ALTER TABLE marketplace_review_events FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON marketplace_review_events AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
CREATE POLICY tenant_runtime ON marketplace_review_events USING(true) WITH CHECK(true);
GRANT SELECT ON marketplace_review_events TO fsm_app_runtime;

CREATE FUNCTION fsm.private_install_limit() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE listing text; slots integer;
BEGIN
 PERFORM pg_advisory_xact_lock(hashtextextended('oauth/'||NEW.app_id::text,0));
 SELECT visibility INTO listing FROM public.oauth_apps WHERE id=NEW.app_id;
 IF listing IN('private','pending') AND EXISTS(SELECT FROM public.subscriptions s WHERE s.tenant_id=NEW.tenant_id AND s.state='paid' AND s.valid_during @> statement_timestamp()) THEN
 SELECT count(DISTINCT g.tenant_id) INTO slots FROM public.oauth_grants g JOIN public.subscriptions s ON s.tenant_id=g.tenant_id
 WHERE g.app_id=NEW.app_id AND g.tenant_id<>NEW.tenant_id AND g.revoked_at IS NULL AND s.state='paid' AND s.valid_during @> statement_timestamp();
 IF slots>=5 THEN RAISE EXCEPTION 'Marketplace review is required for another paid workspace' USING ERRCODE='23514';END IF;
 END IF;RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION fsm.private_install_limit() FROM PUBLIC;
CREATE TRIGGER enforce_private_installs BEFORE INSERT ON oauth_grants FOR EACH ROW EXECUTE FUNCTION fsm.private_install_limit();

CREATE FUNCTION fsm.review_marketplace(t uuid,m uuid,sid uuid,target uuid,publish boolean,note text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE identity_key uuid; owner_t uuid; decision text;
BEGIN
 IF NOT fsm.sandbox_authorizer(t,m,sid) OR note IS NULL OR length(trim(note)) NOT BETWEEN 1 AND 1000 THEN RAISE EXCEPTION 'Review unavailable' USING ERRCODE='42501';END IF;
 SELECT r.identity_id INTO identity_key FROM public.developer_marketplace_reviewers r JOIN public.members mb ON mb.identity_id=r.identity_id
 WHERE mb.tenant_id=t AND mb.id=m AND r.enabled;
 IF NOT FOUND THEN RAISE EXCEPTION 'Review unavailable' USING ERRCODE='42501';END IF;
 SELECT registered_tenant INTO owner_t FROM public.oauth_apps WHERE id=target AND visibility='pending' AND registered_tenant<>t AND developer_id<>identity_key FOR UPDATE;
 IF NOT FOUND THEN RETURN false;END IF;
 decision=CASE WHEN publish THEN 'published' ELSE 'private' END;
 UPDATE public.oauth_apps SET visibility=decision,reviewed_at=now() WHERE id=target;
 INSERT INTO public.marketplace_review_events(tenant_id,app_id,reviewer_identity,decision,note) VALUES(owner_t,target,identity_key,decision,trim(note));RETURN true;
END $$;
CREATE FUNCTION fsm.pending_apps(t uuid,m uuid,sid uuid) RETURNS TABLE(id uuid,name text,slug text,requested_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
 SELECT a.id,a.display_name,a.slug,a.submitted_at FROM public.oauth_apps a WHERE a.visibility='pending' AND a.registered_tenant<>t
 AND fsm.sandbox_authorizer(t,m,sid) AND EXISTS(SELECT FROM public.developer_marketplace_reviewers r JOIN public.members mb ON mb.identity_id=r.identity_id
 WHERE mb.tenant_id=t AND mb.id=m AND r.enabled AND a.developer_id<>mb.identity_id) ORDER BY a.submitted_at,a.id LIMIT 100;
$$;
REVOKE ALL ON FUNCTION fsm.review_marketplace(uuid,uuid,uuid,uuid,boolean,text),fsm.pending_apps(uuid,uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fsm.review_marketplace(uuid,uuid,uuid,uuid,boolean,text),fsm.pending_apps(uuid,uuid,uuid) TO fsm_app_runtime;
ALTER TABLE ai_exchanges ADD COLUMN evidence_projection_digest bytea CHECK(evidence_projection_digest IS NULL OR octet_length(evidence_projection_digest)=32);

-- Lock the global registration independently of the installing account's right to edit it.
CREATE OR REPLACE FUNCTION public.verify_app_scopes() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
 PERFORM FROM public.oauth_apps a WHERE a.id=NEW.app_id AND a.visibility<>'suspended' AND NEW.scopes<@a.allowed_scopes
 AND (a.visibility='published' OR a.registered_tenant IS NULL OR a.registered_tenant=NEW.tenant_id OR NEW.tenant_id=ANY(a.invited_tenants)) FOR SHARE;
 IF NOT FOUND THEN RAISE EXCEPTION 'Requested scopes exceed the active application registration' USING ERRCODE='42501';END IF;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.verify_app_scopes() FROM PUBLIC;
