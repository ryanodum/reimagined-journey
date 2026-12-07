-- Charge logical asset bytes exactly once, independently of the physical storage driver.
ALTER TABLE tenants ADD COLUMN storage_quota_bytes bigint NOT NULL DEFAULT 5368709120 CHECK (storage_quota_bytes >= 0);
ALTER TABLE media_assets ADD COLUMN storage_driver text NOT NULL DEFAULT 'postgres'
    CHECK (storage_driver IN ('postgres','s3','simulator')),
    ADD COLUMN storage_offloaded boolean NOT NULL DEFAULT false CHECK (NOT storage_offloaded OR storage_driver <> 'postgres');
CREATE INDEX media_pending_offload ON media_assets(tenant_id,created_at,id)
    WHERE storage_driver <> 'postgres' AND NOT storage_offloaded;
-- Keep accounting off the tenant policy row: long uploads must not block CRM work.
CREATE TABLE tenant_storage_usage (
    tenant_id uuid PRIMARY KEY REFERENCES tenants(id), used_bytes bigint NOT NULL CHECK (used_bytes>=0)
);
INSERT INTO tenant_storage_usage SELECT tenant_id,sum(byte_length) FROM media_assets GROUP BY tenant_id;
ALTER TABLE tenant_storage_usage ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenant_storage_usage FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON tenant_storage_usage AS RESTRICTIVE USING (tenant_id=fsm.tenant_id())
    WITH CHECK (tenant_id=fsm.tenant_id());
CREATE POLICY tenant_access ON tenant_storage_usage USING (true) WITH CHECK (true);
GRANT SELECT ON tenant_storage_usage TO fsm_app_runtime,fsm_worker_runtime;

-- Capped writers serialize their global check here. Concurrent uncapped writers
-- only share this row, including transactions that force all constraints immediate.
CREATE TABLE fsm_api_guard.storage_gate (
    singleton boolean PRIMARY KEY CHECK (singleton), checked_at timestamptz
);
INSERT INTO fsm_api_guard.storage_gate(singleton) VALUES(true);

CREATE FUNCTION fsm.account_media_storage() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
    delta bigint;
    tenant uuid;
    cap bigint := nullif(current_setting('fsm.max_total_storage_bytes',true),'')::bigint;
BEGIN
    IF TG_OP='UPDATE' AND NEW.tenant_id<>OLD.tenant_id THEN
        RAISE EXCEPTION 'Cannot transfer an asset between tenants';
    END IF;
    delta := coalesce(NEW.byte_length,0)-coalesce(OLD.byte_length,0);
    IF delta=0 THEN RETURN NULL; END IF;
    tenant := coalesce(NEW.tenant_id,OLD.tenant_id);
    INSERT INTO public.tenant_storage_usage(tenant_id,used_bytes) VALUES(tenant,0) ON CONFLICT DO NOTHING;
    UPDATE public.tenant_storage_usage SET used_bytes=used_bytes+delta
      WHERE tenant_id=tenant AND (delta<0 OR used_bytes+delta<=
        (SELECT storage_quota_bytes FROM public.tenants WHERE id=tenant));
    IF NOT FOUND THEN RAISE EXCEPTION 'Tenant storage quota exceeded' USING ERRCODE='QU001'; END IF;
    IF cap IS NOT NULL AND delta>0 THEN
        UPDATE fsm_api_guard.storage_gate SET checked_at=clock_timestamp() WHERE singleton;
        IF (SELECT sum(used_bytes) FROM public.tenant_storage_usage)>cap THEN
            RAISE EXCEPTION 'Global storage quota exceeded' USING ERRCODE='QU001';
        END IF;
    ELSE
        PERFORM 1 FROM fsm_api_guard.storage_gate WHERE singleton FOR SHARE;
    END IF;
    RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION fsm.account_media_storage() FROM PUBLIC;
CREATE TRIGGER account_media_storage AFTER INSERT OR DELETE OR UPDATE OF tenant_id,byte_length ON media_assets
    FOR EACH ROW EXECUTE FUNCTION fsm.account_media_storage();

GRANT SELECT,DELETE ON intake_image_content,field_asset_chunks TO fsm_worker_runtime;
GRANT UPDATE(storage_offloaded) ON media_assets TO fsm_worker_runtime;

-- Only durable, committed deletions can remove an immutable object.
CREATE TABLE media_object_deletions (
    tenant_id uuid NOT NULL REFERENCES tenants(id), id uuid NOT NULL,
    storage_key text NOT NULL, storage_driver text NOT NULL CHECK(storage_driver IN ('s3','simulator')),
    sha256 bytea NOT NULL, PRIMARY KEY(tenant_id,id)
);
ALTER TABLE media_object_deletions ENABLE ROW LEVEL SECURITY;
ALTER TABLE media_object_deletions FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON media_object_deletions AS RESTRICTIVE USING (tenant_id=fsm.tenant_id())
    WITH CHECK (tenant_id=fsm.tenant_id());
