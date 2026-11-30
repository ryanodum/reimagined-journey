BEGIN;

DO $$
DECLARE
  acct uuid;
  person_id uuid;
  staff uuid;
  rule_id uuid;
  cycle_key uuid;
  conversation_key uuid;
  second_cycle uuid;
  review_rule uuid;
  client_key uuid;
BEGIN
  INSERT INTO tenants(display_name,country,currency) VALUES ('Engagement fixture','US','USD') RETURNING id INTO acct;
  INSERT INTO identities(email) VALUES ('engagement-fixture@example.test') RETURNING id INTO person_id;
  INSERT INTO members(tenant_id,identity_id,display_name,role_key,state)
    VALUES (acct,person_id,'Owner','owner','active') RETURNING id INTO staff;

  INSERT INTO automation_definitions(tenant_id,name,version,stable_key,trigger_object,trigger_event,delay_days,local_hour,configured_by)
    VALUES(acct,'Remind after sending',1,gen_random_uuid(),'quote','quote.sent',90,19,staff) RETURNING id INTO rule_id;
  INSERT INTO automation_conditions(tenant_id,definition_id,position,field,comparison,operand)
    SELECT acct,rule_id,i,'client_tag','includes','tag-'||i FROM generate_series(1,6) i;
  BEGIN
    INSERT INTO automation_conditions(tenant_id,definition_id,position,field,comparison,operand)
      VALUES(acct,rule_id,7,'status','equals','sent');
    RAISE EXCEPTION 'Accepted a seventh AND condition';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    UPDATE automation_definitions SET delay_days=91 WHERE tenant_id=acct AND id=rule_id;
    RAISE EXCEPTION 'Accepted 91 days';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  INSERT INTO receptionist_settings(tenant_id,voice_enabled,sms_enabled,voice_name,answer_delay_seconds,timezone)
    VALUES(acct,true,true,'test',0,'America/New_York');
  INSERT INTO receptionist_cycles(tenant_id,starts_at,ends_at,included_count,overage_minor,currency,used_count)
    VALUES(acct,'2026-01-01Z','2026-02-01Z',100,79,'USD',99) RETURNING id INTO cycle_key;
  INSERT INTO receptionist_conversations(tenant_id,provider_session_id,channel,cycle_id,state,started_at)
    VALUES(acct,'call-100','voice',cycle_key,'offered','2026-01-15Z') RETURNING id INTO conversation_key;
  IF engage_receptionist_conversation(acct,conversation_key)<>'engaged' THEN RAISE EXCEPTION 'Call 100 paused'; END IF;
  PERFORM engage_receptionist_conversation(acct,conversation_key);
  IF (SELECT count(*) FROM receptionist_charges WHERE tenant_id=acct AND billable_index=100 AND amount_minor=0)<>1
    THEN RAISE EXCEPTION 'Call 100 was charged or counted twice'; END IF;
  INSERT INTO receptionist_conversations(tenant_id,provider_session_id,channel,cycle_id,state,started_at)
    VALUES(acct,'call-101','sms',cycle_key,'offered','2026-01-16Z') RETURNING id INTO conversation_key;
  IF engage_receptionist_conversation(acct,conversation_key)<>'paused' THEN RAISE EXCEPTION 'Cap ignored'; END IF;
  UPDATE receptionist_settings SET pause_at_cap=false WHERE tenant_id=acct;
  IF engage_receptionist_conversation(acct,conversation_key)<>'engaged' THEN RAISE EXCEPTION 'Overage failed'; END IF;
  IF (SELECT count(*) FROM receptionist_charges WHERE tenant_id=acct AND billable_index=101 AND amount_minor=79)<>1
    THEN RAISE EXCEPTION 'Call 101 billed incorrectly'; END IF;
  INSERT INTO receptionist_cycles(tenant_id,starts_at,ends_at,included_count,overage_minor,currency,used_count)
    VALUES(acct,'2026-02-01Z','2026-03-01Z',NULL,0,'USD',1000) RETURNING id INTO second_cycle;
  UPDATE receptionist_settings SET pause_at_cap=true WHERE tenant_id=acct;
  INSERT INTO receptionist_conversations(tenant_id,provider_session_id,channel,cycle_id,state,started_at)
    VALUES(acct,'plus-1001','voice',second_cycle,'offered','2026-02-01Z') RETURNING id INTO conversation_key;
  IF engage_receptionist_conversation(acct,conversation_key)<>'engaged' OR NOT EXISTS (
    SELECT FROM receptionist_cycles WHERE tenant_id=acct AND id=second_cycle
  ) THEN RAISE EXCEPTION 'Plus call paused'; END IF;
  IF (SELECT count(*) FROM receptionist_charges WHERE tenant_id=acct AND billable_index=1001 AND amount_minor=0)<>1
    THEN RAISE EXCEPTION 'Plus admission charged an overage'; END IF;

  INSERT INTO clients(tenant_id,display_name,kind) VALUES(acct,'Rae','person') RETURNING id INTO client_key;
  INSERT INTO review_request_rules(tenant_id,event_name,initial_channel,delay_minutes,follow_up_days)
    VALUES(acct,'job.closed','email',0,ARRAY[1,2]) RETURNING id INTO review_rule;
  INSERT INTO review_asks(tenant_id,client_id,rule_id,source_event_id,initial_at,next_eligible_at)
    VALUES(acct,client_key,review_rule,gen_random_uuid(),'2026-01-01Z','2026-07-01Z');
  BEGIN
    INSERT INTO review_asks(tenant_id,client_id,rule_id,source_event_id,initial_at,next_eligible_at)
      VALUES(acct,client_key,review_rule,gen_random_uuid(),'2026-05-01Z','2026-11-01Z');
    RAISE EXCEPTION 'Overlapping review cooldown accepted';
  EXCEPTION WHEN exclusion_violation THEN NULL;
  END;
  INSERT INTO review_asks(tenant_id,client_id,rule_id,source_event_id,initial_at,next_eligible_at)
    VALUES(acct,client_key,review_rule,gen_random_uuid(),'2026-07-01Z','2027-01-01Z');

  BEGIN
    INSERT INTO assistant_grants(tenant_id,member_id,oauth_grant_id,external_app,selected_tools)
      VALUES(acct,staff,gen_random_uuid(),'assistant',ARRAY['edit_quote']);
    RAISE EXCEPTION 'External assistant could grant a quote edit';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
