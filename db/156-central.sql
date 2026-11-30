-- Switching requires two currently active seats in the same signed linked-account agreement.
CREATE FUNCTION fsm.switchable_locations(current_session uuid)
RETURNS TABLE(id uuid,name text,member_id uuid,role text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT DISTINCT t.id,t.display_name,m.id,m.role_key
 FROM public.access_sessions s JOIN public.members src ON (src.tenant_id,src.id)=(s.tenant_id,s.member_id)
 JOIN public.identities i ON i.id=src.identity_id AND i.session_generation=s.generation
 JOIN public.tenants a ON a.id=s.tenant_id AND a.access_state='open'
 JOIN public.policy_grant_scopes g ON g.tenant_id=a.id AND g.capability='linked_accounts' AND g.effective_during @> statement_timestamp()
 JOIN public.policy_grant_scopes h ON h.contract_ref=g.contract_ref AND h.capability=g.capability AND h.effective_during @> statement_timestamp()
 JOIN public.tenants t ON t.id=h.tenant_id AND t.access_state='open'
 JOIN public.members m ON m.tenant_id=t.id AND m.identity_id=i.id AND m.state='active'
 WHERE s.tenant_id=fsm.tenant_id() AND s.id=current_session AND s.expires_at>statement_timestamp() AND s.revoked_at IS NULL AND src.state='active'
 ORDER BY t.display_name,t.id;
$$;
CREATE FUNCTION fsm.switch_location_session(sid uuid,destination uuid,token_digest bytea) RETURNS TABLE(expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE source public.access_sessions; member uuid;
BEGIN
 SELECT * INTO source FROM public.access_sessions s WHERE s.tenant_id=fsm.tenant_id() AND s.id=sid AND s.revoked_at IS NULL AND s.expires_at>now() FOR SHARE;
 IF NOT FOUND OR octet_length(token_digest)<>32 THEN RETURN; END IF;
 SELECT l.member_id INTO member FROM fsm.switchable_locations(sid) l WHERE l.id=destination;
 IF member IS NULL THEN RETURN; END IF;
 PERFORM FROM public.members m WHERE m.tenant_id=destination AND m.id=member AND m.state='active' FOR SHARE;
 IF NOT FOUND THEN RETURN; END IF;
 INSERT INTO public.access_sessions(tenant_id,member_id,access_digest,device_ref,generation,authenticated_at,expires_at)
 VALUES(destination,member,token_digest,'location switch',source.generation,now(),source.expires_at);
 RETURN QUERY SELECT source.expires_at;
END $$;
REVOKE ALL ON FUNCTION fsm.switchable_locations(uuid),fsm.switch_location_session(uuid,uuid,bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fsm.switchable_locations(uuid) TO fsm_identity_runtime,fsm_app_runtime;
GRANT EXECUTE ON FUNCTION fsm.switch_location_session(uuid,uuid,bytea) TO fsm_identity_runtime;

CREATE FUNCTION fsm.central_unit_source(sid uuid,uid uuid)
RETURNS uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT u.location_id FROM public.central_units u JOIN public.central_member_units mu ON(mu.tenant_id,mu.unit_id)=(u.tenant_id,u.id)
 JOIN public.central_memberships cm ON(cm.tenant_id,cm.id)=(mu.tenant_id,mu.membership_id)
 JOIN public.members m ON(m.tenant_id,m.id)=(cm.tenant_id,cm.member_id)
 JOIN public.access_sessions s ON(s.tenant_id,s.member_id)=(m.tenant_id,m.id)
 JOIN public.identities i ON i.id=m.identity_id AND i.session_generation=s.generation
 JOIN public.tenants h ON h.id=u.tenant_id AND h.access_state='open'
 JOIN public.tenants l ON l.id=u.location_id AND l.access_state='open'
 WHERE u.tenant_id=fsm.tenant_id() AND u.id=uid AND u.accepted_at IS NOT NULL AND u.revoked_at IS NULL
 AND s.id=sid AND s.expires_at>statement_timestamp() AND s.revoked_at IS NULL AND m.state='active' AND cm.state='active' AND cm.can_view_finances
 AND EXISTS(SELECT FROM public.policy_grant_scopes g WHERE g.tenant_id=h.id AND g.capability='central' AND g.effective_during @> statement_timestamp());
$$;
-- Allocate tax by cumulative proportion. The last paid cent takes the exact residual even across small installments.
CREATE FUNCTION fsm.central_financial_basis(sid uuid,uid uuid)
RETURNS TABLE(source_id uuid,source_key text,basis text,business_date date,occurred_at timestamptz,currency text,pretax_minor bigint,tax_minor bigint,state text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 WITH source AS (SELECT fsm.central_unit_source(sid,uid) loc),
 inv AS (SELECT i.*,j.created_at issue_time FROM public.invoices i JOIN source s ON s.loc=i.tenant_id
   JOIN public.journal_entries j ON(j.tenant_id,j.id)=(i.tenant_id,i.issue_entry_id) AND j.posted AND i.total_minor>=0),
 allocations AS (SELECT i.id invoice_id,i.tenant_id,i.currency,i.total_minor,i.subtotal_minor-i.discount_minor net,i.tax_minor,i.number,
   a.id, a.amount_minor, p.received_at,p.received_at AT TIME ZONE t.timezone AS local_at,
   sum(a.amount_minor) OVER(PARTITION BY i.id ORDER BY p.received_at,a.id ROWS UNBOUNDED PRECEDING) cumulative
   FROM inv i JOIN public.payment_allocations a ON (a.tenant_id,a.invoice_id)=(i.tenant_id,i.id)
   JOIN public.payments p ON(p.tenant_id,p.id)=(a.tenant_id,a.payment_id)
   JOIN public.tenants t ON t.id=p.tenant_id WHERE i.total_minor>0),
 applied AS (SELECT a.*,round(a.cumulative*a.net/a.total_minor)-round((a.cumulative-a.amount_minor)*a.net/a.total_minor) attributed FROM allocations a)
 SELECT i.id,'issued/'||i.id,'issued_invoices',i.issued_on,i.issue_time,i.currency::text,i.subtotal_minor-i.discount_minor,i.tax_minor,'issued'
 FROM inv i
 UNION ALL SELECT a.id,'payment/'||a.id,'payments',a.local_at::date,a.received_at,a.currency::text,a.attributed::bigint,a.amount_minor-a.attributed::bigint,'settled' FROM applied a
 UNION ALL SELECT a.invoice_id,'paid/'||a.invoice_id,'paid_invoices',a.local_at::date,a.received_at,a.currency::text,a.net,a.tax_minor,'paid' FROM applied a
 WHERE a.cumulative>=a.total_minor AND a.cumulative-a.amount_minor<a.total_minor;
$$;
REVOKE ALL ON FUNCTION fsm.central_unit_source(uuid,uuid),fsm.central_financial_basis(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fsm.central_financial_basis(uuid,uuid) TO fsm_app_runtime;
GRANT SELECT ON policy_grant_scopes,central_units,central_memberships,central_member_units,central_facts,royalty_basis_events,royalty_rules,royalty_assignments,royalty_statements,royalty_lines TO fsm_app_runtime;
GRANT INSERT ON central_units,central_memberships,central_member_units,central_facts,royalty_basis_events,royalty_rules,royalty_assignments,royalty_statements,royalty_lines TO fsm_app_runtime;
GRANT UPDATE(accepted_at,revoked_at,consented_by,invitation_digest,invite_expires_at) ON central_units TO fsm_app_runtime;
GRANT UPDATE(state,can_manage_units,can_view_finances) ON central_memberships TO fsm_app_runtime;
GRANT DELETE ON central_member_units TO fsm_app_runtime;
ALTER TABLE data_exports DROP CONSTRAINT data_exports_format_check;
ALTER TABLE data_exports ADD CHECK(format IN('csv','vcard','pdf','zip'));
CREATE TABLE portability_files(tenant_id uuid NOT NULL REFERENCES tenants(id),export_id uuid NOT NULL,part integer NOT NULL CHECK(part>=0),bytes bytea NOT NULL,
 PRIMARY KEY(tenant_id,export_id,part), FOREIGN KEY(tenant_id,export_id) REFERENCES data_exports(tenant_id,id));
ALTER TABLE portability_files ENABLE ROW LEVEL SECURITY; ALTER TABLE portability_files FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON portability_files AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
CREATE POLICY tenant_access ON portability_files USING(true) WITH CHECK(true);
GRANT SELECT,INSERT ON portability_files TO fsm_app_runtime;
GRANT SELECT,INSERT,UPDATE(digest,state,encrypted_blob_key) ON data_exports TO fsm_app_runtime;
