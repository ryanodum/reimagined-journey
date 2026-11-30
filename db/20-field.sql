-- PostgreSQL 16+. The final migration installs tenant isolation policies on these tables.

CREATE TABLE jobs (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    client_id uuid NOT NULL,
    property_id uuid NOT NULL,
    quote_id uuid,
    job_number bigint NOT NULL CHECK (job_number > 0),
    kind text NOT NULL CHECK (kind IN ('one_off','recurring','as_needed')),
    job_type text NOT NULL DEFAULT 'service',
    title text NOT NULL,
    instructions text NOT NULL DEFAULT '',
    status text NOT NULL CHECK (status IN ('active','action_required','requires_invoicing','closed','archived')),
    starts_on date,
    ends_on date,
    arrival_window_minutes integer CHECK (arrival_window_minutes BETWEEN 15 AND 240),
    currency char(3) NOT NULL,
    version bigint NOT NULL DEFAULT 1,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, client_id) REFERENCES clients (tenant_id, id),
    FOREIGN KEY (tenant_id, property_id) REFERENCES properties (tenant_id, id),
    FOREIGN KEY (tenant_id, quote_id) REFERENCES quotes (tenant_id, id),
    UNIQUE (tenant_id, job_number),
    CHECK (ends_on IS NULL OR ends_on >= starts_on)
);

CREATE TABLE job_lines (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    job_id uuid NOT NULL,
    position integer NOT NULL CHECK (position >= 0),
    description text NOT NULL,
    quantity numeric(14,4) NOT NULL CHECK (quantity > 0),
    unit_price_minor bigint NOT NULL,
    unit_cost_minor bigint NOT NULL CHECK (unit_cost_minor >= 0),
    tax_code text,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, job_id) REFERENCES jobs (tenant_id, id),
    UNIQUE (tenant_id,job_id,position)
);

CREATE TABLE visit_patterns (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    job_id uuid NOT NULL,
    tzid text NOT NULL,
    starts_on date NOT NULL,
    ends_on date,
    rrule text NOT NULL,
    local_time time,
    duration_minutes integer NOT NULL CHECK (duration_minutes > 0),
    revision bigint NOT NULL DEFAULT 1,
    materialized_until date,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, job_id) REFERENCES jobs (tenant_id, id),
    CHECK (ends_on IS NULL OR ends_on >= starts_on)
);

CREATE TABLE billing_schedules (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    job_id uuid NOT NULL,
    mode text NOT NULL CHECK (mode IN ('on_completion','per_visit','periodic','manual')),
    fixed_amount_minor bigint CHECK (fixed_amount_minor >= 0),
    rrule text,
    tzid text NOT NULL,
    anchor_date date NOT NULL,
    next_bill_at timestamptz,
    autocollect boolean NOT NULL DEFAULT false,
    stopped_at timestamptz,
    version bigint NOT NULL DEFAULT 1,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, job_id) REFERENCES jobs (tenant_id, id),
    CHECK ((mode = 'periodic') = (rrule IS NOT NULL))
);

CREATE UNIQUE INDEX billing_schedules_active ON billing_schedules(tenant_id,job_id) WHERE stopped_at IS NULL;

CREATE TABLE service_rounds (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    name text NOT NULL,
    service_date date NOT NULL,
    created_by uuid NOT NULL,
    operation_key uuid NOT NULL,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, created_by) REFERENCES members (tenant_id, id),
    UNIQUE (tenant_id,operation_key)
);

CREATE TABLE schedule_items (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    kind text NOT NULL CHECK (kind IN ('visit','assessment','event','task','reminder')),
    title text NOT NULL,
    property_id uuid,
    local_day date,
    starts_at timestamptz,
    ends_at timestamptz,
    duration_minutes integer NOT NULL CHECK (duration_minutes > 0),
    tzid text NOT NULL,
    state text NOT NULL CHECK (state IN ('open','completed','cancelled')),
    backlog_rank numeric(24,8),
    version bigint NOT NULL DEFAULT 1,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, property_id) REFERENCES properties (tenant_id, id),
    UNIQUE (tenant_id,id,kind),
    CHECK ((starts_at IS NULL AND ends_at IS NULL) OR (local_day IS NOT NULL AND starts_at IS NOT NULL AND ends_at > starts_at AND ends_at IS NOT NULL))
);

CREATE INDEX schedule_items_date ON schedule_items(tenant_id,local_day,kind);

