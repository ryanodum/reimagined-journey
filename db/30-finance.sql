-- Amounts are signed integer minor units in the indicated ISO currency.

CREATE TABLE chart_accounts (
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    code text NOT NULL,
    name text NOT NULL,
    kind text NOT NULL CHECK (kind IN ('asset','liability','equity','income','expense')),
    cash_flow_category text CHECK (cash_flow_category IN ('operating','investing','financing','cash')),
    control_role text,
    active boolean NOT NULL DEFAULT true,
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, code),
    UNIQUE (tenant_id, control_role)
);

CREATE TABLE book_periods (
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    starts_on date NOT NULL,
    ends_on date NOT NULL CHECK (ends_on >= starts_on),
    state text NOT NULL CHECK (state IN ('open','reconciling','closed')),
    closed_at timestamptz,
    closed_by uuid,
    review_due_at timestamptz,
    CHECK ((state='closed') = (closed_at IS NOT NULL AND closed_by IS NOT NULL)),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, closed_by) REFERENCES members(tenant_id, id),
    EXCLUDE USING gist (tenant_id WITH =, daterange(starts_on, ends_on, '[]') WITH &&)
);

CREATE TABLE journal_entries (
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    document_key text NOT NULL,
    event_type text NOT NULL,
    idempotency_key text NOT NULL,
    effective_on date NOT NULL,
    currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
    memo text NOT NULL,
    reversal_of uuid,
    created_by uuid,
    created_at timestamptz NOT NULL DEFAULT now(),
    posted boolean NOT NULL DEFAULT false,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, reversal_of) REFERENCES journal_entries(tenant_id, id),
    FOREIGN KEY (tenant_id, created_by) REFERENCES members(tenant_id, id),
    UNIQUE (tenant_id, idempotency_key),
    UNIQUE (tenant_id, reversal_of)
);

CREATE TABLE journal_lines (
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    entry_id uuid NOT NULL,
    sequence smallint NOT NULL CHECK (sequence > 0),
    account_id uuid NOT NULL,
    client_id uuid,
    job_id uuid,
    debit_minor bigint NOT NULL DEFAULT 0 CHECK (debit_minor >= 0),
    credit_minor bigint NOT NULL DEFAULT 0 CHECK (credit_minor >= 0),
    CHECK ((debit_minor > 0) <> (credit_minor > 0)),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, entry_id) REFERENCES journal_entries(tenant_id, id),
    FOREIGN KEY (tenant_id, account_id) REFERENCES chart_accounts(tenant_id, id),
    FOREIGN KEY (tenant_id, client_id) REFERENCES clients(tenant_id, id),
    FOREIGN KEY (tenant_id, job_id) REFERENCES jobs(tenant_id, id),
    UNIQUE (tenant_id, entry_id, sequence)
);

CREATE INDEX journal_client_account ON journal_lines(tenant_id, client_id, account_id, entry_id);
CREATE INDEX journal_document ON journal_entries(tenant_id, document_key, effective_on);
-- New entries start open, acquire their lines, and must be sealed before COMMIT.
CREATE FUNCTION guard_journal_header() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'DELETE' OR (TG_OP = 'UPDATE' AND OLD.posted) THEN
        RAISE EXCEPTION 'sealed journals are immutable';
    END IF;
    IF TG_OP = 'INSERT' AND NEW.posted THEN
        RAISE EXCEPTION 'new entries must start open';
    END IF;
    IF TG_OP = 'UPDATE' AND (
        (OLD.tenant_id, OLD.id) IS DISTINCT FROM (NEW.tenant_id, NEW.id)
    ) THEN
        RAISE EXCEPTION 'journal identity cannot change';
    END IF;
    IF NEW.posted THEN
        -- Close also locks this tenant row before advancing the accounting cutoff.
        PERFORM 1 FROM tenants WHERE id=NEW.tenant_id FOR UPDATE;
        IF EXISTS (SELECT 1 FROM book_periods WHERE tenant_id=NEW.tenant_id
                   AND state='closed' AND NEW.effective_on BETWEEN starts_on AND ends_on) THEN
            RAISE EXCEPTION 'accounting period closed';
        END IF;
        IF NOT EXISTS (
            SELECT 1 FROM journal_lines WHERE tenant_id=NEW.tenant_id AND entry_id=NEW.id
            HAVING count(*) >= 2 AND sum(debit_minor)=sum(credit_minor)
        ) THEN RAISE EXCEPTION 'unbalanced journal'; END IF;
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER journal_header_guard BEFORE INSERT OR UPDATE OR DELETE ON journal_entries
FOR EACH ROW EXECUTE FUNCTION guard_journal_header();

CREATE FUNCTION guard_journal_line() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP <> 'INSERT' THEN RAISE EXCEPTION 'posting lines are append-only'; END IF;
    IF (SELECT posted FROM journal_entries WHERE tenant_id=NEW.tenant_id AND id=NEW.entry_id
        FOR UPDATE) IS DISTINCT FROM false THEN RAISE EXCEPTION 'entry must be open'; END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER journal_line_guard BEFORE INSERT OR UPDATE OR DELETE ON journal_lines
FOR EACH ROW EXECUTE FUNCTION guard_journal_line();

CREATE FUNCTION check_journal_sealed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM journal_entries WHERE tenant_id=NEW.tenant_id AND id=NEW.id AND posted)
    THEN RAISE EXCEPTION 'open journal at commit'; END IF;
    RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER journal_seal_check AFTER INSERT ON journal_entries DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION check_journal_sealed();

CREATE TABLE tax_profiles (
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    name text NOT NULL,
    region text NOT NULL,
    discount_order text NOT NULL CHECK (discount_order IN ('exempt_first','proportional')),
    is_default boolean NOT NULL DEFAULT false,
    retired_at timestamptz,
    PRIMARY KEY (tenant_id, id)
);

CREATE UNIQUE INDEX one_default_tax_profile ON tax_profiles(tenant_id) WHERE is_default AND retired_at IS NULL;

CREATE TABLE tax_rates (
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    name text NOT NULL,
    jurisdiction text NOT NULL,
    rate numeric(9,7) NOT NULL CHECK (rate BETWEEN 0 AND 1),
    effective_on date NOT NULL,
    retired_on date CHECK (retired_on >= effective_on),
    PRIMARY KEY (tenant_id, id)
);

CREATE TABLE tax_components (
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    tax_profile_id uuid NOT NULL,
    tax_rate_id uuid NOT NULL,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, tax_profile_id) REFERENCES tax_profiles(tenant_id, id),
    FOREIGN KEY (tenant_id, tax_rate_id) REFERENCES tax_rates(tenant_id, id),
    UNIQUE (tenant_id, tax_profile_id, tax_rate_id)
);

CREATE TABLE property_tax_settings (
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    property_id uuid NOT NULL,
    tax_profile_id uuid NOT NULL,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, property_id) REFERENCES properties(tenant_id, id),
    FOREIGN KEY (tenant_id, tax_profile_id) REFERENCES tax_profiles(tenant_id, id),
    UNIQUE (tenant_id, property_id)
);

CREATE TABLE billing_terms (
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    audience text NOT NULL CHECK (audience IN ('residential','commercial','client')),
    client_id uuid,
    name text NOT NULL,
    mode text NOT NULL CHECK (mode IN ('net','month_end')),
    net_days smallint CHECK (net_days >= 0),
    CHECK ((mode = 'net') = (net_days IS NOT NULL)),
    CHECK ((audience='client') = (client_id IS NOT NULL)),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, client_id) REFERENCES clients(tenant_id, id),
    UNIQUE NULLS NOT DISTINCT (tenant_id,audience,client_id)
);

CREATE TABLE invoice_imports (
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    file_asset_id uuid NOT NULL,
    submitted_by uuid NOT NULL,
    file_sha256 text NOT NULL,
    state text NOT NULL CHECK (state IN ('validating','rejected','committed','reverted')),
    errors jsonb NOT NULL DEFAULT '[]',
    created_at timestamptz NOT NULL DEFAULT now(),
    reverted_at timestamptz,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, file_asset_id) REFERENCES media_assets(tenant_id, id),
    FOREIGN KEY (tenant_id, submitted_by) REFERENCES members(tenant_id, id)
);

