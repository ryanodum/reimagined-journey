-- An old reservation with no acknowledgement may already have reached the processor.
UPDATE membership_billing_cycles b
SET submit_started_at = coalesce(b.updated_at, b.created_at, now())
FROM payment_attempts a
WHERE (a.tenant_id, a.id) = (b.tenant_id, b.attempt_id)
  AND b.status = 'pending' AND b.submit_started_at IS NULL
  AND a.state = 'created' AND a.gateway_intent_ref IS NULL;

UPDATE service_memberships SET billing_starts_on = starts_on WHERE billing_starts_on IS NULL;

-- Signatures seal the entire row, including the snapshot columns added in 260.
-- Delivery receipts are independent rows and can still be appended.
DROP TRIGGER freeze_signed_waiver ON project_lien_waivers;
DROP TRIGGER preserve_signed ON project_lien_waivers;
DROP TRIGGER preserve_signed ON signed_service_waivers;
CREATE TRIGGER preserve_signed BEFORE UPDATE OR DELETE ON project_lien_waivers
  FOR EACH ROW WHEN (OLD.status = 'signed') EXECUTE FUNCTION public.protect_posted_record();
CREATE TRIGGER preserve_signed BEFORE UPDATE OR DELETE ON signed_service_waivers
  FOR EACH ROW WHEN (OLD.status = 'signed') EXECUTE FUNCTION fsm.preserve_signed_waiver();

-- A legacy token with competing registrations requires a fresh opt-in on its device.
UPDATE field_push_subscriptions SET enabled = false, revision = revision + 1
WHERE enabled AND (mode, token) IN (
  SELECT mode, token FROM field_push_subscriptions WHERE enabled GROUP BY mode, token HAVING count(*) > 1
);
CREATE UNIQUE INDEX field_push_active_token ON field_push_subscriptions(mode,token) WHERE enabled;

CREATE FUNCTION fsm.claim_field_push_token() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog,public,pg_temp AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('field-push/' || NEW.token, 0));
  UPDATE public.field_push_subscriptions SET enabled = false, revision = revision + 1
  WHERE enabled AND mode = NEW.mode AND token = NEW.token
    AND (tenant_id, device_id) <> (NEW.tenant_id, NEW.device_id);
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION fsm.claim_field_push_token() FROM PUBLIC;
CREATE TRIGGER claim_field_push_token BEFORE INSERT OR UPDATE OF enabled,mode,token ON field_push_subscriptions
  FOR EACH ROW WHEN (NEW.enabled) EXECUTE FUNCTION fsm.claim_field_push_token();

CREATE OR REPLACE FUNCTION fsm.worker_batch_ready_before_accounting_pull(assignment uuid,batch text) RETURNS boolean
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,public,pg_temp SET fsm.tenant_id='' AS $$
BEGIN
    IF fsm.worker_batch_ready_before_service_plans(assignment,batch) THEN RETURN true; END IF;
    IF batch<>'integrations' THEN RETURN false; END IF;
    PERFORM set_config('fsm.tenant_id',assignment::text,true);
    RETURN EXISTS(SELECT FROM membership_notice_queue WHERE tenant_id=assignment AND status='pending' AND next_at<=now())
      OR EXISTS(SELECT FROM service_memberships m JOIN tenants n ON n.id=m.tenant_id WHERE m.tenant_id=assignment
        AND m.state='active' AND NOT m.auto_renew AND m.renews_on<=(now() AT TIME ZONE n.timezone)::date)
      OR EXISTS(SELECT FROM membership_benefit_reminders r JOIN tenants n ON n.id=r.tenant_id
        JOIN service_memberships m ON(m.tenant_id,m.id)=(r.tenant_id,r.membership_id) WHERE r.tenant_id=assignment AND m.state NOT IN ('paused','past_due')
        AND r.status='pending' AND r.next_at<=now() AND r.due_on<=(now() AT TIME ZONE n.timezone)::date)
      OR EXISTS(SELECT FROM membership_billing_cycles c WHERE c.tenant_id=assignment AND c.status='pending'
        AND c.attempt_id IS NOT NULL AND c.next_attempt_at<=now())
      OR EXISTS(SELECT FROM membership_renewal_events e JOIN service_memberships m
        ON(m.tenant_id,m.id)=(e.tenant_id,e.membership_id) WHERE e.tenant_id=assignment AND e.billable AND m.state='active'
        AND NOT EXISTS(SELECT FROM membership_billing_cycles c WHERE (c.tenant_id,c.membership_id,c.cycle_date)=(e.tenant_id,e.membership_id,e.renewal_date)))
      OR EXISTS(SELECT FROM service_memberships m JOIN tenants n ON n.id=m.tenant_id
        JOIN membership_offers o ON(o.tenant_id,o.id)=(m.tenant_id,m.offer_id)
        JOIN membership_benefits b ON(b.tenant_id,b.offer_id)=(m.tenant_id,m.offer_id)
        WHERE m.tenant_id=assignment AND m.state='active' AND b.included_quantity>0
        AND (statement_timestamp() AT TIME ZONE n.timezone)::date BETWEEN m.starts_on AND m.renews_on-1
        AND NOT EXISTS(SELECT FROM membership_benefit_reminders r WHERE (r.tenant_id,r.membership_id,r.benefit_id)=(m.tenant_id,m.id,b.id)
          AND r.period_start=coalesce(fsm.benefit_period_start(m.starts_on,o.benefit_period,(now() AT TIME ZONE n.timezone)::date),(SELECT max(renewal_date) FROM membership_renewal_events e WHERE e.tenant_id=m.tenant_id AND e.membership_id=m.id
            AND e.next_renewal_date=m.renews_on),m.starts_on)));
END $$;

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
        ('arrival_source',240,240,60), ('arrival_share',30,30,60),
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

CREATE OR REPLACE FUNCTION fsm.capture_quote_deposit_basis() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
 SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
 INSERT INTO quote_deposit_recognition(tenant_id,credit_id,quote_net,quote_total)
 SELECT NEW.tenant_id,NEW.id,p.net,p.total FROM fsm.quote_deposit_prices(NEW.tenant_id,NEW.quote_id,clock_timestamp()) p;
 RETURN NEW;
EXCEPTION WHEN others THEN
 -- A legacy quote may lack parseable pricing. Recognize the entire receipt as pretax.
 INSERT INTO quote_deposit_recognition(tenant_id,credit_id,quote_net,quote_total)
 VALUES (NEW.tenant_id, NEW.id, 1, 1);
 RETURN NEW;
END $$;
