CREATE TABLE field_record_commands (
 tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL,author_id uuid NOT NULL,operation text NOT NULL,digest bytea NOT NULL,
 result jsonb NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(tenant_id,id),FOREIGN KEY(tenant_id,author_id) REFERENCES members(tenant_id,id)
);
CREATE TABLE field_asset_uploads (
 tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL,author_id uuid NOT NULL,parent_kind text NOT NULL,parent_id uuid NOT NULL,
 PRIMARY KEY(tenant_id,id),FOREIGN KEY(tenant_id,id) REFERENCES media_assets(tenant_id,id),FOREIGN KEY(tenant_id,author_id) REFERENCES members(tenant_id,id)
);
CREATE TABLE field_asset_chunks (
 tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL DEFAULT gen_random_uuid(),asset_id uuid NOT NULL,position integer NOT NULL CHECK(position>=0),
 content bytea NOT NULL CHECK(octet_length(content) BETWEEN 1 AND 1048576),PRIMARY KEY(tenant_id,id),UNIQUE(tenant_id,asset_id,position),FOREIGN KEY(tenant_id,asset_id) REFERENCES field_asset_uploads(tenant_id,id)
);
CREATE TABLE job_checklist_defaults(
 tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL DEFAULT gen_random_uuid(),job_id uuid NOT NULL,template_id uuid NOT NULL,version_id uuid NOT NULL,
 PRIMARY KEY(tenant_id,id),UNIQUE(tenant_id,job_id,template_id),FOREIGN KEY(tenant_id,job_id) REFERENCES jobs(tenant_id,id),
 FOREIGN KEY(tenant_id,template_id) REFERENCES checklist_templates(tenant_id,id),FOREIGN KEY(tenant_id,version_id) REFERENCES checklist_versions(tenant_id,id)
);
ALTER TABLE checklist_instances ADD COLUMN template_id uuid,ADD FOREIGN KEY(tenant_id,template_id) REFERENCES checklist_templates(tenant_id,id);
UPDATE checklist_instances i SET template_id=v.template_id FROM checklist_versions v WHERE(v.tenant_id,v.id)=(i.tenant_id,i.version_id);
CREATE FUNCTION fsm.bind_checklist_template() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN SELECT template_id INTO STRICT NEW.template_id FROM checklist_versions WHERE tenant_id=NEW.tenant_id AND id=NEW.version_id; RETURN NEW; END $$;
CREATE TRIGGER bind_checklist_template BEFORE INSERT OR UPDATE OF version_id ON checklist_instances FOR EACH ROW EXECUTE FUNCTION fsm.bind_checklist_template();
ALTER TABLE checklist_instances ALTER COLUMN template_id SET NOT NULL;
CREATE INDEX checklist_instance_scope ON checklist_instances(tenant_id,schedule_item_id,template_id);
CREATE INDEX checklist_note_feed ON note_mentions(tenant_id,member_id,delivered_at DESC);
CREATE FUNCTION fsm.seed_job_checklists() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN INSERT INTO job_checklist_defaults(tenant_id,job_id,template_id,version_id)
 SELECT DISTINCT ON(t.id) t.tenant_id,NEW.id,t.id,v.id FROM checklist_templates t JOIN checklist_versions v ON(v.tenant_id,v.template_id)=(t.tenant_id,t.id)
 WHERE t.tenant_id=NEW.tenant_id AND 'job'=ANY(t.applies_to) ORDER BY t.id,v.revision DESC; RETURN NEW; END $$;
CREATE TRIGGER seed_job_checklists AFTER INSERT ON jobs FOR EACH ROW EXECUTE FUNCTION fsm.seed_job_checklists();
CREATE FUNCTION fsm.assign_new_visit_checklists() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 INSERT INTO checklist_instances(tenant_id,version_id,job_id,schedule_item_id)
 SELECT d.tenant_id,d.version_id,d.job_id,NEW.schedule_item_id FROM job_checklist_defaults d JOIN schedule_items s ON s.tenant_id=d.tenant_id AND s.id=NEW.schedule_item_id
 WHERE d.tenant_id=NEW.tenant_id AND d.job_id=NEW.job_id AND s.state='open'
 AND ((s.starts_at IS NOT NULL AND s.starts_at>=now()) OR (s.starts_at IS NULL AND (s.local_day IS NULL OR s.local_day>=(now() AT TIME ZONE s.tzid)::date)))
 ON CONFLICT(tenant_id,version_id,schedule_item_id) DO NOTHING; RETURN NEW;
