-- Install cross-domain links once field execution, billing and media tables exist.
ALTER TABLE jobs
    ADD COLUMN request_id uuid,
    ADD COLUMN salesperson_id uuid,
    ADD FOREIGN KEY (tenant_id, salesperson_id) REFERENCES members(tenant_id, id),
    ADD FOREIGN KEY (tenant_id, client_id, request_id) REFERENCES requests(tenant_id, client_id, id),
    ADD FOREIGN KEY (tenant_id, client_id, quote_id) REFERENCES quotes(tenant_id, client_id, id);
ALTER TABLE invoices
    ADD COLUMN salesperson_id uuid,
    ADD FOREIGN KEY (tenant_id, salesperson_id) REFERENCES members(tenant_id, id);
ALTER TABLE job_lines
    ADD COLUMN source_quote_line_id uuid,
    ADD FOREIGN KEY (tenant_id, source_quote_line_id) REFERENCES quote_lines(tenant_id, id);
CREATE TABLE appointment_confirmations (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    client_id uuid NOT NULL,
    schedule_item_id uuid NOT NULL,
    schedule_revision bigint NOT NULL CHECK (schedule_revision > 0),
    item_kind text NOT NULL CHECK (item_kind IN ('assessment','visit')),
    confirmed_by uuid NOT NULL,
    confirmed_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, schedule_item_id, schedule_revision),
    FOREIGN KEY (tenant_id, schedule_item_id, item_kind) REFERENCES schedule_items(tenant_id, id, kind),
    FOREIGN KEY (tenant_id, client_id, confirmed_by) REFERENCES contacts(tenant_id, client_id, id)
);

CREATE FUNCTION verify_appointment_customer() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    live_revision bigint;
    appointment_client uuid;
BEGIN
    SELECT version INTO live_revision FROM schedule_items
        WHERE tenant_id = NEW.tenant_id AND id = NEW.schedule_item_id AND state = 'open' AND local_day IS NOT NULL FOR SHARE;
    IF live_revision IS DISTINCT FROM NEW.schedule_revision THEN
        RAISE EXCEPTION 'Confirmation requires a currently scheduled appointment revision' USING ERRCODE='23514';
    END IF;
    IF NEW.item_kind = 'visit' THEN
        SELECT j.client_id INTO appointment_client FROM jobs j INNER JOIN visits v
            ON (j.tenant_id,j.id) = (v.tenant_id,v.job_id)
            WHERE v.tenant_id = NEW.tenant_id AND v.schedule_item_id = NEW.schedule_item_id;
    ELSE
        SELECT r.client_id INTO appointment_client FROM requests r INNER JOIN assessments a
            ON (r.tenant_id,r.id) = (a.tenant_id,a.request_id)
            WHERE a.tenant_id = NEW.tenant_id AND a.schedule_item_id = NEW.schedule_item_id;
    END IF;
    IF appointment_client IS DISTINCT FROM NEW.client_id THEN
        RAISE EXCEPTION 'Appointment is outside the customer scope' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER verify_appointment_confirmation BEFORE INSERT OR UPDATE ON appointment_confirmations
FOR EACH ROW EXECUTE FUNCTION verify_appointment_customer();

CREATE TABLE portal_change_requests (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    client_id uuid NOT NULL,
    contact_id uuid NOT NULL,
    schedule_item_id uuid,
    requested_change jsonb NOT NULL,
    state text NOT NULL CHECK (state IN ('pending','accepted','declined')),
    reviewed_by uuid,
    reviewed_at timestamptz,
    submitted_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    CHECK ((state = 'pending') = (reviewed_at IS NULL)),
    CHECK ((reviewed_by IS NULL) = (reviewed_at IS NULL)),
    FOREIGN KEY (tenant_id, schedule_item_id) REFERENCES schedule_items(tenant_id, id),
    FOREIGN KEY (tenant_id, client_id, contact_id) REFERENCES contacts(tenant_id, client_id, id),
    FOREIGN KEY (tenant_id, reviewed_by) REFERENCES members(tenant_id, id)
);

ALTER TABLE catalog_items ADD FOREIGN KEY (tenant_id, image_asset_id) REFERENCES media_assets(tenant_id, id);
ALTER TABLE booking_forms ADD FOREIGN KEY (tenant_id, logo_asset_id) REFERENCES media_assets(tenant_id, id);
ALTER TABLE portal_settings ADD FOREIGN KEY (tenant_id, logo_asset_id) REFERENCES media_assets(tenant_id, id);
ALTER TABLE document_styles ADD FOREIGN KEY (tenant_id, logo_asset_id) REFERENCES media_assets(tenant_id, id);
ALTER TABLE quote_sections ADD FOREIGN KEY (tenant_id, header_asset_id) REFERENCES media_assets(tenant_id, id);
ALTER TABLE media_assets
    ADD UNIQUE (tenant_id, id, byte_length, mime_type),
    ADD UNIQUE (tenant_id, id, byte_length);
ALTER TABLE request_uploads ADD FOREIGN KEY (tenant_id, asset_id, byte_count, mime_type)
    REFERENCES media_assets(tenant_id, id, byte_length, mime_type);
ALTER TABLE quote_lines ADD FOREIGN KEY (tenant_id, image_asset_id, image_bytes) REFERENCES media_assets(tenant_id, id, byte_length);
ALTER TABLE quote_media ADD FOREIGN KEY (tenant_id, asset_id, byte_count) REFERENCES media_assets(tenant_id, id, byte_length);

-- Generated keys let a value refer to exactly one existing owner in the same tenant.
ALTER TABLE custom_field_values
    ADD COLUMN client_id uuid GENERATED ALWAYS AS (CASE WHEN entity_kind='client' THEN entity_id END) STORED,
    ADD COLUMN property_id uuid GENERATED ALWAYS AS (CASE WHEN entity_kind='property' THEN entity_id END) STORED,
    ADD COLUMN quote_id uuid GENERATED ALWAYS AS (CASE WHEN entity_kind='quote' THEN entity_id END) STORED,
    ADD COLUMN job_id uuid GENERATED ALWAYS AS (CASE WHEN entity_kind='job' THEN entity_id END) STORED,
    ADD COLUMN invoice_id uuid GENERATED ALWAYS AS (CASE WHEN entity_kind='invoice' THEN entity_id END) STORED,
    ADD COLUMN member_id uuid GENERATED ALWAYS AS (CASE WHEN entity_kind='member' THEN entity_id END) STORED,
    ADD FOREIGN KEY (tenant_id, client_id) REFERENCES clients(tenant_id, id),
    ADD FOREIGN KEY (tenant_id, property_id) REFERENCES properties(tenant_id, id),
    ADD FOREIGN KEY (tenant_id, quote_id) REFERENCES quotes(tenant_id, id),
    ADD FOREIGN KEY (tenant_id, job_id) REFERENCES jobs(tenant_id, id),
    ADD FOREIGN KEY (tenant_id, invoice_id) REFERENCES invoices(tenant_id, id),
    ADD FOREIGN KEY (tenant_id, member_id) REFERENCES members(tenant_id, id);
