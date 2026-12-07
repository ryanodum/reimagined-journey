CREATE TABLE commercial_projects (
    tenant_id uuid NOT NULL REFERENCES tenants(id), id uuid NOT NULL DEFAULT gen_random_uuid(),
    project_number text NOT NULL, client_id uuid NOT NULL, property_id uuid, name text NOT NULL, description text,
    status text NOT NULL DEFAULT 'planning' CHECK(status IN ('planning','active','on_hold','completed','closed')),
    currency char(3) NOT NULL CHECK(currency ~ '^[A-Z]{3}$'), contract_value_minor bigint NOT NULL CHECK(contract_value_minor>=0),
    retainage_bps integer NOT NULL DEFAULT 0 CHECK(retainage_bps BETWEEN 0 AND 5000),
    start_on date, target_end_on date, created_by uuid,
    created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY(tenant_id,id), UNIQUE(tenant_id,project_number),
    FOREIGN KEY(tenant_id,client_id) REFERENCES clients(tenant_id,id),
    FOREIGN KEY(tenant_id,property_id) REFERENCES properties(tenant_id,id),
    FOREIGN KEY(tenant_id,client_id,property_id) REFERENCES properties(tenant_id,client_id,id),
    FOREIGN KEY(tenant_id,created_by) REFERENCES members(tenant_id,id), CHECK(target_end_on>=start_on)
);
CREATE TABLE project_jobs (
    tenant_id uuid NOT NULL REFERENCES tenants(id), project_id uuid NOT NULL, job_id uuid NOT NULL, phase_name text NOT NULL,
    phase_position smallint NOT NULL DEFAULT 1 CHECK(phase_position>=1), budget_minor bigint NOT NULL DEFAULT 0 CHECK(budget_minor>=0),
    linked_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(tenant_id,project_id,job_id), UNIQUE(tenant_id,job_id),
    FOREIGN KEY(tenant_id,project_id) REFERENCES commercial_projects(tenant_id,id),
    FOREIGN KEY(tenant_id,job_id) REFERENCES jobs(tenant_id,id)
);
CREATE TABLE project_retainage_entries (
    tenant_id uuid NOT NULL REFERENCES tenants(id), id uuid NOT NULL DEFAULT gen_random_uuid(),
    project_id uuid NOT NULL, source_invoice_id uuid NOT NULL, release_invoice_id uuid, currency char(3) NOT NULL,
    retained_minor bigint NOT NULL CHECK(retained_minor>0), released_minor bigint NOT NULL DEFAULT 0 CHECK(released_minor BETWEEN 0 AND retained_minor),
    status text NOT NULL DEFAULT 'held' CHECK(status IN ('held','partially_released','released')),
    hold_journal_id uuid NOT NULL, release_journal_id uuid,
    created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY(tenant_id,id), UNIQUE(tenant_id,source_invoice_id), UNIQUE(tenant_id,project_id,id),
    FOREIGN KEY(tenant_id,project_id) REFERENCES commercial_projects(tenant_id,id),
    FOREIGN KEY(tenant_id,source_invoice_id) REFERENCES invoices(tenant_id,id),
    FOREIGN KEY(tenant_id,release_invoice_id) REFERENCES invoices(tenant_id,id),
    FOREIGN KEY(tenant_id,hold_journal_id) REFERENCES journal_entries(tenant_id,id),
    FOREIGN KEY(tenant_id,release_journal_id) REFERENCES journal_entries(tenant_id,id)
);
-- Every draw (including zero-retainage draws) and every individual partial release has a permanent invoice link.
CREATE TABLE project_billing_documents (
    tenant_id uuid NOT NULL REFERENCES tenants(id), project_id uuid NOT NULL, invoice_id uuid NOT NULL,
    released_entry_id uuid, PRIMARY KEY(tenant_id,invoice_id),
    FOREIGN KEY(tenant_id,project_id) REFERENCES commercial_projects(tenant_id,id),
    FOREIGN KEY(tenant_id,invoice_id) REFERENCES invoices(tenant_id,id),
    FOREIGN KEY(tenant_id,project_id,released_entry_id) REFERENCES project_retainage_entries(tenant_id,project_id,id)
);
CREATE INDEX project_billing_history ON project_billing_documents(tenant_id,project_id,released_entry_id);
-- A generic void only reverses one journal. It cannot unwind a draw and its subsequent releases.
CREATE FUNCTION fsm.protect_project_billing() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF EXISTS(SELECT FROM project_retainage_entries WHERE tenant_id=OLD.tenant_id AND source_invoice_id=OLD.id)
       OR EXISTS(SELECT FROM project_billing_documents WHERE tenant_id=OLD.tenant_id AND invoice_id=OLD.id AND released_entry_id IS NOT NULL) THEN
        RAISE EXCEPTION 'Project invoices with posted retainage cannot be voided or reverted';
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER project_invoice_history BEFORE UPDATE OF state ON invoices
    FOR EACH ROW WHEN (OLD.financial_source_key LIKE 'project/%' AND NEW.state IN ('draft','void','reverted') AND OLD.state<>NEW.state)
    EXECUTE FUNCTION fsm.protect_project_billing();

