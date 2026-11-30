-- Bootstrap through the migration role. The runtime tenant policy is installed last.
CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS btree_gist;
CREATE EXTENSION IF NOT EXISTS postgis;
CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE regional_defaults (
    country text PRIMARY KEY CHECK (country ~ '^[A-Z]{2}$'),
    currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
    UNIQUE (country,currency)
);
INSERT INTO regional_defaults VALUES ('US','USD'), ('CA','CAD'), ('GB','GBP'), ('AU','AUD'), ('NZ','NZD');
CREATE TABLE tenants (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    display_name text NOT NULL,
    country text NOT NULL,
    currency text NOT NULL,
    subdivision text,
    timezone text NOT NULL DEFAULT 'Etc/UTC',
    week_start smallint NOT NULL DEFAULT 1 CHECK (week_start BETWEEN 1 AND 7),
    date_format text NOT NULL DEFAULT 'YYYY-MM-DD',
    hour_cycle smallint NOT NULL DEFAULT 12 CHECK (hour_cycle IN (12,24)),
    channel text NOT NULL DEFAULT 'direct' CHECK (channel IN ('direct','franchise','distribution')),
    access_state text NOT NULL DEFAULT 'open' CHECK (access_state IN ('open','restricted','closed')),
    policy_epoch bigint NOT NULL DEFAULT 1,
    created_at timestamptz NOT NULL DEFAULT now(),
    FOREIGN KEY (country,currency) REFERENCES regional_defaults (country,currency)
);
CREATE FUNCTION validate_account_timezone() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NOT EXISTS (SELECT FROM pg_timezone_names WHERE name=NEW.timezone) THEN
        RAISE EXCEPTION 'Unknown IANA timezone' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER tenant_timezone BEFORE INSERT OR UPDATE OF timezone ON tenants
    FOR EACH ROW EXECUTE FUNCTION validate_account_timezone();

CREATE TABLE identities (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    email text NOT NULL CHECK (email = lower(trim(email))),
    password_hash text,
    sms_factor_ref text, -- reference to the encrypted identity vault
    session_generation bigint NOT NULL DEFAULT 1,
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE(email)
);
CREATE TABLE credential_recovery (
    token_digest bytea PRIMARY KEY CHECK (octet_length(token_digest)=32),
    identity_id uuid NOT NULL REFERENCES identities(id),
    expires_at timestamptz NOT NULL,
    used_at timestamptz
);
CREATE TABLE members (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    identity_id uuid NOT NULL REFERENCES identities(id),
    display_name text NOT NULL,
    role_key text NOT NULL CHECK (role_key IN ('owner','admin','manager','crew_lead','senior_field_crew','field_crew')),
    state text NOT NULL DEFAULT 'invited' CHECK (state IN ('invited','active','deactivated')),
    invited_at timestamptz NOT NULL DEFAULT now(),
    activated_at timestamptz,
    deactivated_at timestamptz,
    preferred_locale text NOT NULL DEFAULT 'en',
    PRIMARY KEY (tenant_id,id),
    UNIQUE (tenant_id,identity_id),
    CHECK ((state='deactivated') = (deactivated_at IS NOT NULL))
);
CREATE UNIQUE INDEX one_current_owner ON members(tenant_id) WHERE role_key='owner' AND state='active';
CREATE TABLE access_sessions (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    member_id uuid NOT NULL,
    refresh_digest bytea NOT NULL UNIQUE,
    device_ref text NOT NULL,
    generation bigint NOT NULL,
    authenticated_at timestamptz NOT NULL,
    stepped_up_at timestamptz,
    expires_at timestamptz NOT NULL,
    revoked_at timestamptz,
    PRIMARY KEY(tenant_id,id),
    FOREIGN KEY(tenant_id,member_id) REFERENCES members(tenant_id,id),
    CHECK(expires_at > authenticated_at)
);
CREATE TABLE auth_challenges (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    session_id uuid NOT NULL,
    purpose text NOT NULL,
    challenge_digest bytea NOT NULL,
    expires_at timestamptz NOT NULL,
    failures integer NOT NULL DEFAULT 0 CHECK (failures BETWEEN 0 AND 5),
    consumed_at timestamptz,
    PRIMARY KEY(tenant_id,id),
    FOREIGN KEY(tenant_id,session_id) REFERENCES access_sessions(tenant_id,id)
);

