-- Identity workers use their own non-owner login with this role. Business API
-- and customer portal pools must never inherit access to password credentials.
DO $$
BEGIN
    IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'fsm_identity_runtime') THEN
        CREATE ROLE fsm_identity_runtime NOLOGIN NOSUPERUSER NOCREATEROLE NOBYPASSRLS;
    END IF;
END
$$;
CREATE SCHEMA IF NOT EXISTS fsm;
REVOKE CREATE ON SCHEMA fsm FROM PUBLIC;
ALTER TABLE access_sessions
    ALTER COLUMN refresh_digest DROP NOT NULL,
    ADD COLUMN access_digest bytea UNIQUE CHECK (octet_length(access_digest) = 32),
    ADD CHECK (num_nonnulls(refresh_digest, access_digest) > 0);
ALTER TABLE credential_recovery ADD COLUMN created_at timestamptz NOT NULL DEFAULT now();
CREATE INDEX credential_recovery_pending ON credential_recovery(identity_id, created_at DESC) WHERE used_at IS NULL;

-- Serialize issuance with password reset and membership deactivation. The narrow
-- definer operation can lock member rows without granting member UPDATE to login services.
CREATE FUNCTION fsm.issue_password_session(
    account uuid, subject uuid, verified_hash text, bearer_digest bytea, device text
) RETURNS TABLE (expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    active_member uuid;
    active_generation bigint;
BEGIN
    IF account IS DISTINCT FROM nullif(current_setting('fsm.tenant_id', true),'')::uuid
        OR account IS NULL OR octet_length(bearer_digest) <> 32 THEN
        RETURN;
    END IF;
    SELECT i.session_generation INTO active_generation FROM public.identities i
        WHERE i.id = subject AND i.password_hash = verified_hash FOR SHARE;
    IF NOT FOUND THEN RETURN; END IF;
    SELECT m.id INTO active_member FROM public.members m JOIN public.tenants t ON t.id=m.tenant_id
        WHERE m.tenant_id=account AND m.identity_id=subject AND m.state='active' AND t.access_state='open'
        FOR SHARE OF m,t;
    IF NOT FOUND THEN RETURN; END IF;

    RETURN QUERY INSERT INTO public.access_sessions AS session
        (tenant_id, member_id, access_digest, device_ref, generation, authenticated_at, expires_at)
    VALUES (account, active_member, bearer_digest, device, active_generation, now(), now() + interval '1 hour')
    RETURNING session.expires_at;
END
$$;
REVOKE ALL ON FUNCTION fsm.issue_password_session(uuid,uuid,text,bytea,text) FROM PUBLIC;
GRANT USAGE ON SCHEMA fsm, public TO fsm_identity_runtime;
GRANT EXECUTE ON FUNCTION fsm.issue_password_session(uuid,uuid,text,bytea,text) TO fsm_identity_runtime;
GRANT SELECT(id,email,password_hash,session_generation), UPDATE(password_hash,session_generation)
    ON identities TO fsm_identity_runtime;
GRANT SELECT(id,tenant_id,identity_id,state,role_key) ON members TO fsm_identity_runtime;
GRANT SELECT(id,access_state) ON tenants TO fsm_identity_runtime;
GRANT SELECT(id,tenant_id,member_id,generation,expires_at,revoked_at,access_digest), UPDATE(revoked_at)
    ON access_sessions TO fsm_identity_runtime;
GRANT SELECT, INSERT, UPDATE(used_at) ON credential_recovery TO fsm_identity_runtime;
