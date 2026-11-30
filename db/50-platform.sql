-- Operational reporting, app connections, support and head-office projections.

CREATE TABLE report_presets (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    report_key text NOT NULL,
    name text NOT NULL,
    owner_id uuid NOT NULL,
    filters jsonb NOT NULL DEFAULT '{}',
    visible_columns text[] NOT NULL,
    sort_fields text[] NOT NULL DEFAULT '{}',
    include_account_benchmark boolean NOT NULL DEFAULT false,
    PRIMARY KEY (tenant_id,id),
    FOREIGN KEY (tenant_id,owner_id) REFERENCES members(tenant_id,id),
    UNIQUE (tenant_id, owner_id, report_key, name)
);

CREATE TABLE report_exports (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    requested_by uuid NOT NULL,
    report_key text NOT NULL,
    requested_at timestamptz NOT NULL DEFAULT now(),
    selection jsonb NOT NULL,
    format text NOT NULL CHECK (format IN ('csv','pdf','vcard')),
    destination text NOT NULL,
    status text NOT NULL CHECK (status IN ('queued','running','delivered','failed','expired')),
    artifact_ref text,
    expires_at timestamptz,
    delivery_id text,
    error_message text,
    PRIMARY KEY (tenant_id,id),
    FOREIGN KEY (tenant_id,requested_by) REFERENCES members(tenant_id,id)
);

CREATE TABLE report_schedules (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    preset_id uuid NOT NULL,
    owner_id uuid NOT NULL,
    timezone text NOT NULL,
    local_rrule text NOT NULL,
    recipients text[] NOT NULL CHECK (cardinality(recipients) > 0),
    next_run_at timestamptz NOT NULL,
    enabled boolean NOT NULL DEFAULT true,
    PRIMARY KEY (tenant_id,id),
    FOREIGN KEY (tenant_id,preset_id) REFERENCES report_presets(tenant_id,id),
    FOREIGN KEY (tenant_id,owner_id) REFERENCES members(tenant_id,id)
);

CREATE TABLE revenue_goals (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    target_year smallint NOT NULL,
    target_minor bigint NOT NULL CHECK (target_minor > 0),
    currency char(3) NOT NULL,
    set_by uuid NOT NULL,
    PRIMARY KEY (tenant_id,id),
    FOREIGN KEY (tenant_id,set_by) REFERENCES members(tenant_id,id),
    UNIQUE (tenant_id,target_year)
);

CREATE TABLE postal_boundaries (
    country char(2) NOT NULL,
    postal_group text NOT NULL,
    vintage date NOT NULL,
    boundary geometry(MultiPolygon,4326) NOT NULL,
    PRIMARY KEY(country,postal_group,vintage)
);
CREATE INDEX postal_boundary_gist ON postal_boundaries USING gist(boundary);

CREATE TABLE custom_reports (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    owner_id uuid NOT NULL,
    title text NOT NULL,
    visibility text NOT NULL CHECK (visibility IN ('private','all_admins')),
    created_at timestamptz NOT NULL DEFAULT now(),
    published_revision integer,
    PRIMARY KEY (tenant_id,id),
    FOREIGN KEY (tenant_id,owner_id) REFERENCES members(tenant_id,id)
);

CREATE TABLE report_revisions (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    report_id uuid NOT NULL,
    revision integer NOT NULL CHECK (revision >= 1),
    author_id uuid NOT NULL,
    instruction text NOT NULL,
    validated_select text NOT NULL,
    chart_spec jsonb NOT NULL,
    referenced_columns text[] NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id,id),
    FOREIGN KEY (tenant_id,report_id) REFERENCES custom_reports(tenant_id,id),
    FOREIGN KEY (tenant_id,author_id) REFERENCES members(tenant_id,id),
    UNIQUE (tenant_id,report_id,revision)
);

ALTER TABLE custom_reports ADD FOREIGN KEY (tenant_id,id,published_revision) REFERENCES report_revisions(tenant_id,report_id,revision) DEFERRABLE INITIALLY DEFERRED;

CREATE TABLE report_snapshots (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    revision_id uuid NOT NULL,
    requested_by uuid NOT NULL,
    as_of timestamptz NOT NULL,
    finished_at timestamptz,
    status text NOT NULL CHECK (status IN ('running','ready','timed_out','failed')),
    artifact_ref text,
    row_count bigint CHECK (row_count >= 0),
    error_code text,
    PRIMARY KEY (tenant_id,id),
    FOREIGN KEY (tenant_id,revision_id) REFERENCES report_revisions(tenant_id,id),
    FOREIGN KEY (tenant_id,requested_by) REFERENCES members(tenant_id,id),
    CHECK (status <> 'ready' OR (artifact_ref IS NOT NULL AND finished_at IS NOT NULL))
);

