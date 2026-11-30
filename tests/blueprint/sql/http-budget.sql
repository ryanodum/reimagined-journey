BEGIN;
DO $$
DECLARE stamp timestamptz := clock_timestamp();
BEGIN
    -- Fill with real request timestamps. One admitted event falls exactly on the
    -- open lower boundary and is discarded on the next call.
    INSERT INTO fsm_api_guard.buckets(kind,key_digest,admitted,capacity,updated_at)
    VALUES ('staff_graphql',repeat('1',64),array_prepend(stamp-interval '300 seconds',
        array_fill(stamp,ARRAY[2499])),5000,stamp),
        ('staff_graphql',repeat('2',64),'{}',2,stamp);
END $$;
SET LOCAL ROLE fsm_app_runtime;
DO $$
DECLARE budget record;
BEGIN
    SELECT * INTO budget FROM fsm_api_guard.admit('staff_graphql',repeat('1',64),1);
    IF NOT budget.allowed OR budget.remaining<>0 THEN RAISE EXCEPTION 'Request 2500 failed'; END IF;
    SELECT * INTO budget FROM fsm_api_guard.admit('staff_graphql',repeat('1',64),1);
    IF budget.allowed OR budget.wait_seconds NOT BETWEEN 1 AND 300 THEN RAISE EXCEPTION 'Request 2501 accepted'; END IF;
    SELECT * INTO budget FROM fsm_api_guard.admit('staff_graphql',repeat('2',64),2500);
    IF budget.allowed OR budget.wait_seconds<1 OR budget.remaining<>2500 THEN RAISE EXCEPTION 'Independent cost budget failed'; END IF;
    SELECT * INTO budget FROM fsm_api_guard.admit('staff_graphql',repeat('3',64),1);
    IF NOT budget.allowed OR budget.remaining<>2499 OR budget.cost_remaining<>9999 THEN RAISE EXCEPTION 'Cross-account budget leak'; END IF;
    IF has_table_privilege(current_user,'fsm_api_guard.buckets','SELECT')
       OR has_table_privilege(current_user,'fsm_api_guard.buckets','DELETE') THEN
        RAISE EXCEPTION 'Runtime role can bypass admission bookkeeping';
    END IF;
END $$;
ROLLBACK;
