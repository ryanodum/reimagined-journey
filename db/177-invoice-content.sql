CREATE TABLE invoice_publications (
 tenant_id uuid NOT NULL REFERENCES tenants(id), id uuid NOT NULL DEFAULT gen_random_uuid(),
 invoice_id uuid NOT NULL, media_id uuid NOT NULL, asset_id uuid NOT NULL, published_by uuid NOT NULL,
 filename text NOT NULL CHECK(length(filename) BETWEEN 1 AND 255), mime_type text NOT NULL,
 byte_length bigint NOT NULL CHECK(byte_length BETWEEN 1 AND 500000000), digest bytea NOT NULL CHECK(octet_length(digest)=32),
 published_at timestamptz NOT NULL DEFAULT now(), original_asset_id uuid, original_origin_key text,
 PRIMARY KEY(tenant_id,id), UNIQUE(tenant_id,media_id), FOREIGN KEY(tenant_id,media_id) REFERENCES invoice_media(tenant_id,id),
 FOREIGN KEY(tenant_id,invoice_id) REFERENCES invoices(tenant_id,id),FOREIGN KEY(tenant_id,asset_id) REFERENCES media_assets(tenant_id,id),
 FOREIGN KEY(tenant_id,published_by) REFERENCES members(tenant_id,id)
);
CREATE INDEX invoice_publications_by_document ON invoice_publications(tenant_id,invoice_id,published_at,id);
CREATE TABLE invoice_signatures (
 tenant_id uuid NOT NULL REFERENCES tenants(id), id uuid NOT NULL DEFAULT gen_random_uuid(),
 invoice_id uuid NOT NULL, revision integer NOT NULL, signer text NOT NULL CHECK(length(signer) BETWEEN 1 AND 200),
 consent_text text NOT NULL, strokes jsonb NOT NULL, asset_id uuid NOT NULL, note_id uuid NOT NULL,
 signed_by_member uuid NOT NULL, signed_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(tenant_id,id), UNIQUE(tenant_id,invoice_id,revision),
 FOREIGN KEY(tenant_id,invoice_id) REFERENCES invoices(tenant_id,id),FOREIGN KEY(tenant_id,asset_id) REFERENCES media_assets(tenant_id,id),
 FOREIGN KEY(tenant_id,note_id) REFERENCES field_notes(tenant_id,id),FOREIGN KEY(tenant_id,signed_by_member) REFERENCES members(tenant_id,id)
);
DO $$ DECLARE n text; BEGIN FOREACH n IN ARRAY ARRAY['invoice_publications','invoice_signatures'] LOOP
 EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',n); EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',n);
 EXECUTE format('CREATE POLICY tenant_fence ON %I AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id())',n);
 EXECUTE format('CREATE POLICY tenant_access ON %I USING(true) WITH CHECK(true)',n);
END LOOP; END $$;
CREATE FUNCTION fsm.preserve_invoice_content() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Published invoice content is immutable'; END $$;
CREATE TRIGGER freeze_invoice_publication BEFORE UPDATE OR DELETE ON invoice_publications FOR EACH ROW EXECUTE FUNCTION fsm.preserve_invoice_content();
CREATE TRIGGER freeze_invoice_signature BEFORE UPDATE OR DELETE ON invoice_signatures FOR EACH ROW EXECUTE FUNCTION fsm.preserve_invoice_content();
GRANT SELECT,INSERT ON invoice_publications,invoice_signatures,invoice_media TO fsm_app_runtime;
GRANT SELECT,INSERT,UPDATE(view_count) ON invoice_edit_views TO fsm_app_runtime;
GRANT SELECT ON invoice_publications,invoice_media TO fsm_worker_runtime;
