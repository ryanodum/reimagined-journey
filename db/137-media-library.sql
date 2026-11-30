CREATE TABLE client_library_uploads(
 tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL,client_id uuid NOT NULL,property_id uuid,uploaded_by uuid NOT NULL,
 PRIMARY KEY(tenant_id,id),FOREIGN KEY(tenant_id,id) REFERENCES field_asset_uploads(tenant_id,id),
 FOREIGN KEY(tenant_id,client_id) REFERENCES clients(tenant_id,id),
 FOREIGN KEY(tenant_id,client_id,property_id) REFERENCES properties(tenant_id,client_id,id),
 FOREIGN KEY(tenant_id,uploaded_by) REFERENCES members(tenant_id,id)
);
ALTER TABLE field_asset_uploads DROP CONSTRAINT field_asset_uploads_purpose_check,
 ADD CHECK(purpose IN('note','checklist','library'));
CREATE TABLE media_library_reuses(
 tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL DEFAULT gen_random_uuid(),
 asset_id uuid NOT NULL,origin_key text NOT NULL,client_id uuid NOT NULL,note_id uuid NOT NULL,
 target_kind text NOT NULL,target_id uuid NOT NULL,linked_by uuid NOT NULL,linked_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(tenant_id,id),UNIQUE(tenant_id,note_id,asset_id),
 FOREIGN KEY(tenant_id,asset_id) REFERENCES media_assets(tenant_id,id),FOREIGN KEY(tenant_id,client_id) REFERENCES clients(tenant_id,id),
 FOREIGN KEY(tenant_id,note_id) REFERENCES field_notes(tenant_id,id),FOREIGN KEY(tenant_id,linked_by) REFERENCES members(tenant_id,id)
);
CREATE TABLE media_index_jobs(
 tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL DEFAULT gen_random_uuid(),
 asset_id uuid NOT NULL,model_revision text NOT NULL,state text NOT NULL CHECK(state IN('queued','leased','ready','failed')),
 attempts smallint NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 6),due_at timestamptz NOT NULL DEFAULT now(),lease_id uuid,
 leased_until timestamptz,last_error text,PRIMARY KEY(tenant_id,id),UNIQUE(tenant_id,asset_id,model_revision),
 FOREIGN KEY(tenant_id,asset_id) REFERENCES media_assets(tenant_id,id),CHECK((state='leased')=(lease_id IS NOT NULL AND leased_until IS NOT NULL))
);
CREATE INDEX media_job_due ON media_index_jobs(tenant_id,due_at,id) WHERE state IN('queued','leased');
CREATE TABLE library_share_sources(
 tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL,asset_id uuid NOT NULL,origin_key text NOT NULL,
 PRIMARY KEY(tenant_id,id),FOREIGN KEY(tenant_id,id) REFERENCES field_share_deliveries(tenant_id,id),
 FOREIGN KEY(tenant_id,asset_id) REFERENCES media_assets(tenant_id,id)
);
ALTER TABLE field_share_deliveries DROP CONSTRAINT field_share_deliveries_kind_check,ADD CHECK(kind IN('note','checklist','treatment','asset'));
DO $$ DECLARE table_name text; BEGIN
 FOREACH table_name IN ARRAY ARRAY['client_library_uploads','media_library_reuses','media_index_jobs','library_share_sources'] LOOP
   EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',table_name);
   EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',table_name);
   EXECUTE format('CREATE POLICY tenant_fence ON %I AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id())',table_name);
   EXECUTE format('CREATE POLICY tenant_access ON %I USING(true) WITH CHECK(true)',table_name);
 END LOOP;
END $$;

