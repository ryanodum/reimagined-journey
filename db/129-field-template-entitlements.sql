-- Triggered assignments can originate from imports and workers. Match the OPS074
-- commercial predicate before applying a published default to newly created work.
CREATE FUNCTION fsm.auto_checklist_access(account_id uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY INVOKER SET search_path=pg_catalog,public AS $$
 SELECT EXISTS(
   SELECT FROM tenants t JOIN subscriptions s ON s.tenant_id=t.id
   WHERE t.id=account_id AND t.access_state='open' AND s.valid_during @> statement_timestamp()
     AND (s.state='paid' OR (s.state='trial' AND s.plan='Grow' AND upper(s.valid_during) IS NOT NULL
           AND upper(s.valid_during)-lower(s.valid_during)<=interval '14 days'))
     AND (s.plan IN('Connect','Grow','Plus') OR (s.plan='Custom' AND s.signed_contract_ref IS NOT NULL
          AND s.included_seats>=16 AND s.custom_base_plan IN('Connect','Grow','Plus')))
 )
$$;
CREATE OR REPLACE TRIGGER seed_job_checklists AFTER INSERT ON jobs FOR EACH ROW
 WHEN (fsm.auto_checklist_access(NEW.tenant_id)) EXECUTE FUNCTION fsm.seed_job_checklists();
CREATE OR REPLACE TRIGGER assign_new_visit_checklists AFTER INSERT ON visits FOR EACH ROW
 WHEN (fsm.auto_checklist_access(NEW.tenant_id)) EXECUTE FUNCTION fsm.assign_new_visit_checklists();
CREATE OR REPLACE TRIGGER assign_new_assessment_checklists AFTER INSERT OR UPDATE OF schedule_item_id ON assessments FOR EACH ROW
 WHEN (fsm.auto_checklist_access(NEW.tenant_id)) EXECUTE FUNCTION fsm.assign_new_assessment_checklists();
