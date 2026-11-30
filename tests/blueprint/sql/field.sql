-- Transactional database assertions for OPS043, OPS055, OPS065–067, OPS083, OPS088.
BEGIN;
DO $$
DECLARE
    t uuid;
    c uuid;
    p uuid;
    j uuid;
    who uuid;
    ident uuid;
    item uuid;
    visit_item uuid;
    competing_item uuid;
    non_blocking uuid;
    dev uuid;
    cat uuid;
    entry uuid;
    period uuid;
    op uuid := gen_random_uuid();
    i integer;
BEGIN
    INSERT INTO tenants(display_name,country,currency) VALUES ('Field fixtures','US','USD') RETURNING id INTO t;
    PERFORM set_config('fsm.tenant_id',t::text,true);
    INSERT INTO identities(email) VALUES ('field-fixture@example.test') RETURNING id INTO ident;
    INSERT INTO members(tenant_id,identity_id,display_name,role_key,state)
        VALUES (t,ident,'Technician','field_crew','active') RETURNING id INTO who;
    INSERT INTO clients(tenant_id,display_name,kind) VALUES(t,'Homeowner','person') RETURNING id INTO c;
    INSERT INTO properties(tenant_id,client_id,address_line,city,region,postal_code,country_code) VALUES(t,c,'42 High Street','Austin','TX','78701','US') RETURNING id INTO p;
    INSERT INTO jobs(tenant_id,client_id,property_id,job_number,kind,title,status,currency)
        VALUES(t,c,p,42,'one_off','One-off project','active','USD') RETURNING id INTO j;

    FOR i IN 1..20 LOOP
        INSERT INTO schedule_items(tenant_id,kind,title,tzid,duration_minutes,state)
            VALUES(t,'visit','Visit '||i,'UTC',60,'open') RETURNING id INTO item;
        INSERT INTO visits(tenant_id,job_id,schedule_item_id,one_off_slot) VALUES(t,j,item,i);
    END LOOP;
    visit_item := item;
    INSERT INTO schedule_items(tenant_id,kind,title,tzid,duration_minutes,state)
        VALUES(t,'visit','Additional visit','UTC',60,'open') RETURNING id INTO item;
    BEGIN
        INSERT INTO visits(tenant_id,job_id,schedule_item_id,one_off_slot) VALUES(t,j,item,21);
        RAISE EXCEPTION 'One-off visit cap should reject slot 21' USING ERRCODE='P0004';
    EXCEPTION WHEN check_violation THEN NULL; END;
    BEGIN
        INSERT INTO visits(tenant_id,job_id,schedule_item_id) VALUES(t,j,item);
        RAISE EXCEPTION 'NULL should not bypass a one-off job cap' USING ERRCODE='P0004';
    EXCEPTION WHEN raise_exception THEN NULL; END;
    BEGIN
        UPDATE jobs SET kind='recurring' WHERE tenant_id=t AND id=j;
        RAISE EXCEPTION 'Job kind changed after creation' USING ERRCODE='P0004';
    EXCEPTION WHEN raise_exception THEN NULL; END;

    UPDATE schedule_items SET starts_at='2026-02-05 10:00:00Z',ends_at='2026-02-05 11:00:00Z',local_day='2026-02-05'
        WHERE tenant_id=t AND id=visit_item;
    INSERT INTO schedule_assignments(tenant_id,schedule_item_id,member_id) VALUES(t,visit_item,who);
    INSERT INTO schedule_items(tenant_id,kind,title,tzid,duration_minutes,state,local_day,starts_at,ends_at)
        VALUES(t,'task','Unload van','UTC',15,'open','2026-02-05','2026-02-05 10:30Z','2026-02-05 10:45Z') RETURNING id INTO competing_item;
    BEGIN
        INSERT INTO schedule_assignments(tenant_id,schedule_item_id,member_id) VALUES(t,competing_item,who);
        RAISE EXCEPTION 'Overlapping task assignment accepted' USING ERRCODE='P0004';
    EXCEPTION WHEN exclusion_violation THEN NULL; END;
    INSERT INTO schedule_items(tenant_id,kind,title,tzid,duration_minutes,state,local_day,starts_at,ends_at)
        VALUES(t,'event','Holiday calendar','UTC',60,'open','2026-02-05','2026-02-05 10:00Z','2026-02-05 11:00Z') RETURNING id INTO non_blocking;
    INSERT INTO schedule_assignments(tenant_id,schedule_item_id,member_id) VALUES(t,non_blocking,who);
    IF (SELECT count(*) FROM worker_reservations WHERE tenant_id=t) <> 1 THEN RAISE EXCEPTION 'Event occupied a worker'; END IF;
    UPDATE schedule_items SET state='cancelled' WHERE tenant_id=t AND id=visit_item;
    INSERT INTO schedule_assignments(tenant_id,schedule_item_id,member_id) VALUES(t,competing_item,who);

    INSERT INTO field_devices(tenant_id,member_id,install_key,platform) VALUES(t,who,gen_random_uuid(),'android') RETURNING id INTO dev;
    INSERT INTO field_sync_receipts(tenant_id,device_id,operation_id,kind,payload_hash,result)
        VALUES(t,dev,op,'complete_visit',digest('payload','sha256'),'{"version": 2}');
    BEGIN
        INSERT INTO field_sync_receipts(tenant_id,device_id,operation_id,kind,payload_hash,result)
            VALUES(t,dev,op,'complete_visit',digest('payload','sha256'),'{"version": 3}');
        RAISE EXCEPTION 'Replay duplicated field acknowledgment' USING ERRCODE='P0004';
    EXCEPTION WHEN unique_violation THEN NULL; END;

    INSERT INTO time_categories(tenant_id,code,label,is_payable) VALUES(t,'visit','Visit',true) RETURNING id INTO cat;
    INSERT INTO labor_rates(tenant_id,member_id,effective_at,hourly_minor,currency)
        VALUES(t,who,'2026-02-01',2200,'USD');
    INSERT INTO time_entries(tenant_id,member_id,job_id,category_id,label_snapshot,is_payable,source,started_at,currency)
        VALUES(t,who,j,cat,'Visit',true,'timer','2026-02-05 10:00Z','USD') RETURNING id INTO entry;
    BEGIN
        INSERT INTO time_entries(tenant_id,member_id,category_id,label_snapshot,is_payable,source,started_at,currency)
            VALUES(t,who,cat,'Visit',true,'timer','2026-02-05 10:30Z','USD');
        RAISE EXCEPTION 'Two open timers for one member' USING ERRCODE='P0004';
    EXCEPTION WHEN unique_violation THEN NULL; END;
    UPDATE time_entries SET ended_at='2026-02-05 11:00Z',frozen_hourly_minor=2200 WHERE tenant_id=t AND id=entry;
    INSERT INTO labor_rates(tenant_id,member_id,effective_at,hourly_minor,currency)
        VALUES(t,who,'2026-02-06',2600,'USD');
    BEGIN
        UPDATE time_entries SET frozen_hourly_minor=2600 WHERE tenant_id=t AND id=entry;
        RAISE EXCEPTION 'Historical labor cost changed' USING ERRCODE='P0004';
    EXCEPTION WHEN raise_exception THEN NULL; END;
    INSERT INTO pay_periods(tenant_id,starts_on,ends_on,cadence,status)
        VALUES(t,'2026-02-01','2026-02-07','weekly','open') RETURNING id INTO period;
    UPDATE time_entries SET approved_at='2026-02-08',approved_by=who,pay_period_id=period,paid_at='2026-02-09' WHERE tenant_id=t AND id=entry;
    UPDATE pay_periods SET status='paid',approved_by=who,paid_by=who,paid_at='2026-02-09' WHERE tenant_id=t AND id=period;
    BEGIN
        DELETE FROM time_entries WHERE tenant_id=t AND id=entry;
        RAISE EXCEPTION 'Paid time was deleted' USING ERRCODE='P0004';
    EXCEPTION WHEN raise_exception THEN NULL; END;
    BEGIN
        UPDATE pay_periods SET status='open',paid_at=NULL,paid_by=NULL WHERE tenant_id=t AND id=period;
        RAISE EXCEPTION 'Paid period reopened' USING ERRCODE='P0004';
    EXCEPTION WHEN raise_exception THEN NULL; END;
END $$;
ROLLBACK;