CREATE TABLE visits (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    job_id uuid NOT NULL,
    schedule_item_id uuid NOT NULL,
    item_kind text GENERATED ALWAYS AS ('visit'::text) STORED,
    pattern_id uuid,
    occurrence_key text,
    service_round_id uuid,
    instruction_override text,
    completed_at timestamptz,
    completed_by uuid,
    one_off_slot smallint CHECK (one_off_slot BETWEEN 1 AND 20),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, job_id) REFERENCES jobs (tenant_id, id),
    FOREIGN KEY (tenant_id, pattern_id) REFERENCES visit_patterns (tenant_id, id),
    FOREIGN KEY (tenant_id, service_round_id) REFERENCES service_rounds (tenant_id, id),
    FOREIGN KEY (tenant_id, completed_by) REFERENCES members (tenant_id, id),
    FOREIGN KEY (tenant_id,schedule_item_id,item_kind) REFERENCES schedule_items(tenant_id,id,kind),
    UNIQUE (tenant_id,schedule_item_id),
    UNIQUE (tenant_id,job_id,one_off_slot),
    UNIQUE (tenant_id,pattern_id,occurrence_key),
    UNIQUE (tenant_id,service_round_id,job_id),
    CHECK ((pattern_id IS NULL) = (occurrence_key IS NULL))
);

CREATE FUNCTION field_protect_job_kind() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.kind <> OLD.kind THEN RAISE EXCEPTION 'Job kind is immutable'; END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER immutable_job_kind BEFORE UPDATE OF kind ON jobs
FOR EACH ROW EXECUTE FUNCTION field_protect_job_kind();

CREATE FUNCTION field_require_visit_slot() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF ((SELECT kind FROM jobs WHERE tenant_id = NEW.tenant_id AND id = NEW.job_id) = 'one_off') IS DISTINCT FROM (NEW.one_off_slot IS NOT NULL) THEN
        RAISE EXCEPTION 'Only one-off visits require a slot from 1 to 20';
    END IF;
    IF NEW.pattern_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM visit_patterns p WHERE p.tenant_id = NEW.tenant_id AND p.id = NEW.pattern_id AND p.job_id = NEW.job_id
    ) THEN RAISE EXCEPTION 'Visit pattern belongs to another job'; END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER visit_slot BEFORE INSERT OR UPDATE OF tenant_id,job_id,one_off_slot,pattern_id ON visits
FOR EACH ROW EXECUTE FUNCTION field_require_visit_slot();

CREATE TABLE crews (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    name text NOT NULL,
    retired_at timestamptz,
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id,name)
);

CREATE TABLE crew_memberships (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    crew_id uuid NOT NULL,
    member_id uuid NOT NULL,
    joined_at timestamptz NOT NULL,
    left_at timestamptz,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, crew_id) REFERENCES crews (tenant_id, id),
    FOREIGN KEY (tenant_id, member_id) REFERENCES members (tenant_id, id),
    CHECK (left_at IS NULL OR left_at >= joined_at)
);

CREATE UNIQUE INDEX crew_memberships_current ON crew_memberships(tenant_id,member_id) WHERE left_at IS NULL;

CREATE TABLE schedule_crews (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    schedule_item_id uuid NOT NULL,
    crew_id uuid NOT NULL,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, schedule_item_id) REFERENCES schedule_items (tenant_id, id),
    FOREIGN KEY (tenant_id, crew_id) REFERENCES crews (tenant_id, id),
    UNIQUE (tenant_id,schedule_item_id,crew_id)
);

CREATE TABLE schedule_assignments (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    schedule_item_id uuid NOT NULL,
    member_id uuid NOT NULL,
    source_crew_id uuid,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, schedule_item_id) REFERENCES schedule_items (tenant_id, id),
    FOREIGN KEY (tenant_id, member_id) REFERENCES members (tenant_id, id),
    FOREIGN KEY (tenant_id, source_crew_id) REFERENCES crews (tenant_id, id),
    UNIQUE NULLS NOT DISTINCT (tenant_id,schedule_item_id,member_id,source_crew_id)
);

CREATE INDEX schedule_by_member ON schedule_assignments(tenant_id,member_id,schedule_item_id);

CREATE TABLE calendar_preferences (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    member_id uuid NOT NULL,
    layout text NOT NULL CHECK (layout IN ('month','week','day','map')),
    work_kinds text[] NOT NULL,
    visible_members uuid[] NOT NULL,
    color_rules jsonb NOT NULL DEFAULT '{}',
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, member_id) REFERENCES members (tenant_id, id),
    UNIQUE (tenant_id,member_id)
);

