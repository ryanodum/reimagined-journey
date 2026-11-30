-- Install in a dedicated local simulator database. No production table or credential is required.
CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE SCHEMA sim;
SET search_path TO sim, public;

CREATE TABLE worlds (
  world_id text PRIMARY KEY,
  seed bigint NOT NULL,
  clock_at timestamptz NOT NULL,
  created_clock timestamptz NOT NULL,
  CHECK(clock_at >= created_clock)
);
CREATE FUNCTION advance_clock(w text, next_time timestamptz) RETURNS void LANGUAGE plpgsql SET search_path=sim,public AS $$
BEGIN
  UPDATE worlds SET clock_at=next_time WHERE world_id=w AND clock_at<=next_time;
  IF NOT FOUND THEN RAISE EXCEPTION 'Missing world or backward clock jump' USING ERRCODE='23514'; END IF;
END $$;

CREATE TABLE bindings (
  world_id text NOT NULL REFERENCES worlds,
  binding text NOT NULL,
  provider text NOT NULL,
  remote_account text NOT NULL,
  fixture_key bytea NOT NULL CHECK(octet_length(fixture_key)>=16),
  signature_protocol text NOT NULL CHECK(signature_protocol IN
    ('stripe_v1','twilio_form','twilio_json','telnyx_ed25519','intuit_hmac','xero_hmac','fixture_hmac')),
  PRIMARY KEY(world_id,binding),
  UNIQUE(world_id,binding,provider),
  UNIQUE(world_id,provider,remote_account),
  CHECK(CASE provider WHEN 'stripe' THEN signature_protocol='stripe_v1'
                      WHEN 'twilio' THEN signature_protocol IN ('twilio_form','twilio_json')
                      WHEN 'telnyx' THEN signature_protocol='telnyx_ed25519'
                      WHEN 'qbo' THEN signature_protocol='intuit_hmac'
                      WHEN 'xero' THEN signature_protocol='xero_hmac'
                      ELSE signature_protocol='fixture_hmac' END)
);

