-- A merged client remains the legal owner of historical journals, issued documents,
-- signatures and payment consents. New work uses the surviving customer and properties.
CREATE VIEW crm_client_families WITH (security_invoker = true) AS
WITH RECURSIVE family(tenant_id, client_id, canonical_id) AS (
    SELECT tenant_id,id,id FROM clients WHERE merged_into IS NULL
    UNION ALL
    SELECT child.tenant_id,child.id,parent.canonical_id FROM family parent
    JOIN clients child ON (child.tenant_id,child.merged_into)=(parent.tenant_id,parent.client_id)
)
SELECT * FROM family;
CREATE INDEX client_merge_parent ON clients(tenant_id,merged_into) WHERE merged_into IS NOT NULL;
CREATE UNIQUE INDEX one_client_merge ON crm_merges(tenant_id,secondary_client_id) WHERE entity_kind='client';
CREATE UNIQUE INDEX one_property_merge ON crm_merges(tenant_id,secondary_property_id) WHERE entity_kind='property';
ALTER TABLE crm_merges ADD COLUMN copy_map jsonb NOT NULL DEFAULT '{}';

-- When old jobs or documents reference an original property, continue to resolve
-- the service location through later explicit property or client merges.
CREATE VIEW crm_property_families WITH (security_invoker = true) AS
WITH RECURSIVE links(tenant_id,source_id,target_id) AS (
    SELECT tenant_id,id,merged_into FROM properties WHERE merged_into IS NOT NULL
    UNION ALL
    SELECT m.tenant_id,x.key::uuid,x.value::uuid
    FROM crm_merges m CROSS JOIN LATERAL jsonb_each_text(m.copy_map->'properties') x
    WHERE m.entity_kind='client'
), family(tenant_id,property_id,canonical_id) AS (
    SELECT p.tenant_id,p.id,p.id FROM properties p
    WHERE NOT EXISTS (SELECT FROM links l WHERE l.tenant_id=p.tenant_id AND l.source_id=p.id)
    UNION ALL
    SELECT l.tenant_id,l.source_id,f.canonical_id FROM family f JOIN links l
       ON (l.tenant_id,l.target_id)=(f.tenant_id,f.property_id)
)
SELECT * FROM family;
GRANT SELECT ON crm_client_families,crm_property_families,crm_merges TO fsm_app_runtime;
GRANT INSERT,UPDATE(copy_map) ON crm_merges TO fsm_app_runtime;
GRANT UPDATE(merged_into) ON clients,properties TO fsm_app_runtime;
GRANT SELECT(tenant_id,client_id,id,state) ON payment_attempts TO fsm_app_runtime;
GRANT SELECT(tenant_id,client_id,id,payment_method_id,state), UPDATE(state) ON autopay_instructions TO fsm_app_runtime;
GRANT SELECT(tenant_id,client_id,id,disabled_at), UPDATE(disabled_at) ON payment_methods TO fsm_app_runtime;
GRANT SELECT(tenant_id,client_id,id,verification_state), UPDATE(verification_state) ON bank_authorizations TO fsm_app_runtime;
GRANT SELECT(tenant_id,client_id,id,revoked_at), UPDATE(revoked_at) ON portal_sessions,portal_grants TO fsm_app_runtime;
GRANT SELECT,INSERT ON custom_field_values TO fsm_app_runtime;
GRANT SELECT ON custom_field_definitions TO fsm_app_runtime;
GRANT SELECT(tenant_id,property_id,tax_profile_id),INSERT ON property_tax_settings TO fsm_app_runtime;

-- A stale worker may finish an existing capture/refund against its historical
-- ledger identity. It may never create a new charge on a disabled merged method.
CREATE FUNCTION crm_prevent_retired_credential_use() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE retired_to uuid;
BEGIN
    SELECT c.merged_into INTO retired_to FROM clients c WHERE c.tenant_id=NEW.tenant_id AND c.id=NEW.client_id FOR SHARE;
    IF retired_to IS NOT NULL THEN
        RAISE EXCEPTION 'New financial instructions require an active customer identity' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER prevent_merged_payment_attempt BEFORE INSERT ON payment_attempts
FOR EACH ROW EXECUTE FUNCTION crm_prevent_retired_credential_use();
CREATE TRIGGER prevent_merged_payment_method BEFORE INSERT ON payment_methods
FOR EACH ROW EXECUTE FUNCTION crm_prevent_retired_credential_use();
CREATE TRIGGER prevent_merged_mandate BEFORE INSERT ON bank_authorizations
FOR EACH ROW EXECUTE FUNCTION crm_prevent_retired_credential_use();

CREATE VIEW crm_history_rows WITH (security_invoker = true) AS
SELECT tenant_id,client_id,id,'request' AS kind,summary AS label,status AS state,created_at AS occurred_at FROM requests
UNION ALL SELECT tenant_id,client_id,id,'quote',quote_number,status,issued_at FROM quotes WHERE reverted_at IS NULL
UNION ALL SELECT tenant_id,client_id,id,'job',title,status,created_at FROM jobs
UNION ALL SELECT j.tenant_id,j.client_id,v.id,'visit',s.title,s.state,s.starts_at FROM jobs j
  JOIN visits v ON (v.tenant_id,v.job_id)=(j.tenant_id,j.id)
  JOIN schedule_items s ON (s.tenant_id,s.id)=(v.tenant_id,v.schedule_item_id)
UNION ALL SELECT tenant_id,client_id,id,'invoice',number,state,created_at FROM invoices
UNION ALL SELECT tenant_id,client_id,id,'payment',method,'received',received_at FROM payments
UNION ALL SELECT t.tenant_id,t.client_id,m.id,'message',m.channel,m.direction,m.sent_at FROM communication_threads t
  JOIN communication_messages m ON (m.tenant_id,m.thread_id)=(t.tenant_id,t.id);
GRANT SELECT ON crm_history_rows TO fsm_app_runtime;
GRANT SELECT(tenant_id,client_id,id,summary,status,created_at) ON requests TO fsm_app_runtime;
GRANT SELECT(tenant_id,client_id,id,quote_number,status,issued_at,reverted_at) ON quotes TO fsm_app_runtime;
GRANT SELECT(tenant_id,client_id,id,title,status,created_at) ON jobs TO fsm_app_runtime;
GRANT SELECT(tenant_id,id,title,state,starts_at) ON schedule_items TO fsm_app_runtime;
GRANT SELECT(tenant_id,client_id,id,number,state,created_at) ON invoices TO fsm_app_runtime;
GRANT SELECT(tenant_id,client_id,id,method,received_at) ON payments TO fsm_app_runtime;
GRANT SELECT(tenant_id,client_id,id) ON communication_threads TO fsm_app_runtime;
GRANT SELECT(tenant_id,thread_id,id,channel,direction,sent_at) ON communication_messages TO fsm_app_runtime;