CREATE TABLE dispatch_routes (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    member_id uuid NOT NULL,
    route_day date NOT NULL,
    version bigint NOT NULL DEFAULT 1,
    calculated_at timestamptz,
    driving_meters integer CHECK (driving_meters >= 0),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, member_id) REFERENCES members (tenant_id, id),
    UNIQUE (tenant_id,member_id,route_day)
);

CREATE TABLE dispatch_stops (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    route_id uuid NOT NULL,
    visit_id uuid NOT NULL,
    position integer NOT NULL CHECK (position > 0),
    pin text CHECK (pin IN ('first','last')),
    distance_from_previous_m integer CHECK (distance_from_previous_m >= 0),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, route_id) REFERENCES dispatch_routes (tenant_id, id),
    FOREIGN KEY (tenant_id, visit_id) REFERENCES visits (tenant_id, id),
    UNIQUE (tenant_id,route_id,position) DEFERRABLE INITIALLY IMMEDIATE,
    UNIQUE (tenant_id,route_id,visit_id),
    UNIQUE (tenant_id,route_id,pin)
);

CREATE TABLE master_route_properties (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    property_id uuid NOT NULL,
    member_id uuid NOT NULL,
    position integer NOT NULL CHECK (position > 0),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, property_id) REFERENCES properties (tenant_id, id),
    FOREIGN KEY (tenant_id, member_id) REFERENCES members (tenant_id, id),
    UNIQUE (tenant_id,member_id,property_id),
    UNIQUE (tenant_id,member_id,position) DEFERRABLE INITIALLY IMMEDIATE
);

CREATE TABLE calendar_feeds (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    member_id uuid NOT NULL,
    token_hash bytea NOT NULL,
    kinds text[] NOT NULL,
    revoked_at timestamptz,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, member_id) REFERENCES members (tenant_id, id),
    UNIQUE (token_hash)
);

CREATE TABLE job_imports (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    admin_id uuid NOT NULL,
    file_digest bytea NOT NULL,
    count_jobs integer NOT NULL CHECK (count_jobs BETWEEN 1 AND 1000),
    status text NOT NULL CHECK (status IN ('validating','rejected','committed')),
    row_errors jsonb NOT NULL DEFAULT '[]',
    committed_at timestamptz,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, admin_id) REFERENCES members (tenant_id, id)
);

CREATE TABLE field_devices (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    member_id uuid NOT NULL,
    install_key uuid NOT NULL,
    platform text NOT NULL CHECK (platform IN ('ios','android')),
    locale text NOT NULL DEFAULT 'en',
    last_active_at timestamptz,
    last_change_cursor bigint NOT NULL DEFAULT 0,
    revoked_at timestamptz,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, member_id) REFERENCES members (tenant_id, id),
    UNIQUE (tenant_id,install_key)
);

CREATE TABLE field_sync_receipts (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    device_id uuid NOT NULL,
    operation_id uuid NOT NULL,
    kind text NOT NULL CHECK (kind IN ('add_note','attach_media','complete_visit','save_checklist','timer_event')),
    payload_hash bytea NOT NULL,
    applied_at timestamptz NOT NULL DEFAULT now(),
    result jsonb NOT NULL,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, device_id) REFERENCES field_devices (tenant_id, id),
    UNIQUE (tenant_id,device_id,operation_id)
);

CREATE TABLE media_assets (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    created_by uuid,
    storage_key text NOT NULL,
    byte_length bigint NOT NULL CHECK (byte_length BETWEEN 0 AND 500000000),
    mime_type text NOT NULL,
    display_name text NOT NULL,
    sha256 bytea NOT NULL CHECK (octet_length(sha256) = 32),
    scan_state text NOT NULL CHECK (scan_state IN ('quarantined','ready','rejected')),
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, created_by) REFERENCES members (tenant_id, id),
    UNIQUE (tenant_id,storage_key)
);

CREATE TABLE media_embeddings (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    asset_id uuid NOT NULL,
    model_revision text NOT NULL,
    embedding vector(768) NOT NULL,
    indexed_at timestamptz NOT NULL,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, asset_id) REFERENCES media_assets (tenant_id, id),
    UNIQUE (tenant_id,asset_id,model_revision)
);

CREATE INDEX media_embedding_cosine ON media_embeddings USING hnsw (embedding vector_cosine_ops);