-- State fixtures are independent of the source application's AR, CRM and provider credentials.
CREATE TABLE captures (
  world_id text NOT NULL, binding text NOT NULL, provider text NOT NULL CHECK(provider IN ('stripe','alternative_gateway')),
  capture_key text NOT NULL, request_key text NOT NULL, currency char(3) NOT NULL, principal bigint NOT NULL CHECK(principal>0),
  tip bigint NOT NULL DEFAULT 0 CHECK(tip>=0), fee bigint NOT NULL CHECK(fee>=0 AND fee<=principal+tip),
  method text NOT NULL CHECK(method IN ('card','wallet','ach','reader','tap')),
  state text NOT NULL CHECK(state IN ('requires_action','processing','succeeded','failed')),
  settlement_state text NOT NULL CHECK(settlement_state IN ('pending','available','void')),
  due_at timestamptz NOT NULL, fail_code text, settled_at timestamptz,
  PRIMARY KEY(world_id,binding,capture_key), UNIQUE(world_id,binding,request_key),
  FOREIGN KEY(world_id,binding,provider) REFERENCES bindings(world_id,binding,provider),
  CHECK((state='failed')=(fail_code IS NOT NULL)),
  CHECK((settlement_state='available')=(settled_at IS NOT NULL)),
  CHECK(settlement_state<>'available' OR state='succeeded'),
  CHECK(state<>'failed' OR settlement_state='void')
);
CREATE TABLE reversals (
  world_id text NOT NULL, binding text NOT NULL, reversal_key text NOT NULL, capture_key text NOT NULL,
  principal bigint NOT NULL CHECK(principal>=0),tip bigint NOT NULL CHECK(tip>=0),
  state text NOT NULL CHECK(state IN ('pending','succeeded','failed')), due_at timestamptz NOT NULL,
  PRIMARY KEY(world_id,binding,reversal_key), FOREIGN KEY(world_id,binding,capture_key) REFERENCES captures,
  CHECK(principal+tip>0)
);
CREATE TABLE disputes (
  world_id text NOT NULL, binding text NOT NULL, dispute_key text NOT NULL, capture_key text NOT NULL,
  amount bigint NOT NULL CHECK(amount>0), reason text NOT NULL, evidence_due_at timestamptz NOT NULL,
  evidence_hash bytea, state text NOT NULL CHECK(state IN ('open','evidence_submitted','won','lost')),
  PRIMARY KEY(world_id,binding,dispute_key), FOREIGN KEY(world_id,binding,capture_key) REFERENCES captures,
  CHECK(state<>'evidence_submitted' OR evidence_hash IS NOT NULL)
);
CREATE TABLE payouts (
  world_id text NOT NULL, binding text NOT NULL, provider text NOT NULL CHECK(provider IN ('stripe','alternative_gateway')),
  payout_key text NOT NULL, currency char(3) NOT NULL, amount bigint NOT NULL CHECK(amount>0),
  speed text NOT NULL CHECK(speed IN ('standard','instant')), fee bigint NOT NULL CHECK(fee>=0 AND fee<amount),
  due_at timestamptz NOT NULL, state text NOT NULL CHECK(state IN ('pending','paid','failed')),
  PRIMARY KEY(world_id,binding,payout_key), FOREIGN KEY(world_id,binding,provider) REFERENCES bindings(world_id,binding,provider)
);
CREATE TABLE payout_captures (
  world_id text NOT NULL,binding text NOT NULL,payout_key text NOT NULL,capture_key text NOT NULL,
  PRIMARY KEY(world_id,binding,capture_key),FOREIGN KEY(world_id,binding,payout_key) REFERENCES payouts,
  FOREIGN KEY(world_id,binding,capture_key) REFERENCES captures
);
CREATE TABLE bank_changes (
  world_id text NOT NULL,binding text NOT NULL,provider text NOT NULL CHECK(provider='plaid'),cursor_seq bigint NOT NULL CHECK(cursor_seq>0),
  bank_account text NOT NULL,transaction_key text NOT NULL,amount_minor bigint NOT NULL,currency char(3) NOT NULL,
  change_kind text NOT NULL CHECK(change_kind IN ('pending','posted','removed')),replaces_pending text,booked_at timestamptz NOT NULL,
  PRIMARY KEY(world_id,binding,cursor_seq), FOREIGN KEY(world_id,binding,provider) REFERENCES bindings(world_id,binding,provider)
);
CREATE TABLE phone_numbers (
  world_id text NOT NULL,binding text NOT NULL,provider text NOT NULL CHECK(provider IN ('twilio','telnyx')),
  e164 text NOT NULL CHECK(e164 ~ '^\+[1-9][0-9]{6,14}$'),voice_enabled boolean NOT NULL,sms_enabled boolean NOT NULL,
  PRIMARY KEY(world_id,binding,e164),FOREIGN KEY(world_id,binding,provider) REFERENCES bindings(world_id,binding,provider)
);
CREATE TABLE phone_sessions (
  world_id text NOT NULL,binding text NOT NULL,session_key text NOT NULL,local_number text NOT NULL,remote_number text NOT NULL,
  kind text NOT NULL CHECK(kind IN ('call','sms')),state text NOT NULL CHECK(state IN
    ('ringing','connected','transferring','transferred','disconnected','open','closed')),
  started_at timestamptz NOT NULL,ended_at timestamptz,
  PRIMARY KEY(world_id,binding,session_key),FOREIGN KEY(world_id,binding,local_number) REFERENCES phone_numbers,
  CHECK((kind='sms')=(state IN ('open','closed'))),
  CHECK(ended_at IS NULL OR ended_at>=started_at)
);
CREATE TABLE voice_frames (
  world_id text NOT NULL,binding text NOT NULL,session_key text NOT NULL,
  track text NOT NULL CHECK(track IN ('inbound','outbound')),seq integer NOT NULL CHECK(seq>=0),
  at_ms integer NOT NULL CHECK(at_ms>=0),kind text NOT NULL CHECK(kind IN ('audio','partial','final','interrupt','end')),
  codec text CHECK(codec IN ('mulaw8k','pcm16')),audio_bytes bytea,transcript text,
  PRIMARY KEY(world_id,binding,session_key,track,seq),FOREIGN KEY(world_id,binding,session_key) REFERENCES phone_sessions,
  CHECK((kind='audio')=(audio_bytes IS NOT NULL)),CHECK((kind='audio')=(codec IS NOT NULL)),
  CHECK((kind IN ('partial','final'))=(transcript IS NOT NULL))
);
CREATE TABLE text_turns (
  world_id text NOT NULL,binding text NOT NULL,session_key text NOT NULL,message_key text NOT NULL,
  direction text NOT NULL CHECK(direction IN ('inbound','outbound')),body_text text NOT NULL,media_refs text[] NOT NULL DEFAULT '{}',
  receipt text NOT NULL CHECK(receipt IN ('queued','sent','delivered','failed','received')),receipt_at timestamptz NOT NULL,
  PRIMARY KEY(world_id,binding,message_key),FOREIGN KEY(world_id,binding,session_key) REFERENCES phone_sessions,
  CHECK(cardinality(media_refs)<=10),CHECK(char_length(body_text)<=1600),
  CHECK((receipt='received')=(direction='inbound'))
);
CREATE TABLE model_turns (
  world_id text NOT NULL,binding text NOT NULL,provider text NOT NULL CHECK(provider IN ('openai','anthropic','gemini')),
  scenario_key text NOT NULL,turn_number integer NOT NULL CHECK(turn_number>=0),delta_number integer NOT NULL CHECK(delta_number>=0),
  at_ms integer NOT NULL CHECK(at_ms>=0),kind text NOT NULL CHECK(kind IN ('text','tool_json_fragment','error','end','audio','interrupt')),
  payload bytea NOT NULL,PRIMARY KEY(world_id,binding,scenario_key,turn_number,delta_number),
  FOREIGN KEY(world_id,binding,provider) REFERENCES bindings(world_id,binding,provider)
);
CREATE TABLE accounting_documents (
  world_id text NOT NULL,binding text NOT NULL,provider text NOT NULL CHECK(provider IN ('qbo','xero')),
  external_id text NOT NULL,kind text NOT NULL CHECK(kind IN ('client','item','invoice','payment','tip','fee','refund','payout','time')),
  currency char(3) NOT NULL,
  PRIMARY KEY(world_id,binding,external_id),FOREIGN KEY(world_id,binding,provider) REFERENCES bindings(world_id,binding,provider)
);
CREATE TABLE accounting_revisions (
  world_id text NOT NULL,binding text NOT NULL,external_id text NOT NULL,revision integer NOT NULL CHECK(revision>0),
  origin text NOT NULL CHECK(origin IN ('initial_import','platform_push','remote_edit')),
  external_request_key text NOT NULL,occurred_at timestamptz NOT NULL,amount_minor bigint,description text,remote_tax_code text,
  PRIMARY KEY(world_id,binding,external_id,revision),UNIQUE(world_id,binding,external_request_key),
  FOREIGN KEY(world_id,binding,external_id) REFERENCES accounting_documents
);
CREATE TABLE sync_outcomes (
  world_id text NOT NULL,binding text NOT NULL,provider text NOT NULL CHECK(provider IN ('qbo','xero')),
  command_key text NOT NULL,attempt integer NOT NULL CHECK(attempt>0),
  result text NOT NULL CHECK(result IN ('ok','expired_grant','stale_revision','invalid_mapping','rate_limited','unavailable','uncertain_commit')),
  retry_at timestamptz,remote_request_id text NOT NULL,
  PRIMARY KEY(world_id,binding,command_key,attempt),FOREIGN KEY(world_id,binding,provider) REFERENCES bindings(world_id,binding,provider)
);