CREATE TABLE progress_contracts (
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    job_id uuid NOT NULL,
    quote_id uuid,
    currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
    scope_total_minor bigint NOT NULL CHECK (scope_total_minor > 0),
    version integer NOT NULL DEFAULT 1,
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, job_id) REFERENCES jobs(tenant_id, id),
    FOREIGN KEY (tenant_id, quote_id) REFERENCES quotes(tenant_id, id),
    UNIQUE (tenant_id, job_id)
);

CREATE TABLE progress_stages (
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    contract_id uuid NOT NULL,
    sequence smallint NOT NULL CHECK (sequence >= 0),
    label text NOT NULL,
    schedule_version integer NOT NULL CHECK (schedule_version > 0),
    due_on date,
    percent_basis int CHECK (percent_basis BETWEEN 1 AND 10000),
    amount_minor bigint NOT NULL CHECK (amount_minor >= 0),
    is_deposit boolean NOT NULL DEFAULT false,
    issued_at timestamptz,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, contract_id) REFERENCES progress_contracts(tenant_id, id),
    UNIQUE (tenant_id, contract_id, sequence)
);

CREATE TABLE invoices (
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    number text NOT NULL,
    client_id uuid NOT NULL,
    property_id uuid,
    progress_stage_id uuid,
    billing_terms_id uuid,
    import_id uuid,
    state text NOT NULL CHECK (state IN ('draft','issued','paid','written_off','void','reverted')),
    currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
    issued_on date,
    due_on date,
    revision integer NOT NULL DEFAULT 1,
    tax_profile_id uuid,
    discount_order text NOT NULL DEFAULT 'exempt_first' CHECK (discount_order IN ('exempt_first','proportional')),
    subtotal_minor bigint NOT NULL DEFAULT 0,
    discount_minor bigint NOT NULL DEFAULT 0 CHECK (discount_minor>=0),
    tax_minor bigint NOT NULL DEFAULT 0,
    total_minor bigint GENERATED ALWAYS AS (subtotal_minor - discount_minor + tax_minor) STORED,
    allow_card boolean NOT NULL DEFAULT true,
    allow_ach boolean NOT NULL DEFAULT false,
    allow_customer_partial boolean NOT NULL DEFAULT false,
    CHECK (progress_stage_id IS NULL OR NOT allow_customer_partial),
    CHECK (due_on >= issued_on),
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, client_id) REFERENCES clients(tenant_id, id),
    FOREIGN KEY (tenant_id, property_id) REFERENCES properties(tenant_id, id),
    FOREIGN KEY (tenant_id, progress_stage_id) REFERENCES progress_stages(tenant_id, id),
    FOREIGN KEY (tenant_id, billing_terms_id) REFERENCES billing_terms(tenant_id, id),
    FOREIGN KEY (tenant_id, import_id) REFERENCES invoice_imports(tenant_id, id),
    FOREIGN KEY (tenant_id, tax_profile_id) REFERENCES tax_profiles(tenant_id, id),
    UNIQUE (tenant_id, number),
    UNIQUE (tenant_id, progress_stage_id),
    UNIQUE (tenant_id, id, client_id, currency)
);

CREATE TABLE invoice_sources (
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    invoice_id uuid NOT NULL,
    job_id uuid NOT NULL,
    visit_id uuid,
    tax_fingerprint text NOT NULL,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, invoice_id) REFERENCES invoices(tenant_id, id),
    FOREIGN KEY (tenant_id, job_id) REFERENCES jobs(tenant_id, id),
    FOREIGN KEY (tenant_id, visit_id) REFERENCES visits(tenant_id, id),
    UNIQUE NULLS NOT DISTINCT (tenant_id, invoice_id, job_id, visit_id)
);

CREATE TABLE invoice_lines (
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    invoice_id uuid NOT NULL,
    sequence integer NOT NULL,
    description text NOT NULL,
    quantity numeric(14,4) NOT NULL CHECK (quantity > 0),
    unit_price_minor numeric(18,4) NOT NULL,
    unit_cost_minor numeric(18,4) CHECK (unit_cost_minor >= 0),
    taxable boolean NOT NULL,
    net_minor bigint NOT NULL,
    job_id uuid,
    CHECK (sequence > 0),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, invoice_id) REFERENCES invoices(tenant_id, id),
    FOREIGN KEY (tenant_id, job_id) REFERENCES jobs(tenant_id, id),
    UNIQUE (tenant_id,invoice_id,sequence),
    UNIQUE(tenant_id,id,invoice_id)
);

CREATE TABLE invoice_tax_lines (
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    invoice_id uuid NOT NULL,
    invoice_line_id uuid NOT NULL,
    rate_id uuid,
    label text NOT NULL,
    rate_snapshot numeric(9,7) NOT NULL,
    tax_base_minor bigint NOT NULL,
    tax_minor bigint NOT NULL,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, invoice_id) REFERENCES invoices(tenant_id, id),
    FOREIGN KEY (tenant_id, rate_id) REFERENCES tax_rates(tenant_id, id),
    FOREIGN KEY(tenant_id,invoice_line_id,invoice_id) REFERENCES invoice_lines(tenant_id,id,invoice_id)
);

CREATE TABLE invoice_discounts (
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    invoice_id uuid NOT NULL,
    invoice_line_id uuid,
    description text NOT NULL,
    fixed_minor bigint CHECK (fixed_minor >= 0),
    basis_points smallint CHECK (basis_points BETWEEN 0 AND 10000),
    applied_minor bigint NOT NULL CHECK (applied_minor >= 0),
    CHECK (num_nonnulls(fixed_minor,basis_points)=1),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, invoice_id) REFERENCES invoices(tenant_id, id),
    FOREIGN KEY(tenant_id,invoice_line_id,invoice_id) REFERENCES invoice_lines(tenant_id,id,invoice_id)
);

CREATE TABLE billing_reminders (
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    job_id uuid NOT NULL,
    visit_id uuid,
    due_at timestamptz NOT NULL,
    kind text NOT NULL CHECK (kind IN ('job_complete','billing_schedule')),
    occurrence_key text NOT NULL,
    invoice_id uuid,
    dismissed_at timestamptz,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, job_id) REFERENCES jobs(tenant_id, id),
    FOREIGN KEY (tenant_id, visit_id) REFERENCES visits(tenant_id, id),
    FOREIGN KEY (tenant_id, invoice_id) REFERENCES invoices(tenant_id, id),
    UNIQUE (tenant_id,occurrence_key)
);

CREATE TABLE invoice_changes (
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    invoice_id uuid NOT NULL,
    revision integer NOT NULL,
    reason text NOT NULL,
    actor_id uuid,
    entry_id uuid,
    previous_state text,
    new_state text NOT NULL,
    changed_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, invoice_id) REFERENCES invoices(tenant_id, id),
    FOREIGN KEY (tenant_id, actor_id) REFERENCES members(tenant_id, id),
    FOREIGN KEY (tenant_id, entry_id) REFERENCES journal_entries(tenant_id, id),
    UNIQUE (tenant_id,invoice_id,revision)
);

CREATE TABLE invoice_media (
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    invoice_id uuid NOT NULL,
    asset_id uuid NOT NULL,
    display_order integer NOT NULL CHECK (display_order>=0),
    caption text,
    purpose text NOT NULL CHECK (purpose IN ('published_attachment','signed_pdf','signature')),
    consented_at timestamptz,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, invoice_id) REFERENCES invoices(tenant_id, id),
    FOREIGN KEY (tenant_id, asset_id) REFERENCES media_assets(tenant_id, id),
    UNIQUE (tenant_id,invoice_id,display_order,purpose)
);

CREATE TABLE invoice_edit_views (
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    invoice_id uuid NOT NULL,
    member_id uuid NOT NULL,
    view_count integer NOT NULL CHECK(view_count>=0),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, invoice_id) REFERENCES invoices(tenant_id, id),
    FOREIGN KEY (tenant_id, member_id) REFERENCES members(tenant_id, id),
    UNIQUE (tenant_id,invoice_id,member_id)
);

