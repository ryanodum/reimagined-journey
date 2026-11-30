-- Areas 01–05. All money columns in minor currency units unless named rate.

CREATE TABLE lead_sources (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    name text NOT NULL,
    slot smallint NOT NULL CHECK (slot BETWEEN 1 AND 100),
    origin text NOT NULL CHECK (origin IN ('default','custom','integration')),
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, slot),
    UNIQUE (tenant_id, name)
);

CREATE TABLE clients (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    display_name text NOT NULL CHECK (btrim(display_name) <> ''),
    kind text NOT NULL CHECK (kind IN ('person','company')),
    lifecycle text NOT NULL DEFAULT 'lead' CHECK (lifecycle IN ('lead','client')),
    converted_at timestamptz,
    archived_at timestamptz,
    merged_into uuid,
    lead_source_id uuid,
    billing_address jsonb,
    locale text NOT NULL DEFAULT 'en',
    created_at timestamptz NOT NULL DEFAULT now(),
    revision bigint NOT NULL DEFAULT 1 CHECK (revision > 0),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, lead_source_id) REFERENCES lead_sources(tenant_id, id),
    FOREIGN KEY (tenant_id, merged_into) REFERENCES clients(tenant_id, id),
    CHECK (merged_into IS DISTINCT FROM id),
    CHECK ((lifecycle = 'client') = (converted_at IS NOT NULL))
);

CREATE INDEX clients_directory_idx ON clients (tenant_id, lower(display_name), id) WHERE archived_at IS NULL;

CREATE FUNCTION preserve_client_conversion() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF OLD.converted_at IS NOT NULL AND NEW.converted_at IS DISTINCT FROM OLD.converted_at THEN
        RAISE EXCEPTION 'Converted clients retain their original conversion time';
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER clients_conversion_guard BEFORE UPDATE ON clients
FOR EACH ROW EXECUTE FUNCTION preserve_client_conversion();

CREATE TABLE properties (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    client_id uuid NOT NULL,
    label text,
    address_line text NOT NULL,
    city text NOT NULL,
    region text,
    postal_code text,
    country_code char(2) NOT NULL,
    location geography(Point,4326),
    place_reference text,
    pin_adjusted boolean NOT NULL DEFAULT false,
    merged_into uuid,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, client_id) REFERENCES clients(tenant_id, id),
    UNIQUE (tenant_id, client_id, id),
    FOREIGN KEY (tenant_id, client_id, merged_into) REFERENCES properties(tenant_id, client_id, id),
    CHECK (merged_into IS DISTINCT FROM id)
);

CREATE INDEX properties_location_gist ON properties USING gist(location);

CREATE TABLE contacts (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    client_id uuid NOT NULL,
    display_name text NOT NULL,
    role_label text,
    billing_contact boolean NOT NULL DEFAULT false,
    hub_access boolean NOT NULL DEFAULT false,
    communication_preferences jsonb NOT NULL DEFAULT '{}'::jsonb,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, client_id) REFERENCES clients(tenant_id, id),
    UNIQUE (tenant_id, client_id, id)
);

CREATE TABLE contact_methods (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    contact_id uuid NOT NULL,
    kind text NOT NULL CHECK (kind IN ('email','phone')),
    label text,
    normalized_value text NOT NULL,
    is_primary boolean NOT NULL DEFAULT false,
    verified_at timestamptz,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, contact_id) REFERENCES contacts(tenant_id, id),
    UNIQUE (tenant_id, contact_id, kind, normalized_value)
);

CREATE UNIQUE INDEX contact_method_primary ON contact_methods (tenant_id, contact_id, kind) WHERE is_primary;
CREATE INDEX contact_methods_lookup ON contact_methods (tenant_id, kind, normalized_value);

CREATE TABLE property_contacts (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    client_id uuid NOT NULL,
    property_id uuid NOT NULL,
    contact_id uuid NOT NULL,
    billing_contact boolean NOT NULL DEFAULT false,
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, property_id, contact_id),
    FOREIGN KEY (tenant_id, client_id, property_id) REFERENCES properties(tenant_id, client_id, id),
    FOREIGN KEY (tenant_id, client_id, contact_id) REFERENCES contacts(tenant_id, client_id, id)
);

CREATE TABLE client_attributions (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    client_id uuid NOT NULL,
    lead_source_id uuid,
    source_locked boolean NOT NULL DEFAULT false,
    utm_source text,
    utm_medium text,
    utm_campaign text,
    utm_term text,
    utm_content text,
    captured_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, client_id) REFERENCES clients(tenant_id, id),
    FOREIGN KEY (tenant_id, lead_source_id) REFERENCES lead_sources(tenant_id, id)
);

