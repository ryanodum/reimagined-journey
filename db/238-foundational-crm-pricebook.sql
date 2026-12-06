ALTER TABLE custom_field_definitions DROP CONSTRAINT custom_field_definitions_field_type_check,
    ADD CHECK (field_type IN ('text','numeric','area','date','dropdown','boolean'));
ALTER TABLE custom_field_values ADD COLUMN date_value date,
    DROP CONSTRAINT custom_field_values_check,
    ADD CHECK (
        num_nonnulls(text_value,numeric_value,date_value,boolean_value)=1
        AND (field_type IN ('text','dropdown'))=(text_value IS NOT NULL)
        AND (field_type IN ('numeric','area'))=(numeric_value IS NOT NULL)
        AND (field_type='date')=(date_value IS NOT NULL)
        AND (field_type='boolean')=(boolean_value IS NOT NULL)
        AND (field_type='area')=(area_unit IS NOT NULL)
    );
GRANT UPDATE(date_value) ON custom_field_values TO fsm_app_runtime;
CREATE OR REPLACE VIEW custom_field_cells WITH (security_invoker=true) AS
    SELECT tenant_id,definition_id,id AS origin_value_id,entity_kind,entity_id,
        CASE WHEN field_type='boolean' THEN to_jsonb(boolean_value)
             WHEN field_type='date' THEN to_jsonb(to_char(date_value,'YYYY-MM-DD'))
             ELSE to_jsonb(coalesce(text_value,numeric_value::text)) END AS value,
        area_unit,false AS inherited,revision FROM custom_field_values
    UNION ALL SELECT tenant_id,definition_id,origin_value_id,target_kind,target_id,value,area_unit,true,0 FROM custom_field_copies;

ALTER TABLE property_equipment ADD COLUMN equipment_type text, ADD COLUMN notes text,
    ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now();
GRANT UPDATE,DELETE ON property_equipment TO fsm_app_runtime;
GRANT SELECT,INSERT ON equipment_history TO fsm_app_runtime;
CREATE TABLE equipment_photos (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    equipment_id uuid NOT NULL,
    media_asset_id uuid NOT NULL,
    caption text,
    created_by uuid,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY(tenant_id,id),
    FOREIGN KEY(tenant_id,equipment_id) REFERENCES property_equipment(tenant_id,id),
    FOREIGN KEY(tenant_id,media_asset_id) REFERENCES media_assets(tenant_id,id),
    FOREIGN KEY(tenant_id,created_by) REFERENCES members(tenant_id,id),
    UNIQUE(tenant_id,equipment_id,media_asset_id)
);
ALTER TABLE equipment_photos ENABLE ROW LEVEL SECURITY;
ALTER TABLE equipment_photos FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON equipment_photos AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
CREATE POLICY tenant_access ON equipment_photos USING(true) WITH CHECK(true);
GRANT SELECT,INSERT,UPDATE,DELETE ON equipment_photos TO fsm_app_runtime;

ALTER TABLE property_insights ADD COLUMN living_area_sqm numeric CHECK(living_area_sqm >= 0);
CREATE TABLE catalog_categories (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    parent_id uuid,
    name text NOT NULL,
    description text,
    position integer NOT NULL DEFAULT 0 CHECK(position >= 0),
    archived_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY(tenant_id,id),
    UNIQUE(tenant_id,name),
    FOREIGN KEY(tenant_id,parent_id) REFERENCES catalog_categories(tenant_id,id),
    CHECK(parent_id IS NULL OR parent_id <> id)
);
ALTER TABLE catalog_categories ENABLE ROW LEVEL SECURITY;
ALTER TABLE catalog_categories FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON catalog_categories AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
CREATE POLICY tenant_access ON catalog_categories USING(true) WITH CHECK(true);
GRANT SELECT,INSERT,UPDATE,DELETE ON catalog_categories TO fsm_app_runtime;
ALTER TABLE catalog_items ADD COLUMN category_id uuid, ADD COLUMN taxable boolean NOT NULL DEFAULT true,
    ADD FOREIGN KEY(tenant_id,category_id) REFERENCES catalog_categories(tenant_id,id);
GRANT UPDATE(category_id,taxable) ON catalog_items TO fsm_app_runtime;
GRANT INSERT(uses_document_tax) ON quote_lines TO fsm_worker_runtime;
ALTER TABLE booking_forms ADD COLUMN allowed_postal_codes text[];

INSERT INTO role_capabilities(role_key,capability,action,scope)
SELECT role_key,capability,action,scope FROM (VALUES
    (ARRAY['owner','admin'],'equipment',ARRAY['read','edit'],'all'),
    (ARRAY['manager'],'equipment',ARRAY['read','edit'],'all'),
    (ARRAY['crew_lead'],'equipment',ARRAY['read','edit'],'crew'),
    (ARRAY['senior_field_crew','field_crew'],'equipment',ARRAY['read','edit'],'assigned'),
    (ARRAY['owner','admin'],'memberships',ARRAY['read','edit','configure'],'all'),
    (ARRAY['manager'],'memberships',ARRAY['read','edit'],'all'),
    (ARRAY['owner','admin'],'inventory',ARRAY['read','edit','configure'],'all'),
    (ARRAY['manager'],'inventory',ARRAY['read','edit'],'all'),
    (ARRAY['crew_lead','senior_field_crew','field_crew'],'inventory',ARRAY['read','edit'],'assigned'),
    (ARRAY['owner','admin'],'commissions',ARRAY['read','configure'],'all'),
    (ARRAY['manager'],'commissions',ARRAY['read'],'all'),
    (ARRAY['crew_lead','senior_field_crew','field_crew'],'commissions',ARRAY['read'],'own'),
    (ARRAY['owner','admin'],'voip',ARRAY['read','edit','configure'],'all'),
    (ARRAY['manager'],'voip',ARRAY['read','edit'],'all'),
    (ARRAY['owner','admin','manager'],'change_orders',ARRAY['read','edit'],'all'),
    (ARRAY['crew_lead'],'change_orders',ARRAY['read','edit'],'crew')
) AS presets(roles,capability,actions,scope)
CROSS JOIN LATERAL unnest(roles) AS r(role_key)
CROSS JOIN LATERAL unnest(actions) AS a(action)
ON CONFLICT DO NOTHING;