CREATE TABLE invoice_deliveries (
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    invoice_id uuid NOT NULL,
    channel text NOT NULL CHECK (channel IN ('email','sms','portal','pdf','postal_label')),
    recipient_ref text NOT NULL,
    document_revision integer NOT NULL,
    include_pdf boolean NOT NULL DEFAULT false,
    batch_key uuid,
    kind text NOT NULL CHECK (kind IN ('delivery','overdue_1','overdue_2','void_notice')),
    due_at timestamptz NOT NULL,
    state text NOT NULL CHECK (state IN ('queued','sent','failed','suppressed')),
    attempt_key text NOT NULL,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, invoice_id) REFERENCES invoices(tenant_id, id),
    UNIQUE (tenant_id,attempt_key)
);

CREATE TABLE payment_gateways (
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    provider text NOT NULL CHECK (provider IN ('stripe_connect','square','authorize_net','paypal_express','stripe')),
    country text NOT NULL,
    credential_ref text NOT NULL,
    merchant_ref text NOT NULL,
    enabled boolean NOT NULL DEFAULT false,
    risk_parameters jsonb NOT NULL DEFAULT '{}',
    refund_floor_minor bigint NOT NULL DEFAULT -100000,
    PRIMARY KEY (tenant_id, id)
);

CREATE UNIQUE INDEX active_gateway_unique ON payment_gateways(tenant_id) WHERE enabled;

CREATE TABLE payment_methods (
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    client_id uuid NOT NULL,
    gateway_id uuid NOT NULL,
    type text NOT NULL CHECK (type IN ('card','us_bank_account')),
    provider_token text NOT NULL,
    last_four char(4),
    brand text,
    mandate_ref text,
    consented_at timestamptz NOT NULL,
    disabled_at timestamptz,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, client_id) REFERENCES clients(tenant_id, id),
    FOREIGN KEY (tenant_id, gateway_id) REFERENCES payment_gateways(tenant_id, id),
    UNIQUE (tenant_id,gateway_id,provider_token),
    UNIQUE (tenant_id,id,client_id)
);

CREATE TABLE autopay_instructions (
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    job_id uuid NOT NULL,
    client_id uuid NOT NULL,
    payment_method_id uuid,
    state text NOT NULL CHECK (state IN ('requested','active','paused','cancelled')),
    consent_ref text,
    request_channel text CHECK (request_channel IN ('email','sms')),
    CHECK (state <> 'active' OR (payment_method_id IS NOT NULL AND consent_ref IS NOT NULL)),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, job_id) REFERENCES jobs(tenant_id, id),
    FOREIGN KEY (tenant_id, client_id) REFERENCES clients(tenant_id, id),
    UNIQUE (tenant_id,job_id),
    FOREIGN KEY(tenant_id,payment_method_id,client_id) REFERENCES payment_methods(tenant_id,id,client_id)
);

CREATE TABLE payment_attempts (
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    client_id uuid NOT NULL,
    gateway_id uuid NOT NULL,
    method_id uuid,
    invoice_id uuid,
    quote_id uuid,
    job_id uuid,
    currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
    principal_minor bigint NOT NULL CHECK (principal_minor>0),
    tip_minor bigint NOT NULL DEFAULT 0 CHECK (tip_minor>=0),
    channel text NOT NULL CHECK (channel IN ('card','apple_pay','google_pay','ach','tap','reader','autopay')),
    state text NOT NULL CHECK (state IN ('created','requires_action','processing','failed','succeeded','cancelled')),
    idempotency_key text NOT NULL,
    gateway_intent_ref text,
    error_code text,
    retry_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, client_id) REFERENCES clients(tenant_id, id),
    FOREIGN KEY (tenant_id, gateway_id) REFERENCES payment_gateways(tenant_id, id),
    FOREIGN KEY (tenant_id, invoice_id) REFERENCES invoices(tenant_id, id),
    FOREIGN KEY (tenant_id, quote_id) REFERENCES quotes(tenant_id, id),
    FOREIGN KEY (tenant_id, job_id) REFERENCES jobs(tenant_id, id),
    UNIQUE (tenant_id,idempotency_key),
    UNIQUE (tenant_id,gateway_id,gateway_intent_ref),
    FOREIGN KEY (tenant_id,method_id,client_id) REFERENCES payment_methods(tenant_id,id,client_id)
);

CREATE TABLE payments (
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    client_id uuid NOT NULL,
    attempt_id uuid,
    currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
    principal_minor bigint NOT NULL CHECK (principal_minor >= 0),
    tip_minor bigint NOT NULL DEFAULT 0 CHECK (tip_minor >= 0),
    fee_minor bigint NOT NULL DEFAULT 0 CHECK (fee_minor >= 0),
    method text NOT NULL,
    external_ref text,
    posted_entry_id uuid NOT NULL,
    received_at timestamptz NOT NULL,
    CHECK (principal_minor+tip_minor>0),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, client_id) REFERENCES clients(tenant_id, id),
    FOREIGN KEY (tenant_id, attempt_id) REFERENCES payment_attempts(tenant_id, id),
    FOREIGN KEY (tenant_id, posted_entry_id) REFERENCES journal_entries(tenant_id, id),
    UNIQUE(tenant_id,attempt_id),
    UNIQUE(tenant_id,posted_entry_id),
    UNIQUE(tenant_id,id,client_id,currency)
);

CREATE TABLE payment_allocations (
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    payment_id uuid NOT NULL,
    invoice_id uuid NOT NULL,
    client_id uuid NOT NULL,
    currency text NOT NULL,
    amount_minor bigint NOT NULL CHECK (amount_minor>0),
    entry_id uuid NOT NULL,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, entry_id) REFERENCES journal_entries(tenant_id, id),
    UNIQUE(tenant_id,payment_id,invoice_id),
    FOREIGN KEY(tenant_id,payment_id,client_id,currency) REFERENCES payments(tenant_id,id,client_id,currency),
    FOREIGN KEY(tenant_id,invoice_id,client_id,currency) REFERENCES invoices(tenant_id,id,client_id,currency)
);

CREATE TABLE client_credits (
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    client_id uuid NOT NULL,
    payment_id uuid,
    quote_id uuid,
    kind text NOT NULL CHECK (kind IN ('deposit','overpayment','opening_credit','account_credit')),
    currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
    original_minor bigint NOT NULL CHECK (original_minor>0),
    entry_id uuid NOT NULL,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, client_id) REFERENCES clients(tenant_id, id),
    FOREIGN KEY (tenant_id, quote_id) REFERENCES quotes(tenant_id, id),
    FOREIGN KEY (tenant_id, entry_id) REFERENCES journal_entries(tenant_id, id),
    UNIQUE(tenant_id,id,client_id,currency),
    FOREIGN KEY(tenant_id,payment_id,client_id,currency) REFERENCES payments(tenant_id,id,client_id,currency)
);

CREATE TABLE credit_applications (
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    credit_id uuid NOT NULL,
    invoice_id uuid NOT NULL,
    client_id uuid NOT NULL,
    currency text NOT NULL,
    amount_minor bigint NOT NULL CHECK (amount_minor>0),
    entry_id uuid NOT NULL,
    release_entry_id uuid,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, entry_id) REFERENCES journal_entries(tenant_id, id),
    FOREIGN KEY (tenant_id, release_entry_id) REFERENCES journal_entries(tenant_id, id),
    FOREIGN KEY(tenant_id,credit_id,client_id,currency) REFERENCES client_credits(tenant_id,id,client_id,currency),
    FOREIGN KEY(tenant_id,invoice_id,client_id,currency) REFERENCES invoices(tenant_id,id,client_id,currency)
);

CREATE TABLE refunds (
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    payment_id uuid NOT NULL,
    allocation_id uuid,
    principal_minor bigint NOT NULL CHECK (principal_minor>=0),
    tip_minor bigint NOT NULL DEFAULT 0 CHECK (tip_minor>=0),
    fee_returned_minor bigint NOT NULL DEFAULT 0 CHECK (fee_returned_minor>=0),
    state text NOT NULL CHECK (state IN ('queued','submitted','settled','failed','paused')),
    provider_ref text,
    idempotency_key text NOT NULL,
    entry_id uuid,
    requested_at timestamptz NOT NULL DEFAULT now(),
    CHECK(principal_minor+tip_minor>0),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, payment_id) REFERENCES payments(tenant_id, id),
    FOREIGN KEY (tenant_id, allocation_id) REFERENCES payment_allocations(tenant_id, id),
    FOREIGN KEY (tenant_id, entry_id) REFERENCES journal_entries(tenant_id, id),
    UNIQUE(tenant_id,idempotency_key),
    UNIQUE(tenant_id,provider_ref)
);