CREATE FUNCTION append_external_revision(w text,b text,obj text,expected_revision int,src text,cmd text,n bigint,memo text,tax text)
RETURNS int LANGUAGE plpgsql SET search_path=sim,public AS $$
DECLARE current_rev int; prior accounting_revisions%ROWTYPE;
BEGIN
  PERFORM FROM accounting_documents WHERE world_id=w AND binding=b AND external_id=obj FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Unknown external object' USING ERRCODE='23503'; END IF;
  SELECT * INTO prior FROM accounting_revisions WHERE world_id=w AND binding=b AND external_request_key=cmd;
  IF FOUND THEN
    IF (prior.external_id,prior.origin,prior.amount_minor,prior.description,prior.remote_tax_code)
      IS DISTINCT FROM (obj,src,n,memo,tax) THEN RAISE EXCEPTION 'Idempotency key conflict' USING ERRCODE='23514'; END IF;
    RETURN prior.revision;
  END IF;
  SELECT coalesce(max(revision),0) INTO current_rev FROM accounting_revisions WHERE world_id=w AND binding=b AND external_id=obj;
  IF current_rev<>expected_revision THEN RAISE EXCEPTION 'Stale remote revision' USING ERRCODE='40001'; END IF;
  INSERT INTO accounting_revisions SELECT w,b,obj,current_rev+1,src,cmd,clock_at,n,memo,tax FROM worlds WHERE world_id=w;
  RETURN current_rev+1;
