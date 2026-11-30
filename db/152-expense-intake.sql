-- A batch reserves document positions before file transfer. Workers see only sealed submissions.
ALTER TABLE ocr_submissions ADD COLUMN expected_files smallint CHECK(expected_files BETWEEN 1 AND 25),
 ADD COLUMN requested_mode text NOT NULL DEFAULT 'auto' CHECK(requested_mode IN ('auto','manual')),
 ADD COLUMN request_hash bytea, ADD COLUMN sealed_at timestamptz;
ALTER TABLE ocr_submissions ADD CONSTRAINT mobile_receipt_photo_count CHECK(channel NOT IN ('mobile','job') OR expected_files<=5);
ALTER TABLE expense_dropboxes ADD COLUMN owner_member_id uuid,
 ADD FOREIGN KEY(tenant_id,owner_member_id) REFERENCES members(tenant_id,id);
CREATE UNIQUE INDEX one_live_expense_dropbox ON expense_dropboxes(tenant_id) WHERE active;
CREATE TABLE expense_file_slots (
 tenant_id uuid NOT NULL REFERENCES tenants(id),batch_id uuid NOT NULL,ordinal smallint NOT NULL CHECK(ordinal BETWEEN 1 AND 25),
 name text NOT NULL,mime text NOT NULL,expected_bytes bigint NOT NULL CHECK(expected_bytes BETWEEN 1 AND 500000000),asset_id uuid,
 PRIMARY KEY(tenant_id,batch_id,ordinal),FOREIGN KEY(tenant_id,batch_id) REFERENCES ocr_submissions(tenant_id,id),
 FOREIGN KEY(tenant_id,asset_id) REFERENCES media_assets(tenant_id,id),UNIQUE(tenant_id,asset_id)
);
CREATE TABLE expense_file_chunks (
 tenant_id uuid NOT NULL REFERENCES tenants(id),asset_id uuid NOT NULL,seq int NOT NULL CHECK(seq>=0),
 content bytea NOT NULL CHECK(octet_length(content) BETWEEN 1 AND 1048576),
 PRIMARY KEY(tenant_id,asset_id,seq),FOREIGN KEY(tenant_id,asset_id) REFERENCES media_assets(tenant_id,id)
);
ALTER TABLE ocr_documents ADD COLUMN revision integer NOT NULL DEFAULT 1,ADD COLUMN fields jsonb NOT NULL DEFAULT '{}',
 ADD COLUMN extraction_provider text,ADD COLUMN review_note text,ADD COLUMN match_reason text,
 ADD COLUMN claimed_until timestamptz,ADD COLUMN claim_id uuid,ADD COLUMN attempts integer NOT NULL DEFAULT 0,
 ADD COLUMN due_at timestamptz NOT NULL DEFAULT now(),ADD COLUMN last_error text;
CREATE INDEX due_expense_ocr ON ocr_documents(tenant_id,due_at,claimed_until) WHERE state='queued';
ALTER TABLE expenses ADD COLUMN revision integer NOT NULL DEFAULT 1;
CREATE TABLE expense_edits (
 tenant_id uuid NOT NULL REFERENCES tenants(id),command_id uuid NOT NULL,expense_id uuid NOT NULL,
 reversal_id uuid NOT NULL,replacement_id uuid NOT NULL,
 PRIMARY KEY(tenant_id,command_id),FOREIGN KEY(tenant_id,expense_id) REFERENCES expenses(tenant_id,id),
 FOREIGN KEY(tenant_id,reversal_id) REFERENCES journal_entries(tenant_id,id),FOREIGN KEY(tenant_id,replacement_id) REFERENCES journal_entries(tenant_id,id)
);
DO $$ DECLARE tab text; BEGIN
 FOREACH tab IN ARRAY ARRAY['expense_file_slots','expense_file_chunks','expense_edits'] LOOP
 EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',tab);EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',tab);
 EXECUTE format('CREATE POLICY tenant_fence ON %I AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id())',tab);
 EXECUTE format('CREATE POLICY tenant_access ON %I USING(true) WITH CHECK(true)',tab);END LOOP;
END $$;
GRANT SELECT,INSERT ON expense_file_slots,expense_file_chunks,expense_edits,expense_dropboxes,ocr_submissions,ocr_documents,expense_categories TO fsm_app_runtime;
GRANT UPDATE(asset_id) ON expense_file_slots TO fsm_app_runtime;
GRANT UPDATE(sealed_at) ON ocr_submissions TO fsm_app_runtime;
GRANT UPDATE(active,rotated_at) ON expense_dropboxes TO fsm_app_runtime;
GRANT UPDATE(state,revision,supplier,invoice_reference,document_date,total_minor,currency,reviewer_id,reviewed_at,proposed_job_id,review_note) ON ocr_documents TO fsm_app_runtime;
GRANT UPDATE(ocr_document_id,revision,title,supplier,amount_minor,job_id,expense_on,category_id,receipt_reference,reimbursable) ON expenses TO fsm_app_runtime;
GRANT SELECT ON ocr_documents,ocr_submissions,expense_file_slots,expense_file_chunks,media_assets,expense_dropboxes,jobs,purchase_orders TO fsm_worker_runtime;
GRANT SELECT ON purchase_orders TO fsm_app_runtime;
GRANT UPDATE(fields,supplier,invoice_reference,po_reference,document_date,total_minor,currency,proposed_job_id,confidence,
 state,revision,extraction_provider,review_note,match_reason,claimed_until,claim_id,attempts,due_at,last_error) ON ocr_documents TO fsm_worker_runtime;
CREATE FUNCTION fsm.expense_forward_target(tag text) RETURNS TABLE(tenant_id uuid,box_id uuid,owner_id uuid)
 LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
 SELECT b.tenant_id,b.id,b.owner_member_id FROM public.expense_dropboxes b JOIN public.tenants t ON t.id=b.tenant_id AND t.access_state='open'
 JOIN public.members m ON(m.tenant_id,m.id)=(b.tenant_id,b.owner_member_id) AND m.state='active' WHERE b.address_key=tag AND b.active;
$$;
REVOKE ALL ON FUNCTION fsm.expense_forward_target(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fsm.expense_forward_target(text) TO fsm_app_runtime;
