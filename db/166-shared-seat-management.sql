-- The first invitation identifies the original workspace of a shared person within the current linked group.
-- Location staff and their privileges are verified independently on both sides of every change.
CREATE FUNCTION fsm.shared_seat_origin(t uuid,subject uuid) RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT coalesce((
   SELECT peer.tenant_id FROM public.members requested JOIN public.policy_grant_scopes local_grant
     ON local_grant.tenant_id=requested.tenant_id AND local_grant.capability='linked_accounts' AND local_grant.effective_during @> statement_timestamp()
   JOIN public.policy_grant_scopes remote_grant ON remote_grant.contract_ref=local_grant.contract_ref AND remote_grant.capability='linked_accounts'
     AND remote_grant.effective_during @> statement_timestamp()
   JOIN public.members peer ON peer.tenant_id=remote_grant.tenant_id AND peer.identity_id=requested.identity_id
   WHERE requested.tenant_id=t AND requested.id=subject AND t=fsm.tenant_id()
   ORDER BY peer.invited_at,peer.id LIMIT 1),t);
$$;
CREATE FUNCTION fsm.shared_managed_seats(sid uuid)
RETURNS TABLE("originMemberId" uuid,"destinationMemberId" uuid,"destinationId" uuid,name text,role text,location text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 WITH me AS (
 SELECT m.* FROM public.members m JOIN public.access_sessions s ON(s.tenant_id,s.member_id)=(m.tenant_id,m.id)
 JOIN public.identities i ON i.id=m.identity_id AND i.session_generation=s.generation
 WHERE m.tenant_id=fsm.tenant_id() AND s.id=sid AND m.state='active' AND m.role_key IN('owner','admin')
 AND s.revoked_at IS NULL AND s.expires_at>statement_timestamp()
 AND NOT EXISTS(SELECT FROM public.member_permissions p WHERE(p.tenant_id,p.member_id)=(m.tenant_id,m.id) AND p.capability='team' AND p.action='configure' AND p.effect='deny'))
 SELECT DISTINCT ON(subject.id,dest.tenant_id) subject.id,dest.id,dest.tenant_id,subject.display_name,dest.role_key,branch.display_name
 FROM me JOIN public.members subject ON subject.tenant_id=me.tenant_id AND subject.state='active' AND subject.role_key<>'owner'
 JOIN public.policy_grant_scopes g ON g.tenant_id=me.tenant_id AND g.capability='linked_accounts' AND g.effective_during @> statement_timestamp()
 JOIN public.policy_grant_scopes g2 ON g2.contract_ref=g.contract_ref AND g2.capability='linked_accounts' AND g2.tenant_id<>me.tenant_id AND g2.effective_during @> statement_timestamp()
 JOIN public.tenants branch ON branch.id=g2.tenant_id AND branch.access_state='open'
 JOIN public.members dest ON dest.tenant_id=branch.id AND dest.identity_id=subject.identity_id AND dest.state='active' AND dest.role_key<>'owner'
 JOIN public.members operator ON operator.tenant_id=branch.id AND operator.identity_id=me.identity_id AND operator.state='active' AND operator.role_key IN('owner','admin')
 WHERE subject.identity_id<>me.identity_id AND fsm.shared_seat_origin(subject.tenant_id,subject.id)=subject.tenant_id
 AND NOT EXISTS(SELECT FROM public.member_permissions p WHERE(p.tenant_id,p.member_id)=(operator.tenant_id,operator.id) AND p.capability='team' AND p.action='configure' AND p.effect='deny')
 ORDER BY subject.id,dest.tenant_id;
$$;
CREATE FUNCTION fsm.verify_original_seat_admin(original_session uuid,local_session uuid,subject uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT EXISTS(
  SELECT FROM public.access_sessions x JOIN public.members mx ON(mx.tenant_id,mx.id)=(x.tenant_id,x.member_id)
  JOIN public.access_sessions y ON y.id=local_session AND y.tenant_id=fsm.tenant_id() AND y.revoked_at IS NULL AND y.expires_at>statement_timestamp()
  JOIN public.members my ON(my.tenant_id,my.id)=(y.tenant_id,y.member_id) AND my.identity_id=mx.identity_id
  JOIN public.identities actor ON actor.id=mx.identity_id AND x.generation=actor.session_generation AND y.generation=actor.session_generation
  JOIN public.members shared ON shared.tenant_id=my.tenant_id AND shared.id=subject AND shared.state='active' AND shared.role_key<>'owner'
  JOIN public.members origin ON origin.tenant_id=mx.tenant_id AND origin.identity_id=shared.identity_id AND origin.state='active'
  WHERE x.id=original_session AND x.revoked_at IS NULL AND x.expires_at>statement_timestamp() AND mx.state='active' AND my.state='active'
    AND EXISTS(SELECT FROM public.tenants o WHERE o.id=mx.tenant_id AND o.access_state='open')
    AND EXISTS(SELECT FROM public.tenants d WHERE d.id=my.tenant_id AND d.access_state='open')
    AND mx.role_key IN('admin','owner') AND my.role_key IN('admin','owner') AND shared.identity_id<>actor.id
    AND mx.tenant_id=fsm.shared_seat_origin(my.tenant_id,subject) AND mx.tenant_id<>my.tenant_id
    AND NOT EXISTS(SELECT FROM public.member_permissions p WHERE(p.tenant_id,p.member_id)=(mx.tenant_id,mx.id) AND p.capability='team' AND p.action='configure' AND p.effect='deny'));
$$;
REVOKE ALL ON FUNCTION fsm.shared_seat_origin(uuid,uuid),fsm.shared_managed_seats(uuid),fsm.verify_original_seat_admin(uuid,uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fsm.shared_seat_origin(uuid,uuid),fsm.shared_managed_seats(uuid),fsm.verify_original_seat_admin(uuid,uuid,uuid) TO fsm_app_runtime;
