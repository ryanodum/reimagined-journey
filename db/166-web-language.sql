GRANT SELECT (preferred_locale) ON public.members TO fsm_identity_runtime;

-- The application may change only the preference of the live member bound to this transaction.
CREATE FUNCTION fsm.set_own_web_language(chosen text, expected text) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
    account uuid := fsm.tenant_id();
    member uuid;
    previous text;
BEGIN
    IF chosen IS NULL OR chosen NOT IN ('en','es') OR expected IS NULL OR expected NOT IN ('en','es') THEN
        RAISE EXCEPTION 'Choose English or Spanish' USING ERRCODE = '22023';
    END IF;
    SELECT m.id,m.preferred_locale INTO member,previous
    FROM public.members m JOIN public.access_sessions s ON (s.tenant_id,s.member_id)=(m.tenant_id,m.id)
    WHERE s.id=NULLIF(current_setting('fsm.audit_session',true),'')::uuid AND m.tenant_id=account
        AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp() AND m.state='active'
    FOR UPDATE OF m;
    IF NOT FOUND THEN RAISE EXCEPTION 'Active staff session required' USING ERRCODE = '42501'; END IF;
    IF previous = chosen THEN RETURN chosen; END IF;
    IF previous <> expected THEN RETURN NULL; END IF;
    UPDATE public.members SET preferred_locale=chosen WHERE (tenant_id,id)=(account,member);
    RETURN chosen;
END
$$;
REVOKE ALL ON FUNCTION fsm.set_own_web_language(text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fsm.set_own_web_language(text,text) TO fsm_app_runtime;