-- Public app metadata belongs to the developer registry, account grants remain isolated.
CREATE TABLE oauth_apps (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    developer_id uuid NOT NULL REFERENCES identities(id),
    slug text NOT NULL UNIQUE,
    display_name text NOT NULL,
    visibility text NOT NULL CHECK (visibility IN ('private','pending','published','suspended')),
    allowed_scopes text[] NOT NULL,
    redirect_uris text[] NOT NULL,
    client_secret_digest bytea,
    submitted_at timestamptz,
    reviewed_at timestamptz
);

CREATE TABLE oauth_grants (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    app_id uuid NOT NULL REFERENCES oauth_apps(id),
    member_id uuid NOT NULL,
    scopes text[] NOT NULL CHECK (cardinality(scopes) > 0),
    issued_at timestamptz NOT NULL DEFAULT now(),
    revoked_at timestamptz,
    revocation_reason text,
    PRIMARY KEY (tenant_id,id),
    FOREIGN KEY (tenant_id,member_id) REFERENCES members(tenant_id,id)
);

CREATE TABLE oauth_codes (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    grant_id uuid NOT NULL,
    code_digest bytea NOT NULL UNIQUE,
    redirect_uri text NOT NULL,
    pkce_s256 text NOT NULL,
    expires_at timestamptz NOT NULL,
    consumed_at timestamptz,
    PRIMARY KEY (tenant_id,id),
    FOREIGN KEY (tenant_id,grant_id) REFERENCES oauth_grants(tenant_id,id)
);

CREATE TABLE oauth_tokens (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    grant_id uuid NOT NULL,
    family_id uuid NOT NULL,
    token_digest bytea NOT NULL UNIQUE,
    kind text NOT NULL CHECK (kind IN ('access','refresh')),
    expires_at timestamptz NOT NULL,
    consumed_at timestamptz,
    revoked_at timestamptz,
    PRIMARY KEY (tenant_id,id),
    FOREIGN KEY (tenant_id,grant_id) REFERENCES oauth_grants(tenant_id,id)
);

CREATE TABLE api_usage_windows (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    app_id uuid NOT NULL REFERENCES oauth_apps(id),
    starts_at timestamptz NOT NULL,
    requests integer NOT NULL CHECK (requests >= 0),
    charged_cost bigint NOT NULL CHECK (charged_cost >= 0),
    rejections integer NOT NULL DEFAULT 0 CHECK (rejections >= 0),
    PRIMARY KEY (tenant_id,id),
    UNIQUE (tenant_id,app_id,starts_at)
);

CREATE TABLE developer_sandboxes (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    app_id uuid NOT NULL REFERENCES oauth_apps(id),
    created_by uuid NOT NULL,
    schema_date date NOT NULL,
    fixture_version text NOT NULL,
    expires_at timestamptz,
    PRIMARY KEY (tenant_id,id),
    FOREIGN KEY (tenant_id,created_by) REFERENCES members(tenant_id,id)
);

CREATE TABLE webhook_subscriptions (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    grant_id uuid NOT NULL,
    topic text NOT NULL,
    schema_date date NOT NULL,
    endpoint_uri text NOT NULL,
    signing_secret_ref text NOT NULL,
    enabled boolean NOT NULL DEFAULT true,
    PRIMARY KEY (tenant_id,id),
    FOREIGN KEY (tenant_id,grant_id) REFERENCES oauth_grants(tenant_id,id),
    UNIQUE (tenant_id,grant_id,topic,endpoint_uri)
);

CREATE TABLE webhook_deliveries (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    subscription_id uuid NOT NULL,
    event_id uuid NOT NULL,
    attempt integer NOT NULL DEFAULT 0 CHECK (attempt >= 0),
    status text NOT NULL CHECK (status IN ('queued','sending','delivered','retry','dead')),
    payload jsonb NOT NULL,
    lease_until timestamptz,
    available_at timestamptz NOT NULL,
    last_http_status integer,
    last_error text,
    PRIMARY KEY (tenant_id,id),
    FOREIGN KEY (tenant_id,subscription_id) REFERENCES webhook_subscriptions(tenant_id,id),
    UNIQUE (tenant_id,subscription_id,event_id)
);

CREATE TABLE connector_connections (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    provider_key text NOT NULL,
    member_id uuid NOT NULL,
    grant_id uuid,
    external_account text NOT NULL,
    credential_vault_ref text,
    mode text NOT NULL CHECK (mode IN ('production','simulator')),
    authorization_scopes text[] NOT NULL,
    cursor_value text,
    status text NOT NULL CHECK (status IN ('connected','reauth_required','disconnected')),
    last_sync_at timestamptz,
    PRIMARY KEY (tenant_id,id),
    FOREIGN KEY (tenant_id,member_id) REFERENCES members(tenant_id,id),
    FOREIGN KEY (tenant_id,grant_id) REFERENCES oauth_grants(tenant_id,id),
    UNIQUE (tenant_id,provider_key,external_account,mode)
);