CREATE TABLE project_lien_waivers (
    tenant_id uuid NOT NULL REFERENCES tenants(id), id uuid NOT NULL DEFAULT gen_random_uuid(),
    project_id uuid NOT NULL, invoice_id uuid, waiver_kind text NOT NULL CHECK(waiver_kind IN
      ('conditional_progress','unconditional_progress','conditional_final','unconditional_final')),
    through_date date NOT NULL, amount_minor bigint NOT NULL CHECK(amount_minor>=0), currency char(3) NOT NULL,
    status text NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','sent','signed','void')),
    signed_by_name text, signed_at timestamptz, signature_data text, created_by uuid,
    created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(tenant_id,id),
    FOREIGN KEY(tenant_id,project_id) REFERENCES commercial_projects(tenant_id,id),
    FOREIGN KEY(tenant_id,invoice_id) REFERENCES invoices(tenant_id,id),
    FOREIGN KEY(tenant_id,created_by) REFERENCES members(tenant_id,id),
    CHECK(status<>'signed' OR (signed_by_name IS NOT NULL AND signature_data IS NOT NULL AND signed_at IS NOT NULL))
);
CREATE TRIGGER freeze_signed_waiver BEFORE UPDATE OR DELETE ON project_lien_waivers
    FOR EACH ROW WHEN (OLD.status='signed') EXECUTE FUNCTION protect_posted_record();