CREATE TABLE client_tags (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    label text NOT NULL,
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, label)
);

CREATE TABLE client_tag_assignments (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    client_id uuid NOT NULL,
    tag_id uuid NOT NULL,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, client_id) REFERENCES clients(tenant_id, id),
    FOREIGN KEY (tenant_id, tag_id) REFERENCES client_tags(tenant_id, id),
    UNIQUE (tenant_id, client_id, tag_id)
);

CREATE TABLE crm_merges (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    entity_kind text NOT NULL CHECK (entity_kind IN ('client','property')),
    primary_client_id uuid NOT NULL,
    secondary_client_id uuid NOT NULL,
    primary_property_id uuid,
    secondary_property_id uuid,
    actor_id uuid NOT NULL,
    completed_at timestamptz NOT NULL DEFAULT now(),
    external_cleanup jsonb NOT NULL DEFAULT '[]'::jsonb,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, primary_client_id) REFERENCES clients(tenant_id, id),
    FOREIGN KEY (tenant_id, secondary_client_id) REFERENCES clients(tenant_id, id),
    FOREIGN KEY (tenant_id, actor_id) REFERENCES members(tenant_id, id),
    FOREIGN KEY (tenant_id, primary_client_id, primary_property_id) REFERENCES properties(tenant_id, client_id, id),
    FOREIGN KEY (tenant_id, secondary_client_id, secondary_property_id) REFERENCES properties(tenant_id, client_id, id),
    CHECK ((entity_kind = 'client' AND primary_client_id <> secondary_client_id AND primary_property_id IS NULL AND secondary_property_id IS NULL)
        OR (entity_kind = 'property' AND primary_client_id = secondary_client_id AND primary_property_id IS NOT NULL AND secondary_property_id IS NOT NULL AND primary_property_id <> secondary_property_id))
);

CREATE TABLE data_transfers (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    actor_id uuid NOT NULL,
    kind text NOT NULL CHECK (kind IN ('clients','quotes','invoices','portability')),
    direction text NOT NULL CHECK (direction IN ('import','export')),
    file_format text NOT NULL CHECK (file_format IN ('csv','tsv','psv','vcard','pdf','zip')),
    status text NOT NULL CHECK (status IN ('staging','validated','committed','reverted','failed','cancelled')),
    object_key text NOT NULL,
    content_sha256 bytea,
    mapping jsonb NOT NULL DEFAULT '{}'::jsonb,
    idempotency_key text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    committed_at timestamptz,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, actor_id) REFERENCES members(tenant_id, id),
    UNIQUE (tenant_id, idempotency_key)
);

CREATE TABLE data_transfer_rows (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    transfer_id uuid NOT NULL,
    row_number integer NOT NULL CHECK (row_number > 0),
    raw_values jsonb NOT NULL,
    validation_errors jsonb NOT NULL DEFAULT '[]'::jsonb,
    entity_kind text,
    entity_id uuid,
    committed_revision bigint,
    undo_values jsonb,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, transfer_id) REFERENCES data_transfers(tenant_id, id),
    UNIQUE (tenant_id, transfer_id, row_number)
);

CREATE TABLE custom_field_definitions (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    entity_kind text NOT NULL CHECK (entity_kind IN ('client','property','quote','job','invoice','member')),
    name text NOT NULL,
    field_type text NOT NULL CHECK (field_type IN ('text','numeric','area','dropdown','boolean')),
    options jsonb,
    transferable boolean NOT NULL DEFAULT false,
    client_visible boolean NOT NULL DEFAULT false,
    report_visible boolean NOT NULL DEFAULT true,
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, entity_kind, name),
    UNIQUE (tenant_id, id, entity_kind, field_type)
);

CREATE TABLE custom_field_values (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    definition_id uuid NOT NULL,
    entity_kind text NOT NULL,
    entity_id uuid NOT NULL,
    field_type text NOT NULL,
    text_value text,
    numeric_value numeric,
    boolean_value boolean,
    area_unit text,
    source_value_id uuid,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, source_value_id) REFERENCES custom_field_values(tenant_id, id),
    FOREIGN KEY (tenant_id, definition_id, entity_kind, field_type) REFERENCES custom_field_definitions(tenant_id, id, entity_kind, field_type),
    UNIQUE (tenant_id, definition_id, entity_id),
    CHECK ((field_type IN ('text','dropdown') AND text_value IS NOT NULL AND numeric_value IS NULL AND boolean_value IS NULL AND area_unit IS NULL)
        OR (field_type IN ('numeric','area') AND numeric_value IS NOT NULL AND text_value IS NULL AND boolean_value IS NULL AND (field_type = 'area') = (area_unit IS NOT NULL))
        OR (field_type = 'boolean' AND boolean_value IS NOT NULL AND numeric_value IS NULL AND text_value IS NULL AND area_unit IS NULL))
);