CREATE TABLE payment_receipts (
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    payment_id uuid NOT NULL,
    refund_id uuid,
    asset_id uuid NOT NULL,
    email_to text,
    sent_at timestamptz,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, payment_id) REFERENCES payments(tenant_id, id),
    FOREIGN KEY (tenant_id, refund_id) REFERENCES refunds(tenant_id, id),
    FOREIGN KEY (tenant_id, asset_id) REFERENCES media_assets(tenant_id, id)
);

CREATE TABLE payouts (
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    gateway_id uuid NOT NULL,
    provider_ref text NOT NULL,
    speed text NOT NULL CHECK (speed IN ('standard','instant')),
    currency text NOT NULL,
    net_minor bigint NOT NULL,
    instant_fee_minor bigint NOT NULL DEFAULT 0 CHECK (instant_fee_minor>=0),
    arrival_on date,
    state text NOT NULL CHECK (state IN ('pending','in_transit','paid','failed','cancelled')),
    entry_id uuid,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, gateway_id) REFERENCES payment_gateways(tenant_id, id),
    FOREIGN KEY (tenant_id, entry_id) REFERENCES journal_entries(tenant_id, id),
    UNIQUE(tenant_id,gateway_id,provider_ref)
);

CREATE TABLE payout_components (
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    payout_id uuid NOT NULL,
    payment_id uuid,
    refund_id uuid,
    kind text NOT NULL CHECK (kind IN ('payment','tip','processor_fee','refund','dispute','instant_fee','repayment','adjustment')),
    amount_minor bigint NOT NULL,
    provider_balance_ref text NOT NULL,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, payout_id) REFERENCES payouts(tenant_id, id),
    FOREIGN KEY (tenant_id, payment_id) REFERENCES payments(tenant_id, id),
    FOREIGN KEY (tenant_id, refund_id) REFERENCES refunds(tenant_id, id),
    UNIQUE(tenant_id,provider_balance_ref,kind)
);

CREATE TABLE payment_disputes (
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    payment_id uuid NOT NULL,
    provider_ref text NOT NULL,
    state text NOT NULL CHECK (state IN ('needs_response','submitted','won','lost','withdrawn')),
    amount_minor bigint NOT NULL CHECK (amount_minor > 0),
    fee_minor bigint NOT NULL CHECK (fee_minor>=0),
    evidence_due_at timestamptz NOT NULL,
    entry_id uuid,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, payment_id) REFERENCES payments(tenant_id, id),
    FOREIGN KEY (tenant_id, entry_id) REFERENCES journal_entries(tenant_id, id),
    UNIQUE(tenant_id,provider_ref)
);

CREATE TABLE dispute_evidence (
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    dispute_id uuid NOT NULL,
    asset_id uuid NOT NULL,
    evidence_type text NOT NULL,
    submitted_at timestamptz,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, dispute_id) REFERENCES payment_disputes(tenant_id, id),
    FOREIGN KEY (tenant_id, asset_id) REFERENCES media_assets(tenant_id, id)
);

CREATE TABLE terminal_sessions (
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    attempt_id uuid NOT NULL,
    platform text NOT NULL CHECK (platform IN ('ios','android')),
    device_model text NOT NULL,
    os_version text NOT NULL,
    reader_ref text,
    sdk_session_ref text NOT NULL,
    expires_at timestamptz NOT NULL,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, attempt_id) REFERENCES payment_attempts(tenant_id, id),
    UNIQUE(tenant_id,attempt_id)
);

CREATE TABLE bank_authorizations (
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    client_id uuid NOT NULL,
    attempt_id uuid,
    method_id uuid,
    entry_mode text NOT NULL CHECK (entry_mode IN ('plaid','manual','check_scan')),
    mandate_ref text NOT NULL,
    verification_state text NOT NULL CHECK (verification_state IN ('pending','verified','failed','revoked')),
    authorized_at timestamptz NOT NULL,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, client_id) REFERENCES clients(tenant_id, id),
    FOREIGN KEY (tenant_id, attempt_id) REFERENCES payment_attempts(tenant_id, id),
    FOREIGN KEY (tenant_id,method_id,client_id) REFERENCES payment_methods(tenant_id,id,client_id)
);

CREATE TABLE expense_categories (
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    code text NOT NULL,
    name text NOT NULL,
    account_id uuid NOT NULL,
    retired_at timestamptz,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, account_id) REFERENCES chart_accounts(tenant_id, id),
    UNIQUE(tenant_id,code)
);

CREATE TABLE expense_dropboxes (
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    address_key text NOT NULL UNIQUE,
    active boolean NOT NULL DEFAULT true,
    rotated_at timestamptz,
    PRIMARY KEY (tenant_id, id)
);

CREATE TABLE ocr_submissions (
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    channel text NOT NULL CHECK (channel IN ('supplier_upload','email','mobile','job')),
    dropbox_id uuid,
    job_hint_id uuid,
    member_id uuid,
    source_key text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, dropbox_id) REFERENCES expense_dropboxes(tenant_id, id),
    FOREIGN KEY (tenant_id, job_hint_id) REFERENCES jobs(tenant_id, id),
    FOREIGN KEY (tenant_id, member_id) REFERENCES members(tenant_id, id),
    UNIQUE(tenant_id,source_key)
);

CREATE TABLE ocr_documents (
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    submission_id uuid NOT NULL,
    asset_id uuid NOT NULL,
    ordinal smallint NOT NULL CHECK (ordinal BETWEEN 1 AND 25),
    supplier text,
    invoice_reference text,
    po_reference text,
    document_date date,
    total_minor bigint,
    currency text,
    proposed_job_id uuid,
    confidence numeric(5,4) CHECK(confidence BETWEEN 0 AND 1),
    state text NOT NULL CHECK (state IN ('queued','extracted','needs_manual','approved','rejected')),
    reviewer_id uuid,
    reviewed_at timestamptz,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, submission_id) REFERENCES ocr_submissions(tenant_id, id),
    FOREIGN KEY (tenant_id, asset_id) REFERENCES media_assets(tenant_id, id),
    FOREIGN KEY (tenant_id, proposed_job_id) REFERENCES jobs(tenant_id, id),
    FOREIGN KEY (tenant_id, reviewer_id) REFERENCES members(tenant_id, id),
    UNIQUE(tenant_id,submission_id,ordinal)
);

CREATE TABLE expenses (
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    job_id uuid,
    category_id uuid NOT NULL,
    worker_id uuid,
    receipt_asset_id uuid,
    ocr_document_id uuid,
    title text NOT NULL,
    supplier text,
    amount_minor bigint NOT NULL CHECK (amount_minor<>0),
    currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
    expense_on date NOT NULL,
    reimbursable boolean NOT NULL DEFAULT false,
    paid_period_id uuid,
    cost_basis_key text,
    entry_id uuid NOT NULL,
    CHECK (NOT reimbursable OR worker_id IS NOT NULL),
    CHECK (paid_period_id IS NULL OR reimbursable),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, job_id) REFERENCES jobs(tenant_id, id),
    FOREIGN KEY (tenant_id, category_id) REFERENCES expense_categories(tenant_id, id),
    FOREIGN KEY (tenant_id, worker_id) REFERENCES members(tenant_id, id),
    FOREIGN KEY (tenant_id, receipt_asset_id) REFERENCES media_assets(tenant_id, id),
    FOREIGN KEY (tenant_id, ocr_document_id) REFERENCES ocr_documents(tenant_id, id),
    FOREIGN KEY (tenant_id, paid_period_id) REFERENCES pay_periods(tenant_id, id),
    FOREIGN KEY (tenant_id, entry_id) REFERENCES journal_entries(tenant_id, id),
    UNIQUE(tenant_id,ocr_document_id)
);

CREATE INDEX expense_job_date ON expenses(tenant_id,job_id,expense_on);


CREATE TABLE profit_thresholds (
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    scope text NOT NULL CHECK (scope IN ('account','job_type','job')),
    job_id uuid,
    job_type text,
    margin_basis_points integer NOT NULL CHECK (margin_basis_points BETWEEN -100000 AND 10000),
    enabled boolean NOT NULL DEFAULT true,
    CHECK ((scope='job')=(job_id IS NOT NULL)),
    CHECK ((scope='job_type')=(job_type IS NOT NULL)),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, job_id) REFERENCES jobs(tenant_id, id),
    UNIQUE NULLS NOT DISTINCT (tenant_id,scope,job_id,job_type)
);