END
$$;

DO $$
DECLARE
  t uuid; referrer uuid; referred uuid; property_key uuid; job_key uuid; program_key uuid; credit_key uuid;
  invoice_a uuid; invoice_b uuid; usage_key uuid; account_ar uuid; account_rewards uuid; posted_key uuid; reversal_key uuid;
BEGIN
  INSERT INTO tenants(display_name,country,currency) VALUES ('Referral rewards','US','USD') RETURNING id INTO t;
  INSERT INTO clients(tenant_id,display_name,kind) VALUES (t,'Returning customer','person') RETURNING id INTO referrer;
  INSERT INTO clients(tenant_id,display_name,kind) VALUES (t,'Referred customer','person') RETURNING id INTO referred;
  INSERT INTO properties(tenant_id,client_id,address_line,city,country_code)
    VALUES(t,referred,'6 Main','Boston','US') RETURNING id INTO property_key;
  INSERT INTO jobs(tenant_id,client_id,property_id,job_number,kind,title,status,currency)
    VALUES(t,referred,property_key,42,'one_off','Completed repair','closed','USD') RETURNING id INTO job_key;
  INSERT INTO referral_programs(tenant_id,reward_kind,reward_minor,currency,effective_at)
    VALUES(t,'fixed',1000,'USD',now()) RETURNING id INTO program_key;
  INSERT INTO referral_credits(tenant_id,program_id,referrer_id,referred_id,qualifying_job_id,earned_at,currency,reward_minor)
    VALUES(t,program_key,referrer,referred,job_key,now(),'USD',1000) RETURNING id INTO credit_key;
  INSERT INTO invoices(tenant_id,number,client_id,state,currency,subtotal_minor)
    VALUES(t,'R-1',referrer,'draft','USD',3600) RETURNING id INTO invoice_a;
  INSERT INTO invoices(tenant_id,number,client_id,state,currency,subtotal_minor)
    VALUES(t,'R-2',referrer,'draft','USD',3300) RETURNING id INTO invoice_b;
  BEGIN
    INSERT INTO referral_redemptions(tenant_id,credit_id,invoice_id,amount_minor,applied_at)
      VALUES(t,credit_key,invoice_a,999,now());
    RAISE EXCEPTION 'Split a fixed reward';
  EXCEPTION WHEN check_violation THEN NULL; END;
  INSERT INTO referral_redemptions(tenant_id,credit_id,invoice_id,amount_minor,applied_at)
    VALUES(t,credit_key,invoice_a,1000,now()) RETURNING id INTO usage_key;
  BEGIN
    INSERT INTO referral_redemptions(tenant_id,credit_id,invoice_id,amount_minor,applied_at)
      VALUES(t,credit_key,invoice_b,1000,now());
    RAISE EXCEPTION 'Used one reward twice';
  EXCEPTION WHEN unique_violation THEN NULL; END;
  BEGIN
    UPDATE invoices SET state='issued' WHERE tenant_id=t AND id=invoice_a;
    SET CONSTRAINTS issued_referral_reservation IMMEDIATE;
    RAISE EXCEPTION 'Issued a reserved reward without its posting';
  EXCEPTION WHEN check_violation THEN NULL; END;
  INSERT INTO chart_accounts(tenant_id,code,name,kind) VALUES(t,'1100','AR','asset') RETURNING id INTO account_ar;
  INSERT INTO chart_accounts(tenant_id,code,name,kind) VALUES(t,'6050','Referral Incentives','expense') RETURNING id INTO account_rewards;
  INSERT INTO journal_entries(tenant_id,document_key,event_type,idempotency_key,effective_on,currency,memo)
    VALUES(t,'R-1','referral.applied','reward-1',current_date,'USD','Referral reward') RETURNING id INTO posted_key;
  INSERT INTO journal_lines(tenant_id,entry_id,sequence,account_id,debit_minor,credit_minor) VALUES
    (t,posted_key,1,account_rewards,1000,0),(t,posted_key,2,account_ar,0,1000);
  UPDATE journal_entries SET posted=true WHERE tenant_id=t AND id=posted_key;
  UPDATE invoices SET state='issued' WHERE tenant_id=t AND id=invoice_a;
  UPDATE referral_redemptions SET journal_id=posted_key WHERE tenant_id=t AND id=usage_key;
  SET CONSTRAINTS issued_referral_reservation IMMEDIATE;
  IF invoice_unallocated(t,invoice_a)<>2600 THEN RAISE EXCEPTION 'Reward failed to reduce AR available for payment'; END IF;
  INSERT INTO journal_entries(tenant_id,document_key,event_type,idempotency_key,effective_on,currency,memo,reversal_of)
    VALUES(t,'R-1','referral.released','reward-reversal',current_date,'USD','Release reward',posted_key) RETURNING id INTO reversal_key;
  INSERT INTO journal_lines(tenant_id,entry_id,sequence,account_id,debit_minor,credit_minor) VALUES
    (t,reversal_key,1,account_rewards,0,1000),(t,reversal_key,2,account_ar,1000,0);
  UPDATE journal_entries SET posted=true WHERE tenant_id=t AND id=reversal_key;
  UPDATE referral_redemptions SET removed_at=now(),reversal_journal_id=reversal_key WHERE tenant_id=t AND id=usage_key;
  IF invoice_unallocated(t,invoice_a)<>3600 THEN RAISE EXCEPTION 'Reversing the reward failed to reopen AR'; END IF;
  INSERT INTO referral_redemptions(tenant_id,credit_id,invoice_id,amount_minor,applied_at)
    VALUES(t,credit_key,invoice_b,1000,now());
END
$$;
ROLLBACK;