CREATE POLICY tenant_access ON media_object_deletions USING (true) WITH CHECK (true);
REVOKE ALL ON media_object_deletions FROM PUBLIC,fsm_app_runtime;
GRANT SELECT ON media_object_deletions TO fsm_app_runtime;
GRANT SELECT,DELETE,UPDATE(id) ON media_object_deletions TO fsm_worker_runtime;
CREATE FUNCTION fsm.schedule_object_deletion() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
    INSERT INTO public.media_object_deletions VALUES(OLD.tenant_id,OLD.id,OLD.storage_key,OLD.storage_driver,OLD.sha256);
    RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION fsm.schedule_object_deletion() FROM PUBLIC;
CREATE TRIGGER schedule_object_deletion AFTER DELETE ON media_assets
    FOR EACH ROW WHEN (OLD.storage_driver <> 'postgres') EXECUTE FUNCTION fsm.schedule_object_deletion();

CREATE FUNCTION fsm.list_active_worker_tenants() RETURNS SETOF uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT id FROM public.tenants WHERE access_state='open' ORDER BY id
$$;
REVOKE ALL ON FUNCTION fsm.list_active_worker_tenants() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fsm.list_active_worker_tenants() TO fsm_worker_runtime;

CREATE INDEX wallet_setup_ownership ON wallet_setups(tenant_id,method_id,contact_id) WHERE method_id IS NOT NULL;

CREATE OR REPLACE FUNCTION fsm_api_guard.admit(bucket_kind text, subject_digest text, charge integer)
RETURNS TABLE (allowed boolean, remaining integer, cost_remaining integer, wait_seconds integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
    window_seconds integer;
    max_requests integer;
    max_cost integer;
    current_at timestamptz;
    request_times timestamptz[];
    previous_at timestamptz;
    tokens numeric;
BEGIN
    SELECT requests, budget, seconds INTO max_requests, max_cost, window_seconds
      FROM (VALUES
        ('staff_graphql',2500,10000,300), ('staff_member',1500,8000,300),
        ('login_source',100,100,300), ('login_account',15,15,300),
        ('sms_sender',24,24,300), ('sms_tenant',240,240,300),
        ('booking_source',24,24,300), ('booking_form',80,80,300),
        ('site_visit',60,60,60), ('hub_mail_source',10,10,60), ('hub_recipient',1,1,60)
      ) limits(kind, requests, budget, seconds) WHERE kind=bucket_kind;
    IF max_requests IS NULL OR subject_digest !~ '^[a-f0-9]{64}$'
       OR charge < 1 OR charge > 10000 OR charge IS NULL OR subject_digest IS NULL THEN
        RAISE EXCEPTION 'Invalid budget request' USING ERRCODE='22023';
    END IF;
    DELETE FROM fsm_api_guard.buckets b WHERE (b.kind,b.key_digest) IN (
       SELECT old.kind,old.key_digest FROM fsm_api_guard.buckets old WHERE old.updated_at < clock_timestamp()-interval '10 minutes'
       ORDER BY old.updated_at LIMIT 8 FOR UPDATE SKIP LOCKED
    );
    INSERT INTO fsm_api_guard.buckets(kind,key_digest,capacity) VALUES (bucket_kind,subject_digest,max_cost)
    ON CONFLICT (kind,key_digest) DO NOTHING;
    SELECT b.admitted,b.capacity,b.updated_at INTO STRICT request_times,tokens,previous_at
    FROM fsm_api_guard.buckets b WHERE b.kind=bucket_kind AND b.key_digest=subject_digest FOR UPDATE;
    current_at := clock_timestamp();
    SELECT coalesce(array_agg(t ORDER BY t),'{}'::timestamptz[]) INTO request_times
    FROM unnest(request_times) t WHERE t > current_at - make_interval(secs=>window_seconds);
    tokens := least(max_cost,tokens+greatest(0,extract(epoch FROM current_at-previous_at))*max_cost/window_seconds);
    allowed := cardinality(request_times) < max_requests AND tokens >= charge;
    wait_seconds := greatest(
        CASE WHEN cardinality(request_times) >= max_requests THEN greatest(1,ceil(extract(epoch FROM request_times[1]+make_interval(secs=>window_seconds)-current_at))::int) ELSE 0 END,
        CASE WHEN tokens < charge THEN ceil((charge-tokens)*window_seconds/max_cost)::int ELSE 0 END
    );
    IF allowed THEN
        request_times := array_append(request_times,current_at);
        tokens := tokens-charge;
    END IF;
    remaining := max_requests-cardinality(request_times);
    cost_remaining := floor(tokens)::int;
    UPDATE fsm_api_guard.buckets SET admitted=request_times,capacity=tokens,updated_at=current_at
    WHERE kind=bucket_kind AND key_digest=subject_digest;
    RETURN NEXT;
END $$;