CREATE TABLE connector_jobs (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    connection_id uuid NOT NULL,
    operation text NOT NULL,
    idempotency_key text NOT NULL,
    payload_ref text NOT NULL,
    run_at timestamptz NOT NULL,
    attempts integer NOT NULL DEFAULT 0,
    status text NOT NULL CHECK (status IN ('ready','running','retry','done','dead')),
    provider_request_id text,
    last_error_class text,
    last_error_detail text,
    PRIMARY KEY (tenant_id,id),
    FOREIGN KEY (tenant_id,connection_id) REFERENCES connector_connections(tenant_id,id),
    UNIQUE (tenant_id,connection_id,operation,idempotency_key)
);

CREATE TABLE connector_object_links (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    connection_id uuid NOT NULL,
    resource_kind text NOT NULL,
    local_id uuid NOT NULL,
    remote_id text NOT NULL,
    remote_revision text,
    last_applied_at timestamptz NOT NULL,
    PRIMARY KEY (tenant_id,id),
    FOREIGN KEY (tenant_id,connection_id) REFERENCES connector_connections(tenant_id,id),
    UNIQUE (tenant_id,connection_id,resource_kind,remote_id)
);

CREATE TABLE partner_envelopes (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    connection_id uuid NOT NULL,
    client_id uuid NOT NULL,
    quote_id uuid,
    job_id uuid,
    external_envelope_id text NOT NULL,
    document_kind text NOT NULL CHECK (document_kind IN ('agreement','service_contract','change_order')),
    scope_revision integer NOT NULL CHECK (scope_revision >= 1),
    snapshot_sha256 bytea NOT NULL,
    state text NOT NULL CHECK (state IN ('draft','sent','signed','declined','void')),
    signed_artifact_ref text,
    PRIMARY KEY (tenant_id,id),
    FOREIGN KEY (tenant_id,connection_id) REFERENCES connector_connections(tenant_id,id),
    FOREIGN KEY (tenant_id,client_id) REFERENCES clients(tenant_id,id),
    FOREIGN KEY (tenant_id,quote_id) REFERENCES quotes(tenant_id,id),
    FOREIGN KEY (tenant_id,job_id) REFERENCES jobs(tenant_id,id),
    UNIQUE (tenant_id,connection_id,external_envelope_id)
);

CREATE TABLE fleet_positions (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    connection_id uuid NOT NULL,
    vehicle_key text NOT NULL,
    assigned_to uuid,
    point geography(Point,4326) NOT NULL,
    observed_at timestamptz NOT NULL,
    motion_state text NOT NULL,
    PRIMARY KEY (tenant_id,id),
    FOREIGN KEY (tenant_id,connection_id) REFERENCES connector_connections(tenant_id,id),
    FOREIGN KEY (tenant_id,assigned_to) REFERENCES members(tenant_id,id),
    UNIQUE (tenant_id,connection_id,vehicle_key,observed_at)
);

CREATE TABLE supplier_offers (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    connection_id uuid NOT NULL,
    supplier_sku text NOT NULL,
    store_key text NOT NULL,
    store_location geography(Point,4326),
    name text NOT NULL,
    specifications jsonb NOT NULL,
    on_hand numeric NOT NULL,
    unit_price_minor bigint NOT NULL,
    currency char(3) NOT NULL,
    observed_at timestamptz NOT NULL,
    PRIMARY KEY (tenant_id,id),
    FOREIGN KEY (tenant_id,connection_id) REFERENCES connector_connections(tenant_id,id),
    UNIQUE (tenant_id,connection_id,supplier_sku,store_key)
);

CREATE TABLE material_reservations (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    offer_id uuid NOT NULL,
    job_id uuid NOT NULL,
    quantity numeric NOT NULL CHECK (quantity > 0),
    remote_reservation text,
    state text NOT NULL CHECK (state IN ('pending','reserved','unavailable','released','consumed')),
    PRIMARY KEY (tenant_id,id),
    FOREIGN KEY (tenant_id,offer_id) REFERENCES supplier_offers(tenant_id,id),
    FOREIGN KEY (tenant_id,job_id) REFERENCES jobs(tenant_id,id),
    UNIQUE (tenant_id,offer_id,job_id)
);

CREATE TABLE support_cases (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    requester_id uuid NOT NULL,
    channel text NOT NULL CHECK (channel IN ('chat','email','phone','self_service')),
    queue text NOT NULL CHECK (queue IN ('standard','priority','onboarding','migration','api_specialist')),
    summary text NOT NULL,
    status text NOT NULL CHECK (status IN ('open','assigned','waiting','closed')),
    assigned_specialist uuid REFERENCES identities(id),
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id,id),
    FOREIGN KEY (tenant_id,requester_id) REFERENCES members(tenant_id,id)
);