CREATE FUNCTION retain_transferable_field() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF OLD.transferable AND NOT NEW.transferable THEN
        RAISE EXCEPTION 'Transferable custom fields must remain transferable';
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER custom_fields_transfer_guard BEFORE UPDATE ON custom_field_definitions
FOR EACH ROW EXECUTE FUNCTION retain_transferable_field();

CREATE TABLE property_insights (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    property_id uuid NOT NULL,
    provider text NOT NULL,
    external_key text,
    home_value_minor bigint CHECK (home_value_minor >= 0),
    currency char(3),
    built_year smallint,
    lot_area_sqm numeric CHECK (lot_area_sqm >= 0),
    research_answer text,
    as_of timestamptz NOT NULL,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, property_id) REFERENCES properties(tenant_id, id)
);

CREATE TABLE catalog_items (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    kind text NOT NULL CHECK (kind IN ('service','material','labor','assembly')),
    sku text,
    name text NOT NULL,
    description text,
    currency char(3) NOT NULL,
    unit_cost_minor bigint NOT NULL CHECK (unit_cost_minor >= 0),
    unit_price_minor bigint NOT NULL CHECK (unit_price_minor >= 0),
    markup_rate numeric CHECK (markup_rate >= 0),
    image_asset_id uuid,
    archived_at timestamptz,
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, sku)
);

CREATE TABLE assembly_components (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    assembly_id uuid NOT NULL,
    component_id uuid NOT NULL,
    quantity numeric NOT NULL CHECK (quantity > 0),
    markup_rate numeric NOT NULL CHECK (markup_rate >= 0),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, assembly_id) REFERENCES catalog_items(tenant_id, id),
    FOREIGN KEY (tenant_id, component_id) REFERENCES catalog_items(tenant_id, id),
    CHECK (assembly_id <> component_id),
    UNIQUE (tenant_id, assembly_id, component_id)
);

CREATE TABLE services (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    catalog_item_id uuid NOT NULL,
    slot smallint NOT NULL CHECK (slot BETWEEN 1 AND 100),
    duration_minutes integer NOT NULL CHECK (duration_minutes BETWEEN 15 AND 720),
    quantity_allowed boolean NOT NULL DEFAULT false,
    published boolean NOT NULL DEFAULT false,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, catalog_item_id) REFERENCES catalog_items(tenant_id, id),
    UNIQUE (tenant_id, slot),
    UNIQUE (tenant_id, catalog_item_id)
);

CREATE TABLE booking_forms (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    name text NOT NULL,
    slug text NOT NULL,
    booking_type text NOT NULL CHECK (booking_type IN ('request','assessment','service')),
    approval_required boolean NOT NULL DEFAULT true,
    status text NOT NULL CHECK (status IN ('draft','published','retired')),
    is_default boolean NOT NULL DEFAULT false,
    visible_in_hub boolean NOT NULL DEFAULT false,
    logo_asset_id uuid,
    accent_color text,
    timezone text NOT NULL,
    lead_minutes integer NOT NULL DEFAULT 0 CHECK (lead_minutes >= 0),
    slot_interval_minutes integer NOT NULL DEFAULT 15 CHECK (slot_interval_minutes > 0),
    service_area geometry(MultiPolygon,4326),
    version integer NOT NULL DEFAULT 1,
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, slug),
    CHECK (NOT is_default OR status = 'published'),
    CHECK (service_area IS NULL OR (ST_IsValid(service_area) AND NOT ST_IsEmpty(service_area)))
);

CREATE UNIQUE INDEX booking_form_default ON booking_forms (tenant_id) WHERE is_default;

CREATE TABLE booking_form_versions (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    form_id uuid NOT NULL,
    version integer NOT NULL CHECK (version > 0),
    published_at timestamptz NOT NULL DEFAULT now(),
    definition jsonb NOT NULL,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, form_id) REFERENCES booking_forms(tenant_id, id),
    UNIQUE (tenant_id, form_id, version)
);

CREATE TABLE booking_pages (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    form_id uuid NOT NULL,
    position integer NOT NULL CHECK (position >= 0),
    heading text NOT NULL,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, form_id) REFERENCES booking_forms(tenant_id, id),
    UNIQUE (tenant_id, form_id, position)
);