-- Values in minor USD units. Annual prepaid column is a monthly equivalent.
CREATE TABLE retail_rates (
    plan text NOT NULL,
    included_seats smallint NOT NULL,
    month_to_month integer NOT NULL,
    monthly_12m_term integer NOT NULL,
    annual_prepaid_equivalent integer NOT NULL,
    PRIMARY KEY(plan,included_seats),
    CHECK (month_to_month > 0 AND monthly_12m_term > 0 AND annual_prepaid_equivalent > 0),
    CHECK ((plan='Core' AND included_seats=1)
        OR (plan IN ('Connect','Grow') AND included_seats IN (1,5,10,15))
        OR (plan='Plus' AND included_seats IN (5,10,15)))
);
INSERT INTO retail_rates VALUES
('Core',1,4900,3900,2900),
('Connect',1,13900,11900,9900),('Connect',5,19900,16900,14900),
('Connect',10,29900,25900,22900),('Connect',15,39900,33900,29900),
('Grow',1,19900,16900,14900),('Grow',5,29900,25900,22900),
('Grow',10,39900,34900,29900),('Grow',15,49900,42900,39900),
('Plus',5,49900,43900,39900),('Plus',10,59900,49900,44900),('Plus',15,69900,59900,52900);
CREATE TABLE promo_rates (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    offer_code text NOT NULL,
    plan text NOT NULL,
    included_seats smallint NOT NULL,
    commitment text NOT NULL CHECK (commitment IN ('month_to_month','monthly_12m_term','annual_prepaid')),
    offer_window daterange NOT NULL CHECK (NOT isempty(offer_window)),
    discounted_months smallint NOT NULL CHECK(discounted_months > 0),
    monthly_equivalent integer NOT NULL CHECK(monthly_equivalent>=0),
    FOREIGN KEY(plan,included_seats) REFERENCES retail_rates(plan,included_seats),
    UNIQUE(offer_code,plan,included_seats,commitment)
);
CREATE TABLE subscriptions (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    plan text NOT NULL CHECK(plan IN ('Core','Connect','Grow','Plus','Custom')),
    included_seats smallint NOT NULL,
    extra_seats smallint NOT NULL DEFAULT 0 CHECK(extra_seats>=0),
    custom_base_plan text,
    signed_contract_ref text,
    state text NOT NULL CHECK(state IN ('trial','paid','ended')),
    commitment text NOT NULL CHECK(commitment IN ('month_to_month','monthly_12m_term','annual_prepaid')),
    valid_during tstzrange NOT NULL CHECK(NOT isempty(valid_during) AND lower_inc(valid_during) AND NOT upper_inc(valid_during)),
    regular_monthly_equivalent integer NOT NULL CHECK(regular_monthly_equivalent>=0),
    extra_seat_unit_amount integer CHECK(extra_seat_unit_amount>=0),
    promo_id uuid REFERENCES promo_rates(id),
    promo_expires_at timestamptz,
    PRIMARY KEY(tenant_id,id),
    EXCLUDE USING gist (tenant_id WITH =, valid_during WITH &&),
    CHECK((promo_id IS NULL) = (promo_expires_at IS NULL)),
    CHECK((plan='Core' AND included_seats=1 AND extra_seats<=1)
        OR (plan IN ('Connect','Grow') AND included_seats IN (1,5,10,15) AND included_seats+extra_seats<=15)
        OR (plan='Plus' AND included_seats IN (5,10,15) AND included_seats+extra_seats<=15)
        OR (plan='Custom' AND included_seats>=16 AND signed_contract_ref IS NOT NULL AND custom_base_plan IS NOT NULL)),
    CHECK(custom_base_plan IS NULL OR (plan='Custom' AND custom_base_plan IN ('Core','Connect','Grow','Plus'))),
    CHECK(state<>'trial' OR (plan='Grow' AND upper(valid_during) IS NOT NULL AND upper(valid_during)-lower(valid_during)<=interval '14 days'))
);
CREATE TABLE addon_subscriptions (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    addon text NOT NULL CHECK(addon IN ('marketing_suite','sales_pipeline','receptionist','bookkeeping')),
    effective_during tstzrange NOT NULL CHECK(NOT isempty(effective_during) AND lower_inc(effective_during) AND NOT upper_inc(effective_during)),
    monthly_amount integer NOT NULL CHECK(monthly_amount>=0),
    quote_ref text,
    pause_at_cap boolean NOT NULL DEFAULT false,
    PRIMARY KEY(tenant_id,id),
    EXCLUDE USING gist (tenant_id WITH =, addon WITH =, effective_during WITH &&),
    CHECK(NOT pause_at_cap OR addon='receptionist'),
    CHECK(addon<>'bookkeeping' OR quote_ref IS NOT NULL)
);
CREATE TABLE seat_contract_changes (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    subscription_id uuid NOT NULL,
    changed_by uuid NOT NULL,
    previous_extra smallint NOT NULL CHECK(previous_extra>=0),
    next_extra smallint NOT NULL CHECK(next_extra>=0),
    unit_amount integer NOT NULL CHECK(unit_amount>=0),
    requested_at timestamptz NOT NULL DEFAULT now(),
    effective_at timestamptz NOT NULL,
    idempotency_key text NOT NULL,
    PRIMARY KEY(tenant_id,id),
    FOREIGN KEY(tenant_id,subscription_id) REFERENCES subscriptions(tenant_id,id),
    FOREIGN KEY(tenant_id,changed_by) REFERENCES members(tenant_id,id),
    UNIQUE(tenant_id,idempotency_key)
);
CREATE TABLE role_capabilities (
    role_key text NOT NULL CHECK(role_key IN ('owner','admin','manager','crew_lead','senior_field_crew','field_crew')),
    capability text NOT NULL,
    action text NOT NULL,
    scope text NOT NULL CHECK(scope IN ('own','assigned','crew','all')),
    PRIMARY KEY(role_key,capability,action)
);
CREATE TABLE member_permissions (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    member_id uuid NOT NULL,
    capability text NOT NULL,
    action text NOT NULL,
    scope text CHECK(scope IN ('own','assigned','crew','all')),
    effect text NOT NULL CHECK(effect IN ('allow','deny')),
    changed_by uuid NOT NULL,
    PRIMARY KEY(tenant_id,id),
    UNIQUE(tenant_id,member_id,capability,action),
    FOREIGN KEY(tenant_id,member_id) REFERENCES members(tenant_id,id),
    FOREIGN KEY(tenant_id,changed_by) REFERENCES members(tenant_id,id),
    CHECK(effect='deny' OR scope IS NOT NULL)
);
CREATE TABLE policy_grant_scopes (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    contract_ref text NOT NULL,
    capability text NOT NULL,
    effective_during tstzrange NOT NULL CHECK(NOT isempty(effective_during)),
    PRIMARY KEY(tenant_id,id),
    EXCLUDE USING gist(tenant_id WITH =, capability WITH =, effective_during WITH &&)
);
CREATE TABLE member_notification_preferences (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    member_id uuid NOT NULL,
    event_type text NOT NULL,
    show_in_feed boolean NOT NULL DEFAULT true,
    PRIMARY KEY(tenant_id,id),
    UNIQUE(tenant_id,member_id,event_type),
    FOREIGN KEY(tenant_id,member_id) REFERENCES members(tenant_id,id)
);
CREATE TABLE audit_events (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    actor_id uuid,
    actor_type text NOT NULL CHECK(actor_type IN ('member','worker','support','portal','application')),
    event_type text NOT NULL,
    object_type text NOT NULL,
    object_id uuid NOT NULL,
    safe_diff jsonb NOT NULL DEFAULT '{}',
    request_id uuid NOT NULL,
    happened_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY(tenant_id,id),
    FOREIGN KEY(tenant_id,actor_id) REFERENCES members(tenant_id,id),
    CHECK(actor_type<>'member' OR actor_id IS NOT NULL)
);
CREATE INDEX audit_timeline ON audit_events(tenant_id,object_type,object_id,happened_at DESC,id DESC);
CREATE INDEX audit_feed ON audit_events(tenant_id,happened_at DESC,id DESC);
CREATE TABLE deletion_events (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    audit_id uuid NOT NULL,
    deleted_label text NOT NULL,
    PRIMARY KEY(tenant_id,id),
    UNIQUE(tenant_id,audit_id),
    FOREIGN KEY(tenant_id,audit_id) REFERENCES audit_events(tenant_id,id)
);
CREATE FUNCTION reject_audit_rewrite() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'Stored audit and contract events are append-only' USING ERRCODE='55000';
END
$$;
CREATE TRIGGER immutable_audit BEFORE UPDATE OR DELETE ON audit_events FOR EACH ROW EXECUTE FUNCTION reject_audit_rewrite();
CREATE TRIGGER immutable_deletions BEFORE UPDATE OR DELETE ON deletion_events FOR EACH ROW EXECUTE FUNCTION reject_audit_rewrite();
CREATE TRIGGER immutable_seat_events BEFORE UPDATE OR DELETE ON seat_contract_changes FOR EACH ROW EXECUTE FUNCTION reject_audit_rewrite();
CREATE TABLE outbox_events (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    topic text NOT NULL,
    aggregate_type text NOT NULL,
    aggregate_id uuid NOT NULL,
    aggregate_version bigint NOT NULL CHECK(aggregate_version>0),
    event_version smallint NOT NULL DEFAULT 1,
    payload jsonb NOT NULL,
    correlation_id uuid NOT NULL,
    causation_id uuid,
    recorded_at timestamptz NOT NULL DEFAULT now(),
    next_attempt_at timestamptz NOT NULL DEFAULT now(),
    attempt_count integer NOT NULL DEFAULT 0 CHECK(attempt_count>=0),
    lease_until timestamptz,
    published_at timestamptz,
    dead_at timestamptz,
    last_error_code text,
    PRIMARY KEY(tenant_id,id),
    UNIQUE(tenant_id,topic,aggregate_type,aggregate_id,aggregate_version),
    CHECK(published_at IS NULL OR dead_at IS NULL)
);
CREATE INDEX due_outbox ON outbox_events(next_attempt_at,recorded_at) WHERE published_at IS NULL AND dead_at IS NULL;
CREATE TABLE consumer_receipts (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    event_id uuid NOT NULL,
    consumer text NOT NULL,
    applied_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY(tenant_id,id),
    UNIQUE(tenant_id,event_id,consumer)
);
CREATE TABLE data_exports (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    requester_id uuid NOT NULL,
    resource_kind text NOT NULL,
    fields text[] NOT NULL,
    filters jsonb NOT NULL,
    format text NOT NULL CHECK(format IN ('csv','vcard','pdf')),
    state text NOT NULL CHECK(state IN ('queued','running','ready','failed','expired')),
    encrypted_blob_key text,
    digest bytea,
    expires_at timestamptz NOT NULL,
    requested_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY(tenant_id,id),
    FOREIGN KEY(tenant_id,requester_id) REFERENCES members(tenant_id,id),
    CHECK(state<>'ready' OR (encrypted_blob_key IS NOT NULL AND digest IS NOT NULL))
);

