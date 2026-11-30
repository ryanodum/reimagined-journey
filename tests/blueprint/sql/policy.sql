BEGIN;
DO $$
DECLARE
    t uuid := gen_random_uuid();
    u uuid := gen_random_uuid();
    v uuid := gen_random_uuid();
    w uuid := gen_random_uuid();
    owner_id uuid := gen_random_uuid();
    crew_id uuid := gen_random_uuid();
    sub_id uuid := gen_random_uuid();
    event_id uuid := gen_random_uuid();
    task_event uuid := gen_random_uuid();
    term tstzrange := tstzrange(now()-interval '1 day',now()+interval '29 days','[)');
BEGIN
    PERFORM set_config('fsm.tenant_id',t::text,true);
    INSERT INTO tenants(id,display_name,country,currency) VALUES(t,'Seat and role fixture','US','USD');
    BEGIN
        UPDATE tenants SET currency='CAD' WHERE id=t;
        RAISE EXCEPTION 'Country/currency mismatch accepted';
    EXCEPTION WHEN foreign_key_violation THEN NULL; END;
    BEGIN
        UPDATE tenants SET timezone='Mars/Unknown' WHERE id=t;
        RAISE EXCEPTION 'Invalid time zone accepted';
    EXCEPTION WHEN check_violation THEN NULL; END;
    INSERT INTO identities(id,email) VALUES (u,u||'@example.test'),(v,v||'@example.test'),(w,w||'@example.test');
    INSERT INTO subscriptions(tenant_id,id,plan,included_seats,extra_seats,state,commitment,valid_during,regular_monthly_equivalent)
        VALUES(t,sub_id,'Core',1,1,'paid','month_to_month',term,4900);
    BEGIN
        UPDATE subscriptions SET extra_seats=2 WHERE tenant_id=t AND id=sub_id;
        RAISE EXCEPTION 'Accepted second Core extra seat';
    EXCEPTION WHEN check_violation THEN NULL; END;
    BEGIN
        UPDATE subscriptions SET plan='Plus' WHERE tenant_id=t AND id=sub_id;
        RAISE EXCEPTION 'Accepted Plus seat band of one';
    EXCEPTION WHEN check_violation THEN NULL; END;
    BEGIN
        UPDATE subscriptions SET plan='Custom',included_seats=18 WHERE tenant_id=t AND id=sub_id;
        RAISE EXCEPTION 'Accepted unsigned custom contract';
    EXCEPTION WHEN check_violation THEN NULL; END;
    BEGIN
        INSERT INTO subscriptions(tenant_id,plan,included_seats,state,commitment,valid_during,regular_monthly_equivalent)
            VALUES(t,'Grow',5,'paid','annual_prepaid',term,25900);
        RAISE EXCEPTION 'Accepted two active contracts';
    EXCEPTION WHEN exclusion_violation THEN NULL; END;
    INSERT INTO members(tenant_id,id,identity_id,display_name,role_key,state)
        VALUES(t,owner_id,u,'Account owner','owner','active'),(t,crew_id,v,'Crew member','field_crew','invited');
    BEGIN
        INSERT INTO members(tenant_id,identity_id,display_name,role_key,state) VALUES(t,w,'Excess invite','manager','invited');
        RAISE EXCEPTION 'Reserved an unbilled seat';
    EXCEPTION WHEN check_violation THEN NULL; END;
    BEGIN
        UPDATE subscriptions SET extra_seats=0 WHERE tenant_id=t AND id=sub_id;
        RAISE EXCEPTION 'Reduced occupied capacity';
    EXCEPTION WHEN check_violation THEN NULL; END;
    INSERT INTO access_sessions(tenant_id,member_id,refresh_digest,device_ref,generation,authenticated_at,expires_at)
        VALUES(t,crew_id,gen_random_bytes(32),'crew-phone',1,now(),now()+interval '1 day');
    UPDATE members SET state='deactivated',deactivated_at=now() WHERE tenant_id=t AND id=crew_id;
    IF EXISTS (SELECT FROM access_sessions WHERE tenant_id=t AND member_id=crew_id AND revoked_at IS NULL) THEN
        RAISE EXCEPTION 'Deactivation left a live field session';
    END IF;
    IF EXISTS (SELECT FROM role_capabilities WHERE role_key='field_crew' AND capability IN ('pricing','settings','pay_periods')) THEN
        RAISE EXCEPTION 'Field preset contains privileged power';
    END IF;
    IF (SELECT scope FROM role_capabilities WHERE role_key='field_crew' AND capability='schedule' AND action='read')
        IS DISTINCT FROM 'assigned' THEN RAISE EXCEPTION 'Field member can see another worker schedule'; END IF;
    IF (SELECT extra_seats FROM subscriptions WHERE tenant_id=t AND id=sub_id) IS DISTINCT FROM 1 THEN
        RAISE EXCEPTION 'Deactivation cancelled the billed seat';
    END IF;
    INSERT INTO members(tenant_id,identity_id,display_name,role_key,state) VALUES(t,w,'Replacement','manager','active');

    INSERT INTO audit_events(tenant_id,id,actor_id,actor_type,event_type,object_type,object_id,request_id)
        VALUES(t,event_id,owner_id,'member','deleted','note',gen_random_uuid(),gen_random_uuid()),
              (t,task_event,owner_id,'member','deleted','task',gen_random_uuid(),gen_random_uuid());
    INSERT INTO deletion_events(tenant_id,audit_id,deleted_label) VALUES(t,event_id,'Archived work note');
    BEGIN
        INSERT INTO deletion_events(tenant_id,audit_id,deleted_label) VALUES(t,task_event,'Task');
        RAISE EXCEPTION 'General task entered deletion register';
    EXCEPTION WHEN check_violation THEN NULL; END;
    BEGIN
        UPDATE audit_events SET safe_diff='{"forged":true}' WHERE tenant_id=t AND id=event_id;
        RAISE EXCEPTION 'Rewrote audit event';
    EXCEPTION WHEN SQLSTATE '55000' THEN NULL; END;
    BEGIN
        DELETE FROM deletion_events WHERE tenant_id=t AND audit_id=event_id;
        RAISE EXCEPTION 'Removed deletion evidence';
    EXCEPTION WHEN SQLSTATE '55000' THEN NULL; END;
END
$$;
ROLLBACK;