CREATE TABLE media_annotations (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    asset_id uuid NOT NULL,
    rendered_asset_id uuid NOT NULL,
    author_id uuid NOT NULL,
    revision integer NOT NULL CHECK (revision > 0),
    canvas_width integer NOT NULL CHECK (canvas_width > 0),
    canvas_height integer NOT NULL CHECK (canvas_height > 0),
    drawing jsonb NOT NULL CHECK (jsonb_typeof(drawing)='array'),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, asset_id) REFERENCES media_assets (tenant_id, id),
    FOREIGN KEY (tenant_id, rendered_asset_id) REFERENCES media_assets (tenant_id, id),
    FOREIGN KEY (tenant_id, author_id) REFERENCES members (tenant_id, id),
    CHECK (asset_id <> rendered_asset_id),
    UNIQUE (tenant_id,asset_id,revision)
);

CREATE TABLE field_notes (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    author_id uuid NOT NULL,
    body text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    version bigint NOT NULL DEFAULT 1,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, author_id) REFERENCES members (tenant_id, id)
);

CREATE TABLE note_links (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    note_id uuid NOT NULL,
    record_kind text NOT NULL CHECK (record_kind IN ('client','request','quote','job','visit','invoice')),
    record_id uuid NOT NULL,
    pinned_at timestamptz,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, note_id) REFERENCES field_notes (tenant_id, id),
    UNIQUE (tenant_id,note_id,record_kind,record_id)
);

CREATE INDEX notes_by_record ON note_links(tenant_id,record_kind,record_id);

CREATE TABLE field_attachments (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    asset_id uuid NOT NULL,
    client_id uuid NOT NULL,
    property_id uuid,
    record_kind text NOT NULL CHECK (record_kind IN ('note','checklist','quote','request','invoice','expense','job')),
    record_id uuid NOT NULL,
    linked_by uuid NOT NULL,
    linked_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, asset_id) REFERENCES media_assets (tenant_id, id),
    FOREIGN KEY (tenant_id, client_id) REFERENCES clients (tenant_id, id),
    FOREIGN KEY (tenant_id, property_id) REFERENCES properties (tenant_id, id),
    FOREIGN KEY (tenant_id, linked_by) REFERENCES members (tenant_id, id),
    UNIQUE (tenant_id,asset_id,record_kind,record_id)
);

CREATE TABLE note_mentions (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    note_id uuid NOT NULL,
    member_id uuid NOT NULL,
    delivered_at timestamptz,
    read_at timestamptz,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, note_id) REFERENCES field_notes (tenant_id, id),
    FOREIGN KEY (tenant_id, member_id) REFERENCES members (tenant_id, id),
    UNIQUE (tenant_id,note_id,member_id)
);

CREATE TABLE field_locales (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    member_id uuid NOT NULL,
    web_locale text NOT NULL CHECK (web_locale IN ('en','es')),
    invitation_locale text NOT NULL CHECK (invitation_locale IN ('en','es')),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, member_id) REFERENCES members (tenant_id, id),
    UNIQUE (tenant_id,member_id)
);

CREATE TABLE checklist_templates (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    name text NOT NULL,
    template_slot smallint NOT NULL CHECK (template_slot BETWEEN 1 AND 100),
    applies_to text[] NOT NULL DEFAULT '{}',
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id,template_slot)
);

CREATE TABLE checklist_versions (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    template_id uuid NOT NULL,
    revision integer NOT NULL CHECK (revision > 0),
    published_at timestamptz NOT NULL,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, template_id) REFERENCES checklist_templates (tenant_id, id),
    UNIQUE (tenant_id,template_id,revision)
);

CREATE TABLE checklist_questions (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    version_id uuid NOT NULL,
    section_title text NOT NULL,
    position integer NOT NULL CHECK (position >= 0),
    question_type text NOT NULL CHECK (question_type IN ('text','number','date','single_select','multi_select','signature','photo','checkbox')),
    prompt text NOT NULL,
    required boolean NOT NULL,
    options jsonb NOT NULL DEFAULT '[]',
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, version_id) REFERENCES checklist_versions (tenant_id, id),
    UNIQUE (tenant_id,version_id,position)
);

CREATE TABLE checklist_instances (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    version_id uuid NOT NULL,
    job_id uuid,
    schedule_item_id uuid NOT NULL,
    assigned_at timestamptz NOT NULL DEFAULT now(),
    saved_at timestamptz,
    acknowledged_missing_at timestamptz,
    revision bigint NOT NULL DEFAULT 1,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, version_id) REFERENCES checklist_versions (tenant_id, id),
    FOREIGN KEY (tenant_id, job_id) REFERENCES jobs (tenant_id, id),
    FOREIGN KEY (tenant_id, schedule_item_id) REFERENCES schedule_items (tenant_id, id),
    UNIQUE (tenant_id,version_id,schedule_item_id)
);