CREATE TABLE profit_alerts (
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    job_id uuid NOT NULL,
    threshold_id uuid NOT NULL,
    as_of date NOT NULL,
    revenue_minor bigint NOT NULL,
    cost_minor bigint NOT NULL,
    dispatched_at timestamptz,
    acknowledged_by uuid,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, job_id) REFERENCES jobs(tenant_id, id),
    FOREIGN KEY (tenant_id, threshold_id) REFERENCES profit_thresholds(tenant_id, id),
    FOREIGN KEY (tenant_id, acknowledged_by) REFERENCES members(tenant_id, id),
    UNIQUE(tenant_id,job_id,as_of)
);

CREATE TABLE profit_digests (
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    recipient_id uuid NOT NULL,
    local_date date NOT NULL,
    sent_at timestamptz,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, recipient_id) REFERENCES members(tenant_id, id),
    UNIQUE(tenant_id,recipient_id,local_date)
);

CREATE TABLE accounting_connections (
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    provider text NOT NULL CHECK (provider IN ('qbo','xero')),
    account_ref text NOT NULL,
    credential_ref text NOT NULL,
    country text NOT NULL,
    profile text NOT NULL CHECK (profile IN ('current','legacy')),
    sync_on text NOT NULL CHECK (sync_on IN ('creation','sent')),
    initial_import_at timestamptz,
    historical_from date,
    payroll_enabled boolean NOT NULL DEFAULT false,
    active boolean NOT NULL DEFAULT true,
    CHECK(provider='qbo' OR (profile='current' AND initial_import_at IS NULL AND historical_from IS NULL AND NOT payroll_enabled)),
    PRIMARY KEY (tenant_id, id),
    UNIQUE(tenant_id,provider,account_ref)
);

CREATE TABLE accounting_mappings (
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    connection_id uuid NOT NULL,
    entity_type text NOT NULL,
    local_id uuid NOT NULL,
    external_id text NOT NULL,
    external_version text,
    last_synced_at timestamptz,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, connection_id) REFERENCES accounting_connections(tenant_id, id),
    UNIQUE(tenant_id,connection_id,entity_type,local_id),
    UNIQUE(tenant_id,connection_id,entity_type,external_id)
);

CREATE TABLE accounting_sync_items (
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    connection_id uuid NOT NULL,
    entity_type text NOT NULL,
    local_id uuid NOT NULL,
    local_version text NOT NULL,
    direction text NOT NULL CHECK (direction IN ('outbound','initial_import')),
    state text NOT NULL CHECK (state IN ('queued','sent','warning','retry','manual','dead_letter')),
    external_ref text,
    error_code text,
    message text,
    retry_at timestamptz,
    attempt_count integer NOT NULL DEFAULT 0,
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, connection_id) REFERENCES accounting_connections(tenant_id, id),
    UNIQUE(tenant_id,connection_id,entity_type,local_id,local_version,direction)
);

CREATE TABLE accounting_posting_map (
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    connection_id uuid NOT NULL,
    account_id uuid NOT NULL,
    external_account_ref text NOT NULL,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, connection_id) REFERENCES accounting_connections(tenant_id, id),
    FOREIGN KEY (tenant_id, account_id) REFERENCES chart_accounts(tenant_id, id),
    UNIQUE(tenant_id,connection_id,account_id)
);

CREATE TABLE payroll_exports (
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    connection_id uuid NOT NULL,
    entry_id uuid NOT NULL,
    local_date date NOT NULL,
    employee_external_ref text NOT NULL,
    approved_minutes integer NOT NULL CHECK(approved_minutes>=0),
    note text,
    sync_item_id uuid NOT NULL,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, connection_id) REFERENCES accounting_connections(tenant_id, id),
    FOREIGN KEY (tenant_id, entry_id) REFERENCES time_entries(tenant_id, id),
    FOREIGN KEY (tenant_id, sync_item_id) REFERENCES accounting_sync_items(tenant_id, id),
    UNIQUE(tenant_id,connection_id,entry_id,local_date)
);

CREATE TABLE bookkeeping_engagements (
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    assigned_member_id uuid NOT NULL,
    starts_on date NOT NULL,
    ends_on date,
    rate_quote_ref text NOT NULL,
    kickoff_at timestamptz,
    setup_state text NOT NULL CHECK(setup_state IN ('invited','connecting','review','ready','ended')),
    CHECK(ends_on>=starts_on),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, assigned_member_id) REFERENCES members(tenant_id, id)
);

CREATE TABLE bank_feeds (
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    engagement_id uuid NOT NULL,
    institution text NOT NULL,
    external_account_ref text NOT NULL,
    read_credential_ref text NOT NULL,
    account_id uuid NOT NULL,
    last_cursor text,
    balance_minor bigint,
    currency text NOT NULL,
    disconnected_at timestamptz,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, engagement_id) REFERENCES bookkeeping_engagements(tenant_id, id),
    FOREIGN KEY (tenant_id, account_id) REFERENCES chart_accounts(tenant_id, id),
    UNIQUE(tenant_id,institution,external_account_ref)
);

CREATE TABLE bank_transactions (
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    feed_id uuid NOT NULL,
    external_ref text NOT NULL,
    effective_on date NOT NULL,
    memo text NOT NULL,
    amount_minor bigint NOT NULL,
    suggested_category_id uuid,
    approved_category_id uuid,
    model_version text,
    confidence numeric(5,4) CHECK (confidence BETWEEN 0 AND 1),
    state text NOT NULL CHECK (state IN ('imported','suggested','escalated','posted','matched')),
    entry_id uuid,
    reviewed_by uuid,
    CHECK(state NOT IN ('posted','matched') OR entry_id IS NOT NULL),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, feed_id) REFERENCES bank_feeds(tenant_id, id),
    FOREIGN KEY (tenant_id, suggested_category_id) REFERENCES chart_accounts(tenant_id, id),
    FOREIGN KEY (tenant_id, approved_category_id) REFERENCES chart_accounts(tenant_id, id),
    FOREIGN KEY (tenant_id, entry_id) REFERENCES journal_entries(tenant_id, id),
    FOREIGN KEY (tenant_id, reviewed_by) REFERENCES members(tenant_id, id),
    UNIQUE(tenant_id,feed_id,external_ref)
);

CREATE TABLE book_reconciliations (
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    period_id uuid NOT NULL,
    feed_id uuid NOT NULL,
    statement_minor bigint NOT NULL,
    ledger_minor bigint NOT NULL,
    adjustments_minor bigint NOT NULL DEFAULT 0,
    reviewed_by uuid,
    reviewed_at timestamptz,
    CHECK(reviewed_at IS NULL OR statement_minor=ledger_minor+adjustments_minor),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, period_id) REFERENCES book_periods(tenant_id, id),
    FOREIGN KEY (tenant_id, feed_id) REFERENCES bank_feeds(tenant_id, id),
    FOREIGN KEY (tenant_id, reviewed_by) REFERENCES members(tenant_id, id),
    UNIQUE(tenant_id,period_id,feed_id)
);

CREATE TABLE book_tasks (
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    engagement_id uuid NOT NULL,
    period_id uuid,
    transaction_id uuid,
    audience text NOT NULL CHECK(audience IN ('client','bookkeeper')),
    description text NOT NULL,
    state text NOT NULL CHECK(state IN ('open','answered','resolved')),
    answer text,
    due_on date,
    resolved_at timestamptz,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, engagement_id) REFERENCES bookkeeping_engagements(tenant_id, id),
    FOREIGN KEY (tenant_id, period_id) REFERENCES book_periods(tenant_id, id),
    FOREIGN KEY (tenant_id, transaction_id) REFERENCES bank_transactions(tenant_id, id)
);

CREATE TABLE book_messages (
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    engagement_id uuid NOT NULL,
    author_id uuid NOT NULL,
    channel text NOT NULL CHECK(channel IN ('email','sms','in_app','call')),
    body text NOT NULL,
    sent_at timestamptz NOT NULL,
    delivery_ref text,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, engagement_id) REFERENCES bookkeeping_engagements(tenant_id, id),
    FOREIGN KEY (tenant_id, author_id) REFERENCES members(tenant_id, id)
);

