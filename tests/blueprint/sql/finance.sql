-- These checks force deferred constraints to fire inside rollback-only fixtures.
BEGIN;

CREATE FUNCTION pg_temp.post_pair(t uuid, k text, d uuid, c uuid, n bigint, rev uuid DEFAULT NULL)
RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE e uuid;
BEGIN
    INSERT INTO journal_entries(tenant_id,document_key,event_type,idempotency_key,effective_on,currency,memo,reversal_of)
    VALUES(t,'finance-fixture',k,k,'2026-01-15','USD',k,rev) RETURNING id INTO e;
    INSERT INTO journal_lines(tenant_id,entry_id,sequence,account_id,debit_minor,credit_minor)
    VALUES(t,e,1,d,n,0),(t,e,2,c,0,n);
    UPDATE journal_entries SET posted=true WHERE tenant_id=t AND id=e;
    RETURN e;
END $$;

DO $$
DECLARE
    t uuid; c uuid; ar uuid; cash uuid; e uuid; reversed uuid; open_entry uuid;
    i1 uuid; i2 uuid; other uuid; p uuid; credit uuid; a uuid; usage uuid; r uuid;
    project uuid; property uuid; contract uuid; stage uuid; identity_key uuid; bookkeeper uuid;
BEGIN
    INSERT INTO tenants(display_name,country,currency) VALUES ('Finance fixtures','US','USD') RETURNING id INTO t;
    PERFORM set_config('fsm.tenant_id',t::text,true);
    INSERT INTO clients(tenant_id,display_name,kind) VALUES(t,'Client one','person') RETURNING id INTO c;
    INSERT INTO clients(tenant_id,display_name,kind) VALUES(t,'Client two','person') RETURNING id INTO other;
    INSERT INTO chart_accounts(tenant_id,code,name,kind) VALUES(t,'1100','Receivables','asset') RETURNING id INTO ar;
    INSERT INTO chart_accounts(tenant_id,code,name,kind) VALUES(t,'1000','Cash','asset') RETURNING id INTO cash;
    e:=pg_temp.post_pair(t,'collect',cash,ar,10000);
    BEGIN
        PERFORM pg_temp.post_pair(t,'collect',cash,ar,10000);
        RAISE EXCEPTION 'Duplicate financial event posted' USING ERRCODE='P0004';
    EXCEPTION WHEN unique_violation THEN NULL; END;
    BEGIN
        UPDATE journal_entries SET memo='altered' WHERE tenant_id=t AND id=e;
        RAISE EXCEPTION 'Sealed journal editable' USING ERRCODE='P0004';
    EXCEPTION WHEN raise_exception THEN NULL; END;
    BEGIN
        INSERT INTO journal_lines(tenant_id,entry_id,sequence,account_id,debit_minor) VALUES(t,e,3,ar,1);
        RAISE EXCEPTION 'Appended to sealed journal' USING ERRCODE='P0004';
    EXCEPTION WHEN raise_exception THEN NULL; END;
    BEGIN
        DELETE FROM journal_lines WHERE tenant_id=t AND entry_id=e;
        RAISE EXCEPTION 'Deleted posted lines' USING ERRCODE='P0004';
    EXCEPTION WHEN raise_exception THEN NULL; END;
    BEGIN
        INSERT INTO journal_entries(tenant_id,document_key,event_type,idempotency_key,effective_on,currency,memo)
        VALUES(t,'unbalanced','fixture','unbalanced','2026-01-15','USD','unbalanced') RETURNING id INTO open_entry;
        INSERT INTO journal_lines(tenant_id,entry_id,sequence,account_id,debit_minor,credit_minor)
        VALUES(t,open_entry,1,ar,100,0),(t,open_entry,2,cash,0,99);
        UPDATE journal_entries SET posted=true WHERE tenant_id=t AND id=open_entry;
        RAISE EXCEPTION 'Unbalanced journal posted' USING ERRCODE='P0004';
    EXCEPTION WHEN raise_exception THEN NULL; END;
    BEGIN
        INSERT INTO journal_entries(tenant_id,document_key,event_type,idempotency_key,effective_on,currency,memo)
        VALUES(t,'open','fixture','open','2026-01-15','USD','open');
        SET CONSTRAINTS journal_seal_check IMMEDIATE;
        RAISE EXCEPTION 'Open journal survived commit check' USING ERRCODE='P0004';
    EXCEPTION WHEN raise_exception THEN NULL; END;
    BEGIN
        PERFORM pg_temp.post_pair(t,'bad_reversal',ar,cash,9999,e);
        RAISE EXCEPTION 'Inexact reversal posted' USING ERRCODE='P0004';
    EXCEPTION WHEN raise_exception THEN NULL; END;
    reversed:=pg_temp.post_pair(t,'reverse',ar,cash,10000,e);
    IF EXISTS(SELECT 1 FROM journal_lines WHERE tenant_id=t GROUP BY account_id HAVING sum(debit_minor-credit_minor)<>0)
    THEN RAISE EXCEPTION 'Reversal failed to offset original'; END IF;

    INSERT INTO invoices(tenant_id,number,client_id,state,currency,subtotal_minor)
    VALUES(t,'I-1',c,'issued','USD',7000) RETURNING id INTO i1;
    INSERT INTO invoices(tenant_id,number,client_id,state,currency,subtotal_minor)
    VALUES(t,'I-2',c,'issued','USD',10000) RETURNING id INTO i2;
    INSERT INTO payments(tenant_id,client_id,currency,principal_minor,tip_minor,method,posted_entry_id,received_at)
    VALUES(t,c,'USD',10000,1000,'cash',pg_temp.post_pair(t,'cash_receipt',cash,ar,11000),now()) RETURNING id INTO p;
    INSERT INTO payment_allocations(tenant_id,payment_id,invoice_id,client_id,currency,amount_minor,entry_id)
    VALUES(t,p,i1,c,'USD',5000,pg_temp.post_pair(t,'alloc1',ar,cash,5000)) RETURNING id INTO a;
    INSERT INTO client_credits(tenant_id,client_id,payment_id,kind,currency,original_minor,entry_id)
    VALUES(t,c,p,'overpayment','USD',5000,pg_temp.post_pair(t,'credit_origin',ar,cash,5000)) RETURNING id INTO credit;
    BEGIN
        INSERT INTO payment_allocations(tenant_id,payment_id,invoice_id,client_id,currency,amount_minor,entry_id)
        VALUES(t,p,i2,c,'USD',1,e);
        RAISE EXCEPTION 'Allocated same payment to credit and invoice twice' USING ERRCODE='P0004';
    EXCEPTION WHEN raise_exception THEN NULL; END;
    BEGIN
        INSERT INTO credit_applications(tenant_id,credit_id,invoice_id,client_id,currency,amount_minor,entry_id)
        VALUES(t,credit,i1,c,'USD',3000,e);
        RAISE EXCEPTION 'Overpaid invoice using customer credit' USING ERRCODE='P0004';
    EXCEPTION WHEN raise_exception THEN NULL; END;
    INSERT INTO credit_applications(tenant_id,credit_id,invoice_id,client_id,currency,amount_minor,entry_id)
    VALUES(t,credit,i1,c,'USD',2000,pg_temp.post_pair(t,'use_credit',ar,cash,2000)) RETURNING id INTO usage;
    IF invoice_unallocated(t,i1)<>0 THEN RAISE EXCEPTION 'Invoice has wrong outstanding balance'; END IF;
    BEGIN
        INSERT INTO credit_applications(tenant_id,credit_id,invoice_id,client_id,currency,amount_minor,entry_id)
        VALUES(t,credit,i2,c,'USD',3001,e);
        RAISE EXCEPTION 'Applied exhausted credit to second invoice' USING ERRCODE='P0004';
    EXCEPTION WHEN raise_exception THEN NULL; END;
    BEGIN
        INSERT INTO credit_applications(tenant_id,credit_id,invoice_id,client_id,currency,amount_minor,entry_id)
        VALUES(t,credit,i2,other,'USD',3000,e);
        RAISE EXCEPTION 'Applied credit for another client' USING ERRCODE='P0004';
    EXCEPTION WHEN foreign_key_violation THEN NULL; END;
    BEGIN
        INSERT INTO refunds(tenant_id,payment_id,credit_id,principal_minor,state,idempotency_key)
        VALUES(t,p,credit,3001,'submitted','excess-credit-return');
        RAISE EXCEPTION 'Refunded credit already spent on an invoice' USING ERRCODE='P0004';
    EXCEPTION WHEN raise_exception THEN NULL; END;
    INSERT INTO refunds(tenant_id,payment_id,credit_id,principal_minor,state,idempotency_key)
    VALUES(t,p,credit,3000,'submitted','unused-credit-return');
    BEGIN
        INSERT INTO credit_applications(tenant_id,credit_id,invoice_id,client_id,currency,amount_minor,entry_id)
        VALUES(t,credit,i2,c,'USD',1,e);
        RAISE EXCEPTION 'Spent credit reserved for a pending refund' USING ERRCODE='P0004';
    EXCEPTION WHEN raise_exception THEN NULL; END;
    UPDATE credit_applications SET release_entry_id=pg_temp.post_pair(t,'release_credit',cash,ar,2000)
      WHERE tenant_id=t AND id=usage;
    INSERT INTO refunds(tenant_id,payment_id,allocation_id,principal_minor,tip_minor,state,idempotency_key,entry_id)
    VALUES(t,p,a,0,1000,'settled','tip-refund',pg_temp.post_pair(t,'refund_tip',ar,cash,1000)) RETURNING id INTO r;
    IF invoice_unallocated(t,i1)<>2000 THEN RAISE EXCEPTION 'Tip refund reopened invoice principal'; END IF;
    BEGIN
        INSERT INTO refunds(tenant_id,payment_id,allocation_id,principal_minor,tip_minor,state,idempotency_key)
        VALUES(t,p,a,0,1,'queued','tip-too-large');
        RAISE EXCEPTION 'Exceeded original tip' USING ERRCODE='P0004';
    EXCEPTION WHEN raise_exception THEN NULL; END;
    BEGIN
        INSERT INTO refunds(tenant_id,payment_id,allocation_id,principal_minor,tip_minor,state,idempotency_key)
        VALUES(t,p,a,5001,0,'queued','wrong-allocation-amount');
        RAISE EXCEPTION 'Refunded beyond invoice allocation' USING ERRCODE='P0004';
    EXCEPTION WHEN raise_exception THEN NULL; END;

    INSERT INTO properties(tenant_id,client_id,address_line,city,country_code) VALUES(t,c,'1 Main','Austin','US') RETURNING id INTO property;
    INSERT INTO jobs(tenant_id,client_id,property_id,job_number,kind,title,status,currency)
    VALUES(t,c,property,77,'one_off','Project','active','USD') RETURNING id INTO project;
    INSERT INTO progress_contracts(tenant_id,job_id,currency,scope_total_minor) VALUES(t,project,'USD',10000) RETURNING id INTO contract;
    INSERT INTO progress_stages(tenant_id,contract_id,sequence,label,schedule_version,amount_minor,issued_at)
    VALUES(t,contract,1,'Initial',1,3000,now()) RETURNING id INTO stage;
    INSERT INTO progress_stages(tenant_id,contract_id,sequence,label,schedule_version,amount_minor)
    VALUES(t,contract,2,'Balance',1,7000);
    SET CONSTRAINTS progress_total_check,progress_schedule_check IMMEDIATE;
    SET CONSTRAINTS progress_total_check,progress_schedule_check DEFERRED;
    BEGIN
        UPDATE progress_contracts SET scope_total_minor=12000 WHERE tenant_id=t AND id=contract;
        SET CONSTRAINTS progress_total_check IMMEDIATE;
        RAISE EXCEPTION 'Revision left schedule total inconsistent' USING ERRCODE='P0004';
    EXCEPTION WHEN raise_exception THEN NULL; END;
    UPDATE progress_contracts SET scope_total_minor=12000 WHERE tenant_id=t AND id=contract;
    UPDATE progress_stages SET amount_minor=9000,schedule_version=2 WHERE tenant_id=t AND contract_id=contract AND sequence=2;
    BEGIN
        UPDATE progress_stages SET amount_minor=4000 WHERE tenant_id=t AND id=stage;
        RAISE EXCEPTION 'Repriced issued stage' USING ERRCODE='P0004';
    EXCEPTION WHEN raise_exception THEN NULL; END;
    BEGIN
        INSERT INTO invoices(tenant_id,number,client_id,progress_stage_id,state,currency,allow_customer_partial)
        VALUES(t,'I-3',c,stage,'issued','USD',true);
        RAISE EXCEPTION 'Enabled customer partial payment on progress invoice' USING ERRCODE='P0004';
    EXCEPTION WHEN check_violation THEN NULL; END;
    INSERT INTO identities(email) VALUES ('finance-close@example.test') RETURNING id INTO identity_key;
    INSERT INTO members(tenant_id,identity_id,display_name,role_key) VALUES(t,identity_key,'Bookkeeper','manager') RETURNING id INTO bookkeeper;
    INSERT INTO book_periods(tenant_id,starts_on,ends_on,state,closed_at,closed_by)
    VALUES(t,'2026-01-01','2026-01-31','closed',now(),bookkeeper);
    BEGIN
        PERFORM pg_temp.post_pair(t,'late_entry',ar,cash,100);
        RAISE EXCEPTION 'Posted into closed month' USING ERRCODE='P0004';
    EXCEPTION WHEN raise_exception THEN NULL; END;
    BEGIN
        UPDATE book_periods SET state='open',closed_at=NULL,closed_by=NULL WHERE tenant_id=t AND starts_on='2026-01-01';
        RAISE EXCEPTION 'Reopened immutable close' USING ERRCODE='P0004';
    EXCEPTION WHEN raise_exception THEN NULL; END;
    SET CONSTRAINTS ALL IMMEDIATE;
END $$;
ROLLBACK;