CREATE TABLE checklist_answers (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    instance_id uuid NOT NULL,
    question_id uuid NOT NULL,
    value jsonb NOT NULL,
    answered_by uuid NOT NULL,
    updated_at timestamptz NOT NULL,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, instance_id) REFERENCES checklist_instances (tenant_id, id),
    FOREIGN KEY (tenant_id, question_id) REFERENCES checklist_questions (tenant_id, id),
    FOREIGN KEY (tenant_id, answered_by) REFERENCES members (tenant_id, id),
    UNIQUE (tenant_id,instance_id,question_id)
);

CREATE TABLE checklist_photos (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    instance_id uuid NOT NULL,
    question_id uuid NOT NULL,
    asset_id uuid NOT NULL,
    position smallint NOT NULL CHECK (position BETWEEN 1 AND 10),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, instance_id) REFERENCES checklist_instances (tenant_id, id),
    FOREIGN KEY (tenant_id, question_id) REFERENCES checklist_questions (tenant_id, id),
    FOREIGN KEY (tenant_id, asset_id) REFERENCES media_assets (tenant_id, id),
    UNIQUE (tenant_id,instance_id,position)
);

CREATE TABLE chemical_products (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    name text NOT NULL,
    registration_number text NOT NULL,
    active_ingredient text NOT NULL,
    concentration numeric(12,5) NOT NULL CHECK (concentration > 0),
    concentration_unit text NOT NULL,
    PRIMARY KEY (tenant_id, id)
);

CREATE TABLE applicator_licenses (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    member_id uuid,
    holder_name text NOT NULL,
    license_no text NOT NULL,
    jurisdiction text NOT NULL,
    expires_on date NOT NULL,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, member_id) REFERENCES members (tenant_id, id),
    UNIQUE (tenant_id,jurisdiction,license_no)
);

CREATE TABLE chemical_mixtures (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    name text NOT NULL,
    total_volume numeric(14,4) NOT NULL CHECK (total_volume>0),
    volume_unit text NOT NULL,
    PRIMARY KEY (tenant_id, id)
);

CREATE TABLE mixture_ingredients (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    mixture_id uuid NOT NULL,
    product_id uuid NOT NULL,
    quantity numeric(14,4) NOT NULL CHECK (quantity>0),
    unit text NOT NULL,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, mixture_id) REFERENCES chemical_mixtures (tenant_id, id),
    FOREIGN KEY (tenant_id, product_id) REFERENCES chemical_products (tenant_id, id),
    UNIQUE (tenant_id,mixture_id,product_id)
);

CREATE TABLE chemical_applications (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    job_id uuid NOT NULL,
    property_id uuid NOT NULL,
    applicator_id uuid NOT NULL,
    license_id uuid NOT NULL,
    mixture_id uuid NOT NULL,
    applied_at timestamptz NOT NULL,
    address_snapshot text NOT NULL,
    treatment_snapshot jsonb NOT NULL,
    quantity numeric(14,4) NOT NULL CHECK (quantity>0),
    unit text NOT NULL,
    weather text NOT NULL,
    method text NOT NULL,
    client_emailed_at timestamptz,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, job_id) REFERENCES jobs (tenant_id, id),
    FOREIGN KEY (tenant_id, property_id) REFERENCES properties (tenant_id, id),
    FOREIGN KEY (tenant_id, applicator_id) REFERENCES members (tenant_id, id),
    FOREIGN KEY (tenant_id, license_id) REFERENCES applicator_licenses (tenant_id, id),
    FOREIGN KEY (tenant_id, mixture_id) REFERENCES chemical_mixtures (tenant_id, id)
);

CREATE TABLE property_measurements (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    property_id uuid NOT NULL,
    measured_by uuid NOT NULL,
    custom_field_key text NOT NULL,
    kind text NOT NULL CHECK (kind IN ('distance','area')),
    quantity numeric(14,4) NOT NULL CHECK (quantity>=0),
    unit text NOT NULL,
    source text NOT NULL DEFAULT 'google_maps_manual',
    recorded_at timestamptz NOT NULL,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, property_id) REFERENCES properties (tenant_id, id),
    FOREIGN KEY (tenant_id, measured_by) REFERENCES members (tenant_id, id)
);

