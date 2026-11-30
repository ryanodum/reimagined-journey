-- Install last, in the same transaction as each new migration. Authentication resolves
-- the tenant before acquiring a pooled transaction. Runtime roles never own tables.
CREATE SCHEMA IF NOT EXISTS fsm;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;

CREATE FUNCTION fsm.tenant_id() RETURNS uuid
LANGUAGE sql STABLE PARALLEL SAFE
AS $$ SELECT nullif(current_setting('fsm.tenant_id', true), '')::uuid $$;

DO $$
DECLARE
    relation record;
BEGIN
    FOR relation IN
        SELECT c.oid::regclass AS name,
               CASE WHEN c.relname='tenants' THEN 'id' ELSE 'tenant_id' END AS tenant_key
        FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname='public' AND c.relkind IN ('r','p')
          AND (c.relname='tenants' OR EXISTS (
              SELECT FROM pg_attribute a WHERE a.attrelid=c.oid
                AND a.attname='tenant_id' AND a.attnum>0 AND NOT a.attisdropped))
    LOOP
        EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', relation.name);
        EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', relation.name);
        -- A restrictive fence survives a future permissive feature-specific policy.
        EXECUTE format('CREATE POLICY tenant_fence ON %s AS RESTRICTIVE USING (%I = fsm.tenant_id()) WITH CHECK (%I = fsm.tenant_id())',
                       relation.name, relation.tenant_key, relation.tenant_key);
        EXECUTE format('CREATE POLICY tenant_access ON %s AS PERMISSIVE USING (%I = fsm.tenant_id()) WITH CHECK (%I = fsm.tenant_id())',
                       relation.name, relation.tenant_key, relation.tenant_key);
    END LOOP;
END
$$;