-- Serialize occupancy and contract changes on the same tenant row. Invitations
-- reserve seats. A new tenant can establish its identity before its first contract.
CREATE FUNCTION check_member_capacity() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    seats integer;
    occupied integer;
BEGIN
    IF NEW.state='deactivated' THEN RETURN NEW; END IF;
    PERFORM id FROM tenants WHERE id=NEW.tenant_id FOR UPDATE;
    SELECT included_seats + extra_seats INTO seats FROM subscriptions
      WHERE tenant_id=NEW.tenant_id AND valid_during @> statement_timestamp()
        AND state IN ('paid','trial');
    IF seats IS NULL THEN RETURN NEW; END IF;
    SELECT count(*) INTO occupied FROM members
      WHERE tenant_id=NEW.tenant_id AND state IN ('invited','active') AND id<>NEW.id;
    IF occupied >= seats THEN
        RAISE EXCEPTION 'Contract seat capacity exhausted' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER member_capacity BEFORE INSERT OR UPDATE OF state ON members
    FOR EACH ROW EXECUTE FUNCTION check_member_capacity();
CREATE FUNCTION check_contract_capacity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    PERFORM id FROM tenants WHERE id=NEW.tenant_id FOR UPDATE;
    IF NEW.state IN ('paid','trial') AND NEW.valid_during @> statement_timestamp()
       AND (SELECT count(*) FROM members WHERE tenant_id=NEW.tenant_id
            AND state IN ('invited','active')) > NEW.included_seats+NEW.extra_seats THEN
        RAISE EXCEPTION 'Contract would leave active or invited members without seats' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER contract_capacity BEFORE INSERT OR UPDATE ON subscriptions
    FOR EACH ROW EXECUTE FUNCTION check_contract_capacity();