CREATE TABLE booking_questions (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    page_id uuid NOT NULL,
    position integer NOT NULL CHECK (position >= 0),
    label text NOT NULL,
    kind text NOT NULL CHECK (kind IN ('text','number','area','date','boolean','single','multiple','images')),
    required boolean NOT NULL DEFAULT false,
    choices text[],
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, page_id) REFERENCES booking_pages(tenant_id, id),
    UNIQUE (tenant_id, page_id, position)
);

CREATE TABLE booking_form_services (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    form_id uuid NOT NULL,
    service_id uuid NOT NULL,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, form_id) REFERENCES booking_forms(tenant_id, id),
    FOREIGN KEY (tenant_id, service_id) REFERENCES services(tenant_id, id),
    UNIQUE (tenant_id, form_id, service_id)
);

CREATE TABLE booking_work_windows (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    form_id uuid NOT NULL,
    member_id uuid NOT NULL,
    iso_weekday smallint NOT NULL CHECK (iso_weekday BETWEEN 1 AND 7),
    local_start time NOT NULL,
    local_end time NOT NULL,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, form_id) REFERENCES booking_forms(tenant_id, id),
    FOREIGN KEY (tenant_id, member_id) REFERENCES members(tenant_id, id),
    CHECK (local_end > local_start)
);

CREATE TABLE hub_referral_links (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    client_id uuid NOT NULL,
    opaque_code text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, client_id) REFERENCES clients(tenant_id, id),
    UNIQUE (tenant_id, opaque_code),
    UNIQUE (tenant_id, client_id)
);

CREATE TABLE requests (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    client_id uuid NOT NULL,
    property_id uuid,
    form_id uuid,
    form_version integer,
    referral_link_id uuid,
    origin text NOT NULL CHECK (origin IN ('staff','public_form','portal','receptionist','integration')),
    status text NOT NULL CHECK (status IN ('new','pending_assessment','scheduled','assessed','converted','declined','archived')),
    summary text NOT NULL,
    answers jsonb NOT NULL DEFAULT '{}'::jsonb,
    submission_key text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, client_id) REFERENCES clients(tenant_id, id),
    FOREIGN KEY (tenant_id, referral_link_id) REFERENCES hub_referral_links(tenant_id, id),
    FOREIGN KEY (tenant_id, client_id, property_id) REFERENCES properties(tenant_id, client_id, id),
    FOREIGN KEY (tenant_id, form_id, form_version) REFERENCES booking_form_versions(tenant_id, form_id, version),
    CHECK ((form_id IS NULL) = (form_version IS NULL)),
    UNIQUE (tenant_id, submission_key),
    UNIQUE (tenant_id, client_id, id)
);

CREATE TABLE request_uploads (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    request_id uuid NOT NULL,
    asset_id uuid NOT NULL,
    slot smallint NOT NULL CHECK (slot BETWEEN 1 AND 10),
    mime_type text NOT NULL CHECK (mime_type IN ('image/jpeg','image/png','image/heic','image/heif')),
    byte_count integer NOT NULL CHECK (byte_count BETWEEN 1 AND 10000000),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, request_id) REFERENCES requests(tenant_id, id),
    UNIQUE (tenant_id, request_id, slot)
);

CREATE TABLE requested_services (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    request_id uuid NOT NULL,
    service_id uuid NOT NULL,
    quantity integer NOT NULL CHECK (quantity >= 1),
    unit_duration_minutes smallint NOT NULL CHECK (unit_duration_minutes BETWEEN 15 AND 720),
    unit_price_minor bigint NOT NULL CHECK (unit_price_minor >= 0),
    currency char(3) NOT NULL,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, request_id) REFERENCES requests(tenant_id, id),
    FOREIGN KEY (tenant_id, service_id) REFERENCES services(tenant_id, id),
    UNIQUE (tenant_id, request_id, service_id)
);

CREATE TABLE assessments (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    request_id uuid NOT NULL,
    assigned_to uuid,
    starts_at timestamptz,
    ends_at timestamptz,
    status text NOT NULL CHECK (status IN ('pending','accepted','scheduled','complete','declined','cancelled')),
    notes text,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, request_id) REFERENCES requests(tenant_id, id),
    FOREIGN KEY (tenant_id, assigned_to) REFERENCES members(tenant_id, id),
    CHECK ((starts_at IS NULL) = (ends_at IS NULL)),
    CHECK (ends_at > starts_at)
);

CREATE TABLE portal_settings (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    logo_asset_id uuid,
    public_business_name text NOT NULL,
    public_contact text,
    show_quotes boolean NOT NULL DEFAULT true,
    show_invoices boolean NOT NULL DEFAULT true,
    show_visit_times boolean NOT NULL DEFAULT true,
    show_referrals boolean NOT NULL DEFAULT false,
    referral_message text,
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id)
);