CREATE TABLE statement_exports (
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    period_from date NOT NULL,
    period_to date NOT NULL CHECK (period_to>=period_from),
    kind text NOT NULL CHECK(kind IN ('client_statement','profit_loss','balance_sheet','cash_flow','trial_balance','income','expense','tax_packet')),
    client_id uuid,
    requested_by uuid NOT NULL,
    layout jsonb NOT NULL DEFAULT '{}',
    asset_id uuid,
    as_of timestamptz NOT NULL,
    CHECK((kind='client_statement')=(client_id IS NOT NULL)),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, client_id) REFERENCES clients(tenant_id, id),
    FOREIGN KEY (tenant_id, requested_by) REFERENCES members(tenant_id, id),
    FOREIGN KEY (tenant_id, asset_id) REFERENCES media_assets(tenant_id, id)
);

CREATE TABLE catchup_assignments (
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    engagement_id uuid NOT NULL,
    first_month date NOT NULL CHECK(EXTRACT(day FROM first_month)=1),
    months smallint NOT NULL CHECK (months BETWEEN 1 AND 24),
    quote_ref text NOT NULL,
    state text NOT NULL CHECK (state IN ('quoted','approved','working','review','complete')),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, engagement_id) REFERENCES bookkeeping_engagements(tenant_id, id)
);

CREATE TABLE consumer_financing (
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    job_id uuid NOT NULL,
    client_id uuid NOT NULL,
    invoice_id uuid,
    provider_ref text NOT NULL,
    offer_minor bigint NOT NULL CHECK(offer_minor BETWEEN 50000 AND 6500000),
    approved_on date,
    completion_due_on date,
    confirmed_at timestamptz,
    state text NOT NULL CHECK(state IN ('offered','applied','approved','expired','confirmed','funded','declined')),
    payment_id uuid,
    CHECK (completion_due_on <= approved_on+90),
    CHECK (state <> 'funded' OR (confirmed_at IS NOT NULL AND payment_id IS NOT NULL)),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, job_id) REFERENCES jobs(tenant_id, id),
    FOREIGN KEY (tenant_id, client_id) REFERENCES clients(tenant_id, id),
    FOREIGN KEY (tenant_id, invoice_id) REFERENCES invoices(tenant_id, id),
    FOREIGN KEY (tenant_id, payment_id) REFERENCES payments(tenant_id, id),
    UNIQUE(tenant_id,provider_ref)
);

CREATE TABLE funding_offers (
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    provider text NOT NULL CHECK(provider IN ('capital','fundbox')),
    provider_ref text NOT NULL,
    currency text NOT NULL,
    principal_minor bigint NOT NULL CHECK(principal_minor>0),
    fee_minor bigint NOT NULL CHECK(fee_minor>=0),
    repayment_mode text NOT NULL CHECK(repayment_mode IN ('biweekly','sales_linked','provider_terms')),
    fixed_minor bigint CHECK(fixed_minor>=0),
    sales_basis_points integer CHECK(sales_basis_points BETWEEN 1 AND 10000),
    expires_at timestamptz,
    accepted_at timestamptz,
    contract_asset_id uuid,
    CHECK (repayment_mode <> 'biweekly' OR fixed_minor > 0 AND fixed_minor IS NOT NULL),
    CHECK (repayment_mode <> 'sales_linked' OR sales_basis_points IS NOT NULL),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, contract_asset_id) REFERENCES media_assets(tenant_id, id),
    UNIQUE(tenant_id,provider,provider_ref)
);

CREATE TABLE funding_repayments (
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    offer_id uuid NOT NULL,
    entry_id uuid NOT NULL,
    principal_minor bigint NOT NULL CHECK(principal_minor>=0),
    fee_minor bigint NOT NULL CHECK(fee_minor>=0),
    kind text NOT NULL CHECK(kind IN ('biweekly','sales_linked','voluntary')),
    provider_ref text NOT NULL,
    paid_on date NOT NULL,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, offer_id) REFERENCES funding_offers(tenant_id, id),
    FOREIGN KEY (tenant_id, entry_id) REFERENCES journal_entries(tenant_id, id),
    UNIQUE(tenant_id,offer_id,provider_ref)
);

CREATE TABLE treasury_accounts (
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    provider_ref text NOT NULL,
    participant_ref text NOT NULL,
    ledger_account_id uuid NOT NULL,
    country text NOT NULL CHECK(country='US'),
    currency text NOT NULL CHECK(currency='USD'),
    status text NOT NULL CHECK(status IN ('active','restricted','closed')),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, ledger_account_id) REFERENCES chart_accounts(tenant_id, id),
    UNIQUE(tenant_id,provider_ref)
);

CREATE TABLE treasury_transfers (
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    treasury_id uuid NOT NULL,
    provider_ref text NOT NULL,
    amount_minor bigint NOT NULL CHECK(amount_minor<>0),
    state text NOT NULL CHECK(state IN ('pending','settled','failed','returned')),
    entry_id uuid,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, treasury_id) REFERENCES treasury_accounts(tenant_id, id),
    FOREIGN KEY (tenant_id, entry_id) REFERENCES journal_entries(tenant_id, id),
    UNIQUE(tenant_id,provider_ref)
);

CREATE TABLE spend_cards (
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    treasury_id uuid NOT NULL,
    holder_id uuid NOT NULL,
    provider_ref text NOT NULL,
    last_four char(4) NOT NULL,
    daily_limit_minor bigint NOT NULL CHECK(daily_limit_minor BETWEEN 0 AND 1000000),
    monthly_limit_minor bigint NOT NULL CHECK(monthly_limit_minor BETWEEN 0 AND 5000000),
    atm_limit_minor bigint NOT NULL CHECK(atm_limit_minor BETWEEN 0 AND 30000),
    allowed_mcc text[] NOT NULL DEFAULT '{}',
    frozen boolean NOT NULL DEFAULT false,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, treasury_id) REFERENCES treasury_accounts(tenant_id, id),
    FOREIGN KEY (tenant_id, holder_id) REFERENCES members(tenant_id, id),
    UNIQUE(tenant_id,provider_ref)
);

CREATE TABLE spend_authorizations (
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    card_id uuid NOT NULL,
    provider_ref text NOT NULL,
    amount_minor bigint NOT NULL CHECK(amount_minor>0),
    mcc text NOT NULL,
    atm boolean NOT NULL DEFAULT false,
    decision text NOT NULL CHECK(decision IN ('approved','declined','reversed','captured')),
    authorized_at timestamptz NOT NULL,
    entry_id uuid,
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, card_id) REFERENCES spend_cards(tenant_id, id),
    FOREIGN KEY (tenant_id, entry_id) REFERENCES journal_entries(tenant_id, id),
    UNIQUE(tenant_id,provider_ref)
);

-- Quote-level toggles are kept with the other finance-owned payment preferences.
CREATE TABLE quote_payment_options (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    quote_id uuid NOT NULL,
    allow_card boolean NOT NULL DEFAULT true,
    allow_ach boolean NOT NULL DEFAULT false,
    PRIMARY KEY (tenant_id,id),
    UNIQUE (tenant_id,quote_id),
    FOREIGN KEY (tenant_id,quote_id) REFERENCES quotes(tenant_id,id)
);

ALTER TABLE invoices ADD FOREIGN KEY (tenant_id,client_id,property_id)
    REFERENCES properties(tenant_id,client_id,id);
ALTER TABLE payment_allocations ADD UNIQUE (tenant_id,payment_id,id);
ALTER TABLE client_credits ADD UNIQUE (tenant_id,payment_id,id);
ALTER TABLE refunds ADD COLUMN credit_id uuid;
ALTER TABLE refunds ADD CHECK (num_nonnulls(allocation_id,credit_id)<=1);
ALTER TABLE refunds ADD FOREIGN KEY (tenant_id,payment_id,credit_id)
    REFERENCES client_credits(tenant_id,payment_id,id);
ALTER TABLE refunds ADD FOREIGN KEY (tenant_id,payment_id,allocation_id)
    REFERENCES payment_allocations(tenant_id,payment_id,id);

