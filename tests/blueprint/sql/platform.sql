BEGIN;
DO $$
DECLARE
 hq uuid; location uuid; unit uuid; admin_identity uuid; staff_identity uuid; successor_identity uuid;
 admin_member uuid; successor_member uuid; app uuid; consent uuid; token uuid; report uuid; incident uuid; support_consent uuid;
 payment_fact uuid; basis_event uuid; pay_rule uuid; invoice_rule uuid; assignment uuid;
 wrong_assignment uuid; statement uuid; amount bigint;
BEGIN
 INSERT INTO tenants(display_name,country,currency) VALUES ('HQ','US','USD') RETURNING id INTO hq;
 INSERT INTO tenants(display_name,country,currency) VALUES ('Branch','US','USD') RETURNING id INTO location;
 INSERT INTO identities(email) VALUES ('test-admin@platform.invalid') RETURNING id INTO admin_identity;
 INSERT INTO identities(email) VALUES ('test-staff@platform.invalid') RETURNING id INTO staff_identity;
 INSERT INTO identities(email) VALUES ('test-owner@platform.invalid') RETURNING id INTO successor_identity;
 INSERT INTO members(tenant_id,identity_id,display_name,role_key,state)
 VALUES (hq,admin_identity,'Admin','admin','active') RETURNING id INTO admin_member;
 INSERT INTO members(tenant_id,identity_id,display_name,role_key,state)
 VALUES (hq,successor_identity,'Owner','owner','active') RETURNING id INTO successor_member;

 INSERT INTO oauth_apps(developer_id,slug,display_name,visibility,allowed_scopes,redirect_uris)
 VALUES (staff_identity,'example-app','Example','private',ARRAY['clients.read'],ARRAY['https://example.invalid/callback'])
 RETURNING id INTO app;
 BEGIN
    INSERT INTO oauth_grants(tenant_id,app_id,member_id,scopes)
    VALUES (hq,app,admin_member,ARRAY['payments.write']);
    RAISE EXCEPTION 'Accepted an unregistered app scope';
 EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 INSERT INTO oauth_grants(tenant_id,app_id,member_id,scopes)
 VALUES (hq,app,admin_member,ARRAY['clients.read']) RETURNING id INTO consent;
 INSERT INTO oauth_tokens(tenant_id,grant_id,family_id,token_digest,kind,expires_at)
 VALUES (hq,consent,gen_random_uuid(),digest('example','sha256'),'access',now()+interval '1 hour') RETURNING id INTO token;
 INSERT INTO connector_connections(tenant_id,provider_key,member_id,grant_id,external_account,mode,authorization_scopes,status)
 VALUES (hq,'mock',admin_member,consent,'account','simulator',ARRAY['clients.read'],'connected');
 INSERT INTO custom_reports(tenant_id,owner_id,title,visibility) VALUES (hq,admin_member,'Demo','private') RETURNING id INTO report;
 INSERT INTO support_cases(tenant_id,requester_id,channel,queue,summary,status)
 VALUES (hq,admin_member,'chat','standard','Case','open') RETURNING id INTO incident;
 INSERT INTO support_grants(tenant_id,case_id,authorized_by,specialist_id,allowed_actions,issued_at,expires_at)
 VALUES (hq,incident,admin_member,staff_identity,ARRAY['jobs.view'],now(),now()+interval '10 minutes') RETURNING id INTO support_consent;
 INSERT INTO support_access_events(tenant_id,grant_id,actor_id,action,subject_type,outcome)
 VALUES (hq,support_consent,staff_identity,'jobs.view','job','allowed');
 BEGIN
    INSERT INTO support_access_events(tenant_id,grant_id,actor_id,action,subject_type,outcome)
    VALUES (hq,support_consent,staff_identity,'payments.refund','payment','allowed');
    RAISE EXCEPTION 'Unsupported support action was accepted';
 EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 UPDATE members SET state='deactivated',deactivated_at=now() WHERE tenant_id=hq AND id=admin_member;
 BEGIN
    INSERT INTO oauth_tokens(tenant_id,grant_id,family_id,token_digest,kind,expires_at)
    VALUES (hq,consent,gen_random_uuid(),digest('second-token','sha256'),'refresh',now()+interval '1 hour');
    RAISE EXCEPTION 'Deactivated grant issued a fresh token';
 EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 IF (SELECT revoked_at IS NULL FROM oauth_grants WHERE tenant_id=hq AND id=consent)
 OR (SELECT revoked_at IS NULL FROM oauth_tokens WHERE tenant_id=hq AND id=token)
 OR (SELECT status FROM connector_connections WHERE tenant_id=hq AND grant_id=consent) <> 'disconnected'
 OR (SELECT owner_id FROM custom_reports WHERE tenant_id=hq AND id=report) <> successor_member
 THEN RAISE EXCEPTION 'Deactivation did not atomically revoke grants and transfer private report ownership'; END IF;
 BEGIN
    INSERT INTO support_access_events(tenant_id,grant_id,actor_id,action,subject_type,outcome)
    VALUES (hq,support_consent,staff_identity,'jobs.view','job','allowed');
    RAISE EXCEPTION 'Revoked consent was accepted';
 EXCEPTION WHEN insufficient_privilege THEN NULL; END;

 INSERT INTO central_units(tenant_id,location_id,inviter_id,consented_by,invite_expires_at,accepted_at,name)
 VALUES (hq,location,successor_member,successor_identity,now()+interval '1 day',now(),'Branch') RETURNING id INTO unit;
 INSERT INTO central_facts(tenant_id,unit_id,source_event,fact_kind,source_record,source_version,occurred_at,business_date,currency,pretax_minor,tax_minor,tip_minor,dimensions)
 VALUES (hq,unit,gen_random_uuid(),'payment',gen_random_uuid(),1,now(),current_date,'USD',8000,800,200,'{}') RETURNING id INTO payment_fact;
 INSERT INTO royalty_basis_events(tenant_id,unit_id,fact_id,basis,recognition_key,recognized_on,currency,pretax_minor)
 VALUES (hq,unit,payment_fact,'payments','settlement-1',current_date,'USD',8000) RETURNING id INTO basis_event;
 BEGIN
    INSERT INTO royalty_basis_events(tenant_id,unit_id,fact_id,basis,recognition_key,recognized_on,currency,pretax_minor)
    VALUES (hq,unit,payment_fact,'payments','settlement-1',current_date,'USD',8000);
    RAISE EXCEPTION 'Duplicate recognition accepted';
 EXCEPTION WHEN unique_violation THEN NULL; END;
 INSERT INTO royalty_rules(tenant_id,name,revision,basis,rate,effective_from,changed_by)
 VALUES (hq,'Sales',1,'payments',0.10,current_date,successor_member) RETURNING id INTO pay_rule;
 INSERT INTO royalty_rules(tenant_id,name,revision,basis,rate,effective_from,changed_by)
 VALUES (hq,'Issues',1,'issued_invoices',0.05,current_date,successor_member) RETURNING id INTO invoice_rule;
 INSERT INTO royalty_assignments(tenant_id,rule_id,unit_id) VALUES (hq,pay_rule,unit) RETURNING id INTO assignment;
 INSERT INTO royalty_assignments(tenant_id,rule_id,unit_id) VALUES (hq,invoice_rule,unit) RETURNING id INTO wrong_assignment;
 INSERT INTO royalty_statements(tenant_id,unit_id,period_from,period_to,calculated_at,currency,as_of_event,calculation_version)
 VALUES (hq,unit,current_date,current_date+1,now(),'USD',now(),1) RETURNING id INTO statement;
 INSERT INTO royalty_lines(tenant_id,statement_id,assignment_id,basis_event_id)
 VALUES (hq,statement,assignment,basis_event) RETURNING royalty_minor INTO amount;
 IF amount <> 800 THEN RAISE EXCEPTION 'Expected 800 minor units, got %',amount; END IF;
 BEGIN
    INSERT INTO royalty_lines(tenant_id,statement_id,assignment_id,basis_event_id) VALUES (hq,statement,wrong_assignment,basis_event);
    RAISE EXCEPTION 'Payment matched issued-invoice royalty rule';
 EXCEPTION WHEN check_violation THEN NULL; END;
END $$;
ROLLBACK;