END $$;
CREATE TRIGGER assign_new_visit_checklists AFTER INSERT ON visits FOR EACH ROW EXECUTE FUNCTION fsm.assign_new_visit_checklists();
CREATE FUNCTION fsm.assign_new_assessment_checklists() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.schedule_item_id IS NULL THEN RETURN NEW; END IF;
 INSERT INTO checklist_instances(tenant_id,version_id,schedule_item_id)
 SELECT DISTINCT ON(t.id) t.tenant_id,v.id,NEW.schedule_item_id FROM checklist_templates t JOIN checklist_versions v ON(v.tenant_id,v.template_id)=(t.tenant_id,t.id)
 JOIN schedule_items s ON(s.tenant_id,s.id)=(t.tenant_id,NEW.schedule_item_id)
 WHERE t.tenant_id=NEW.tenant_id AND 'assessment'=ANY(t.applies_to) AND s.state='open'
 AND ((s.starts_at IS NOT NULL AND s.starts_at>=now()) OR (s.starts_at IS NULL AND (s.local_day IS NULL OR s.local_day>=(now() AT TIME ZONE s.tzid)::date)))
 AND NOT EXISTS(SELECT FROM checklist_instances i WHERE(i.tenant_id,i.schedule_item_id,i.template_id)=(t.tenant_id,s.id,t.id))
 ORDER BY t.id,v.revision DESC ON CONFLICT(tenant_id,version_id,schedule_item_id) DO NOTHING;RETURN NEW;
END $$;
CREATE TRIGGER assign_new_assessment_checklists AFTER INSERT OR UPDATE OF schedule_item_id ON assessments FOR EACH ROW EXECUTE FUNCTION fsm.assign_new_assessment_checklists();
ALTER TABLE note_links DROP CONSTRAINT note_links_record_kind_check, ADD CHECK(record_kind IN('client','request','quote','job','visit','invoice','assessment'));
ALTER TABLE chemical_applications ADD COLUMN product_snapshot jsonb NOT NULL DEFAULT '{}';
DO $$ DECLARE tab text; BEGIN
 FOREACH tab IN ARRAY ARRAY['field_record_commands','field_asset_uploads','field_asset_chunks','job_checklist_defaults'] LOOP
 EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',tab);EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',tab);
 EXECUTE format('CREATE POLICY tenant_fence ON %I AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id())',tab);
 EXECUTE format('CREATE POLICY tenant_access ON %I USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id())',tab);
 END LOOP;
END $$;
GRANT SELECT,INSERT ON field_record_commands,field_asset_uploads,field_asset_chunks,job_checklist_defaults,field_notes,note_links,field_attachments,note_mentions,
 checklist_templates,checklist_questions,checklist_versions,checklist_instances,checklist_answers,checklist_photos,
 chemical_products,applicator_licenses,chemical_mixtures,mixture_ingredients,chemical_applications,media_annotations,property_measurements TO fsm_app_runtime;
GRANT UPDATE(version,body) ON field_notes TO fsm_app_runtime;
GRANT UPDATE(pinned_at) ON note_links TO fsm_app_runtime;
GRANT UPDATE(read_at) ON note_mentions TO fsm_app_runtime;
GRANT UPDATE(name,applies_to) ON checklist_templates TO fsm_app_runtime;
GRANT UPDATE(revision,saved_at,acknowledged_missing_at) ON checklist_instances TO fsm_app_runtime;
GRANT UPDATE(value,answered_by,updated_at),DELETE ON checklist_answers TO fsm_app_runtime;
GRANT DELETE ON checklist_photos TO fsm_app_runtime;
GRANT UPDATE(version_id) ON job_checklist_defaults TO fsm_app_runtime;
GRANT SELECT ON media_assets,assessments,visits,schedule_assignments,schedule_items,jobs,crew_memberships,schedule_crews,requests,quotes,invoices,properties TO fsm_app_runtime;
ALTER TABLE checklist_versions ADD COLUMN name_snapshot text;
CREATE FUNCTION fsm.freeze_checklist_title() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN SELECT name INTO STRICT NEW.name_snapshot FROM checklist_templates WHERE tenant_id=NEW.tenant_id AND id=NEW.template_id;RETURN NEW; END $$;
CREATE TRIGGER freeze_checklist_title BEFORE INSERT ON checklist_versions FOR EACH ROW EXECUTE FUNCTION fsm.freeze_checklist_title();
UPDATE checklist_versions v SET name_snapshot=t.name FROM checklist_templates t WHERE (t.tenant_id,t.id)=(v.tenant_id,v.template_id);
ALTER TABLE checklist_versions ALTER COLUMN name_snapshot SET NOT NULL;
ALTER TABLE field_notes ADD COLUMN carry_forward boolean NOT NULL DEFAULT false;
ALTER TABLE note_mentions ADD COLUMN parent_kind text,ADD COLUMN parent_id uuid;
CREATE FUNCTION fsm.carry_notes(t uuid,source_kind text,source_id uuid,dest_kind text,dest_id uuid) RETURNS void LANGUAGE sql AS $$
 INSERT INTO note_links(tenant_id,note_id,record_kind,record_id,pinned_at)
 SELECT l.tenant_id,l.note_id,dest_kind,dest_id,l.pinned_at FROM note_links l JOIN field_notes n ON(n.tenant_id,n.id)=(l.tenant_id,l.note_id)
 WHERE n.carry_forward AND l.tenant_id=t AND l.record_kind=source_kind AND l.record_id=source_id
 ON CONFLICT(tenant_id,note_id,record_kind,record_id) DO NOTHING