CREATE TABLE call_qa_scorecards (
    tenant_id uuid NOT NULL REFERENCES tenants(id), id uuid NOT NULL DEFAULT gen_random_uuid(),
    call_id uuid NOT NULL, agent_member_id uuid, reviewer_member_id uuid, disposition text NOT NULL
      CHECK(disposition IN ('booked','unbooked','follow_up','existing_job','non_lead','spam')),
    unbooked_reason text, score smallint CHECK(score BETWEEN 0 AND 100),
    criteria_scores jsonb NOT NULL DEFAULT '{}'::jsonb CHECK(jsonb_typeof(criteria_scores)='object'),
    coaching_notes text, booked_job_id uuid, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY(tenant_id,id), UNIQUE(tenant_id,call_id),
    FOREIGN KEY(tenant_id,call_id) REFERENCES voip_calls(tenant_id,id),
    FOREIGN KEY(tenant_id,agent_member_id) REFERENCES members(tenant_id,id),
    FOREIGN KEY(tenant_id,reviewer_member_id) REFERENCES members(tenant_id,id),
    FOREIGN KEY(tenant_id,booked_job_id) REFERENCES jobs(tenant_id,id),
    CHECK(disposition<>'booked' OR booked_job_id IS NOT NULL)
);
CREATE TABLE replenishment_runs (
    tenant_id uuid NOT NULL REFERENCES tenants(id), id uuid NOT NULL DEFAULT gen_random_uuid(), run_number text NOT NULL,
    warehouse_location_id uuid NOT NULL, status text NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','approved','fulfilled','canceled')),
    notes text, created_by uuid, approved_by uuid, fulfilled_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(tenant_id,id), UNIQUE(tenant_id,run_number),
    FOREIGN KEY(tenant_id,warehouse_location_id) REFERENCES inventory_locations(tenant_id,id),
    FOREIGN KEY(tenant_id,created_by) REFERENCES members(tenant_id,id), FOREIGN KEY(tenant_id,approved_by) REFERENCES members(tenant_id,id)
);
CREATE TABLE replenishment_lines (
    tenant_id uuid NOT NULL REFERENCES tenants(id), id uuid NOT NULL DEFAULT gen_random_uuid(), run_id uuid NOT NULL,
    target_location_id uuid NOT NULL, catalog_item_id uuid NOT NULL, action_kind text NOT NULL CHECK(action_kind IN ('warehouse_transfer','vendor_po')),
    on_hand_snapshot numeric NOT NULL, reorder_point_snapshot numeric NOT NULL, suggested_quantity numeric NOT NULL CHECK(suggested_quantity>0),
    approved_quantity numeric NOT NULL CHECK(approved_quantity>=0), vendor_id uuid, purchase_order_id uuid, fulfilled_at timestamptz,
    PRIMARY KEY(tenant_id,id), UNIQUE(tenant_id,run_id,target_location_id,catalog_item_id,action_kind),
    FOREIGN KEY(tenant_id,run_id) REFERENCES replenishment_runs(tenant_id,id) ON DELETE CASCADE,
    FOREIGN KEY(tenant_id,target_location_id) REFERENCES inventory_locations(tenant_id,id),
    FOREIGN KEY(tenant_id,catalog_item_id) REFERENCES catalog_items(tenant_id,id),
    FOREIGN KEY(tenant_id,vendor_id) REFERENCES vendors(tenant_id,id),
    FOREIGN KEY(tenant_id,purchase_order_id) REFERENCES purchase_orders(tenant_id,id)
);

DO $$
DECLARE rel text;
BEGIN
    FOREACH rel IN ARRAY ARRAY['commercial_projects','project_jobs','project_retainage_entries','project_billing_documents',
        'project_lien_waivers','call_qa_scorecards','replenishment_runs','replenishment_lines'] LOOP
        EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',rel);
        EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',rel);
        EXECUTE format('CREATE POLICY tenant_fence ON %I AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id())',rel);
        EXECUTE format('CREATE POLICY tenant_access ON %I USING(true) WITH CHECK(true)',rel);
    END LOOP;
END $$;
GRANT SELECT,INSERT,UPDATE ON commercial_projects,project_jobs,project_lien_waivers,call_qa_scorecards,
    replenishment_runs,replenishment_lines TO fsm_app_runtime;
GRANT SELECT,INSERT ON project_billing_documents,project_retainage_entries TO fsm_app_runtime;
GRANT UPDATE(released_minor,status,release_invoice_id,release_journal_id,updated_at) ON project_retainage_entries TO fsm_app_runtime;
GRANT SELECT ON project_billing_documents TO fsm_worker_runtime;
GRANT SELECT(tenant_id,source_invoice_id) ON project_retainage_entries TO fsm_worker_runtime;
INSERT INTO role_capabilities(role_key,capability,action,scope)
SELECT role,resource,action,'all' FROM unnest(ARRAY['owner','admin','manager']) role
CROSS JOIN unnest(ARRAY['projects','call_qa','replenishment']) resource
CROSS JOIN unnest(ARRAY['read','edit','configure']) action WHERE role<>'manager' OR action<>'configure'
ON CONFLICT DO NOTHING;
INSERT INTO role_capabilities(role_key,capability,action,scope)
SELECT role,'call_qa','read','own' FROM unnest(ARRAY['crew_lead','senior_field_crew','field_crew']) role
ON CONFLICT DO NOTHING;
