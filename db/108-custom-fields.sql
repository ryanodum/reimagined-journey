-- Values captured at a workflow boundary survive later edits to the source record.
ALTER TABLE custom_field_values ADD COLUMN revision integer NOT NULL DEFAULT 1;
ALTER TABLE custom_field_definitions ADD COLUMN revision integer NOT NULL DEFAULT 1;

CREATE FUNCTION fsm.bump_custom_field_revision() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    NEW.revision := OLD.revision + 1;
    RETURN NEW;
END $$;
CREATE TRIGGER field_value_revision BEFORE UPDATE ON custom_field_values FOR EACH ROW EXECUTE FUNCTION fsm.bump_custom_field_revision();
CREATE TRIGGER field_definition_revision BEFORE UPDATE ON custom_field_definitions FOR EACH ROW EXECUTE FUNCTION fsm.bump_custom_field_revision();

CREATE TABLE custom_field_copies (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    definition_id uuid NOT NULL,
    origin_value_id uuid NOT NULL,
    target_kind text NOT NULL CHECK(target_kind IN('quote','job','invoice')),
    target_id uuid NOT NULL,
    precedence smallint NOT NULL CHECK(precedence BETWEEN 1 AND 3),
    value jsonb NOT NULL CHECK(jsonb_typeof(value) IN ('string','boolean')),
    area_unit text,
    quote_id uuid GENERATED ALWAYS AS (CASE WHEN target_kind='quote' THEN target_id END) STORED,
    job_id uuid GENERATED ALWAYS AS (CASE WHEN target_kind='job' THEN target_id END) STORED,
    invoice_id uuid GENERATED ALWAYS AS (CASE WHEN target_kind='invoice' THEN target_id END) STORED,
    PRIMARY KEY(tenant_id,id),
    UNIQUE(tenant_id,target_kind,target_id,origin_value_id),
    FOREIGN KEY(tenant_id,definition_id) REFERENCES custom_field_definitions(tenant_id,id),
    FOREIGN KEY(tenant_id,origin_value_id) REFERENCES custom_field_values(tenant_id,id),
    FOREIGN KEY(tenant_id,quote_id) REFERENCES quotes(tenant_id,id),
    FOREIGN KEY(tenant_id,job_id) REFERENCES jobs(tenant_id,id),
    FOREIGN KEY(tenant_id,invoice_id) REFERENCES invoices(tenant_id,id)
);
ALTER TABLE custom_field_copies ENABLE ROW LEVEL SECURITY;
ALTER TABLE custom_field_copies FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON custom_field_copies AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
CREATE POLICY tenant_access ON custom_field_copies USING(true) WITH CHECK(true);
CREATE INDEX custom_field_values_parent ON custom_field_values(tenant_id,entity_kind,entity_id);
CREATE VIEW custom_field_cells WITH(security_invoker=true) AS
    SELECT tenant_id,definition_id,id AS origin_value_id,entity_kind,entity_id,
        CASE WHEN field_type='boolean' THEN to_jsonb(boolean_value) ELSE to_jsonb(coalesce(text_value,numeric_value::text)) END AS value,
        area_unit,false AS inherited,revision FROM custom_field_values
    UNION ALL SELECT tenant_id,definition_id,origin_value_id,target_kind,target_id,value,area_unit,true,0 FROM custom_field_copies;

CREATE FUNCTION fsm.custom_fields_enabled(t uuid) RETURNS boolean LANGUAGE sql STABLE AS $$
    SELECT EXISTS(SELECT FROM subscriptions s JOIN tenants a ON a.id=s.tenant_id
    WHERE a.id=t AND a.access_state='open' AND s.valid_during @> statement_timestamp() AND
    ((s.state='paid' AND (s.plan IN ('Connect','Grow','Plus') OR (s.plan='Custom' AND s.custom_base_plan IN ('Connect','Grow','Plus')
        AND s.included_seats>=16 AND s.signed_contract_ref IS NOT NULL))) OR
      (s.state='trial' AND s.plan='Grow' AND upper(s.valid_during)-lower(s.valid_during)<=interval '14 days')))