$$;
CREATE FUNCTION fsm.carry_workflow_notes() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_TABLE_NAME='quotes' THEN PERFORM fsm.carry_notes(NEW.tenant_id,'request',NEW.request_id,'quote',NEW.id);
 ELSIF TG_TABLE_NAME='jobs' THEN
   PERFORM fsm.carry_notes(NEW.tenant_id,'request',NEW.request_id,'job',NEW.id);
   PERFORM fsm.carry_notes(NEW.tenant_id,'quote',NEW.quote_id,'job',NEW.id);
 ELSIF TG_TABLE_NAME='visits' THEN PERFORM fsm.carry_notes(NEW.tenant_id,'job',NEW.job_id,'visit',NEW.id);
 ELSE PERFORM fsm.carry_notes(NEW.tenant_id,'job',NEW.job_id,'invoice',NEW.invoice_id);
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER carry_quote_notes AFTER INSERT ON quotes FOR EACH ROW EXECUTE FUNCTION fsm.carry_workflow_notes();
CREATE TRIGGER carry_job_notes AFTER INSERT ON jobs FOR EACH ROW EXECUTE FUNCTION fsm.carry_workflow_notes();
CREATE TRIGGER carry_visit_notes AFTER INSERT ON visits FOR EACH ROW EXECUTE FUNCTION fsm.carry_workflow_notes();
CREATE TRIGGER carry_invoice_notes AFTER INSERT ON invoice_sources FOR EACH ROW EXECUTE FUNCTION fsm.carry_workflow_notes();
CREATE TABLE field_share_deliveries(
 tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL DEFAULT gen_random_uuid(),requested_by uuid NOT NULL,
 client_id uuid NOT NULL,contact_id uuid NOT NULL,parent_kind text NOT NULL,parent_id uuid NOT NULL,
 kind text NOT NULL CHECK(kind IN('note','checklist','treatment')),document_id uuid NOT NULL,
 destination text NOT NULL,subject text NOT NULL,body text NOT NULL,attachments jsonb NOT NULL,
 state text NOT NULL DEFAULT 'pending' CHECK(state IN('pending','delivered','failed','cancelled')),
 attempts smallint NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 6),next_attempt timestamptz NOT NULL DEFAULT now(),
 delivered_at timestamptz,provider_receipt text,created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(tenant_id,id),FOREIGN KEY(tenant_id,requested_by) REFERENCES members(tenant_id,id),
 FOREIGN KEY(tenant_id,client_id,contact_id) REFERENCES contacts(tenant_id,client_id,id)
);
CREATE INDEX field_share_due ON field_share_deliveries(tenant_id,next_attempt) WHERE state='pending';
CREATE TABLE fsm_hub_mail.field_mailbox(
 tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL,recipient text NOT NULL,subject text NOT NULL,body text NOT NULL,attachments jsonb NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(tenant_id,id),FOREIGN KEY(tenant_id,id) REFERENCES field_share_deliveries(tenant_id,id)
);
ALTER TABLE field_share_deliveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE field_share_deliveries FORCE ROW LEVEL SECURITY;
CREATE POLICY share_scope ON field_share_deliveries USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
ALTER TABLE fsm_hub_mail.field_mailbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE fsm_hub_mail.field_mailbox FORCE ROW LEVEL SECURITY;
CREATE POLICY mail_scope ON fsm_hub_mail.field_mailbox USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
GRANT SELECT,INSERT ON field_share_deliveries TO fsm_app_runtime;
GRANT USAGE ON SCHEMA fsm_hub_mail TO fsm_worker_runtime;
GRANT SELECT ON field_share_deliveries,contacts,contact_methods,property_contacts,field_notes,note_links,
 visits,jobs,quotes,requests,assessments,invoices,invoice_sources,clients,schedule_assignments,
 schedule_crews,crew_memberships,checklist_instances,checklist_versions,chemical_applications TO fsm_worker_runtime;
GRANT UPDATE(state,attempts,next_attempt,delivered_at,provider_receipt) ON field_share_deliveries TO fsm_worker_runtime;
GRANT INSERT,SELECT ON fsm_hub_mail.field_mailbox TO fsm_worker_runtime;
GRANT UPDATE(client_emailed_at) ON chemical_applications TO fsm_worker_runtime;
GRANT UPDATE(name,registration_number,active_ingredient,concentration,concentration_unit) ON chemical_products TO fsm_app_runtime;
GRANT UPDATE(member_id,holder_name,license_no,jurisdiction,expires_on) ON applicator_licenses TO fsm_app_runtime;
GRANT UPDATE(name,total_volume,volume_unit) ON chemical_mixtures TO fsm_app_runtime;
GRANT DELETE ON mixture_ingredients TO fsm_app_runtime;
GRANT SELECT ON invoice_sources,field_share_deliveries TO fsm_app_runtime;
GRANT SELECT ON fsm.job_access,job_team_members TO fsm_worker_runtime;