END $$;

-- URL/target mapping belongs to the local host. Only relative callback paths can enter the queue.
CREATE TABLE callback_events (
  world_id text NOT NULL,binding text NOT NULL,event_id text NOT NULL,topic text NOT NULL,
  endpoint_path text NOT NULL CHECK(endpoint_path ~ '^/[a-zA-Z0-9/_-]+$' AND position('//' IN endpoint_path)=0),
  emitted_at timestamptz NOT NULL,raw_body bytea NOT NULL,content_type text NOT NULL,
  PRIMARY KEY(world_id,binding,event_id),FOREIGN KEY(world_id,binding) REFERENCES bindings
);
CREATE TABLE deliveries (
  world_id text NOT NULL,binding text NOT NULL,event_id text NOT NULL,replay_no integer NOT NULL CHECK(replay_no>=0),
  due_at timestamptz NOT NULL,attempt_count integer NOT NULL DEFAULT 0,
  max_attempts integer NOT NULL DEFAULT 5 CHECK(max_attempts BETWEEN 1 AND 12),
  state text NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','leased','acked','dead')),
  lease_until timestamptz,last_result text,
  PRIMARY KEY(world_id,binding,event_id,replay_no),FOREIGN KEY(world_id,binding,event_id) REFERENCES callback_events,
  CHECK((state='leased')=(lease_until IS NOT NULL)),CHECK(attempt_count BETWEEN 0 AND max_attempts)
);
CREATE INDEX due_deliveries ON deliveries(world_id,due_at,binding,event_id,replay_no) WHERE state='pending';
CREATE TABLE attempts (
  world_id text NOT NULL,binding text NOT NULL,event_id text NOT NULL,replay_no integer NOT NULL,attempt_no integer NOT NULL,
  opened_at timestamptz NOT NULL,finished_at timestamptz,http_status int CHECK(http_status BETWEEN 100 AND 599),
  result text CHECK(result IN ('http','timeout','transport_error')),signed_headers jsonb,
  PRIMARY KEY(world_id,binding,event_id,replay_no,attempt_no),
  FOREIGN KEY(world_id,binding,event_id,replay_no) REFERENCES deliveries,
  CHECK((result='http')=(http_status IS NOT NULL)),
  CHECK((result IS NULL)=(finished_at IS NULL))
);
CREATE FUNCTION protect_external_fact() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'Historical external fact is immutable' USING ERRCODE='23514'; END $$;
CREATE TRIGGER immutable_callback BEFORE UPDATE OR DELETE ON callback_events FOR EACH ROW EXECUTE FUNCTION protect_external_fact();
CREATE TRIGGER immutable_accounting_revision BEFORE UPDATE OR DELETE ON accounting_revisions FOR EACH ROW EXECUTE FUNCTION protect_external_fact();