-- Each source row describes an actual business relationship. The domain must
-- authorize that relationship before returning its label, author, asset or vector score.
CREATE VIEW fsm.library_work_records WITH(security_invoker=true) AS
 SELECT tenant_id,id,'client'::text kind,id client_id,NULL::uuid property_id,display_name title,NULL::text search_title FROM clients WHERE merged_into IS NULL
 UNION ALL SELECT tenant_id,id,'request',client_id,property_id,summary,NULL FROM requests
 UNION ALL SELECT q.tenant_id,q.id,'quote',q.client_id,q.property_id,
   q.quote_number,concat_ws(' ',q.quote_number,(SELECT string_agg(s.title,' ' ORDER BY s.position) FROM quote_sections s WHERE s.tenant_id=q.tenant_id AND s.quote_id=q.id AND s.kind='intro')) FROM quotes q WHERE q.reverted_at IS NULL
 UNION ALL SELECT tenant_id,id,'job',client_id,property_id,title,title FROM jobs
 UNION ALL SELECT v.tenant_id,v.id,'visit',j.client_id,j.property_id,j.title,j.title FROM visits v JOIN jobs j ON(j.tenant_id,j.id)=(v.tenant_id,v.job_id)
 UNION ALL SELECT a.tenant_id,a.id,'assessment',r.client_id,r.property_id,r.summary,NULL FROM assessments a JOIN requests r ON(r.tenant_id,r.id)=(a.tenant_id,a.request_id)
 UNION ALL SELECT tenant_id,id,'invoice',client_id,property_id,number,NULL FROM invoices;
CREATE VIEW fsm.library_origins WITH(security_invoker=true) AS
 SELECT f.tenant_id,f.asset_id,'note:'||f.id||':'||l.id origin_key,'note'::text source_type,l.record_kind parent_kind,l.record_id parent_id,n.id document_id,w.client_id,w.property_id,w.title,w.search_title,n.author_id source_author
 FROM field_attachments f JOIN field_notes n ON(n.tenant_id,n.id)=(f.tenant_id,f.record_id) JOIN note_links l ON(l.tenant_id,l.note_id)=(n.tenant_id,n.id)
 JOIN fsm.library_work_records w ON(w.tenant_id,w.kind,w.id)=(l.tenant_id,l.record_kind,l.record_id)
 WHERE f.record_kind='note'
 UNION ALL SELECT p.tenant_id,p.asset_id,'checklist:'||p.id,'checklist',w.kind,w.id,i.id,w.client_id,w.property_id,w.title,w.search_title,m.created_by
 FROM checklist_photos p JOIN checklist_instances i ON(i.tenant_id,i.id)=(p.tenant_id,p.instance_id) JOIN media_assets m ON(m.tenant_id,m.id)=(p.tenant_id,p.asset_id)
 LEFT JOIN visits v ON(v.tenant_id,v.schedule_item_id)=(i.tenant_id,i.schedule_item_id)
 LEFT JOIN assessments a ON(a.tenant_id,a.schedule_item_id)=(i.tenant_id,i.schedule_item_id)
 JOIN fsm.library_work_records w ON w.tenant_id=p.tenant_id AND ((w.kind='visit' AND w.id=v.id) OR(w.kind='assessment' AND w.id=a.id))
 UNION ALL SELECT l.tenant_id,l.asset_id,'quote:'||l.quote_id||':'||l.kind||':'||l.asset_id,'quote','quote',w.id,w.id,w.client_id,w.property_id,w.title,w.search_title,l.member_id
 FROM quote_asset_links l JOIN fsm.library_work_records w ON(w.tenant_id,w.id,w.kind)=(l.tenant_id,l.quote_id,'quote')
 UNION ALL SELECT u.tenant_id,u.id,'upload:'||u.id,'upload','client',u.client_id,u.id,u.client_id,u.property_id,w.title,NULL,u.uploaded_by
 FROM client_library_uploads u JOIN fsm.library_work_records w ON(w.tenant_id,w.id,w.kind)=(u.tenant_id,u.client_id,'client');
CREATE INDEX library_attachment_source ON field_attachments(tenant_id,record_kind,record_id);
CREATE INDEX library_file_client ON client_library_uploads(tenant_id,client_id,property_id);
CREATE INDEX library_reuse_target ON media_library_reuses(tenant_id,target_kind,target_id,note_id);
GRANT SELECT,INSERT ON client_library_uploads,media_library_reuses,library_share_sources TO fsm_app_runtime;
GRANT SELECT ON fsm.library_origins,fsm.library_work_records,media_index_jobs,media_embeddings TO fsm_app_runtime;
GRANT SELECT ON client_library_uploads,media_library_reuses,library_share_sources,fsm.library_origins,fsm.library_work_records,field_asset_uploads,field_asset_chunks,media_assets,field_attachments,checklist_photos,quote_sections,quote_asset_links,quote_asset_parts,quote_asset_content TO fsm_worker_runtime;
GRANT SELECT,INSERT,UPDATE ON media_index_jobs,media_embeddings TO fsm_worker_runtime;
