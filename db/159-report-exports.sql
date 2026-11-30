CREATE TABLE report_export_files(
 tenant_id uuid NOT NULL,id uuid NOT NULL,body bytea NOT NULL,sha256 bytea NOT NULL CHECK(octet_length(sha256)=32),
 row_count int NOT NULL CHECK(row_count>=0),policy_epoch bigint NOT NULL,attempts int NOT NULL DEFAULT 0,
 retry_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(tenant_id,id),FOREIGN KEY(tenant_id,id) REFERENCES report_exports
);
ALTER TABLE report_export_files ENABLE ROW LEVEL SECURITY;
ALTER TABLE report_export_files FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON report_export_files AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
CREATE POLICY tenant_access ON report_export_files USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
CREATE FUNCTION fsm.report_recipient(t uuid,m uuid) RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT i.email FROM public.members x JOIN public.identities i ON i.id=x.identity_id WHERE t=fsm.tenant_id() AND x.tenant_id=t AND x.id=m AND x.state='active'
$$;
REVOKE ALL ON FUNCTION fsm.report_recipient(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fsm.report_recipient(uuid,uuid) TO fsm_app_runtime,fsm_worker_runtime;
GRANT SELECT,INSERT ON report_exports,report_export_files TO fsm_app_runtime;
GRANT SELECT ON report_exports,report_export_files TO fsm_worker_runtime;
GRANT UPDATE(status,delivery_id,error_message) ON report_exports TO fsm_worker_runtime;
GRANT UPDATE(retry_at,attempts) ON report_export_files TO fsm_worker_runtime;
