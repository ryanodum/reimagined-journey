-- Public lookup accepts only the high-entropy published URL. API clients never choose a tenant.
CREATE TABLE intake_links (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    form_id uuid NOT NULL,
    public_token text NOT NULL UNIQUE DEFAULT encode(gen_random_bytes(32),'hex'),
    PRIMARY KEY(tenant_id,id),
    FOREIGN KEY(tenant_id,form_id) REFERENCES booking_forms(tenant_id,id),
    UNIQUE(tenant_id,form_id)
);
CREATE TABLE intake_publications (
    tenant_id uuid NOT NULL REFERENCES tenants(id), id uuid NOT NULL,
    member_id uuid NOT NULL, input_digest bytea NOT NULL, result jsonb NOT NULL,
    PRIMARY KEY(tenant_id,id), FOREIGN KEY(tenant_id,member_id) REFERENCES members(tenant_id,id)
);
CREATE TABLE intake_submissions (
    tenant_id uuid NOT NULL REFERENCES tenants(id), id uuid NOT NULL DEFAULT gen_random_uuid(),
    request_id uuid NOT NULL, form_id uuid NOT NULL, submission_key uuid NOT NULL, input_digest bytea NOT NULL,
    confirmed_client_id uuid, FOREIGN KEY(tenant_id,confirmed_client_id) REFERENCES clients(tenant_id,id),
    receipt_token text NOT NULL DEFAULT encode(gen_random_bytes(32),'hex'), result jsonb,
    PRIMARY KEY(tenant_id,id), UNIQUE(tenant_id,form_id,submission_key), UNIQUE(tenant_id,request_id),
    FOREIGN KEY(tenant_id,request_id) REFERENCES requests(tenant_id,id),
    FOREIGN KEY(tenant_id,form_id) REFERENCES booking_forms(tenant_id,id)
);
CREATE TABLE intake_duplicate_candidates (
    tenant_id uuid NOT NULL REFERENCES tenants(id), id uuid NOT NULL DEFAULT gen_random_uuid(),
    request_id uuid NOT NULL, candidate_id uuid NOT NULL,
    PRIMARY KEY(tenant_id,id), UNIQUE(tenant_id,request_id,candidate_id),
    FOREIGN KEY(tenant_id,request_id) REFERENCES requests(tenant_id,id),
    FOREIGN KEY(tenant_id,candidate_id) REFERENCES clients(tenant_id,id)
);
CREATE TABLE intake_image_content (
    tenant_id uuid NOT NULL REFERENCES tenants(id), id uuid NOT NULL,
    content bytea NOT NULL CHECK(octet_length(content) BETWEEN 1 AND 10000000),
    PRIMARY KEY(tenant_id,id), FOREIGN KEY(tenant_id,id) REFERENCES media_assets(tenant_id,id)
);
ALTER TABLE request_uploads ADD COLUMN question_id uuid;
-- Question IDs bind to the immutable versioned JSON, even after editing the live form builder.
CREATE UNIQUE INDEX one_quote_per_intake_request ON quotes(tenant_id,request_id) WHERE request_id IS NOT NULL AND reverted_at IS NULL;
DO $$
DECLARE rel text;
BEGIN
  FOREACH rel IN ARRAY ARRAY['intake_links','intake_publications','intake_submissions','intake_duplicate_candidates','intake_image_content'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',rel);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',rel);
    EXECUTE format('CREATE POLICY tenant_fence ON %I AS RESTRICTIVE USING (tenant_id=fsm.tenant_id()) WITH CHECK (tenant_id=fsm.tenant_id())',rel);
    EXECUTE format('CREATE POLICY tenant_access ON %I USING (true) WITH CHECK (true)',rel);
  END LOOP;
END $$;
CREATE FUNCTION fsm.lookup_published_form(token text) RETURNS TABLE(tenant_id uuid,form_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog,pg_temp AS $$
 SELECT l.tenant_id,l.form_id FROM public.intake_links l
 JOIN public.booking_forms f ON (f.tenant_id,f.id)=(l.tenant_id,l.form_id)
 JOIN public.tenants t ON t.id=l.tenant_id
 WHERE l.public_token=token AND length(token)=64 AND f.status='published' AND t.access_state='open'
 AND EXISTS(SELECT 1 FROM public.subscriptions s WHERE s.tenant_id=t.id AND s.state IN ('trial','paid') AND s.valid_during @> statement_timestamp())
$$;
REVOKE ALL ON FUNCTION fsm.lookup_published_form(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fsm.lookup_published_form(text) TO fsm_app_runtime;
GRANT SELECT,INSERT,UPDATE ON intake_links,intake_submissions,booking_forms,booking_work_windows TO fsm_app_runtime;
GRANT SELECT,INSERT ON intake_publications,intake_duplicate_candidates,intake_image_content,booking_form_versions TO fsm_app_runtime;
GRANT SELECT,INSERT,DELETE ON booking_pages,booking_questions,booking_form_services TO fsm_app_runtime;
GRANT DELETE ON booking_work_windows TO fsm_app_runtime;
GRANT SELECT,INSERT,UPDATE ON clients,properties,requests,quotes TO fsm_app_runtime;
GRANT SELECT,INSERT ON contacts,contact_methods,property_contacts,client_attributions,requested_services,
 request_uploads,media_assets,quote_lines TO fsm_app_runtime;
GRANT SELECT ON services,catalog_items,assessments,schedule_assignments,schedule_crews,crew_memberships TO fsm_app_runtime;

GRANT UPDATE(property_id) ON schedule_items TO fsm_app_runtime;
ALTER TABLE requests ADD COLUMN recorded_by uuid, ADD COLUMN staff_input_digest bytea,
 ADD FOREIGN KEY(tenant_id,recorded_by) REFERENCES members(tenant_id,id);