CREATE FUNCTION schedule_callback(w text,b text,event_key text,topic_name text,path text,body bytea,mime text,due timestamptz)
RETURNS void LANGUAGE plpgsql SET search_path=sim,public AS $$
DECLARE stored callback_events%ROWTYPE;
BEGIN
  INSERT INTO callback_events SELECT w,b,event_key,topic_name,path,clock_at,body,mime FROM worlds WHERE world_id=w
    ON CONFLICT DO NOTHING;
  SELECT * INTO STRICT stored FROM callback_events WHERE world_id=w AND binding=b AND event_id=event_key;
  IF (stored.topic,stored.endpoint_path,stored.raw_body,stored.content_type) IS DISTINCT FROM (topic_name,path,body,mime) THEN
    RAISE EXCEPTION 'Event identity reused for a different callback' USING ERRCODE='23514';
  END IF;
  INSERT INTO deliveries(world_id,binding,event_id,replay_no,due_at) VALUES(w,b,event_key,0,due) ON CONFLICT DO NOTHING;
END $$;

CREATE FUNCTION replay_callback(w text,b text,event_key text) RETURNS integer LANGUAGE plpgsql SET search_path=sim,public AS $$
DECLARE seq integer;
BEGIN
  PERFORM FROM callback_events WHERE world_id=w AND binding=b AND event_id=event_key FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Unknown callback'; END IF;
  SELECT coalesce(max(replay_no),-1)+1 INTO seq FROM deliveries WHERE world_id=w AND binding=b AND event_id=event_key;
  INSERT INTO deliveries(world_id,binding,event_id,replay_no,due_at)
    SELECT w,b,event_key,seq,clock_at FROM worlds WHERE world_id=w;
  RETURN seq;
END $$;

-- Claim records an attempt before the worker opens a local socket. A lost lease is
-- a timeout; only the worker holding the current attempt number can acknowledge it.
CREATE FUNCTION claim_due(w text) RETURNS SETOF attempts LANGUAGE plpgsql SET search_path=sim,public AS $$
DECLARE d deliveries%ROWTYPE; tick timestamptz; opened attempts%ROWTYPE;
BEGIN
  SELECT clock_at INTO STRICT tick FROM worlds WHERE world_id=w;
  LOOP
    SELECT * INTO d FROM deliveries WHERE world_id=w AND
      ((state='pending' AND due_at<=tick) OR (state='leased' AND lease_until<=tick))
      ORDER BY CASE WHEN state='leased' THEN lease_until ELSE due_at END,binding,event_id,replay_no
      LIMIT 1 FOR UPDATE SKIP LOCKED;
    IF NOT FOUND THEN RETURN; END IF;
    IF d.state='leased' THEN
      UPDATE attempts SET result='timeout',finished_at=tick WHERE
        (world_id,binding,event_id,replay_no,attempt_no)=(w,d.binding,d.event_id,d.replay_no,d.attempt_count);
    END IF;
    IF d.attempt_count=d.max_attempts THEN
      UPDATE deliveries SET state='dead',lease_until=NULL,last_result='timeout'
       WHERE (world_id,binding,event_id,replay_no)=(w,d.binding,d.event_id,d.replay_no);
      CONTINUE;
    END IF;
    UPDATE deliveries SET state='leased',lease_until=tick+interval '30 seconds',attempt_count=attempt_count+1
      WHERE (world_id,binding,event_id,replay_no)=(w,d.binding,d.event_id,d.replay_no);
    INSERT INTO attempts(world_id,binding,event_id,replay_no,attempt_no,opened_at)
      VALUES(w,d.binding,d.event_id,d.replay_no,d.attempt_count+1,tick) RETURNING * INTO opened;
    RETURN NEXT opened; RETURN;
  END LOOP;
