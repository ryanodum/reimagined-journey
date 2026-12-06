ALTER TABLE accounting_connections
    ADD COLUMN sync_direction text NOT NULL DEFAULT 'one_way_push' CHECK(sync_direction IN ('two_way','one_way_push')),
    ADD COLUMN last_pull_cursor text,
    ADD COLUMN last_pull_at timestamptz,
    ADD COLUMN pull_retry_at timestamptz;
ALTER TABLE accounting_mappings ADD COLUMN synced_snapshot jsonb;
ALTER TABLE accounting_sim_objects ADD COLUMN change_sequence bigint;
CREATE SEQUENCE accounting_sim_change_sequence;
GRANT USAGE ON SEQUENCE accounting_sim_change_sequence TO fsm_app_runtime;
CREATE TABLE accounting_sync_conflicts (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    connection_id uuid NOT NULL,
    entity_type text NOT NULL CHECK(entity_type IN ('customer','item','invoice','payment','refund')),
    local_id uuid,
    external_ref text NOT NULL,
    conflict_reason text NOT NULL,
    local_snapshot jsonb NOT NULL,
    remote_snapshot jsonb NOT NULL,
    state text NOT NULL DEFAULT 'open' CHECK(state IN ('open','resolved')),
    resolution text CHECK(resolution IN ('keep_local','accept_remote','dismissed')),
    resolved_by uuid,
    resolved_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY(tenant_id,id),
    FOREIGN KEY(tenant_id,connection_id) REFERENCES accounting_connections(tenant_id,id),
    FOREIGN KEY(tenant_id,resolved_by) REFERENCES members(tenant_id,id),
    CHECK((state='resolved')=(resolution IS NOT NULL AND resolved_at IS NOT NULL))
);

ALTER TABLE accounting_sync_conflicts ENABLE ROW LEVEL SECURITY;
ALTER TABLE accounting_sync_conflicts FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON accounting_sync_conflicts AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
CREATE POLICY tenant_access ON accounting_sync_conflicts USING(true) WITH CHECK(true);
GRANT SELECT, INSERT, UPDATE ON accounting_sync_conflicts TO fsm_app_runtime, fsm_worker_runtime;

GRANT UPDATE(display_name,revision) ON clients TO fsm_worker_runtime;
GRANT UPDATE(name,unit_price_minor) ON catalog_items TO fsm_worker_runtime;
GRANT INSERT(tenant_id,id,client_id,display_name),UPDATE(revision) ON contacts TO fsm_worker_runtime;
GRANT INSERT(tenant_id,contact_id,kind,normalized_value,is_primary),UPDATE(is_primary),DELETE ON contact_methods TO fsm_worker_runtime;
GRANT INSERT(tenant_id,id,kind,display_name,created_by) ON clients TO fsm_worker_runtime;
GRANT INSERT(tenant_id,id,kind,name,currency,unit_cost_minor,unit_price_minor) ON catalog_items TO fsm_worker_runtime;
CREATE UNIQUE INDEX accounting_open_conflict ON accounting_sync_conflicts(tenant_id,connection_id,entity_type,external_ref) WHERE state='open';

-- An idle two-way connection still needs to poll for remote edits.
ALTER FUNCTION fsm.worker_batch_ready(uuid,text) RENAME TO worker_batch_ready_before_accounting_pull;
CREATE FUNCTION fsm.worker_batch_ready(assignment uuid,batch text) RETURNS boolean
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,public,pg_temp SET fsm.tenant_id='' AS $$
BEGIN
    IF fsm.worker_batch_ready_before_accounting_pull(assignment,batch) THEN RETURN true; END IF;
    IF batch <> 'finance' THEN RETURN false; END IF;
    PERFORM set_config('fsm.tenant_id',assignment::text,true);
    RETURN EXISTS (SELECT FROM accounting_connections
        WHERE tenant_id=assignment AND active AND authorized_by IS NOT NULL AND sync_direction='two_way'
          AND (last_pull_at IS NULL OR last_pull_at<=now()-interval '10 minutes')
          AND (pull_retry_at IS NULL OR pull_retry_at<=now()));
END $$;
REVOKE ALL ON FUNCTION fsm.worker_batch_ready(uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fsm.worker_batch_ready(uuid,text) TO fsm_worker_runtime;
