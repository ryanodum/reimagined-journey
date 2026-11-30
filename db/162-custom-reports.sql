-- Report output is written only after the query succeeds. Older snapshots stay available for audits.
ALTER TABLE custom_reports ADD COLUMN revision integer NOT NULL DEFAULT 0,
 ADD COLUMN invalidated_at timestamptz;
ALTER TABLE report_revisions ADD COLUMN plan jsonb,ADD COLUMN model text,ADD COLUMN title text;
ALTER TABLE report_snapshots ADD COLUMN output jsonb,ADD COLUMN scope_digest text,ADD COLUMN policy_epoch bigint,
 ADD COLUMN command_id uuid,ADD UNIQUE(tenant_id,command_id);
CREATE INDEX custom_snapshot_ready ON report_snapshots(tenant_id,revision_id,finished_at DESC) WHERE status='ready';
GRANT SELECT,INSERT ON custom_reports,report_revisions,report_snapshots TO fsm_app_runtime;
GRANT UPDATE(revision,title,visibility,published_revision,invalidated_at) ON custom_reports TO fsm_app_runtime;
CREATE ROLE fsm_report_reader NOLOGIN NOSUPERUSER NOBYPASSRLS;
GRANT fsm_report_reader TO fsm_app_runtime WITH INHERIT FALSE,SET TRUE;
GRANT USAGE ON SCHEMA fsm,public TO fsm_report_reader;
GRANT SELECT ON audit_events,billing_schedules,chart_accounts,checklist_answers,checklist_instances,client_attributions,
 clients,communication_messages,communication_threads,deletion_events,expense_categories,expenses,field_waypoints,
 invoice_lines,invoice_sources,invoice_tax_lines,invoices,job_lines,job_visit_earnings,jobs,journal_entries,
 journal_lines,lead_sources,members,message_delivery_events,message_recipients,outbox_events,payment_allocations,
 payments,payout_components,payouts,quote_lines,quote_revisions,quotes,refunds,requests,satisfaction_surveys,
 schedule_assignments,schedule_items,tenants,time_entries,visit_patterns,visits,properties,
 fsm.job_access,fsm.current_crew_memberships TO fsm_report_reader;
CREATE FUNCTION fsm.invalidate_transferred_report() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.owner_id IS DISTINCT FROM OLD.owner_id THEN NEW.invalidated_at=clock_timestamp(); END IF;
 RETURN NEW;
END$$;
CREATE TRIGGER invalidate_transferred_report BEFORE UPDATE OF owner_id ON custom_reports FOR EACH ROW EXECUTE FUNCTION fsm.invalidate_transferred_report();
CREATE FUNCTION fsm.transfer_demoted_reports() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE successor uuid;
BEGIN
 IF OLD.role_key IN('owner','admin') AND NEW.role_key NOT IN('owner','admin') AND EXISTS(SELECT FROM custom_reports WHERE tenant_id=NEW.tenant_id AND owner_id=NEW.id) THEN
 SELECT id INTO successor FROM members WHERE tenant_id=NEW.tenant_id AND id<>NEW.id AND state='active' AND role_key IN('owner','admin') ORDER BY (role_key='owner') DESC,id LIMIT 1 FOR UPDATE;
 IF successor IS NULL THEN RAISE EXCEPTION 'Assign an active administrator to receive the reports' USING ERRCODE='23514';END IF;
 UPDATE custom_reports SET owner_id=successor WHERE tenant_id=NEW.tenant_id AND owner_id=NEW.id;
 END IF;RETURN NEW;
END$$;
CREATE TRIGGER transfer_demoted_reports AFTER UPDATE OF role_key ON members FOR EACH ROW EXECUTE FUNCTION fsm.transfer_demoted_reports();
GRANT SELECT ON job_team_members,schedule_crews,crew_memberships TO fsm_report_reader;
GRANT SELECT ON invoice_changes,credit_applications,referral_redemptions TO fsm_report_reader;
GRANT EXECUTE ON FUNCTION fsm.report_invoice_balance(uuid,uuid,date), invoice_unallocated(uuid,uuid) TO fsm_report_reader;
