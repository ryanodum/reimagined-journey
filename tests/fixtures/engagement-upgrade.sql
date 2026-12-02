-- Run with psql against a disposable database at the revision before migration 201-c.
-- All fixture data and DDL are rolled back on completion.
\set ON_ERROR_STOP on
BEGIN;
CREATE TEMP TABLE upgrade_fixture(t uuid, m uuid, client uuid, other uuid, contact uuid,
  queued uuid, accepted uuid, uncertain uuid, site uuid, stuck uuid);
DO $$
DECLARE
  t uuid:=gen_random_uuid(); m uuid:=gen_random_uuid(); identity uuid:=gen_random_uuid();
  c uuid:=gen_random_uuid(); other uuid:=gen_random_uuid(); person uuid:=gen_random_uuid(); person2 uuid:=gen_random_uuid();
  rule uuid:=gen_random_uuid(); a uuid; d uuid; queued uuid; accepted uuid; uncertain uuid;
  site uuid:=gen_random_uuid(); stuck uuid:=gen_random_uuid();
BEGIN
  INSERT INTO tenants(id,display_name,country,currency,timezone) VALUES(t,'Upgrade fixture','US','USD','UTC');
  PERFORM set_config('fsm.tenant_id',t::text,true);
  INSERT INTO identities(id,email) VALUES(identity,identity::text||'@example.test');
  INSERT INTO members(tenant_id,id,identity_id,display_name,role_key,state) VALUES(t,m,identity,'Operator','owner','active');
  INSERT INTO clients(tenant_id,id,display_name,kind) VALUES(t,c,'Existing customer','person'),(t,other,'Queued customer','person');
  INSERT INTO contacts(tenant_id,id,client_id,display_name) VALUES(t,person,c,'Existing'),(t,person2,other,'Queue');
  INSERT INTO review_request_rules(tenant_id,id,event_name,initial_channel,delay_minutes,follow_up_days)
    VALUES(t,rule,'invoice.paid','email',0,'{}');
  -- Separate planned windows were historically dispatched together. Preserve both delivery histories.
  FOR n IN 1..2 LOOP
    INSERT INTO review_asks(tenant_id,client_id,rule_id,source_event_id,initial_at,next_eligible_at)
    VALUES(t,c,rule,gen_random_uuid(),'2024-01-01Z'::timestamptz+n*interval '7 months','2024-07-01Z'::timestamptz+n*interval '7 months') RETURNING id INTO a;
    INSERT INTO retention_deliveries(tenant_id,requested_by,client_id,contact_id,review_ask_id,reminder_no,
      channel,address,subject,body,due_at,state,attempts,first_attempt_at,provider_ref)
    VALUES(t,m,c,person,a,0,'email','customer@example.test','Review','Body','2026-04-10 12:00Z',
      CASE WHEN n=1 THEN 'accepted' ELSE 'delivered' END,2,'2026-04-08Z','fixture/'||a) RETURNING id INTO d;
    INSERT INTO retention_mailbox(tenant_id,id,recipient,channel,subject,body,accepted_at)
    VALUES(t,d,'customer@example.test','email','Review','Body','2026-04-09Z'::timestamptz+n*interval '1 day');
    IF n=2 THEN accepted:=d; END IF;
  END LOOP;
  INSERT INTO review_asks(tenant_id,client_id,rule_id,source_event_id,initial_at,next_eligible_at)
    VALUES(t,other,rule,gen_random_uuid(),'2025-01-01Z','2025-07-01Z') RETURNING id INTO a;
  INSERT INTO retention_deliveries(tenant_id,requested_by,client_id,contact_id,review_ask_id,reminder_no,channel,address,
    subject,body,due_at,state,attempts,first_attempt_at,public_token)
    VALUES(t,m,other,person2,a,0,'sms','+16175553868','Review','Body','2026-01-20 12:00:20Z','uncertain',
           2,'2026-01-19Z','stable-uncertain-link') RETURNING id INTO uncertain;
  INSERT INTO review_asks(tenant_id,client_id,rule_id,source_event_id,initial_at,next_eligible_at)
    VALUES(t,other,rule,gen_random_uuid(),'2026-09-01Z','2027-03-01Z') RETURNING id INTO a;
  INSERT INTO retention_deliveries(tenant_id,requested_by,client_id,contact_id,review_ask_id,reminder_no,channel,address,
    subject,body,due_at,state,public_token)
    VALUES(t,m,other,person2,a,0,'email','queue@example.test','Review','Body','2026-09-01Z','queued','stable-pending-link')
    RETURNING id INTO queued;
  INSERT INTO business_sites(tenant_id,id,subdomain,story) VALUES(t,site,'upgrade-'||site,'An existing merchant.');
  INSERT INTO site_releases(tenant_id,site_id,revision,state) VALUES(t,site,1,'live');
  INSERT INTO site_releases(tenant_id,site_id,id,revision,state,review_attempts,next_review_at,submitted_by)
    VALUES(t,site,stuck,2,'review',17,now()+interval '10 minutes',m);
  INSERT INTO upgrade_fixture VALUES(t,m,c,other,person,queued,accepted,uncertain,site,stuck);
