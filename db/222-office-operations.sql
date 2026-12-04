CREATE SCHEMA fsm_office;
REVOKE ALL ON SCHEMA fsm_office FROM PUBLIC;
GRANT USAGE ON SCHEMA fsm_office TO fsm_app_runtime, fsm_identity_runtime;

CREATE TABLE fsm_office.operations (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  member_id uuid NOT NULL,
  session_id uuid NOT NULL,
  transport text NOT NULL CHECK (transport IN ('tls','authenticated_service')),
  kind text NOT NULL CHECK (kind IN ('invoice-import','invoice-revert','schedule-bulk')),
  state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued','running','completed','failed')),
  digest bytea NOT NULL CHECK (octet_length(digest)=32),
  payload jsonb,
  label varchar(180), requested integer,
  affected integer,
  error_code text, error_message text,
  claim_id uuid, available_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  finished_at timestamptz,
  PRIMARY KEY (tenant_id,id),
  FOREIGN KEY (tenant_id,member_id) REFERENCES public.members(tenant_id,id),
  CHECK ((state IN ('queued','running')) = (payload IS NOT NULL AND finished_at IS NULL)),
  CHECK ((state='running') = (claim_id IS NOT NULL)),
  CHECK ((state='failed') = (error_code IS NOT NULL AND error_message IS NOT NULL)),
  CHECK ((state='completed') = (affected IS NOT NULL))
);
CREATE INDEX office_ready ON fsm_office.operations(available_at,created_at) WHERE state IN ('queued','running');
CREATE INDEX office_member_history ON fsm_office.operations(tenant_id,member_id,created_at DESC,id);
ALTER TABLE fsm_office.operations ENABLE ROW LEVEL SECURITY;
ALTER TABLE fsm_office.operations FORCE ROW LEVEL SECURITY;
CREATE POLICY office_tenant ON fsm_office.operations TO fsm_app_runtime
  USING (tenant_id=fsm.tenant_id()) WITH CHECK (tenant_id=fsm.tenant_id());
GRANT SELECT,INSERT,UPDATE ON fsm_office.operations TO fsm_app_runtime;

DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='fsm_office_claimer') THEN
    CREATE ROLE fsm_office_claimer NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  ELSIF EXISTS (SELECT FROM pg_roles WHERE rolname='fsm_office_claimer'
      AND (rolcanlogin OR rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)) THEN
    RAISE EXCEPTION 'Unsafe preexisting fsm_office_claimer role';
  END IF;
END $$;
GRANT USAGE ON SCHEMA fsm_office TO fsm_office_claimer;
GRANT SELECT (tenant_id,id,state,available_at,created_at,claim_id),
      UPDATE (state,claim_id,available_at) ON fsm_office.operations TO fsm_office_claimer;
CREATE POLICY office_claim_read ON fsm_office.operations FOR SELECT TO fsm_office_claimer
  USING (state IN ('queued','running'));
CREATE POLICY office_claim_write ON fsm_office.operations FOR UPDATE TO fsm_office_claimer
  USING (state IN ('queued','running')) WITH CHECK (state='running');

-- Only the identity pool can lease an available ID. The restricted claimer
-- cannot read input files, actor/session data, results, or terminal failures.
CREATE FUNCTION fsm_office.claim() RETURNS TABLE(tenant_id uuid,id uuid,claim_id uuid)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  WITH candidate AS (
    SELECT o.tenant_id,o.id FROM fsm_office.operations o
    WHERE o.state IN ('queued','running') AND o.available_at<=clock_timestamp()
    ORDER BY o.available_at,o.created_at,o.id FOR UPDATE SKIP LOCKED LIMIT 1
  )
  UPDATE fsm_office.operations o SET state='running',claim_id=gen_random_uuid(),
    available_at=clock_timestamp()+interval '10 seconds'
  FROM candidate c WHERE (o.tenant_id,o.id)=(c.tenant_id,c.id)
  RETURNING o.tenant_id,o.id,o.claim_id
$$;
ALTER FUNCTION fsm_office.claim() OWNER TO fsm_office_claimer;
REVOKE ALL ON FUNCTION fsm_office.claim() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fsm_office.claim() TO fsm_identity_runtime;