CREATE TABLE support_grants (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    case_id uuid NOT NULL,
    authorized_by uuid NOT NULL,
    specialist_id uuid NOT NULL REFERENCES identities(id),
    allowed_actions text[] NOT NULL CHECK (cardinality(allowed_actions) > 0),
    issued_at timestamptz NOT NULL,
    expires_at timestamptz NOT NULL,
    revoked_at timestamptz,
    PRIMARY KEY (tenant_id,id),
    FOREIGN KEY (tenant_id,case_id) REFERENCES support_cases(tenant_id,id),
    FOREIGN KEY (tenant_id,authorized_by) REFERENCES members(tenant_id,id),
    CHECK (expires_at > issued_at)
);

CREATE TABLE support_access_events (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    grant_id uuid NOT NULL,
    actor_id uuid NOT NULL REFERENCES identities(id),
    event_time timestamptz NOT NULL DEFAULT now(),
    action text NOT NULL,
    subject_type text NOT NULL,
    subject_id uuid,
    outcome text NOT NULL CHECK (outcome IN ('allowed','denied')),
    PRIMARY KEY (tenant_id,id),
    FOREIGN KEY (tenant_id,grant_id) REFERENCES support_grants(tenant_id,id)
);

CREATE TABLE onboarding_sessions (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    case_id uuid NOT NULL,
    specialist_id uuid REFERENCES identities(id),
    starts_at timestamptz NOT NULL,
    minutes smallint NOT NULL CHECK (minutes > 0),
    status text NOT NULL CHECK (status IN ('scheduled','completed','canceled')),
    service text NOT NULL CHECK (service IN ('training','migration','api_tour')),
    PRIMARY KEY (tenant_id,id),
    FOREIGN KEY (tenant_id,case_id) REFERENCES support_cases(tenant_id,id)
);

CREATE TABLE assisted_imports (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    case_id uuid NOT NULL,
    source_artifact_ref text NOT NULL,
    field_mapping jsonb NOT NULL,
    staged_count integer NOT NULL DEFAULT 0,
    rejected_count integer NOT NULL DEFAULT 0,
    approved_by uuid,
    completed_at timestamptz,
    PRIMARY KEY (tenant_id,id),
    FOREIGN KEY (tenant_id,case_id) REFERENCES support_cases(tenant_id,id),
    FOREIGN KEY (tenant_id,approved_by) REFERENCES members(tenant_id,id)
);

CREATE TABLE central_units (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    location_id uuid NOT NULL REFERENCES tenants(id),
    inviter_id uuid NOT NULL,
    consented_by uuid REFERENCES identities(id),
    invitation_digest bytea UNIQUE,
    invite_expires_at timestamptz NOT NULL,
    accepted_at timestamptz,
    revoked_at timestamptz,
    name text NOT NULL,
    PRIMARY KEY (tenant_id,id),
    FOREIGN KEY (tenant_id,inviter_id) REFERENCES members(tenant_id,id),
    UNIQUE (tenant_id, location_id),
    CHECK (location_id <> tenant_id),
    CHECK (accepted_at IS NULL OR consented_by IS NOT NULL)
);

CREATE TABLE central_memberships (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    member_id uuid NOT NULL,
    invited_by uuid NOT NULL,
    last_seen_at timestamptz,
    state text NOT NULL CHECK (state IN ('invited','active','deactivated')),
    can_manage_units boolean NOT NULL DEFAULT false,
    can_view_finances boolean NOT NULL DEFAULT false,
    PRIMARY KEY (tenant_id,id),
    FOREIGN KEY (tenant_id,member_id) REFERENCES members(tenant_id,id),
    FOREIGN KEY (tenant_id,invited_by) REFERENCES members(tenant_id,id),
    UNIQUE (tenant_id,member_id)
);

CREATE TABLE central_member_units (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    membership_id uuid NOT NULL,
    unit_id uuid NOT NULL,
    PRIMARY KEY (tenant_id,id),
    FOREIGN KEY (tenant_id,membership_id) REFERENCES central_memberships(tenant_id,id),
    FOREIGN KEY (tenant_id,unit_id) REFERENCES central_units(tenant_id,id),
    UNIQUE (tenant_id,membership_id,unit_id)
);

CREATE TABLE central_facts (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    unit_id uuid NOT NULL,
    source_event uuid NOT NULL,
    fact_kind text NOT NULL CHECK (fact_kind IN ('lead','quote','job','invoice','payment','refund','campaign','review')),
    source_record uuid NOT NULL,
    source_version bigint NOT NULL CHECK (source_version > 0),
    occurred_at timestamptz NOT NULL,
    business_date date NOT NULL,
    currency char(3),
    pretax_minor bigint,
    tax_minor bigint,
    tip_minor bigint,
    status text,
    dimensions jsonb NOT NULL,
    PRIMARY KEY (tenant_id,id),
    FOREIGN KEY (tenant_id,unit_id) REFERENCES central_units(tenant_id,id),
    UNIQUE (tenant_id,unit_id,source_event),
    UNIQUE (tenant_id,unit_id,fact_kind,source_record,source_version)
);