END $$;

\ir ../../db/201-c-engagement-reliability.sql

DO $$
DECLARE f upgrade_fixture; row_data record;
BEGIN
  SELECT * INTO STRICT f FROM upgrade_fixture;
  IF (SELECT count(*) FROM review_asks WHERE tenant_id=f.t AND client_id=f.client)<>2 OR
     (SELECT count(*) FROM review_asks WHERE tenant_id=f.t AND client_id=f.client AND dispatch_reserved_at IS NOT NULL)<>1 THEN
    RAISE EXCEPTION 'Historical asks lost or overlapping reservations added'; END IF;
  SELECT a.dispatch_reserved_at,a.next_eligible_at,d.state INTO STRICT row_data FROM review_asks a JOIN retention_deliveries d
    ON(d.tenant_id,d.review_ask_id)=(a.tenant_id,a.id) WHERE d.tenant_id=f.t AND d.id=f.accepted;
  IF row_data.state<>'delivered' OR row_data.dispatch_reserved_at<>'2026-04-11Z'::timestamptz OR row_data.next_eligible_at<>'2026-10-11Z'::timestamptz THEN
    RAISE EXCEPTION 'Cooldown did not use latest actual provider acceptance'; END IF;
  IF NOT EXISTS(SELECT FROM retention_deliveries d JOIN review_asks a ON(a.tenant_id,a.id)=(d.tenant_id,d.review_ask_id)
    WHERE d.id=f.uncertain AND d.state='uncertain' AND d.public_token='stable-uncertain-link'
      AND a.dispatch_reserved_at='2026-01-20 12:00Z'::timestamptz) THEN RAISE EXCEPTION 'Legacy uncertain SMS requeued or lost its cooldown'; END IF;
  IF NOT EXISTS(SELECT FROM retention_deliveries d JOIN review_asks a ON(a.tenant_id,a.id)=(d.tenant_id,d.review_ask_id)
    JOIN review_request_rules r ON(r.tenant_id,r.id)=(a.tenant_id,a.rule_id)
    WHERE d.id=f.queued AND d.state='queued' AND d.public_token='stable-pending-link' AND a.dispatch_reserved_at IS NULL
      AND a.rule_activation=r.activated_at) THEN RAISE EXCEPTION 'Legacy pending delivery or stable link lost'; END IF;
  IF NOT EXISTS(SELECT FROM site_releases WHERE id=f.stuck AND state='review' AND review_attempts=17 AND next_review_at<=statement_timestamp())
    OR NOT EXISTS(SELECT FROM site_releases WHERE site_id=f.site AND revision=1 AND state='live') THEN
    RAISE EXCEPTION 'Stalled publication was not woken without changing the live release'; END IF;
END $$;
ROLLBACK;
