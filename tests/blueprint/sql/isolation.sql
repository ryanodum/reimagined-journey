BEGIN;
DO $$
DECLARE missing_fences text; missing_keys text;
BEGIN
 SELECT string_agg(c.relname,', ' ORDER BY c.relname) INTO missing_fences FROM pg_class c JOIN pg_attribute a ON a.attrelid=c.oid AND a.attname='tenant_id'
     WHERE c.relnamespace='public'::regnamespace AND c.relkind IN ('r','p')
       AND (NOT c.relrowsecurity OR NOT c.relforcerowsecurity OR NOT EXISTS
           (SELECT FROM pg_policy p WHERE p.polrelid=c.oid AND p.polname='tenant_fence' AND NOT p.polpermissive))
;
 IF missing_fences IS NOT NULL THEN RAISE EXCEPTION 'Missing restrictive row-level tenant policy on %',missing_fences; END IF;
 SELECT string_agg(dep.relname||'.'||f.conname,', ' ORDER BY dep.relname,f.conname) INTO missing_keys FROM pg_constraint f JOIN pg_class dep ON dep.oid=f.conrelid
     JOIN pg_class target ON target.oid=f.confrelid
     WHERE f.contype='f' AND dep.relnamespace='public'::regnamespace
       AND EXISTS (SELECT FROM pg_attribute a WHERE a.attrelid=dep.oid AND a.attname='tenant_id')
       AND EXISTS (SELECT FROM pg_attribute a WHERE a.attrelid=target.oid AND a.attname='tenant_id')
       AND NOT EXISTS (SELECT FROM unnest(f.conkey,f.confkey) AS pair(src,dst)
          JOIN pg_attribute a ON a.attrelid=dep.oid AND a.attnum=pair.src
          JOIN pg_attribute b ON b.attrelid=target.oid AND b.attnum=pair.dst
          WHERE a.attname='tenant_id' AND b.attname='tenant_id')
 ;
 IF missing_keys IS NOT NULL THEN RAISE EXCEPTION 'Cross-tenant reference missing tenant key in %',missing_keys; END IF;
END $$;

INSERT INTO tenants(id, display_name, country, currency) VALUES
 ('10000000-0000-0000-0000-000000000001','North','US','USD'),
 ('20000000-0000-0000-0000-000000000001','South','US','USD');
INSERT INTO clients(id,tenant_id,display_name,kind) VALUES
 ('00000000-0000-0000-0000-000000000001','10000000-0000-0000-0000-000000000001','Alice','person'),
 ('00000000-0000-0000-0000-000000000002','20000000-0000-0000-0000-000000000001','Bob','person');
CREATE ROLE isolation_probe NOSUPERUSER NOBYPASSRLS;
GRANT USAGE ON SCHEMA fsm TO isolation_probe;
GRANT SELECT ON tenants TO isolation_probe;
GRANT SELECT, INSERT, UPDATE ON clients TO isolation_probe;
SET LOCAL ROLE isolation_probe;
DO $$
BEGIN
 IF EXISTS (SELECT FROM tenants) OR EXISTS (SELECT FROM clients) THEN RAISE EXCEPTION 'Missing context returned data'; END IF;
END $$;
SET LOCAL fsm.tenant_id = '10000000-0000-0000-0000-000000000001';
DO $$
BEGIN
 IF (SELECT count(*) FROM tenants) <> 1 OR (SELECT array_agg(display_name) FROM clients) <> ARRAY['Alice'] THEN
    RAISE EXCEPTION 'Tenant filter mismatch';
 END IF;
 UPDATE clients SET display_name='Changed' WHERE display_name='Bob';
 IF FOUND THEN RAISE EXCEPTION 'Updated a foreign client'; END IF;
 BEGIN
   INSERT INTO clients(tenant_id,display_name,kind) VALUES ('20000000-0000-0000-0000-000000000001','Other','person');
   RAISE EXCEPTION 'Cross-tenant insert succeeded';
 EXCEPTION WHEN insufficient_privilege THEN NULL;
 END;
END $$;
ROLLBACK;