CREATE TABLE time_categories (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    code text NOT NULL,
    label text NOT NULL,
    custom_slot smallint CHECK (custom_slot BETWEEN 1 AND 6),
    is_payable boolean NOT NULL,
    enabled boolean NOT NULL DEFAULT true,
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id,code),
    UNIQUE (tenant_id,custom_slot),
    CHECK (custom_slot IS NOT NULL OR code IN ('visit','general','driving','office','supplies','break')),
    CHECK (code <> 'break' OR is_payable = false)
);

CREATE TABLE labor_rates (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    member_id uuid NOT NULL,
    effective_at timestamptz NOT NULL,
    hourly_minor bigint NOT NULL CHECK (hourly_minor >= 0),
    currency char(3) NOT NULL,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, member_id) REFERENCES members (tenant_id, id),
    UNIQUE (tenant_id,member_id,effective_at)
);

CREATE TABLE pay_periods (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    starts_on date NOT NULL,
    ends_on date NOT NULL,
    cadence text NOT NULL CHECK (cadence IN ('weekly','biweekly','semi_monthly','monthly','custom')),
    status text NOT NULL CHECK (status IN ('open','approved','paid')),
    approved_by uuid,
    paid_by uuid,
    paid_at timestamptz,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, approved_by) REFERENCES members (tenant_id, id),
    FOREIGN KEY (tenant_id, paid_by) REFERENCES members (tenant_id, id),
    CHECK (ends_on >= starts_on),
    CHECK ((paid_at IS NOT NULL AND paid_by IS NOT NULL) = (status = 'paid')),
    UNIQUE (tenant_id,starts_on,ends_on)
);

CREATE TABLE time_entries (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    member_id uuid NOT NULL,
    job_id uuid,
    schedule_item_id uuid,
    category_id uuid NOT NULL,
    label_snapshot text NOT NULL,
    is_payable boolean NOT NULL,
    source text NOT NULL CHECK (source IN ('manual','timer','offline_timer','geofence','crew')),
    started_at timestamptz NOT NULL,
    ended_at timestamptz,
    frozen_hourly_minor bigint CHECK (frozen_hourly_minor >= 0),
    currency char(3) NOT NULL,
    approved_by uuid,
    approved_at timestamptz,
    pay_period_id uuid,
    paid_at timestamptz,
    version bigint NOT NULL DEFAULT 1,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, member_id) REFERENCES members (tenant_id, id),
    FOREIGN KEY (tenant_id, job_id) REFERENCES jobs (tenant_id, id),
    FOREIGN KEY (tenant_id, schedule_item_id) REFERENCES schedule_items (tenant_id, id),
    FOREIGN KEY (tenant_id, category_id) REFERENCES time_categories (tenant_id, id),
    FOREIGN KEY (tenant_id, approved_by) REFERENCES members (tenant_id, id),
    FOREIGN KEY (tenant_id, pay_period_id) REFERENCES pay_periods (tenant_id, id),
    CHECK ((ended_at IS NULL AND frozen_hourly_minor IS NULL) OR (ended_at IS NOT NULL AND ended_at >= started_at AND frozen_hourly_minor IS NOT NULL)),
    CHECK ((approved_at IS NULL) = (approved_by IS NULL)),
    CHECK (approved_at IS NULL OR ended_at IS NOT NULL),
    CHECK (paid_at IS NULL OR (approved_at IS NOT NULL AND pay_period_id IS NOT NULL))
);

CREATE UNIQUE INDEX one_open_timer ON time_entries(tenant_id,member_id) WHERE ended_at IS NULL;

CREATE TABLE payroll_extras (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    member_id uuid NOT NULL,
    kind text NOT NULL CHECK (kind IN ('invoice_tip','expense_reimbursement')),
    source_id uuid NOT NULL,
    amount_minor bigint NOT NULL CHECK (amount_minor >= 0),
    currency char(3) NOT NULL,
    earned_on date NOT NULL,
    pay_period_id uuid,
    paid_at timestamptz,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, member_id) REFERENCES members (tenant_id, id),
    FOREIGN KEY (tenant_id, pay_period_id) REFERENCES pay_periods (tenant_id, id),
    UNIQUE (tenant_id,kind,source_id,member_id),
    CHECK (paid_at IS NULL OR pay_period_id IS NOT NULL)
);