CREATE FUNCTION validate_deletion_event() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NOT EXISTS (SELECT FROM audit_events WHERE tenant_id=NEW.tenant_id AND id=NEW.audit_id
            AND event_type='deleted' AND object_type IN ('client','property','request','quote','job','visit','invoice','note')) THEN
        RAISE EXCEPTION 'Deletion log requires a supported record deletion' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER deletion_evidence BEFORE INSERT ON deletion_events
    FOR EACH ROW EXECUTE FUNCTION validate_deletion_event();

-- Only the observation window is asserted. Annual offers persist for the first
-- contract year; monthly offers last three months after eligible acceptance.
INSERT INTO promo_rates(offer_code, plan, included_seats, commitment, offer_window,
                        discounted_months, monthly_equivalent)
SELECT 'US-NOV2026', prices.plan, prices.seats, terms.commitment,
       daterange('2026-11-29','2026-12-01','[)'), terms.months, terms.amount
FROM (VALUES ('Core',1,3000,2000,2100),
    ('Connect',1,8400,6000,7000),('Connect',5,12000,8500,10500),
    ('Connect',10,18000,13000,16100),('Connect',15,24000,17000,21000),
    ('Grow',1,12000,8500,10500),('Grow',5,18000,13000,16100),
    ('Grow',10,24000,17500,21000),('Grow',15,30000,21500,28000),
    ('Plus',5,30000,22000,28000),('Plus',10,36000,25000,31500),
    ('Plus',15,42000,30000,37100)
) AS prices(plan,seats,flex,monthlyterm,annual)
CROSS JOIN LATERAL (VALUES ('month_to_month',3,prices.flex),
    ('monthly_12m_term',3,prices.monthlyterm),
    ('annual_prepaid',12,prices.annual)) AS terms(commitment,months,amount);

