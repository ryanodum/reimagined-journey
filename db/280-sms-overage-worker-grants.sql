-- Stripe can forget an idempotency key after 24 hours. Bind retries to the
-- original request and submission window, even if the subscription changes.
ALTER TABLE public.outbox_events ADD COLUMN sms_overage_first_attempt_at timestamptz,
  ADD COLUMN sms_overage_request_hash text;
CREATE INDEX sms_overage_due ON public.outbox_events(tenant_id,next_attempt_at,recorded_at,id)
  WHERE topic='sms.overage.recorded' AND dead_at IS NULL AND next_attempt_at < 'infinity';

-- The reservation function computes the billable delta under the tenant's quota lock.
CREATE POLICY app_sms_overage_producer ON public.outbox_events AS RESTRICTIVE FOR INSERT TO fsm_app_runtime
  WITH CHECK (topic <> 'sms.overage.recorded');

CREATE FUNCTION fsm.claim_sms_overage()
RETURNS TABLE(event_id uuid, generation bigint, delivery_id uuid, payload jsonb, recorded_at timestamptz,
              stripe_customer_id text, stripe_subscription_id text)
LANGUAGE sql SECURITY DEFINER SET search_path=public,fsm,pg_temp AS $$
  WITH due AS (
    SELECT e.id FROM public.outbox_events e
    WHERE e.tenant_id=fsm.tenant_id() AND e.topic='sms.overage.recorded' AND e.dead_at IS NULL
      AND e.next_attempt_at<=statement_timestamp() AND e.next_attempt_at < 'infinity'
      AND (e.lease_until IS NULL OR e.lease_until<=statement_timestamp())
      AND NOT EXISTS (SELECT FROM public.consumer_receipts r WHERE r.tenant_id=e.tenant_id
                      AND r.event_id=e.id AND r.consumer='billing.smsOverage.v1')
    ORDER BY e.next_attempt_at,e.recorded_at,e.id LIMIT 1 FOR UPDATE OF e SKIP LOCKED
  ), claimed AS (
    UPDATE public.outbox_events e SET lease_until=statement_timestamp()+interval '30 seconds',
      relay_generation=e.relay_generation+1
    FROM due WHERE e.tenant_id=fsm.tenant_id() AND e.topic='sms.overage.recorded' AND e.id=due.id
    RETURNING e.id,e.relay_generation,e.aggregate_id,e.payload,e.recorded_at
  )
  SELECT c.id,c.relay_generation,c.aggregate_id,c.payload,c.recorded_at,s.stripe_customer_id,s.stripe_subscription_id
  FROM claimed c LEFT JOIN public.subscriptions s ON s.tenant_id=fsm.tenant_id()
    AND s.state IN ('paid','trial') AND s.valid_during @> statement_timestamp()
$$;

CREATE FUNCTION fsm.bind_sms_overage_request(event_id uuid, generation bigint, request_hash text)
RETURNS timestamptz LANGUAGE sql SECURITY DEFINER SET search_path=public,fsm,pg_temp AS $$
  UPDATE public.outbox_events e SET sms_overage_request_hash=request_hash,
    sms_overage_first_attempt_at=coalesce(e.sms_overage_first_attempt_at,statement_timestamp())
  WHERE e.tenant_id=fsm.tenant_id() AND e.topic='sms.overage.recorded' AND e.id=event_id
    AND e.relay_generation=generation AND e.lease_until IS NOT NULL AND e.dead_at IS NULL
    AND request_hash ~ '^[0-9a-f]{64}$' AND (e.sms_overage_request_hash IS NULL OR e.sms_overage_request_hash=request_hash)
  RETURNING e.sms_overage_first_attempt_at+interval '23 hours 55 minutes'
$$;

CREATE FUNCTION fsm.finish_sms_overage(event_id uuid, generation bigint, outcome text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,fsm,pg_temp AS $$
DECLARE
  t uuid := fsm.tenant_id();
  succeeded boolean := outcome='reported';
  rejected boolean := outcome='stripe_rejected';
BEGIN
  IF outcome IS NULL OR outcome NOT IN ('reported','stripe_unavailable','stripe_rejected','reconciliation_required') THEN
    RAISE EXCEPTION 'Invalid SMS overage outcome' USING ERRCODE='22023';
  END IF;
  UPDATE public.outbox_events e SET lease_until=NULL,
    published_at=CASE WHEN succeeded THEN statement_timestamp() ELSE NULL END,
    last_error_code=CASE WHEN succeeded THEN NULL ELSE outcome END,
    attempt_count=e.attempt_count+CASE WHEN succeeded THEN 0 ELSE 1 END,
    invalid_delivery_attempts=e.invalid_delivery_attempts+CASE WHEN rejected THEN 1 ELSE 0 END,
    dead_at=CASE WHEN rejected AND e.invalid_delivery_attempts+1>=8 THEN statement_timestamp() END,
    next_attempt_at=CASE WHEN succeeded OR outcome='reconciliation_required' THEN 'infinity'::timestamptz
      ELSE statement_timestamp()+make_interval(secs=>power(2,least(e.attempt_count+1,8))) END
  WHERE e.tenant_id=t AND e.topic='sms.overage.recorded' AND e.id=event_id
    AND e.relay_generation=generation AND e.lease_until IS NOT NULL AND e.dead_at IS NULL;
  IF NOT FOUND THEN RETURN false; END IF;
  IF succeeded THEN
    INSERT INTO public.consumer_receipts(tenant_id,event_id,consumer)
    VALUES(t,event_id,'billing.smsOverage.v1');
  END IF;
  RETURN true;
END $$;

REVOKE ALL ON FUNCTION fsm.claim_sms_overage(),fsm.bind_sms_overage_request(uuid,bigint,text),
  fsm.finish_sms_overage(uuid,bigint,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fsm.claim_sms_overage(),fsm.bind_sms_overage_request(uuid,bigint,text),
  fsm.finish_sms_overage(uuid,bigint,text) TO fsm_worker_runtime;

ALTER FUNCTION fsm.set_sms_registration_state(uuid,text,text) SET search_path=public,fsm,pg_temp;
ALTER FUNCTION fsm.comms_ciphertext(uuid) SET search_path=public,fsm,pg_temp;
ALTER FUNCTION fsm.reserve_sms_segments(uuid,integer,uuid) SET search_path=public,fsm,pg_temp;
ALTER FUNCTION fsm.capture_initial_taxes() SET search_path=public,fsm,pg_temp;
ALTER FUNCTION fsm.resolve_visit_conflict() SET search_path=public,fsm,pg_temp;
ALTER FUNCTION fsm.apply_job_pattern(uuid,date) SET search_path=public,fsm,pg_temp;
