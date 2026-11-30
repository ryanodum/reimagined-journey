-- Shared admission state across API processes. Keys are digests; raw addresses,
-- principals, credentials and request contents are never stored in this relation.
CREATE SCHEMA fsm_api_guard;
REVOKE ALL ON SCHEMA fsm_api_guard FROM PUBLIC;
CREATE TABLE fsm_api_guard.buckets (
    kind text NOT NULL,
    key_digest text NOT NULL,
    admitted timestamptz[] NOT NULL DEFAULT '{}',
    capacity numeric NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY(kind,key_digest)
);
CREATE INDEX buckets_expiry ON fsm_api_guard.buckets(updated_at);
CREATE FUNCTION fsm_api_guard.admit(bucket_kind text, subject_digest text, charge integer)
RETURNS TABLE (allowed boolean, remaining integer, cost_remaining integer, wait_seconds integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
    max_requests integer;
    max_cost integer;
    current_at timestamptz;
    request_times timestamptz[];
    previous_at timestamptz;
    tokens numeric;
BEGIN
    IF bucket_kind NOT IN ('staff_graphql','login_source','login_account') OR subject_digest !~ '^[a-f0-9]{64}$'
       OR charge < 1 OR charge > 10000 OR charge IS NULL OR subject_digest IS NULL THEN
        RAISE EXCEPTION 'Invalid budget request' USING ERRCODE='22023';
    END IF;
    max_requests := CASE bucket_kind WHEN 'staff_graphql' THEN 2500 WHEN 'login_source' THEN 100 ELSE 15 END;
    max_cost := CASE bucket_kind WHEN 'staff_graphql' THEN 10000 ELSE max_requests END;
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
    FROM unnest(request_times) t WHERE t > current_at - interval '300 seconds';
    tokens := least(max_cost,tokens+greatest(0,extract(epoch FROM current_at-previous_at))*max_cost/300.0);
    allowed := cardinality(request_times) < max_requests AND tokens >= charge;
    wait_seconds := greatest(
        CASE WHEN cardinality(request_times) >= max_requests THEN greatest(1,ceil(extract(epoch FROM request_times[1]+interval '300 seconds'-current_at))::int) ELSE 0 END,
        CASE WHEN tokens < charge THEN ceil((charge-tokens)*300/max_cost)::int ELSE 0 END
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
REVOKE ALL ON FUNCTION fsm_api_guard.admit(text,text,integer) FROM PUBLIC;
GRANT USAGE ON SCHEMA fsm_api_guard TO fsm_app_runtime;
GRANT EXECUTE ON FUNCTION fsm_api_guard.admit(text,text,integer) TO fsm_app_runtime;