CREATE TABLE royalty_rules (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    name text NOT NULL,
    revision integer NOT NULL CHECK (revision > 0),
    basis text NOT NULL CHECK (basis IN ('payments','issued_invoices','paid_invoices')),
    rate numeric(7,6) NOT NULL CHECK (rate BETWEEN 0 AND 1),
    effective_from date NOT NULL,
    effective_until date,
    changed_by uuid NOT NULL,
    PRIMARY KEY (tenant_id,id),
    FOREIGN KEY (tenant_id,changed_by) REFERENCES members(tenant_id,id),
    UNIQUE (tenant_id,name,revision),
    CHECK (effective_until IS NULL OR effective_until > effective_from)
);

CREATE TABLE royalty_assignments (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    rule_id uuid NOT NULL,
    unit_id uuid NOT NULL,
    PRIMARY KEY (tenant_id,id),
    FOREIGN KEY (tenant_id,rule_id) REFERENCES royalty_rules(tenant_id,id),
    FOREIGN KEY (tenant_id,unit_id) REFERENCES central_units(tenant_id,id),
    UNIQUE (tenant_id,rule_id,unit_id)
);

CREATE TABLE royalty_statements (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    unit_id uuid NOT NULL,
    period_from date NOT NULL,
    period_to date NOT NULL,
    calculated_at timestamptz NOT NULL,
    currency char(3) NOT NULL,
    as_of_event timestamptz NOT NULL,
    calculation_version integer NOT NULL,
    PRIMARY KEY (tenant_id,id),
    FOREIGN KEY (tenant_id,unit_id) REFERENCES central_units(tenant_id,id),
    CHECK (period_to > period_from),
    UNIQUE (tenant_id,unit_id,period_from,period_to,currency,calculation_version)
);

CREATE TABLE royalty_lines (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    statement_id uuid NOT NULL,
    assignment_id uuid NOT NULL,
    fact_id uuid NOT NULL,
    basis_minor bigint NOT NULL,
    royalty_minor bigint NOT NULL,
    PRIMARY KEY (tenant_id,id),
    FOREIGN KEY (tenant_id,statement_id) REFERENCES royalty_statements(tenant_id,id),
    FOREIGN KEY (tenant_id,assignment_id) REFERENCES royalty_assignments(tenant_id,id),
    FOREIGN KEY (tenant_id,fact_id) REFERENCES central_facts(tenant_id,id),
    UNIQUE (tenant_id,statement_id,assignment_id,fact_id)
);

CREATE INDEX central_fact_lookup ON central_facts(tenant_id,unit_id,fact_kind,business_date);
CREATE INDEX connector_work_due ON connector_jobs(run_at) WHERE status IN ('ready','retry');
CREATE INDEX webhook_due ON webhook_deliveries(available_at) WHERE status IN ('queued','retry');
CREATE INDEX fleet_latest ON fleet_positions(tenant_id,connection_id,vehicle_key,observed_at DESC);
CREATE INDEX supplier_stores_gist ON supplier_offers USING gist(store_location);
CREATE INDEX report_snapshot_history ON report_snapshots(tenant_id,revision_id,as_of DESC);
CREATE UNIQUE INDEX single_qbo_realm ON connector_connections(provider_key,external_account,mode)
    WHERE provider_key = 'quickbooks' AND status <> 'disconnected';

CREATE TABLE property_equipment (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    property_id uuid NOT NULL,
    catalog_item_id uuid,
    manufacturer text,
    model text NOT NULL,
    serial_number text NOT NULL,
    installed_on date,
    warranty_expires_on date,
    retired_on date,
    PRIMARY KEY (tenant_id,id),
    FOREIGN KEY (tenant_id,property_id) REFERENCES properties(tenant_id,id),
    FOREIGN KEY (tenant_id,catalog_item_id) REFERENCES catalog_items(tenant_id,id),
    UNIQUE (tenant_id,property_id,serial_number),
    CHECK (retired_on IS NULL OR retired_on >= installed_on)
);

CREATE TABLE equipment_history (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    equipment_id uuid NOT NULL,
    visit_id uuid,
    job_id uuid,
    performed_on date NOT NULL,
    technician_id uuid,
    event_kind text NOT NULL CHECK (event_kind IN ('installed','inspection','maintenance','repair','retired')),
    description text NOT NULL,
    next_service_on date,
    PRIMARY KEY (tenant_id,id),
    FOREIGN KEY (tenant_id,equipment_id) REFERENCES property_equipment(tenant_id,id),
    FOREIGN KEY (tenant_id,visit_id) REFERENCES visits(tenant_id,id),
    FOREIGN KEY (tenant_id,job_id) REFERENCES jobs(tenant_id,id),
    FOREIGN KEY (tenant_id,technician_id) REFERENCES members(tenant_id,id)
);

CREATE TABLE membership_offers (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    code text NOT NULL,
    revision integer NOT NULL CHECK (revision >= 1),
    name text NOT NULL,
    renewal_period interval NOT NULL CHECK (renewal_period > interval '0'),
    currency char(3) NOT NULL,
    fee_minor bigint NOT NULL CHECK (fee_minor >= 0),
    PRIMARY KEY (tenant_id,id),
    UNIQUE (tenant_id,code,revision)
);

