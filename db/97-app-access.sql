-- Run as migration owner. Deployment-specific LOGIN principals inherit this group.
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='fsm_app_runtime') THEN
    CREATE ROLE fsm_app_runtime NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  ELSIF EXISTS (SELECT FROM pg_roles WHERE rolname='fsm_app_runtime'
    AND (rolcanlogin OR rolsuper OR rolcreatedb OR rolcreaterole OR rolbypassrls)) THEN
    RAISE EXCEPTION 'Unsafe preexisting fsm_app_runtime role';
  END IF;
END
$$;
CREATE SCHEMA IF NOT EXISTS fsm;
GRANT USAGE ON SCHEMA fsm, public TO fsm_app_runtime;
GRANT SELECT ON tenants, members, subscriptions, addon_subscriptions, policy_grant_scopes,
    member_permissions, role_capabilities, principal_capabilities, regional_defaults TO fsm_app_runtime;
GRANT UPDATE (policy_epoch,country,currency,timezone,date_format,hour_cycle,week_start) ON tenants TO fsm_app_runtime;
GRANT UPDATE (role_key,state,deactivated_at,activated_at) ON members TO fsm_app_runtime;
GRANT INSERT, UPDATE, DELETE ON member_permissions TO fsm_app_runtime;
GRANT INSERT ON audit_events, outbox_events TO fsm_app_runtime;
GRANT SELECT, INSERT ON team_command_receipts TO fsm_app_runtime;

-- The member-deactivation triggers revoke grants and transfer private reports in the
-- transaction that removes the member. Credential digests and vault pointers are unreadable.
GRANT SELECT (id,tenant_id,member_id,expires_at,revoked_at), UPDATE (revoked_at) ON access_sessions TO fsm_app_runtime;
GRANT SELECT (id,tenant_id,member_id,revoked_at), UPDATE (revoked_at,revocation_reason) ON oauth_grants TO fsm_app_runtime;
GRANT SELECT (tenant_id,grant_id,revoked_at), UPDATE (revoked_at) ON oauth_tokens TO fsm_app_runtime;
GRANT SELECT (tenant_id,member_id), UPDATE (status,credential_vault_ref) ON connector_connections TO fsm_app_runtime;
GRANT SELECT (tenant_id,authorized_by,revoked_at), UPDATE (revoked_at) ON support_grants TO fsm_app_runtime;
GRANT SELECT (tenant_id,owner_id), UPDATE (owner_id) ON custom_reports TO fsm_app_runtime;