CREATE FUNCTION field_block_paid_edit() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF OLD.paid_at IS NOT NULL THEN RAISE EXCEPTION 'Payroll payment has already been confirmed'; END IF;
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER protect_paid_time BEFORE UPDATE OR DELETE ON time_entries FOR EACH ROW EXECUTE FUNCTION field_block_paid_edit();
CREATE TRIGGER protect_paid_extra BEFORE UPDATE OR DELETE ON payroll_extras FOR EACH ROW EXECUTE FUNCTION field_block_paid_edit();
CREATE TRIGGER protect_paid_period BEFORE UPDATE OR DELETE ON pay_periods FOR EACH ROW EXECUTE FUNCTION field_block_paid_edit();

CREATE TABLE field_settings (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    arrival_window_minutes integer CHECK (arrival_window_minutes BETWEEN 15 AND 240),
    location_timer_mode text NOT NULL CHECK (location_timer_mode IN ('off','remind','automatic')),
    crew_clock_enabled boolean NOT NULL DEFAULT true,
    geofence_radius_m integer NOT NULL CHECK (geofence_radius_m BETWEEN 10 AND 2000),
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id)
);

CREATE TABLE field_waypoints (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    member_id uuid NOT NULL,
    device_id uuid NOT NULL,
    schedule_item_id uuid,
    operation_id uuid NOT NULL,
    kind text NOT NULL CHECK (kind IN ('clock_in','clock_out','visit_start','visit_complete','geofence_enter','geofence_exit')),
    observed_at timestamptz NOT NULL,
    point geometry(Point,4326) NOT NULL,
    accuracy_m numeric(8,2) NOT NULL CHECK (accuracy_m >= 0),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, member_id) REFERENCES members (tenant_id, id),
    FOREIGN KEY (tenant_id, device_id) REFERENCES field_devices (tenant_id, id),
    FOREIGN KEY (tenant_id, schedule_item_id) REFERENCES schedule_items (tenant_id, id),
    UNIQUE (tenant_id,device_id,operation_id)
);

CREATE INDEX field_waypoints_gist ON field_waypoints USING gist(point);

CREATE TABLE overtime_rules (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    effective_on date NOT NULL,
    tzid text NOT NULL,
    week_start smallint NOT NULL CHECK (week_start BETWEEN 1 AND 7),
    daily_ot_minutes integer CHECK (daily_ot_minutes > 0),
    daily_double_minutes integer CHECK (daily_double_minutes >= daily_ot_minutes AND daily_double_minutes > 0),
    weekly_ot_minutes integer CHECK (weekly_ot_minutes > 0),
    seventh_day_ot boolean NOT NULL DEFAULT false,
    seventh_day_double_after integer CHECK (seventh_day_double_after >= 0),
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id,effective_on)
);

CREATE TABLE overtime_buckets (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    time_entry_id uuid NOT NULL,
    rule_id uuid NOT NULL,
    local_day date NOT NULL,
    regular_seconds integer NOT NULL CHECK (regular_seconds >= 0),
    overtime_seconds integer NOT NULL CHECK (overtime_seconds >= 0),
    double_seconds integer NOT NULL CHECK (double_seconds >= 0),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, time_entry_id) REFERENCES time_entries (tenant_id, id),
    FOREIGN KEY (tenant_id, rule_id) REFERENCES overtime_rules (tenant_id, id),
    UNIQUE (tenant_id,time_entry_id,local_day)
);

ALTER TABLE jobs ADD FOREIGN KEY (tenant_id,client_id,property_id)
    REFERENCES properties(tenant_id,client_id,id);
ALTER TABLE field_attachments ADD FOREIGN KEY (tenant_id,client_id,property_id)
    REFERENCES properties(tenant_id,client_id,id);
ALTER TABLE property_measurements ADD COLUMN field_value_id uuid NOT NULL,
    ADD FOREIGN KEY (tenant_id,field_value_id) REFERENCES custom_field_values(tenant_id,id);

-- A linked assessment has one schedule item; staff availability uses that item.
ALTER TABLE assessments ADD COLUMN schedule_item_id uuid,
    ADD COLUMN schedule_kind text GENERATED ALWAYS AS ('assessment'::text) STORED,
    ADD UNIQUE (tenant_id,schedule_item_id),
    ADD FOREIGN KEY (tenant_id,schedule_item_id,schedule_kind) REFERENCES schedule_items(tenant_id,id,kind);

CREATE FUNCTION field_freeze_stopped_rate() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF OLD.ended_at IS NOT NULL AND
        (NEW.ended_at IS NULL OR NEW.frozen_hourly_minor IS DISTINCT FROM OLD.frozen_hourly_minor
         OR NEW.currency <> OLD.currency) THEN
        RAISE EXCEPTION 'A stopped time entry retains its original labor rate and currency';
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER protect_labor_snapshot BEFORE UPDATE ON time_entries
FOR EACH ROW EXECUTE FUNCTION field_freeze_stopped_rate();