CREATE TABLE membership_benefits (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    offer_id uuid NOT NULL,
    service_id uuid NOT NULL,
    included_quantity numeric NOT NULL CHECK (included_quantity >= 0),
    discount_basis_points integer NOT NULL CHECK (discount_basis_points BETWEEN 0 AND 10000),
    PRIMARY KEY (tenant_id,id),
    FOREIGN KEY (tenant_id,offer_id) REFERENCES membership_offers(tenant_id,id),
    FOREIGN KEY (tenant_id,service_id) REFERENCES services(tenant_id,id),
    UNIQUE (tenant_id,offer_id,service_id)
);

CREATE TABLE service_memberships (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    client_id uuid NOT NULL,
    offer_id uuid NOT NULL,
    starts_on date NOT NULL,
    renews_on date NOT NULL,
    auto_renew boolean NOT NULL DEFAULT false,
    state text NOT NULL CHECK (state IN ('active','expired','canceled')),
    PRIMARY KEY (tenant_id,id),
    FOREIGN KEY (tenant_id,client_id) REFERENCES clients(tenant_id,id),
    FOREIGN KEY (tenant_id,offer_id) REFERENCES membership_offers(tenant_id,id),
    CHECK (renews_on > starts_on)
);

CREATE TABLE membership_properties (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    membership_id uuid NOT NULL,
    property_id uuid NOT NULL,
    PRIMARY KEY (tenant_id,id),
    FOREIGN KEY (tenant_id,membership_id) REFERENCES service_memberships(tenant_id,id),
    FOREIGN KEY (tenant_id,property_id) REFERENCES properties(tenant_id,id),
    UNIQUE (tenant_id,membership_id,property_id)
);

CREATE TABLE membership_redemptions (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    membership_id uuid NOT NULL,
    benefit_id uuid NOT NULL,
    visit_id uuid NOT NULL,
    quantity numeric NOT NULL CHECK (quantity > 0),
    period_start date NOT NULL,
    PRIMARY KEY (tenant_id,id),
    FOREIGN KEY (tenant_id,membership_id) REFERENCES service_memberships(tenant_id,id),
    FOREIGN KEY (tenant_id,benefit_id) REFERENCES membership_benefits(tenant_id,id),
    FOREIGN KEY (tenant_id,visit_id) REFERENCES visits(tenant_id,id),
    UNIQUE (tenant_id,membership_id,benefit_id,visit_id)
);

CREATE TABLE purchase_orders (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    number text NOT NULL,
    connection_id uuid,
    supplier_ref text NOT NULL,
    job_id uuid,
    currency char(3) NOT NULL,
    status text NOT NULL CHECK (status IN ('draft','sent','partially_received','received','canceled')),
    created_by uuid NOT NULL,
    PRIMARY KEY (tenant_id,id),
    FOREIGN KEY (tenant_id,connection_id) REFERENCES connector_connections(tenant_id,id),
    FOREIGN KEY (tenant_id,job_id) REFERENCES jobs(tenant_id,id),
    FOREIGN KEY (tenant_id,created_by) REFERENCES members(tenant_id,id),
    UNIQUE (tenant_id,number)
);

CREATE TABLE purchase_order_lines (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    order_id uuid NOT NULL,
    offer_id uuid,
    catalog_item_id uuid,
    description text NOT NULL,
    quantity numeric NOT NULL CHECK (quantity > 0),
    unit_cost_minor bigint NOT NULL CHECK (unit_cost_minor >= 0),
    PRIMARY KEY (tenant_id,id),
    FOREIGN KEY (tenant_id,order_id) REFERENCES purchase_orders(tenant_id,id),
    FOREIGN KEY (tenant_id,offer_id) REFERENCES supplier_offers(tenant_id,id),
    FOREIGN KEY (tenant_id,catalog_item_id) REFERENCES catalog_items(tenant_id,id)
);

CREATE TABLE stock_receipts (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    line_id uuid NOT NULL,
    received_at timestamptz NOT NULL,
    quantity numeric NOT NULL CHECK (quantity > 0),
    recorded_by uuid NOT NULL,
    external_receipt_key text NOT NULL,
    expense_id uuid,
    PRIMARY KEY (tenant_id,id),
    FOREIGN KEY (tenant_id,line_id) REFERENCES purchase_order_lines(tenant_id,id),
    FOREIGN KEY (tenant_id,recorded_by) REFERENCES members(tenant_id,id),
    FOREIGN KEY (tenant_id,expense_id) REFERENCES expenses(tenant_id,id),
    UNIQUE (tenant_id,line_id,external_receipt_key)
);