CREATE TABLE portal_grants (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    client_id uuid NOT NULL,
    contact_id uuid NOT NULL,
    token_digest bytea NOT NULL,
    issued_at timestamptz NOT NULL DEFAULT now(),
    document_kind text CHECK (document_kind IN ('quote','invoice','request','appointment','receipt')),
    document_id uuid,
    revoked_at timestamptz,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, client_id, contact_id) REFERENCES contacts(tenant_id, client_id, id),
    CHECK ((document_kind IS NULL) = (document_id IS NULL)),
    UNIQUE (token_digest),
    UNIQUE (tenant_id, client_id, id)
);

CREATE TABLE portal_sessions (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    client_id uuid NOT NULL,
    grant_id uuid,
    delegate_member_id uuid,
    session_digest bytea NOT NULL,
    verified_at timestamptz NOT NULL,
    expires_at timestamptz NOT NULL,
    revoked_at timestamptz,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, client_id) REFERENCES clients(tenant_id, id),
    FOREIGN KEY (tenant_id, delegate_member_id) REFERENCES members(tenant_id, id),
    FOREIGN KEY (tenant_id, client_id, grant_id) REFERENCES portal_grants(tenant_id, client_id, id),
    CHECK (num_nonnulls(grant_id, delegate_member_id) = 1),
    CHECK (expires_at > verified_at AND expires_at <= verified_at + interval '336 hours'),
    UNIQUE (session_digest)
);

CREATE TABLE document_styles (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    quote_term text NOT NULL DEFAULT 'Quote' CHECK (quote_term IN ('Quote','Estimate')),
    logo_asset_id uuid,
    header_color text,
    header_layout text,
    footer_text text,
    contact_fields text[] NOT NULL DEFAULT '{}',
    envelope_layout boolean NOT NULL DEFAULT false,
    default_terms text,
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id)
);

CREATE TABLE quote_templates (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    slot smallint NOT NULL CHECK (slot BETWEEN 1 AND 30),
    name text NOT NULL,
    created_by uuid NOT NULL,
    definition jsonb NOT NULL,
    version integer NOT NULL DEFAULT 1,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, created_by) REFERENCES members(tenant_id, id),
    UNIQUE (tenant_id, slot)
);

CREATE TABLE quotes (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    client_id uuid NOT NULL,
    property_id uuid,
    request_id uuid,
    template_id uuid,
    salesperson_id uuid,
    quote_number text NOT NULL,
    currency char(3) NOT NULL,
    status text NOT NULL CHECK (status IN ('draft','awaiting_response','changes_requested','approved','converted','archived')),
    revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
    issued_at timestamptz,
    approved_at timestamptz,
    converted_at timestamptz,
    loss_reason text,
    terms text,
    client_message text,
    show_quantity boolean NOT NULL DEFAULT true,
    show_unit_price boolean NOT NULL DEFAULT true,
    show_line_total boolean NOT NULL DEFAULT true,
    show_total boolean NOT NULL DEFAULT true,
    signature_required boolean NOT NULL DEFAULT false,
    deposit_mode text NOT NULL DEFAULT 'none' CHECK (deposit_mode IN ('none','fixed','percent')),
    deposit_amount_minor bigint,
    deposit_bps integer,
    import_id uuid,
    reverted_at timestamptz,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, client_id) REFERENCES clients(tenant_id, id),
    FOREIGN KEY (tenant_id, template_id) REFERENCES quote_templates(tenant_id, id),
    FOREIGN KEY (tenant_id, salesperson_id) REFERENCES members(tenant_id, id),
    FOREIGN KEY (tenant_id, import_id) REFERENCES data_transfers(tenant_id, id),
    UNIQUE (tenant_id, quote_number),
    UNIQUE (tenant_id, client_id, id),
    FOREIGN KEY (tenant_id, client_id, property_id) REFERENCES properties(tenant_id, client_id, id),
    FOREIGN KEY (tenant_id, client_id, request_id) REFERENCES requests(tenant_id, client_id, id),
    CHECK ((deposit_mode = 'none' AND deposit_amount_minor IS NULL AND deposit_bps IS NULL)
        OR (deposit_mode = 'fixed' AND deposit_amount_minor IS NOT NULL AND deposit_amount_minor >= 0 AND deposit_bps IS NULL)
        OR (deposit_mode = 'percent' AND deposit_amount_minor IS NULL AND deposit_bps IS NOT NULL AND deposit_bps BETWEEN 0 AND 10000)),
    CHECK (loss_reason IS NULL OR status = 'archived')
);