END $$;
CREATE FUNCTION finish_attempt(w text,b text,e text,r integer,a integer,status_code int,failure text DEFAULT NULL)
RETURNS text LANGUAGE plpgsql SET search_path=sim,public AS $$
DECLARE d deliveries%ROWTYPE; tick timestamptz; outcome text;
BEGIN
  SELECT * INTO STRICT d FROM deliveries WHERE (world_id,binding,event_id,replay_no)=(w,b,e,r) FOR UPDATE;
  SELECT clock_at INTO STRICT tick FROM worlds WHERE world_id=w;
  IF d.state<>'leased' OR d.attempt_count<>a OR d.lease_until<=tick THEN RAISE EXCEPTION 'Stale delivery lease' USING ERRCODE='40001'; END IF;
  IF num_nonnulls(status_code,failure)<>1 OR (failure IS NOT NULL AND failure NOT IN ('timeout','transport_error')) THEN
    RAISE EXCEPTION 'Invalid delivery outcome' USING ERRCODE='23514'; END IF;
  UPDATE attempts SET finished_at=tick,result=coalesce(failure,'http'),http_status=status_code
   WHERE (world_id,binding,event_id,replay_no,attempt_no)=(w,b,e,r,a);
  outcome:=CASE WHEN status_code BETWEEN 200 AND 299 THEN 'acked' WHEN d.attempt_count=d.max_attempts THEN 'dead' ELSE 'pending' END;
  UPDATE deliveries SET state=outcome,last_result=coalesce(status_code::text,failure),lease_until=NULL,
    due_at=tick+make_interval(secs => least(300,power(2,a-1)::integer))
    WHERE (world_id,binding,event_id,replay_no)=(w,b,e,r);
  RETURN outcome;
END $$;

-- Exact Stripe signature parameters. Telnyx signs with Ed25519 at transport time.
CREATE FUNCTION stripe_headers(key_bytes bytea,send_time timestamptz,raw_body bytea)
RETURNS jsonb LANGUAGE sql IMMUTABLE STRICT SET search_path=sim,public AS $$
 SELECT jsonb_build_object('Stripe-Signature','t='||epoch_s||',v1='||
   encode(hmac(convert_to(epoch_s||'.','UTF8')||raw_body,key_bytes,'sha256'),'hex'))
 FROM (SELECT floor(extract(epoch FROM send_time))::bigint::text epoch_s) s
$$;

CREATE FUNCTION settle_due_captures(w text) RETURNS integer LANGUAGE plpgsql SET search_path=sim,public AS $$
DECLARE cap captures%ROWTYPE; tick timestamptz; event_key text; settled_count integer:=0; payload jsonb;
BEGIN
 SELECT clock_at INTO STRICT tick FROM worlds WHERE world_id=w;
 FOR cap IN SELECT * FROM captures WHERE world_id=w AND state='succeeded' AND settlement_state='pending'
     AND due_at<=tick ORDER BY due_at,binding,capture_key FOR UPDATE SKIP LOCKED LOOP
   UPDATE captures SET settlement_state='available',settled_at=tick WHERE
     (world_id,binding,capture_key)=(w,cap.binding,cap.capture_key);
   event_key:='evt_'||substr(encode(digest(convert_to(jsonb_build_array((SELECT seed FROM worlds WHERE world_id=w),cap.binding,cap.capture_key,'settled')::text,'UTF8'),'sha256'),'hex'),1,32);
   IF cap.provider='stripe' THEN
     payload:=jsonb_build_object('id',event_key,'type','balance.available','object','event','livemode',false,
       'account',(SELECT remote_account FROM bindings WHERE world_id=w AND binding=cap.binding),
       'created',extract(epoch FROM tick)::bigint,'data',jsonb_build_object('object',jsonb_build_object(
       'object','balance','available',jsonb_build_array(jsonb_build_object(
       'currency',lower(cap.currency),'amount',(SELECT available_minor FROM available_balances v
         WHERE (v.world_id,v.binding,v.currency)=(w,cap.binding,cap.currency)))))));
   ELSE
     payload:=jsonb_build_object('id',event_key,'type','capture.settled','captureId',cap.capture_key,
         'netMinor',cap.principal+cap.tip-cap.fee,'currency',cap.currency);
   END IF;
   PERFORM schedule_callback(w,cap.binding,event_key,payload->>'type','/webhooks/'||cap.provider,
     convert_to(payload::text,'UTF8'),'application/json',tick);
   settled_count:=settled_count+1;
 END LOOP;
 RETURN settled_count;