-- Positive changes recognize a basis once. Corrections arrive as signed compensating facts.
CREATE TABLE royalty_basis_events (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    fact_id uuid NOT NULL,
    unit_id uuid NOT NULL,
    basis text NOT NULL CHECK (basis IN ('payments','issued_invoices','paid_invoices')),
    recognition_key text NOT NULL,
    recognized_on date NOT NULL,
    currency char(3) NOT NULL,
    pretax_minor bigint NOT NULL,
    PRIMARY KEY (tenant_id,id),
    FOREIGN KEY (tenant_id,fact_id) REFERENCES central_facts(tenant_id,id),
    FOREIGN KEY (tenant_id,unit_id) REFERENCES central_units(tenant_id,id),
    UNIQUE (tenant_id,unit_id,basis,recognition_key)
);
ALTER TABLE royalty_lines ADD COLUMN basis_event_id uuid NOT NULL;
ALTER TABLE royalty_lines ADD FOREIGN KEY (tenant_id,basis_event_id) REFERENCES royalty_basis_events(tenant_id,id);
CREATE UNIQUE INDEX accounting_qbo_per_business ON accounting_connections(account_ref)
    WHERE active AND provider='qbo';

CREATE FUNCTION verify_royalty_basis() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE source central_facts;
BEGIN
    SELECT * INTO STRICT source FROM central_facts WHERE tenant_id=NEW.tenant_id AND id=NEW.fact_id;
    IF source.unit_id <> NEW.unit_id OR source.currency IS DISTINCT FROM NEW.currency
       OR source.pretax_minor IS DISTINCT FROM NEW.pretax_minor
       OR (NEW.basis = 'payments' AND source.fact_kind NOT IN ('payment','refund'))
       OR (NEW.basis <> 'payments' AND source.fact_kind <> 'invoice')
       OR (NEW.basis = 'paid_invoices' AND source.status NOT IN ('paid','reopened','void'))
       OR (NEW.basis = 'paid_invoices' AND source.status IS NULL)
    THEN RAISE EXCEPTION 'Royalty event must match its originating financial fact' USING ERRCODE='23514'; END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER royalty_basis_source BEFORE INSERT ON royalty_basis_events
FOR EACH ROW EXECUTE FUNCTION verify_royalty_basis();

CREATE FUNCTION price_royalty_line() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    statement royalty_statements;
    assignment royalty_assignments;
    rule royalty_rules;
    basis_event royalty_basis_events;
BEGIN
    SELECT * INTO STRICT statement FROM royalty_statements WHERE tenant_id=NEW.tenant_id AND id=NEW.statement_id;
    SELECT * INTO STRICT assignment FROM royalty_assignments WHERE tenant_id=NEW.tenant_id AND id=NEW.assignment_id;
    SELECT * INTO STRICT rule FROM royalty_rules WHERE tenant_id=NEW.tenant_id AND id=assignment.rule_id;
    SELECT * INTO STRICT basis_event FROM royalty_basis_events WHERE tenant_id=NEW.tenant_id AND id=NEW.basis_event_id;
    IF assignment.unit_id <> statement.unit_id OR basis_event.unit_id <> statement.unit_id
        OR rule.basis <> basis_event.basis OR basis_event.currency <> statement.currency
        OR basis_event.recognized_on < statement.period_from OR basis_event.recognized_on >= statement.period_to
        OR basis_event.recognized_on < rule.effective_from OR basis_event.recognized_on >= rule.effective_until
        OR NOT EXISTS (SELECT FROM central_facts f WHERE f.tenant_id=NEW.tenant_id AND f.id=basis_event.fact_id AND f.occurred_at <= statement.as_of_event)
    THEN RAISE EXCEPTION 'Rule, unit, currency, basis or period mismatch' USING ERRCODE='23514'; END IF;
    NEW.fact_id := basis_event.fact_id;
    NEW.basis_minor := basis_event.pretax_minor;
    NEW.royalty_minor := round(NEW.basis_minor * rule.rate)::bigint;
    RETURN NEW;
END $$;
CREATE TRIGGER derive_royalty_line BEFORE INSERT ON royalty_lines FOR EACH ROW EXECUTE FUNCTION price_royalty_line();

CREATE FUNCTION check_support_grant_authority() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    PERFORM 1 FROM members WHERE tenant_id=NEW.tenant_id AND id=NEW.authorized_by
        AND state='active' AND role_key IN ('admin','owner') FOR SHARE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Active administrator consent required' USING ERRCODE='42501'; END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER support_authorizer BEFORE INSERT ON support_grants FOR EACH ROW EXECUTE FUNCTION check_support_grant_authority();
