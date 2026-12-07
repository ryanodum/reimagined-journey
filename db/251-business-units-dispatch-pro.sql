CREATE TABLE business_units (
    tenant_id uuid NOT NULL REFERENCES tenants(id), id uuid NOT NULL DEFAULT gen_random_uuid(),
    code text NOT NULL, name text NOT NULL,
    division_kind text NOT NULL DEFAULT 'service' CHECK (division_kind IN ('service','install','maintenance','commercial','other')),
    gl_class_code text, phone_number_id uuid, default_warehouse_id uuid,
    monthly_revenue_goal_minor bigint NOT NULL DEFAULT 0 CHECK (monthly_revenue_goal_minor >= 0),
    currency char(3) NOT NULL DEFAULT 'USD' CHECK (currency ~ '^[A-Z]{3}$'),
    active boolean NOT NULL DEFAULT true, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id,id), UNIQUE (tenant_id,code), UNIQUE (tenant_id,name),
    FOREIGN KEY (tenant_id,phone_number_id) REFERENCES phone_numbers(tenant_id,id),
    FOREIGN KEY (tenant_id,default_warehouse_id) REFERENCES inventory_locations(tenant_id,id)
);

ALTER TABLE jobs ADD COLUMN business_unit_id uuid, ADD COLUMN dispatch_zone_label text NOT NULL DEFAULT 'default',
    ADD FOREIGN KEY (tenant_id,business_unit_id) REFERENCES business_units(tenant_id,id);
ALTER TABLE quotes ADD COLUMN business_unit_id uuid, ADD FOREIGN KEY (tenant_id,business_unit_id) REFERENCES business_units(tenant_id,id);
ALTER TABLE invoices ADD COLUMN business_unit_id uuid, ADD FOREIGN KEY (tenant_id,business_unit_id) REFERENCES business_units(tenant_id,id);
ALTER TABLE members ADD COLUMN business_unit_id uuid, ADD FOREIGN KEY (tenant_id,business_unit_id) REFERENCES business_units(tenant_id,id);
CREATE INDEX jobs_division ON jobs(tenant_id,business_unit_id) WHERE business_unit_id IS NOT NULL;
CREATE INDEX quotes_division ON quotes(tenant_id,business_unit_id) WHERE business_unit_id IS NOT NULL;
CREATE INDEX invoices_division ON invoices(tenant_id,business_unit_id) WHERE business_unit_id IS NOT NULL;

CREATE FUNCTION fsm.inherit_quote_division() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    SELECT business_unit_id INTO NEW.business_unit_id FROM public.quotes WHERE tenant_id=NEW.tenant_id AND id=NEW.quote_id;
    RETURN NEW;
END $$;
CREATE TRIGGER job_quote_division BEFORE INSERT ON jobs FOR EACH ROW
    WHEN (NEW.quote_id IS NOT NULL AND NEW.business_unit_id IS NULL) EXECUTE FUNCTION fsm.inherit_quote_division();

CREATE TABLE member_skills (
    tenant_id uuid NOT NULL REFERENCES tenants(id), id uuid NOT NULL DEFAULT gen_random_uuid(), member_id uuid NOT NULL,
    skill_key text NOT NULL, label text NOT NULL, proficiency smallint NOT NULL DEFAULT 3 CHECK (proficiency BETWEEN 1 AND 5),
    certification_number text, expires_on date, verified_by uuid,
    created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id,id), UNIQUE (tenant_id,member_id,skill_key),
    FOREIGN KEY (tenant_id,member_id) REFERENCES members(tenant_id,id),
    FOREIGN KEY (tenant_id,verified_by) REFERENCES members(tenant_id,id)
);
CREATE TABLE job_required_skills (
    tenant_id uuid NOT NULL REFERENCES tenants(id), job_id uuid NOT NULL, skill_key text NOT NULL,
    min_proficiency smallint NOT NULL DEFAULT 1 CHECK (min_proficiency BETWEEN 1 AND 5),
    require_valid_certification boolean NOT NULL DEFAULT false, PRIMARY KEY (tenant_id,job_id,skill_key),
    FOREIGN KEY (tenant_id,job_id) REFERENCES jobs(tenant_id,id) ON DELETE CASCADE
);
CREATE TABLE capacity_buckets (
    tenant_id uuid NOT NULL REFERENCES tenants(id), id uuid NOT NULL DEFAULT gen_random_uuid(), business_unit_id uuid NOT NULL,
    zone_label text NOT NULL DEFAULT 'default', day_of_week smallint NOT NULL CHECK (day_of_week BETWEEN 0 AND 6),
    window_start time NOT NULL, window_end time NOT NULL, max_jobs integer NOT NULL CHECK (max_jobs > 0),
    max_minutes integer NOT NULL CHECK (max_minutes > 0), active boolean NOT NULL DEFAULT true,
    created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id,id), UNIQUE (tenant_id,business_unit_id,zone_label,day_of_week,window_start),
    FOREIGN KEY (tenant_id,business_unit_id) REFERENCES business_units(tenant_id,id), CHECK (window_end > window_start)
);

DO $$
DECLARE tbl text;
BEGIN
    FOREACH tbl IN ARRAY ARRAY['business_units','member_skills','job_required_skills','capacity_buckets'] LOOP
        EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',tbl);
        EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',tbl);
        EXECUTE format('CREATE POLICY tenant_fence ON %I AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id())',tbl);
        EXECUTE format('CREATE POLICY tenant_access ON %I USING(true) WITH CHECK(true)',tbl);
    END LOOP;
END $$;
GRANT SELECT,INSERT,UPDATE ON business_units,capacity_buckets,member_skills TO fsm_app_runtime;
GRANT DELETE ON member_skills TO fsm_app_runtime;
GRANT SELECT,INSERT,DELETE ON job_required_skills TO fsm_app_runtime;
GRANT SELECT ON business_units,capacity_buckets,job_required_skills TO fsm_report_reader;
GRANT SELECT(business_unit_id),UPDATE(business_unit_id),INSERT(business_unit_id) ON members,quotes,jobs,invoices TO fsm_app_runtime;
GRANT SELECT(dispatch_zone_label),UPDATE(dispatch_zone_label) ON jobs TO fsm_app_runtime;
GRANT SELECT(business_unit_id) ON members,quotes,invoices,jobs TO fsm_report_reader,fsm_worker_runtime;
GRANT INSERT(business_unit_id) ON invoices TO fsm_worker_runtime;

INSERT INTO role_capabilities(role_key,capability,action,scope)
SELECT role_key,capability,action,scope FROM (VALUES
    (ARRAY['owner','admin'],'business_units',ARRAY['read','configure'],'all'),
    (ARRAY['manager'],'business_units',ARRAY['read'],'all'),
    (ARRAY['owner','admin'],'dispatch_pro',ARRAY['read','edit','configure'],'all'),
    (ARRAY['manager'],'dispatch_pro',ARRAY['read','edit'],'all'),
    (ARRAY['crew_lead'],'dispatch_pro',ARRAY['read'],'crew')
) presets(roles,capability,actions,scope)
CROSS JOIN LATERAL unnest(roles) role_key CROSS JOIN LATERAL unnest(actions) action
ON CONFLICT DO NOTHING;