-- A reversal must counter every original dimension, including tip liability and job.
CREATE FUNCTION validate_reversal() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.posted AND NEW.reversal_of IS NOT NULL THEN
        IF NOT EXISTS (
            SELECT 1 FROM journal_entries WHERE tenant_id=NEW.tenant_id
                AND id=NEW.reversal_of AND currency=NEW.currency AND posted
        ) OR EXISTS (
            SELECT account_id,client_id,job_id FROM journal_lines
            WHERE tenant_id=NEW.tenant_id AND entry_id IN (NEW.id,NEW.reversal_of)
            GROUP BY account_id,client_id,job_id HAVING sum(debit_minor-credit_minor)<>0
        ) THEN RAISE EXCEPTION 'reversal does not offset original dimensions'; END IF;
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER reversal_guard BEFORE UPDATE OF posted ON journal_entries
FOR EACH ROW EXECUTE FUNCTION validate_reversal();

-- Mutations lock the source payment or credit, followed by invoice. Refunds against
-- the same payment wait on that same lock. Batch allocators sort invoice IDs first.
CREATE FUNCTION invoice_balance_before_rewards(t uuid,i uuid) RETURNS numeric LANGUAGE sql STABLE AS $$
    SELECT v.total_minor
      - COALESCE((SELECT sum(a.amount_minor) FROM payment_allocations a
          WHERE a.tenant_id=t AND a.invoice_id=i),0)
      - COALESCE((SELECT sum(c.amount_minor) FROM credit_applications c
          WHERE c.tenant_id=t AND c.invoice_id=i AND c.release_entry_id IS NULL),0)
      + COALESCE((SELECT sum(r.principal_minor) FROM refunds r
          JOIN payment_allocations a ON (a.tenant_id,a.id)=(r.tenant_id,r.allocation_id)
          WHERE a.tenant_id=t AND a.invoice_id=i AND r.state='settled'),0)
    FROM invoices v WHERE v.tenant_id=t AND v.id=i
$$;
CREATE FUNCTION check_available_principal(t uuid,p uuid,n bigint) RETURNS void LANGUAGE plpgsql AS $$
DECLARE principal bigint;
BEGIN
    SELECT principal_minor INTO STRICT principal FROM payments WHERE tenant_id=t AND id=p FOR UPDATE;
    IF n
      + COALESCE((SELECT sum(amount_minor) FROM payment_allocations WHERE tenant_id=t AND payment_id=p),0)
      + COALESCE((SELECT sum(original_minor) FROM client_credits WHERE tenant_id=t AND payment_id=p),0)
      + COALESCE((SELECT sum(principal_minor) FROM refunds WHERE tenant_id=t AND payment_id=p
                    AND allocation_id IS NULL AND credit_id IS NULL AND state NOT IN ('paused','failed')),0)
      > principal THEN RAISE EXCEPTION 'payment principal exhausted'; END IF;
END $$;

CREATE FUNCTION cap_payment_allocation() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE invoice_state text;
BEGIN
    PERFORM check_available_principal(NEW.tenant_id,NEW.payment_id,NEW.amount_minor);
    SELECT state INTO STRICT invoice_state FROM invoices WHERE tenant_id=NEW.tenant_id AND id=NEW.invoice_id FOR UPDATE;
    IF invoice_state<>'issued' OR NEW.amount_minor>invoice_unallocated(NEW.tenant_id,NEW.invoice_id) THEN
        RAISE EXCEPTION 'invoice cannot accept allocation';
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER cap_payment_application BEFORE INSERT ON payment_allocations
FOR EACH ROW EXECUTE FUNCTION cap_payment_allocation();

CREATE FUNCTION cap_deposit_receipt() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.payment_id IS NOT NULL THEN
        PERFORM check_available_principal(NEW.tenant_id,NEW.payment_id,NEW.original_minor);
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER cap_credit_origin BEFORE INSERT ON client_credits
FOR EACH ROW EXECUTE FUNCTION cap_deposit_receipt();

CREATE FUNCTION cap_credit_application() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE available bigint;
DECLARE invoice_state text;
BEGIN
    IF TG_OP='UPDATE' THEN
        IF OLD.release_entry_id IS NOT NULL OR NEW.release_entry_id IS NULL OR
           (to_jsonb(OLD)-'release_entry_id')<>(to_jsonb(NEW)-'release_entry_id') THEN
            RAISE EXCEPTION 'credit application is immutable except for release';
        END IF;
        RETURN NEW;
    END IF;
    IF NEW.release_entry_id IS NOT NULL THEN RAISE EXCEPTION 'cannot insert released credit'; END IF;
    SELECT original_minor INTO STRICT available FROM client_credits
        WHERE tenant_id=NEW.tenant_id AND id=NEW.credit_id FOR UPDATE;
    SELECT state INTO STRICT invoice_state FROM invoices WHERE tenant_id=NEW.tenant_id AND id=NEW.invoice_id FOR UPDATE;
    IF NEW.amount_minor + COALESCE((SELECT sum(amount_minor) FROM credit_applications
        WHERE tenant_id=NEW.tenant_id AND credit_id=NEW.credit_id AND release_entry_id IS NULL),0)
        + COALESCE((SELECT sum(principal_minor) FROM refunds WHERE tenant_id=NEW.tenant_id AND credit_id=NEW.credit_id
              AND state NOT IN ('paused','failed')),0)>available
        OR invoice_state<>'issued' OR NEW.amount_minor>invoice_unallocated(NEW.tenant_id,NEW.invoice_id)
    THEN RAISE EXCEPTION 'credit or invoice exhausted'; END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER cap_credit_use BEFORE INSERT OR UPDATE ON credit_applications
FOR EACH ROW EXECUTE FUNCTION cap_credit_application();

CREATE FUNCTION protect_posted_record() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION '% is append-only', TG_TABLE_NAME;
END $$;
CREATE TRIGGER freeze_payment BEFORE UPDATE OR DELETE ON payments FOR EACH ROW EXECUTE FUNCTION protect_posted_record();
CREATE TRIGGER freeze_allocation BEFORE UPDATE OR DELETE ON payment_allocations FOR EACH ROW EXECUTE FUNCTION protect_posted_record();
CREATE TRIGGER freeze_credit BEFORE UPDATE OR DELETE ON client_credits FOR EACH ROW EXECUTE FUNCTION protect_posted_record();
CREATE TRIGGER retain_application BEFORE DELETE ON credit_applications FOR EACH ROW EXECUTE FUNCTION protect_posted_record();
CREATE TRIGGER retain_invoice_history BEFORE UPDATE OR DELETE ON invoice_changes FOR EACH ROW EXECUTE FUNCTION protect_posted_record();

