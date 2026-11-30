BEGIN;
SET LOCAL search_path=sim,public;
DO $$
DECLARE
  w text := 'acceptance'; start_time timestamptz:='2026-01-01 00:00:00+00'; detail attempts%ROWTYPE;
  callback callback_events%ROWTYPE; headers jsonb; secret bytea:=convert_to('fixture-stripe-secret','UTF8'); n int;
BEGIN
  INSERT INTO worlds VALUES(w,42,start_time,start_time);
  INSERT INTO bindings VALUES (w,'merchant','stripe','acct_01',secret,'stripe_v1'),
     (w,'books','qbo','realm_1',secret,'intuit_hmac'),(w,'us_voice','twilio','account_voice',secret,'twilio_form');
  INSERT INTO captures(world_id,binding,provider,capture_key,request_key,currency,principal,tip,fee,method,state,settlement_state,due_at)
    VALUES(w,'merchant','stripe','ch_1','collect-1','USD',10000,2000,300,'card','succeeded','pending',start_time+interval '2 days');
  IF settle_due_captures(w)<>0 OR EXISTS(SELECT FROM claim_due(w)) THEN RAISE EXCEPTION 'Settlement escaped virtual clock'; END IF;
  PERFORM advance_clock(w,start_time+interval '2 days');
  IF settle_due_captures(w)<>1 OR settle_due_captures(w)<>0 THEN RAISE EXCEPTION 'Settlement delay or replay failed'; END IF;
  SELECT * INTO STRICT callback FROM callback_events WHERE world_id=w AND binding='merchant';
  IF (convert_from(callback.raw_body,'UTF8')::jsonb#>>'{data,object,available,0,amount}')::bigint<>11700 THEN
    RAISE EXCEPTION 'Settlement failed to account for tip and fee'; END IF;
  SELECT * INTO STRICT detail FROM claim_due(w);
  IF EXISTS(SELECT FROM claim_due(w)) THEN RAISE EXCEPTION 'Simultaneous claims duplicated an attempt'; END IF;
  headers:=stripe_headers(secret,detail.opened_at,callback.raw_body);
  IF headers->>'Stripe-Signature'<>'t=1767398400,v1='||encode(hmac(convert_to('1767398400.','UTF8')||callback.raw_body,secret,'sha256'),'hex')
    THEN RAISE EXCEPTION 'Invalid Stripe signature'; END IF;
  PERFORM store_signature(w,'merchant',callback.event_id,0,1,headers);
  IF finish_attempt(w,'merchant',callback.event_id,0,1,503)<>'pending' THEN RAISE EXCEPTION 'Transient failure not retained'; END IF;
  IF EXISTS(SELECT FROM claim_due(w)) THEN RAISE EXCEPTION 'Backoff bypassed'; END IF;
  PERFORM advance_clock(w,start_time+interval '2 days 1 second');
  SELECT * INTO STRICT detail FROM claim_due(w);
  IF detail.attempt_no<>2 THEN RAISE EXCEPTION 'Attempt sequence lost'; END IF;
  PERFORM advance_clock(w,start_time+interval '2 days 31 seconds');
  SELECT * INTO STRICT detail FROM claim_due(w);
  IF detail.attempt_no<>3 THEN RAISE EXCEPTION 'Lost lease not reclaimed'; END IF;
  BEGIN
    PERFORM finish_attempt(w,'merchant',callback.event_id,0,2,200);
    RAISE EXCEPTION 'Accepted stale worker acknowledgment';
  EXCEPTION WHEN serialization_failure THEN NULL; END;
  PERFORM store_signature(w,'merchant',callback.event_id,0,3,stripe_headers(secret,detail.opened_at,callback.raw_body));
  IF finish_attempt(w,'merchant',callback.event_id,0,3,204)<>'acked' THEN RAISE EXCEPTION '2xx not acknowledged'; END IF;
  IF replay_callback(w,'merchant',callback.event_id)<>1 THEN RAISE EXCEPTION 'Lost explicit replay'; END IF;
  UPDATE deliveries SET max_attempts=1 WHERE world_id=w AND replay_no=1;
  SELECT * INTO STRICT detail FROM claim_due(w);
  IF detail.replay_no<>1 OR detail.attempt_no<>1 THEN RAISE EXCEPTION 'Replay lost original event or attempt chain'; END IF;
  IF finish_attempt(w,'merchant',callback.event_id,1,1,NULL,'transport_error')<>'dead' THEN RAISE EXCEPTION 'Final failure bypassed dead queue'; END IF;
  BEGIN
    UPDATE callback_events SET raw_body=convert_to('{}','UTF8') WHERE world_id=w;
    RAISE EXCEPTION 'Historical callback body changed';
  EXCEPTION WHEN check_violation THEN NULL; END;
  BEGIN
    PERFORM advance_clock(w,start_time);
    RAISE EXCEPTION 'Clock moved backward';
  EXCEPTION WHEN check_violation THEN NULL; END;
  INSERT INTO reversals VALUES(w,'merchant','re_tip','ch_1',0,2000,'succeeded',start_time);
  BEGIN
    INSERT INTO reversals VALUES(w,'merchant','re_excess','ch_1',0,1,'pending',start_time);
    RAISE EXCEPTION 'Refund exceeded collected tip';
  EXCEPTION WHEN check_violation THEN NULL; END;
  INSERT INTO disputes VALUES(w,'merchant','dp_1','ch_1',1500,'product_not_received',start_time+interval '10 days',NULL,'open');
  IF (SELECT available_minor FROM available_balances WHERE world_id=w AND binding='merchant')<>8200 THEN
    RAISE EXCEPTION 'Provider funds did not reflect dispute and tip refund'; END IF;

  INSERT INTO accounting_documents VALUES(w,'books','qbo','qb_1','invoice','USD');
  n:=append_external_revision(w,'books','qb_1',0,'platform_push','push_1',12000,'Initial invoice','TAX');
  IF n<>1 OR append_external_revision(w,'books','qb_1',0,'platform_push','push_1',12000,'Initial invoice','TAX')<>1 THEN
    RAISE EXCEPTION 'Remote push replay changed revision'; END IF;
  n:=append_external_revision(w,'books','qb_1',1,'remote_edit','remote_1',12500,'External correction','TAX');
  IF n<>2 THEN RAISE EXCEPTION 'Remote edit failed'; END IF;
  BEGIN
    PERFORM append_external_revision(w,'books','qb_1',1,'platform_push','push_2',12500,'New import','TAX');
    RAISE EXCEPTION 'Stale provider revision accepted';
  EXCEPTION WHEN serialization_failure THEN NULL; END;
  INSERT INTO phone_numbers VALUES(w,'us_voice','twilio','+16175550100',true,true);
  INSERT INTO phone_sessions VALUES(w,'us_voice','call-1','+16175550100','+16175550123','call','connected',start_time,NULL);
  INSERT INTO voice_frames VALUES(w,'us_voice','call-1','inbound',0,0,'audio','mulaw8k',decode('fffe','hex'),NULL),
    (w,'us_voice','call-1','inbound',1,20,'interrupt',NULL,NULL,NULL);
  BEGIN
    INSERT INTO voice_frames VALUES(w,'us_voice','call-1','inbound',1,20,'audio','mulaw8k',decode('cc','hex'),NULL);
    RAISE EXCEPTION 'Frame sequence permitted duplicate input';
  EXCEPTION WHEN unique_violation THEN NULL; END;
END $$;
ROLLBACK;