CREATE TABLE quote_sections (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    quote_id uuid NOT NULL,
    position integer NOT NULL CHECK (position >= 0),
    kind text NOT NULL CHECK (kind IN ('intro','text','items','gallery','reviews','attachments')),
    title text,
    body text,
    header_asset_id uuid,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, quote_id) REFERENCES quotes(tenant_id, id),
    UNIQUE (tenant_id, quote_id, id),
    UNIQUE (tenant_id, quote_id, position)
);

CREATE TABLE quote_lines (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    quote_id uuid NOT NULL,
    section_id uuid,
    catalog_item_id uuid,
    position smallint NOT NULL CHECK (position BETWEEN 1 AND 100),
    name text NOT NULL,
    description text,
    quantity numeric NOT NULL CHECK (quantity > 0),
    unit_price_minor bigint NOT NULL CHECK (unit_price_minor >= 0),
    unit_cost_minor bigint NOT NULL CHECK (unit_cost_minor >= 0),
    markup_rate numeric CHECK (markup_rate >= 0),
    is_optional boolean NOT NULL DEFAULT false,
    is_preselected boolean NOT NULL DEFAULT false,
    is_selected boolean NOT NULL DEFAULT true,
    image_asset_id uuid,
    image_bytes integer CHECK (image_bytes BETWEEN 1 AND 100000000),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, quote_id) REFERENCES quotes(tenant_id, id),
    FOREIGN KEY (tenant_id, catalog_item_id) REFERENCES catalog_items(tenant_id, id),
    UNIQUE (tenant_id, quote_id, position),
    FOREIGN KEY (tenant_id, quote_id, section_id) REFERENCES quote_sections(tenant_id, quote_id, id),
    CHECK (is_optional OR (is_selected AND NOT is_preselected)),
    CHECK ((image_asset_id IS NULL) = (image_bytes IS NULL))
);

CREATE TABLE quote_assembly_costs (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    quote_line_id uuid NOT NULL,
    component_name text NOT NULL,
    kind text NOT NULL CHECK (kind IN ('material','labor')),
    quantity numeric NOT NULL CHECK (quantity > 0),
    unit_cost_minor bigint NOT NULL CHECK (unit_cost_minor >= 0),
    markup_rate numeric NOT NULL CHECK (markup_rate >= 0),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, quote_line_id) REFERENCES quote_lines(tenant_id, id)
);

CREATE TABLE quote_media (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    quote_id uuid NOT NULL,
    section_id uuid NOT NULL,
    asset_id uuid NOT NULL,
    kind text NOT NULL CHECK (kind IN ('gallery','attachment')),
    slot smallint NOT NULL CHECK (slot > 0),
    byte_count bigint NOT NULL CHECK (byte_count > 0),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, quote_id, section_id) REFERENCES quote_sections(tenant_id, quote_id, id),
    UNIQUE (tenant_id, quote_id, kind, slot),
    CHECK (kind <> 'gallery' OR (slot <= 10 AND byte_count < 25000000))
);

CREATE TABLE quote_review_snapshots (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    quote_id uuid NOT NULL,
    slot smallint NOT NULL CHECK (slot BETWEEN 1 AND 3),
    provider_review_key text NOT NULL,
    author text NOT NULL,
    rating smallint NOT NULL CHECK (rating BETWEEN 1 AND 5),
    review_text text NOT NULL,
    published_at timestamptz NOT NULL,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, quote_id) REFERENCES quotes(tenant_id, id),
    UNIQUE (tenant_id, quote_id, slot),
    UNIQUE (tenant_id, quote_id, provider_review_key)
);

CREATE TABLE quote_revisions (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    quote_id uuid NOT NULL,
    revision integer NOT NULL CHECK (revision > 0),
    render_input jsonb NOT NULL,
    grand_total_minor bigint NOT NULL,
    currency char(3) NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, quote_id) REFERENCES quotes(tenant_id, id),
    UNIQUE (tenant_id, quote_id, revision)
);

CREATE TABLE quote_signatures (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    quote_id uuid NOT NULL,
    revision integer NOT NULL,
    channel text NOT NULL CHECK (channel IN ('portal','on_site','staff_manual')),
    signer_name text NOT NULL,
    method text NOT NULL CHECK (method IN ('typed','drawn','manual')),
    evidence_digest bytea NOT NULL,
    evidence_object_key text NOT NULL,
    signed_pdf_key text NOT NULL,
    signed_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, quote_id, revision) REFERENCES quote_revisions(tenant_id, quote_id, revision),
    UNIQUE (tenant_id, quote_id, revision)
);