END $$;

CREATE FUNCTION store_signature(w text,b text,e text,r int,a int,headers jsonb) RETURNS void
LANGUAGE plpgsql SET search_path=sim,public AS $$
DECLARE d deliveries%ROWTYPE; prior jsonb;
BEGIN
  SELECT * INTO STRICT d FROM deliveries WHERE (world_id,binding,event_id,replay_no)=(w,b,e,r) FOR UPDATE;
  IF d.state<>'leased' OR d.attempt_count<>a OR d.lease_until<=(SELECT clock_at FROM worlds WHERE world_id=w) THEN
    RAISE EXCEPTION 'Signature for stale attempt' USING ERRCODE='40001';
  END IF;
  IF headers IS NULL OR jsonb_typeof(headers)<>'object' OR headers='{}'::jsonb THEN
    RAISE EXCEPTION 'Missing signature headers' USING ERRCODE='23514';
  END IF;
  SELECT signed_headers INTO STRICT prior FROM attempts WHERE (world_id,binding,event_id,replay_no,attempt_no)=(w,b,e,r,a);
  IF prior IS NOT NULL AND prior<>headers THEN RAISE EXCEPTION 'Cannot replace attempt signature' USING ERRCODE='23514'; END IF;
  UPDATE attempts SET signed_headers=headers WHERE (world_id,binding,event_id,replay_no,attempt_no)=(w,b,e,r,a);
END $$;
ALTER TABLE attempts ADD CHECK(http_status IS NULL OR signed_headers IS NOT NULL);

CREATE FUNCTION check_provider_refund() RETURNS trigger LANGUAGE plpgsql SET search_path=sim,public AS $$
DECLARE capture captures%ROWTYPE; used_principal numeric; used_tip numeric;
BEGIN
  SELECT * INTO STRICT capture FROM captures WHERE (world_id,binding,capture_key)=(NEW.world_id,NEW.binding,NEW.capture_key) FOR UPDATE;
  IF TG_OP='UPDATE' AND (OLD.world_id,OLD.binding,OLD.capture_key,OLD.reversal_key,OLD.principal,OLD.tip)
    IS DISTINCT FROM (NEW.world_id,NEW.binding,NEW.capture_key,NEW.reversal_key,NEW.principal,NEW.tip) THEN
    RAISE EXCEPTION 'Refund command identity is immutable' USING ERRCODE='23514'; END IF;
  IF NEW.state='failed' THEN RETURN NEW; END IF;
  SELECT coalesce(sum(principal),0),coalesce(sum(tip),0) INTO used_principal,used_tip FROM reversals
     WHERE (world_id,binding,capture_key)=(NEW.world_id,NEW.binding,NEW.capture_key) AND state<>'failed' AND reversal_key<>NEW.reversal_key;
  IF capture.state<>'succeeded' OR NEW.principal+used_principal>capture.principal OR NEW.tip+used_tip>capture.tip THEN
     RAISE EXCEPTION 'Refund exceeds captured principal or tip' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER reject_excess_refund BEFORE INSERT OR UPDATE ON reversals FOR EACH ROW EXECUTE FUNCTION check_provider_refund();

CREATE VIEW available_balances AS
WITH movements AS (
 SELECT world_id,binding,currency,principal+tip-fee AS net FROM captures WHERE settlement_state='available'
 UNION ALL SELECT r.world_id,r.binding,c.currency,-(r.principal+r.tip) FROM reversals r JOIN captures c USING(world_id,binding,capture_key)
   WHERE r.state='succeeded'
 UNION ALL SELECT d.world_id,d.binding,c.currency,-d.amount FROM disputes d JOIN captures c USING(world_id,binding,capture_key)
   WHERE d.state IN ('open','evidence_submitted','lost')
 UNION ALL SELECT world_id,binding,currency,-(amount+fee) FROM payouts WHERE state IN ('pending','paid')
) SELECT world_id,binding,currency,sum(net) AS available_minor FROM movements GROUP BY world_id,binding,currency;