-- The role table is a reusable resource/action preset. A resolver maps its
-- feature operation to this resource, action and the fields in its projection.
INSERT INTO role_capabilities(role_key, capability, action, scope)
SELECT role_key, capability, action, 'all'
FROM unnest(ARRAY['owner','admin']) AS r(role_key)
CROSS JOIN unnest(ARRAY['clients','properties','requests','quotes','jobs','visits','invoices',
    'checklists','notes','media','schedule','expenses','timesheets','pipeline','marketing',
    'reports','custom_reports','payments','automations','sites','integrations']) AS c(capability)
CROSS JOIN unnest(ARRAY['read','create','edit','delete']) AS a(action);
INSERT INTO role_capabilities(role_key, capability, action, scope)
SELECT role_key, capability, action, 'all'
FROM unnest(ARRAY['owner','admin']) AS r(role_key)
CROSS JOIN (VALUES
 ('team','configure'),('subscriptions','configure'),('settings','configure'),
 ('security','configure'),('audit_deletions','read'),('pricing','read'),
 ('margin','read'),('margin','edit'),('timesheets','approve'),('pay_periods','confirm_paid'),
 ('expense_reimbursements','confirm'),('business_ai','use'),('mcp','authorize'),
 ('exports','create'),('history','read'),('activity','read'),('support','use'),
 ('support','authorize')) AS g(capability,action);
INSERT INTO role_capabilities VALUES
    ('owner','ownership','transfer','all'),('owner','payout_account','configure','all');
INSERT INTO role_capabilities(role_key,capability,action,scope)
SELECT 'manager', capability, action, 'all'
FROM unnest(ARRAY['clients','properties','requests','quotes','jobs','visits','invoices','checklists',
    'notes','schedule','expenses','timesheets','media']) AS c(capability)
CROSS JOIN unnest(ARRAY['read','create','edit']) AS a(action);
INSERT INTO role_capabilities VALUES
    ('manager','pricing','read','all'),('manager','timesheets','approve','all'),
    ('manager','reports','read','all'),('manager','history','read','all'),
    ('manager','activity','read','all'),('manager','support','use','own');
INSERT INTO role_capabilities(role_key,capability,action,scope)
SELECT role_key, capability, action,
   CASE WHEN capability IN ('support','expenses','timesheets') THEN 'own'
        WHEN role_key='crew_lead' THEN 'crew' ELSE 'assigned' END
FROM unnest(ARRAY['crew_lead','senior_field_crew','field_crew']) AS r(role_key)
CROSS JOIN (VALUES ('schedule','read'),('visits','read'),('visits','complete'),
    ('jobs','read'),('checklists','read'),('checklists','complete'),('notes','read'),
    ('notes','create'),('media','read'),('media','create'),('timesheets','read'),
    ('timesheets','create'),('timesheets','edit'),('expenses','create'),
    ('support','use'),('activity','read'),('history','read')) AS g(capability,action);
INSERT INTO role_capabilities VALUES ('crew_lead','visits','edit','crew'),
    ('senior_field_crew','visits','edit','assigned');

CREATE FUNCTION invalidate_deactivated_sessions() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.state='deactivated' AND OLD.state<>'deactivated' THEN
        UPDATE access_sessions SET revoked_at=now()
            WHERE tenant_id=NEW.tenant_id AND member_id=NEW.id AND revoked_at IS NULL;
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER deactivate_sessions AFTER UPDATE OF state ON members
    FOR EACH ROW EXECUTE FUNCTION invalidate_deactivated_sessions();
CREATE INDEX active_sessions_by_member ON access_sessions(tenant_id,member_id) WHERE revoked_at IS NULL;