CREATE TABLE quote_change_requests (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    quote_id uuid NOT NULL,
    revision integer NOT NULL,
    contact_id uuid NOT NULL,
    client_id uuid NOT NULL,
    details text NOT NULL,
    requested_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, quote_id, revision) REFERENCES quote_revisions(tenant_id, quote_id, revision),
    FOREIGN KEY (tenant_id, client_id, quote_id) REFERENCES quotes(tenant_id, client_id, id),
    FOREIGN KEY (tenant_id, client_id, contact_id) REFERENCES contacts(tenant_id, client_id, id)
);

CREATE TABLE quote_deliveries (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    quote_id uuid NOT NULL,
    revision integer NOT NULL,
    client_id uuid NOT NULL,
    contact_id uuid NOT NULL,
    channel text NOT NULL CHECK (channel IN ('email','sms')),
    includes_pdf boolean NOT NULL DEFAULT false,
    attachment_keys text[] NOT NULL DEFAULT '{}',
    sent_at timestamptz,
    provider_message_id text,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, quote_id, revision) REFERENCES quote_revisions(tenant_id, quote_id, revision),
    FOREIGN KEY (tenant_id, client_id, quote_id) REFERENCES quotes(tenant_id, client_id, id),
    FOREIGN KEY (tenant_id, client_id, contact_id) REFERENCES contacts(tenant_id, client_id, id),
    CHECK (channel = 'email' OR (NOT includes_pdf AND cardinality(attachment_keys) = 0))
);

CREATE TABLE quote_reminders (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    delivery_id uuid NOT NULL,
    kind text NOT NULL CHECK (kind IN ('internal','client')),
    sequence smallint NOT NULL CHECK (sequence BETWEEN 1 AND 2),
    delay_days integer NOT NULL CHECK (delay_days BETWEEN 0 AND 90),
    due_at timestamptz NOT NULL,
    state text NOT NULL CHECK (state IN ('scheduled','sent','skipped','cancelled')),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, delivery_id) REFERENCES quote_deliveries(tenant_id, id),
    UNIQUE (tenant_id, delivery_id, kind, sequence)
);

CREATE TABLE pipeline_stages (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    label text NOT NULL,
    kind text NOT NULL CHECK (kind IN ('system','custom')),
    system_key text,
    position integer NOT NULL CHECK (position >= 0),
    custom_slot smallint CHECK (custom_slot BETWEEN 1 AND 25),
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, position),
    UNIQUE (tenant_id, custom_slot),
    UNIQUE (tenant_id, system_key),
    CHECK ((kind = 'system' AND system_key IS NOT NULL AND custom_slot IS NULL) OR (kind = 'custom' AND system_key IS NULL AND custom_slot IS NOT NULL))
);

CREATE TABLE pipeline_opportunities (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    client_id uuid NOT NULL,
    request_id uuid,
    quote_id uuid,
    stage_id uuid NOT NULL,
    salesperson_id uuid,
    title text NOT NULL,
    value_minor bigint CHECK (value_minor >= 0),
    currency char(3),
    outcome text CHECK (outcome IN ('won','lost')),
    loss_reason text,
    last_activity_at timestamptz NOT NULL DEFAULT now(),
    created_at timestamptz NOT NULL DEFAULT now(),
    closed_at timestamptz,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, client_id) REFERENCES clients(tenant_id, id),
    FOREIGN KEY (tenant_id, stage_id) REFERENCES pipeline_stages(tenant_id, id),
    FOREIGN KEY (tenant_id, salesperson_id) REFERENCES members(tenant_id, id),
    FOREIGN KEY (tenant_id, client_id, request_id) REFERENCES requests(tenant_id, client_id, id),
    FOREIGN KEY (tenant_id, client_id, quote_id) REFERENCES quotes(tenant_id, client_id, id),
    CHECK (num_nonnulls(request_id, quote_id) >= 1),
    CHECK ((closed_at IS NULL) = (outcome IS NULL)),
    UNIQUE (tenant_id, request_id),
    UNIQUE (tenant_id, quote_id)
);

CREATE TABLE pipeline_stage_events (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    opportunity_id uuid NOT NULL,
    from_stage_id uuid,
    to_stage_id uuid NOT NULL,
    source text NOT NULL CHECK (source IN ('drag','workflow')),
    occurred_at timestamptz NOT NULL DEFAULT now(),
    event_key text NOT NULL,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, opportunity_id) REFERENCES pipeline_opportunities(tenant_id, id),
    FOREIGN KEY (tenant_id, from_stage_id) REFERENCES pipeline_stages(tenant_id, id),
    FOREIGN KEY (tenant_id, to_stage_id) REFERENCES pipeline_stages(tenant_id, id),
    UNIQUE (tenant_id, event_key)
);