$$;
-- Every edge is derived from a tenant-matched business relation. An unrelated record
-- ID cannot be used as a source. Earlier snapshots win over newer upstream values.
CREATE FUNCTION fsm.transfer_custom_fields(t uuid,k text,target uuid) RETURNS integer LANGUAGE plpgsql AS $$
DECLARE n integer;
BEGIN
    IF NOT fsm.custom_fields_enabled(t) THEN RETURN 0; END IF;
    WITH edges(source_kind,source_id,priority) AS (
      SELECT 'client',q.client_id,3 FROM quotes q WHERE k='quote' AND q.tenant_id=t AND q.id=target
      UNION ALL SELECT 'property',p.id,2 FROM quotes q JOIN properties p ON (p.tenant_id,p.client_id,p.id)=(q.tenant_id,q.client_id,q.property_id)
        WHERE k='quote' AND q.tenant_id=t AND q.id=target
      UNION ALL SELECT 'quote',q.id,1 FROM jobs j JOIN quotes q ON (q.tenant_id,q.client_id,q.id)=(j.tenant_id,j.client_id,j.quote_id)
        WHERE k='job' AND j.tenant_id=t AND j.id=target
      UNION ALL SELECT 'property',p.id,2 FROM jobs j JOIN properties p ON (p.tenant_id,p.client_id,p.id)=(j.tenant_id,j.client_id,j.property_id)
        WHERE k='job' AND j.tenant_id=t AND j.id=target
      UNION ALL SELECT 'client',j.client_id,3 FROM jobs j WHERE k='job' AND j.tenant_id=t AND j.id=target
      UNION ALL SELECT 'job',j.id,1 FROM invoices i JOIN invoice_sources s ON (s.tenant_id,s.invoice_id)=(i.tenant_id,i.id)
        JOIN jobs j ON (j.tenant_id,j.client_id,j.id)=(i.tenant_id,i.client_id,s.job_id) WHERE k='invoice' AND i.tenant_id=t AND i.id=target
      UNION ALL SELECT 'property',p.id,2 FROM invoices i JOIN properties p ON (p.tenant_id,p.client_id,p.id)=(i.tenant_id,i.client_id,i.property_id)
        WHERE k='invoice' AND i.tenant_id=t AND i.id=target
      UNION ALL SELECT 'client',i.client_id,3 FROM invoices i WHERE k='invoice' AND i.tenant_id=t AND i.id=target
    ), source AS (
      SELECT DISTINCT ON(c.origin_value_id) c.*,e.priority FROM edges e JOIN custom_field_cells c ON c.tenant_id=t AND c.entity_kind=e.source_kind AND c.entity_id=e.source_id
      JOIN custom_field_definitions d ON(d.tenant_id,d.id)=(c.tenant_id,c.definition_id)
      WHERE d.transferable ORDER BY c.origin_value_id,e.priority,e.source_id
    )
    INSERT INTO custom_field_copies(tenant_id,definition_id,origin_value_id,target_kind,target_id,precedence,value,area_unit)
      SELECT t,definition_id,origin_value_id,k,target,priority,value,area_unit FROM source
      ON CONFLICT (tenant_id,target_kind,target_id,origin_value_id) DO UPDATE
      SET precedence=EXCLUDED.precedence,value=EXCLUDED.value,area_unit=EXCLUDED.area_unit
      WHERE custom_field_copies.precedence>EXCLUDED.precedence AND k='invoice'
        AND EXISTS(SELECT FROM invoices i WHERE i.tenant_id=t AND i.id=target AND i.state='draft');
    GET DIAGNOSTICS n=ROW_COUNT;
    RETURN n;
END $$;
CREATE FUNCTION fsm.copy_workflow_custom_fields() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_TABLE_NAME='invoice_sources' THEN PERFORM fsm.transfer_custom_fields(NEW.tenant_id,'invoice',NEW.invoice_id);
    ELSE PERFORM fsm.transfer_custom_fields(NEW.tenant_id,TG_ARGV[0],NEW.id); END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER quote_fields_created AFTER INSERT ON quotes FOR EACH ROW EXECUTE FUNCTION fsm.copy_workflow_custom_fields('quote');
CREATE TRIGGER job_fields_created AFTER INSERT ON jobs FOR EACH ROW EXECUTE FUNCTION fsm.copy_workflow_custom_fields('job');
CREATE TRIGGER invoice_fields_created AFTER INSERT ON invoices FOR EACH ROW EXECUTE FUNCTION fsm.copy_workflow_custom_fields('invoice');
CREATE TRIGGER invoice_source_fields AFTER INSERT ON invoice_sources FOR EACH ROW EXECUTE FUNCTION fsm.copy_workflow_custom_fields();

-- The public projection is frozen for the revision that was actually delivered
-- to the recipient. A subsequent privacy restriction still removes the field.
ALTER TABLE quote_revisions ADD COLUMN customer_fields jsonb NOT NULL DEFAULT '[]';
ALTER TABLE invoice_deliveries ADD COLUMN customer_fields jsonb NOT NULL DEFAULT '[]';
CREATE FUNCTION fsm.document_field_snapshot(t uuid,k text,doc uuid) RETURNS jsonb LANGUAGE sql STABLE AS $$
    SELECT coalesce(jsonb_agg(jsonb_build_object('definitionId',d.id,'name',d.name,'value',c.value,'unit',c.area_unit)
        ORDER BY d.name,c.origin_value_id),'[]'::jsonb)
    FROM custom_field_cells c JOIN custom_field_definitions d ON(d.tenant_id,d.id)=(c.tenant_id,c.definition_id)
    WHERE c.tenant_id=t AND c.entity_kind=k AND c.entity_id=doc AND d.client_visible AND fsm.custom_fields_enabled(t)
$$;
CREATE FUNCTION fsm.freeze_customer_fields() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_TABLE_NAME='quote_revisions' THEN
        NEW.customer_fields:=fsm.document_field_snapshot(NEW.tenant_id,'quote',NEW.quote_id);
    ELSIF TG_OP='INSERT' THEN
        NEW.customer_fields:=fsm.document_field_snapshot(NEW.tenant_id,'invoice',NEW.invoice_id);
    ELSE
        NEW.customer_fields:=OLD.customer_fields;
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER quote_revision_field_snapshot BEFORE INSERT ON quote_revisions FOR EACH ROW EXECUTE FUNCTION fsm.freeze_customer_fields();
CREATE TRIGGER invoice_delivery_field_snapshot BEFORE INSERT OR UPDATE ON invoice_deliveries FOR EACH ROW EXECUTE FUNCTION fsm.freeze_customer_fields();

GRANT SELECT ON custom_field_cells,invoice_sources TO fsm_app_runtime;
GRANT SELECT,INSERT,UPDATE(precedence,value,area_unit) ON custom_field_copies TO fsm_app_runtime;
GRANT UPDATE(name,options,transferable,client_visible,report_visible) ON custom_field_definitions TO fsm_app_runtime;
GRANT SELECT(property_id,quote_id) ON jobs TO fsm_app_runtime;