CREATE FUNCTION cap_refund() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE principal bigint; tips bigint; used_principal numeric; used_tip numeric; allocated bigint;
BEGIN
    IF TG_OP='UPDATE' THEN
        IF OLD.state='settled' OR NEW.payment_id<>OLD.payment_id OR NEW.principal_minor<>OLD.principal_minor OR
           NEW.tip_minor<>OLD.tip_minor OR NEW.allocation_id IS DISTINCT FROM OLD.allocation_id OR NEW.credit_id IS DISTINCT FROM OLD.credit_id OR
           (NEW.id,NEW.tenant_id)<>(OLD.id,OLD.tenant_id) THEN RAISE EXCEPTION 'refund identity or settlement is final'; END IF;
    END IF;
    IF NEW.state IN ('paused','failed') THEN RETURN NEW; END IF;
    SELECT principal_minor,tip_minor INTO STRICT principal,tips FROM payments
        WHERE tenant_id=NEW.tenant_id AND id=NEW.payment_id FOR UPDATE;
    SELECT COALESCE(sum(principal_minor),0),COALESCE(sum(tip_minor),0) INTO used_principal,used_tip FROM refunds
        WHERE tenant_id=NEW.tenant_id AND payment_id=NEW.payment_id AND id<>NEW.id AND state NOT IN ('failed','paused');
    IF NEW.principal_minor+used_principal>principal OR NEW.tip_minor+used_tip>tips THEN
        RAISE EXCEPTION 'refund exceeds unrefunded principal or tip';
    END IF;
    IF NEW.allocation_id IS NOT NULL THEN
        SELECT amount_minor INTO STRICT allocated FROM payment_allocations WHERE tenant_id=NEW.tenant_id
            AND payment_id=NEW.payment_id AND id=NEW.allocation_id;
        IF NEW.principal_minor+COALESCE((SELECT sum(principal_minor) FROM refunds WHERE tenant_id=NEW.tenant_id
              AND allocation_id=NEW.allocation_id AND id<>NEW.id AND state NOT IN ('failed','paused')),0)>allocated
        THEN RAISE EXCEPTION 'refund exceeds invoice allocation'; END IF;
    ELSIF NEW.credit_id IS NOT NULL THEN
        SELECT original_minor INTO STRICT allocated FROM client_credits WHERE tenant_id=NEW.tenant_id
            AND payment_id=NEW.payment_id AND id=NEW.credit_id FOR UPDATE;
        IF NEW.principal_minor
            + COALESCE((SELECT sum(amount_minor) FROM credit_applications WHERE tenant_id=NEW.tenant_id
                  AND credit_id=NEW.credit_id AND release_entry_id IS NULL),0)
            + COALESCE((SELECT sum(principal_minor) FROM refunds WHERE tenant_id=NEW.tenant_id
                  AND credit_id=NEW.credit_id AND id<>NEW.id AND state NOT IN ('failed','paused')),0)>allocated
        THEN RAISE EXCEPTION 'refund exceeds unapplied credit'; END IF;
    ELSIF NEW.principal_minor>0 THEN
        IF NEW.principal_minor
            + COALESCE((SELECT sum(amount_minor) FROM payment_allocations WHERE tenant_id=NEW.tenant_id AND payment_id=NEW.payment_id),0)
            + COALESCE((SELECT sum(original_minor) FROM client_credits WHERE tenant_id=NEW.tenant_id AND payment_id=NEW.payment_id),0)
            + COALESCE((SELECT sum(principal_minor) FROM refunds WHERE tenant_id=NEW.tenant_id AND payment_id=NEW.payment_id
                  AND allocation_id IS NULL AND credit_id IS NULL AND id<>NEW.id AND state NOT IN ('failed','paused')),0)>principal
        THEN RAISE EXCEPTION 'select constituent allocation or credit'; END IF;
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER refund_budget BEFORE INSERT OR UPDATE ON refunds FOR EACH ROW EXECUTE FUNCTION cap_refund();
CREATE TRIGGER retain_refund BEFORE DELETE ON refunds FOR EACH ROW EXECUTE FUNCTION protect_posted_record();

CREATE FUNCTION validate_progress_total() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE contract_key uuid; tenant_key uuid; expected bigint; actual numeric;
BEGIN
    tenant_key := COALESCE(NEW.tenant_id,OLD.tenant_id);
    IF TG_TABLE_NAME='progress_contracts' THEN contract_key:=COALESCE(NEW.id,OLD.id);
    ELSE contract_key:=COALESCE(NEW.contract_id,OLD.contract_id); END IF;
    SELECT scope_total_minor INTO expected FROM progress_contracts WHERE tenant_id=tenant_key AND id=contract_key FOR UPDATE;
    IF NOT FOUND THEN RETURN NULL; END IF;
    SELECT COALESCE(sum(amount_minor),0) INTO actual FROM progress_stages WHERE tenant_id=tenant_key AND contract_id=contract_key;
    IF actual<>expected THEN RAISE EXCEPTION 'progress stages must sum to contract total'; END IF;
    RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER progress_total_check AFTER INSERT OR UPDATE ON progress_contracts
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION validate_progress_total();
CREATE CONSTRAINT TRIGGER progress_schedule_check AFTER INSERT OR UPDATE OR DELETE ON progress_stages
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION validate_progress_total();

CREATE FUNCTION guard_issued_progress() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP='UPDATE' AND (OLD.contract_id,OLD.tenant_id)<>(NEW.contract_id,NEW.tenant_id) THEN
        RAISE EXCEPTION 'cannot move progress stage';
    END IF;
    IF OLD.issued_at IS NOT NULL THEN RAISE EXCEPTION 'issued progress stage is final'; END IF;
    IF TG_OP='DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER freeze_issued_stage BEFORE UPDATE OR DELETE ON progress_stages
FOR EACH ROW EXECUTE FUNCTION guard_issued_progress();

CREATE TABLE document_tax_overrides (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    quote_id uuid,
    job_id uuid,
    tax_profile_id uuid NOT NULL,
    effective_rates jsonb NOT NULL CHECK (jsonb_typeof(effective_rates)='array'),
    discount_order text NOT NULL CHECK (discount_order IN ('exempt_first','proportional')),
    PRIMARY KEY (tenant_id,id),
    FOREIGN KEY (tenant_id,quote_id) REFERENCES quotes(tenant_id,id),
    FOREIGN KEY (tenant_id,job_id) REFERENCES jobs(tenant_id,id),
    FOREIGN KEY (tenant_id,tax_profile_id) REFERENCES tax_profiles(tenant_id,id),
    CHECK (num_nonnulls(quote_id,job_id)=1),
    UNIQUE(tenant_id,quote_id),
    UNIQUE(tenant_id,job_id)
);
CREATE TABLE lender_disclosures (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    offer_id uuid,
    invoice_id uuid NOT NULL,
    provider text NOT NULL CHECK (provider = 'fundbox'),
    application_ref text NOT NULL,
    consented_by uuid NOT NULL,
    consented_at timestamptz NOT NULL,
    invoice_revision integer NOT NULL,
    PRIMARY KEY (tenant_id,id),
    FOREIGN KEY (tenant_id,offer_id) REFERENCES funding_offers(tenant_id,id),
    FOREIGN KEY (tenant_id,invoice_id) REFERENCES invoices(tenant_id,id),
    FOREIGN KEY (tenant_id,consented_by) REFERENCES members(tenant_id,id),
    UNIQUE (tenant_id,provider,application_ref,invoice_id)
);

CREATE FUNCTION guard_book_close() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP <> 'INSERT' AND OLD.state='closed' THEN RAISE EXCEPTION 'closed period is immutable'; END IF;
    IF TG_OP='DELETE' THEN RETURN OLD; END IF;
    IF NEW.state='closed' THEN
        PERFORM 1 FROM tenants WHERE id=NEW.tenant_id FOR UPDATE;
        IF EXISTS (SELECT 1 FROM book_tasks WHERE tenant_id=NEW.tenant_id AND period_id=NEW.id AND state<>'resolved')
        OR EXISTS (SELECT 1 FROM bank_feeds b WHERE b.tenant_id=NEW.tenant_id AND b.disconnected_at IS NULL
                   AND NOT EXISTS (SELECT 1 FROM book_reconciliations r WHERE r.tenant_id=b.tenant_id AND r.period_id=NEW.id
                                   AND r.feed_id=b.id AND r.reviewed_at IS NOT NULL))
        THEN RAISE EXCEPTION 'unresolved bookkeeping tasks or feeds'; END IF;
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER close_lock BEFORE INSERT OR UPDATE OR DELETE ON book_periods FOR EACH ROW EXECUTE FUNCTION guard_book_close();

CREATE FUNCTION check_scheduled_method() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_TABLE_NAME='payment_methods' THEN
        IF TG_OP='DELETE' OR NEW.disabled_at IS NOT NULL THEN
            IF EXISTS (SELECT 1 FROM autopay_instructions WHERE tenant_id=OLD.tenant_id AND payment_method_id=OLD.id AND state='active')
            THEN RAISE EXCEPTION 'replace active automatic payment method first'; END IF;
        END IF;
        IF TG_OP='DELETE' THEN RETURN OLD; END IF;
    ELSIF NEW.state='active' THEN
        IF NOT EXISTS (SELECT 1 FROM payment_methods WHERE tenant_id=NEW.tenant_id AND id=NEW.payment_method_id
                       AND client_id=NEW.client_id AND disabled_at IS NULL FOR UPDATE)
        THEN RAISE EXCEPTION 'active instruction requires available client method'; END IF;
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER protect_scheduled_method BEFORE UPDATE OR DELETE ON payment_methods FOR EACH ROW EXECUTE FUNCTION check_scheduled_method();
CREATE TRIGGER require_available_method BEFORE INSERT OR UPDATE ON autopay_instructions FOR EACH ROW EXECUTE FUNCTION check_scheduled_method();