CREATE FUNCTION field_check_form_version() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    answer_version uuid;
    expected_version uuid;
    qtype text;
BEGIN
    SELECT version_id INTO STRICT expected_version FROM checklist_instances
        WHERE tenant_id = NEW.tenant_id AND id = NEW.instance_id;
    SELECT version_id,question_type INTO STRICT answer_version,qtype FROM checklist_questions
        WHERE tenant_id = NEW.tenant_id AND id = NEW.question_id;
    IF expected_version <> answer_version THEN RAISE EXCEPTION 'Question belongs to a different checklist version'; END IF;
    IF TG_TABLE_NAME = 'checklist_photos' THEN
        IF qtype <> 'photo' OR NOT EXISTS (
            SELECT FROM media_assets WHERE tenant_id = NEW.tenant_id AND id = NEW.asset_id
                AND byte_length < 50000000 AND mime_type IN ('image/jpeg','image/png','image/heic')
        ) THEN RAISE EXCEPTION 'Invalid checklist image'; END IF;
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER validate_answer_version BEFORE INSERT OR UPDATE ON checklist_answers
FOR EACH ROW EXECUTE FUNCTION field_check_form_version();
CREATE TRIGGER validate_checklist_photo BEFORE INSERT OR UPDATE ON checklist_photos
FOR EACH ROW EXECUTE FUNCTION field_check_form_version();

-- A schedule item with an explicit start reserves a worker's time only for timed
-- visits, tasks and assessments. Materialize the union of manual and crew claims
-- once per worker; an exclusion constraint settles simultaneous dispatch attempts.
CREATE TABLE worker_reservations (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    schedule_item_id uuid NOT NULL,
    member_id uuid NOT NULL,
    reserved tstzrange NOT NULL CHECK (NOT isempty(reserved) AND lower_inc(reserved) AND NOT upper_inc(reserved)),
    PRIMARY KEY (tenant_id,id),
    UNIQUE (tenant_id,schedule_item_id,member_id),
    FOREIGN KEY (tenant_id,schedule_item_id) REFERENCES schedule_items(tenant_id,id),
    FOREIGN KEY (tenant_id,member_id) REFERENCES members(tenant_id,id),
    EXCLUDE USING gist (tenant_id WITH =, member_id WITH =, reserved WITH &&)
        DEFERRABLE INITIALLY IMMEDIATE
);

CREATE FUNCTION field_rebuild_reservations(account_id uuid,item_id uuid)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE item schedule_items%ROWTYPE;
BEGIN
    SELECT * INTO item FROM schedule_items WHERE tenant_id=account_id AND id=item_id FOR UPDATE;
    DELETE FROM worker_reservations WHERE tenant_id=account_id AND schedule_item_id=item_id;
    IF item.state='open' AND item.kind IN ('visit','task','assessment') AND item.starts_at IS NOT NULL THEN
        INSERT INTO worker_reservations(tenant_id,schedule_item_id,member_id,reserved)
        SELECT DISTINCT account_id,item_id,member_id,tstzrange(item.starts_at,item.ends_at,'[)')
        FROM schedule_assignments WHERE tenant_id=account_id AND schedule_item_id=item_id;
    END IF;
END $$;

CREATE FUNCTION field_reserve_on_assignment() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP IN ('UPDATE','DELETE') THEN PERFORM field_rebuild_reservations(OLD.tenant_id,OLD.schedule_item_id); END IF;
    IF TG_OP IN ('UPDATE','INSERT') THEN PERFORM field_rebuild_reservations(NEW.tenant_id,NEW.schedule_item_id); END IF;
    RETURN NULL;
END $$;
CREATE TRIGGER reserve_assignment AFTER INSERT OR UPDATE OR DELETE ON schedule_assignments
FOR EACH ROW EXECUTE FUNCTION field_reserve_on_assignment();

CREATE FUNCTION field_reserve_on_schedule() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    PERFORM field_rebuild_reservations(NEW.tenant_id,NEW.id);
    RETURN NULL;
END $$;
CREATE TRIGGER reserve_schedule_time AFTER UPDATE OF starts_at,ends_at,state,kind ON schedule_items
FOR EACH ROW EXECUTE FUNCTION field_reserve_on_schedule();