CREATE FUNCTION validate_support_access_event() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    NEW.event_time := clock_timestamp();
    IF NEW.outcome='allowed' THEN
        PERFORM 1 FROM support_grants g WHERE g.tenant_id=NEW.tenant_id AND g.id=NEW.grant_id
            AND g.specialist_id=NEW.actor_id AND NEW.action=ANY(g.allowed_actions)
            AND g.issued_at <= NEW.event_time AND g.expires_at > NEW.event_time AND g.revoked_at IS NULL FOR SHARE;
        IF NOT FOUND THEN RAISE EXCEPTION 'No current troubleshooting grant for this actor and action' USING ERRCODE='42501'; END IF;
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER support_access_check BEFORE INSERT ON support_access_events FOR EACH ROW EXECUTE FUNCTION validate_support_access_event();
CREATE FUNCTION prohibit_platform_history_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION '% is append only', TG_TABLE_NAME USING ERRCODE='55000';
END $$;
CREATE TRIGGER support_audit_immutable BEFORE UPDATE OR DELETE ON support_access_events FOR EACH ROW EXECUTE FUNCTION prohibit_platform_history_change();
CREATE TRIGGER basis_event_immutable BEFORE UPDATE OR DELETE ON royalty_basis_events FOR EACH ROW EXECUTE FUNCTION prohibit_platform_history_change();
CREATE TRIGGER royalty_line_immutable BEFORE UPDATE OR DELETE ON royalty_lines FOR EACH ROW EXECUTE FUNCTION prohibit_platform_history_change();
CREATE TRIGGER royalty_rule_version_immutable BEFORE UPDATE OR DELETE ON royalty_rules FOR EACH ROW EXECUTE FUNCTION prohibit_platform_history_change();
CREATE TRIGGER central_fact_immutable BEFORE UPDATE OR DELETE ON central_facts FOR EACH ROW EXECUTE FUNCTION prohibit_platform_history_change();

CREATE FUNCTION revoke_member_connections() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE successor uuid;
BEGIN
    IF NEW.state='deactivated' AND OLD.state IS DISTINCT FROM NEW.state THEN
        UPDATE oauth_grants SET revoked_at=now(), revocation_reason='member_deactivated'
        WHERE tenant_id=NEW.tenant_id AND member_id=NEW.id AND revoked_at IS NULL;
        UPDATE oauth_tokens SET revoked_at=now() WHERE tenant_id=NEW.tenant_id AND revoked_at IS NULL
        AND grant_id IN (SELECT id FROM oauth_grants WHERE tenant_id=NEW.tenant_id AND member_id=NEW.id);
        UPDATE connector_connections SET status='disconnected',credential_vault_ref=NULL
        WHERE tenant_id=NEW.tenant_id AND member_id=NEW.id;
        UPDATE support_grants SET revoked_at=now()
        WHERE tenant_id=NEW.tenant_id AND authorized_by=NEW.id AND revoked_at IS NULL;
        IF EXISTS (SELECT FROM custom_reports WHERE tenant_id=NEW.tenant_id AND owner_id=NEW.id) THEN
            SELECT id INTO successor FROM members WHERE tenant_id=NEW.tenant_id AND state='active'
            AND role_key IN ('owner','admin') ORDER BY (role_key='owner') DESC, id LIMIT 1 FOR UPDATE;
            IF successor IS NULL THEN RAISE EXCEPTION 'Assign an active administrator before removing the report owner'
                USING ERRCODE='23514'; END IF;
            UPDATE custom_reports SET owner_id=successor WHERE tenant_id=NEW.tenant_id AND owner_id=NEW.id;
        END IF;
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER revoke_member_apps AFTER UPDATE OF state ON members FOR EACH ROW EXECUTE FUNCTION revoke_member_connections();
CREATE FUNCTION check_connection_principal() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    PERFORM 1 FROM members WHERE tenant_id=NEW.tenant_id AND id=NEW.member_id AND state='active' FOR SHARE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Connection requires an active member' USING ERRCODE='42501'; END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER oauth_principal BEFORE INSERT ON oauth_grants FOR EACH ROW EXECUTE FUNCTION check_connection_principal();
CREATE TRIGGER connector_principal BEFORE INSERT ON connector_connections FOR EACH ROW EXECUTE FUNCTION check_connection_principal();

-- The consent and mint paths lock the same grant row as deactivation.
CREATE FUNCTION verify_app_scopes() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    PERFORM 1 FROM oauth_apps WHERE id=NEW.app_id AND visibility <> 'suspended'
      AND NEW.scopes <@ allowed_scopes FOR SHARE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Requested scopes exceed the active application registration'
        USING ERRCODE='42501'; END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER oauth_scope_check BEFORE INSERT OR UPDATE OF app_id,scopes ON oauth_grants
FOR EACH ROW EXECUTE FUNCTION verify_app_scopes();

CREATE FUNCTION require_live_oauth_grant() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    PERFORM 1 FROM oauth_grants WHERE tenant_id=NEW.tenant_id AND id=NEW.grant_id AND revoked_at IS NULL FOR SHARE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Grant is no longer active' USING ERRCODE='42501'; END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER validate_oauth_token_grant BEFORE INSERT ON oauth_tokens FOR EACH ROW EXECUTE FUNCTION require_live_oauth_grant();
CREATE TRIGGER validate_oauth_code_grant BEFORE INSERT ON oauth_codes FOR EACH ROW EXECUTE FUNCTION require_live_oauth_grant();