CREATE TABLE opportunity_tasks (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    opportunity_id uuid NOT NULL,
    owner_id uuid,
    title text NOT NULL,
    due_at timestamptz,
    completed boolean NOT NULL DEFAULT false,
    slot smallint NOT NULL CHECK (slot BETWEEN 1 AND 5),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, opportunity_id) REFERENCES pipeline_opportunities(tenant_id, id),
    FOREIGN KEY (tenant_id, owner_id) REFERENCES members(tenant_id, id),
    UNIQUE (tenant_id, opportunity_id, completed, slot)
);

CREATE INDEX pipeline_board ON pipeline_opportunities (tenant_id, stage_id, last_activity_at);
CREATE INDEX requests_client_timeline ON requests (tenant_id, client_id, created_at DESC, id);
CREATE INDEX quotes_seller_conversion ON quotes (tenant_id, salesperson_id, issued_at) WHERE issued_at IS NOT NULL;

-- A sealed quote revision is the source for its hosted quote, PDF, and signature.
CREATE FUNCTION reject_document_rewrite() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION '% retains immutable issued evidence', TG_TABLE_NAME
        USING ERRCODE = '23514';
END
$$;
CREATE TRIGGER quote_revision_seal BEFORE UPDATE OR DELETE ON quote_revisions
FOR EACH ROW EXECUTE FUNCTION reject_document_rewrite();
CREATE TRIGGER quote_signature_seal BEFORE UPDATE OR DELETE ON quote_signatures
FOR EACH ROW EXECUTE FUNCTION reject_document_rewrite();
CREATE TRIGGER form_version_seal BEFORE UPDATE OR DELETE ON booking_form_versions
FOR EACH ROW EXECUTE FUNCTION reject_document_rewrite();

CREATE FUNCTION validate_quote_transition() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.status = OLD.status THEN RETURN NEW; END IF;
    IF NOT (
        (OLD.status = 'draft' AND NEW.status IN ('awaiting_response','approved','archived'))
        OR (OLD.status = 'awaiting_response' AND NEW.status IN ('changes_requested','approved','archived'))
        OR (OLD.status = 'changes_requested' AND NEW.status IN ('awaiting_response','approved','archived'))
        OR (OLD.status = 'approved' AND NEW.status IN ('converted','archived'))
        OR (OLD.status = 'archived' AND NEW.status = 'draft')
    ) THEN
        RAISE EXCEPTION 'Quote transition % to % is invalid', OLD.status, NEW.status USING ERRCODE = '23514';
    END IF;
    IF NEW.status IN ('approved','converted') AND NEW.signature_required AND NOT EXISTS (
        SELECT FROM quote_signatures WHERE tenant_id = NEW.tenant_id AND quote_id = NEW.id AND revision = NEW.revision
    ) THEN
        RAISE EXCEPTION 'A signature on the current quote revision is required' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER quote_status_guard BEFORE UPDATE OF status ON quotes
FOR EACH ROW EXECUTE FUNCTION validate_quote_transition();

CREATE FUNCTION validate_assembly_component() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    parent_currency char(3);
BEGIN
    SELECT currency INTO parent_currency FROM catalog_items
        WHERE tenant_id = NEW.tenant_id AND id = NEW.assembly_id AND kind = 'assembly' FOR SHARE;
    IF NOT FOUND OR NOT EXISTS (
        SELECT FROM catalog_items WHERE tenant_id = NEW.tenant_id AND id = NEW.component_id
        AND kind IN ('material','labor') AND currency = parent_currency FOR SHARE
    ) THEN
        RAISE EXCEPTION 'A service assembly requires material or labor in its currency' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER assembly_component_guard BEFORE INSERT OR UPDATE ON assembly_components
FOR EACH ROW EXECUTE FUNCTION validate_assembly_component();

CREATE FUNCTION protect_catalog_classification() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF (OLD.kind, OLD.currency) IS DISTINCT FROM (NEW.kind, NEW.currency) THEN
        RAISE EXCEPTION 'Create a new catalog item to change its classification or currency' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER stable_catalog_classification BEFORE UPDATE OF kind,currency ON catalog_items
FOR EACH ROW EXECUTE FUNCTION protect_catalog_classification();

CREATE FUNCTION validate_dropdown_choice() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.field_type = 'dropdown' AND NOT EXISTS (
        SELECT FROM custom_field_definitions WHERE tenant_id = NEW.tenant_id AND id = NEW.definition_id
        AND jsonb_typeof(options) = 'array' AND options ? NEW.text_value FOR SHARE
    ) THEN
        RAISE EXCEPTION 'Dropdown value must match a declared option' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER custom_dropdown_choice BEFORE INSERT OR UPDATE ON custom_field_values
FOR EACH ROW EXECUTE FUNCTION validate_dropdown_choice();
