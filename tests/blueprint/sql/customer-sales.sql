-- Exercise constraints on the real migrated graph. Fixtures disappear on rollback.
BEGIN;
DO $$
DECLARE
    account uuid;
    other_account uuid;
    customer uuid;
    other_customer uuid;
    intruder_customer uuid;
    owner_contact uuid;
    quote uuid;
    chosen_field uuid;
    assembly uuid;
    component uuid;
    wrong_currency uuid;
    place uuid;
    inquiry uuid;
    assessment uuid;
    calendar_item uuid;
    slot_count integer;
BEGIN
    INSERT INTO tenants (display_name,country,currency) VALUES ('North','US','USD') RETURNING id INTO account;
    INSERT INTO tenants (display_name,country,currency) VALUES ('South','US','USD') RETURNING id INTO other_account;
    INSERT INTO clients (tenant_id,display_name,kind) VALUES (account,'Carla','person') RETURNING id INTO customer;
    INSERT INTO clients (tenant_id,display_name,kind) VALUES (account,'Margo','person') RETURNING id INTO other_customer;
    INSERT INTO clients (tenant_id,display_name,kind) VALUES (other_account,'Jess','person') RETURNING id INTO intruder_customer;
    INSERT INTO contacts (tenant_id,client_id,display_name) VALUES (account,customer,'Carla') RETURNING id INTO owner_contact;
    INSERT INTO properties (tenant_id,client_id,address_line,city,country_code)
        VALUES (account,customer,'101 Main St','Atlanta','US') RETURNING id INTO place;

    -- OPS007 + OPS009. Same-tenant ownership must still agree.
    BEGIN
        INSERT INTO property_contacts (tenant_id,client_id,contact_id,property_id)
            VALUES (account,other_customer,owner_contact,place);
        RAISE EXCEPTION 'A property was associated with another customer contact';
    EXCEPTION WHEN foreign_key_violation THEN NULL; END;
    BEGIN
        INSERT INTO properties (tenant_id,client_id,address_line,city,country_code)
            VALUES (account,intruder_customer,'200 Main St','Atlanta','US');
        RAISE EXCEPTION 'Property incorrectly references another tenant';
    EXCEPTION WHEN foreign_key_violation THEN NULL; END;

    -- OPS011. The namespace has one hundred slots, defaults included.
    INSERT INTO lead_sources (tenant_id,name,slot,origin)
        SELECT account, 'source-' || n, n, 'default' FROM generate_series(1,100) n;
    BEGIN
        INSERT INTO lead_sources (tenant_id,name,slot,origin) VALUES (account,'source-101',101,'custom');
        RAISE EXCEPTION 'Exceeded the lead source cap';
    EXCEPTION WHEN check_violation THEN NULL; END;
    SELECT count(*) INTO slot_count FROM lead_sources WHERE tenant_id=account;
    IF slot_count <> 100 THEN RAISE EXCEPTION 'Source capacity test lost data'; END IF;

    -- OPS018. Check the entity, type and dropdown choices.
    INSERT INTO custom_field_definitions (tenant_id,entity_kind,name,field_type,options)
        VALUES (account,'client','Customer type','dropdown','["Residential","Commercial"]') RETURNING id INTO chosen_field;
    INSERT INTO custom_field_values (tenant_id,definition_id,entity_kind,entity_id,field_type,text_value)
        VALUES (account,chosen_field,'client',customer,'dropdown','Residential');
    BEGIN
        INSERT INTO custom_field_values (tenant_id,definition_id,entity_kind,entity_id,field_type,text_value)
            VALUES (account,chosen_field,'client',other_customer,'dropdown','Unrecognized');
        RAISE EXCEPTION 'An undeclared dropdown option passed';
    EXCEPTION WHEN check_violation THEN NULL; END;
    BEGIN
        INSERT INTO custom_field_values (tenant_id,definition_id,entity_kind,entity_id,field_type,text_value)
            VALUES (account,chosen_field,'client',intruder_customer,'dropdown','Residential');
        RAISE EXCEPTION 'A field value attached to an entity outside the tenant';
    EXCEPTION WHEN foreign_key_violation THEN NULL; END;

    -- FIN-009 through FIN-012. Both signature and revision are protected.
    INSERT INTO quotes (tenant_id,client_id,currency,quote_number,status,signature_required)
        VALUES (account,customer,'USD','Q-0001','draft',true) RETURNING id INTO quote;
    INSERT INTO quote_revisions (tenant_id,quote_id,revision,render_input,grand_total_minor,currency)
        VALUES (account,quote,1,'{"items":["window"]}',10000,'USD');
    UPDATE quotes SET status='awaiting_response' WHERE tenant_id=account AND id=quote;
    BEGIN
        UPDATE quotes SET status='approved' WHERE tenant_id=account AND id=quote;
        RAISE EXCEPTION 'Unsigned approval succeeded';
    EXCEPTION WHEN check_violation THEN NULL; END;
    INSERT INTO quote_signatures
        (tenant_id,quote_id,revision,channel,signer_name,method,evidence_digest,evidence_object_key,signed_pdf_key)
        VALUES (account,quote,1,'portal','Carla','typed',digest('signature','sha256'),'blob/evidence','blob/pdf');
    UPDATE quotes SET status='changes_requested',revision=2 WHERE tenant_id=account AND id=quote;
    BEGIN
        UPDATE quotes SET status='approved' WHERE tenant_id=account AND id=quote;
        RAISE EXCEPTION 'A stale signature approved revised terms';
    EXCEPTION WHEN check_violation THEN NULL; END;
    BEGIN
        UPDATE quote_revisions SET grand_total_minor=999 WHERE tenant_id=account AND quote_id=quote;
        RAISE EXCEPTION 'Issued render inputs changed';
    EXCEPTION WHEN check_violation THEN NULL; END;
    BEGIN
        DELETE FROM quote_signatures WHERE tenant_id=account AND quote_id=quote;
        RAISE EXCEPTION 'Signed evidence was erased';
    EXCEPTION WHEN check_violation THEN NULL; END;
    INSERT INTO quote_revisions (tenant_id,quote_id,revision,render_input,grand_total_minor,currency)
        VALUES (account,quote,2,'{"items":["window","sill"]}',11000,'USD');
    INSERT INTO quote_signatures
        (tenant_id,quote_id,revision,channel,signer_name,method,evidence_digest,evidence_object_key,signed_pdf_key)
        VALUES (account,quote,2,'on_site','Carla','drawn',digest('signature-2','sha256'),'blob/evidence2','blob/pdf2');
    UPDATE quotes SET status='approved' WHERE tenant_id=account AND id=quote;
    UPDATE quotes SET status='converted' WHERE tenant_id=account AND id=quote;

    -- GAP-001. Foreign exchange and nested/cyclic assemblies are disallowed.
    INSERT INTO catalog_items (tenant_id,kind,name,currency,unit_cost_minor,unit_price_minor)
        VALUES (account,'assembly','Door installation','USD',5000,6000) RETURNING id INTO assembly;
    INSERT INTO catalog_items (tenant_id,kind,name,currency,unit_cost_minor,unit_price_minor)
        VALUES (account,'labor','Labor','USD',3000,3600) RETURNING id INTO component;
    INSERT INTO catalog_items (tenant_id,kind,name,currency,unit_cost_minor,unit_price_minor)
        VALUES (account,'material','Door','EUR',2000,2400) RETURNING id INTO wrong_currency;
    INSERT INTO assembly_components (tenant_id,assembly_id,component_id,quantity,markup_rate)
        VALUES (account,assembly,component,1,.2);
    BEGIN
        INSERT INTO assembly_components (tenant_id,assembly_id,component_id,quantity,markup_rate)
            VALUES (account,assembly,wrong_currency,1,.2);
        RAISE EXCEPTION 'Mixed currency component was accepted';
    EXCEPTION WHEN check_violation THEN NULL; END;
    BEGIN
        UPDATE catalog_items SET kind='assembly' WHERE tenant_id=account AND id=component;
        RAISE EXCEPTION 'An in-use labor record was reclassified as a nested assembly';
    EXCEPTION WHEN check_violation THEN NULL; END;

    -- CC-004. A new appointment revision requires fresh customer confirmation.
    INSERT INTO requests (tenant_id,client_id,property_id,origin,status,summary,submission_key)
        VALUES (account,customer,place,'portal','scheduled','Estimate','assessment-1') RETURNING id INTO inquiry;
    INSERT INTO schedule_items (tenant_id,kind,title,property_id,local_day,duration_minutes,tzid,state)
        VALUES (account,'assessment','Assessment',place,'2026-12-01',30,'America/New_York','open') RETURNING id INTO calendar_item;
    INSERT INTO assessments (tenant_id,request_id,status,schedule_item_id)
        VALUES (account,inquiry,'scheduled',calendar_item) RETURNING id INTO assessment;
    INSERT INTO appointment_confirmations (tenant_id,client_id,schedule_item_id,schedule_revision,item_kind,confirmed_by)
        VALUES (account,customer,calendar_item,1,'assessment',owner_contact);
    UPDATE schedule_items SET local_day='2026-12-02',version=2 WHERE tenant_id=account AND id=calendar_item;
    BEGIN
        INSERT INTO appointment_confirmations (tenant_id,client_id,schedule_item_id,schedule_revision,item_kind,confirmed_by)
            VALUES (account,customer,calendar_item,1,'assessment',owner_contact);
        RAISE EXCEPTION 'Stale appointment confirmation passed';
    EXCEPTION WHEN check_violation THEN NULL; END;
    INSERT INTO appointment_confirmations (tenant_id,client_id,schedule_item_id,schedule_revision,item_kind,confirmed_by)
        VALUES (account,customer,calendar_item,2,'assessment',owner_contact);
END
$$;
ROLLBACK;
