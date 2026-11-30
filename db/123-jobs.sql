ALTER TABLE jobs ADD COLUMN created_by uuid,
  ADD FOREIGN KEY (tenant_id,created_by) REFERENCES members(tenant_id,id);
ALTER TABLE visit_patterns ADD COLUMN retired_at timestamptz;
CREATE INDEX open_job_pattern ON visit_patterns(tenant_id,job_id) WHERE retired_at IS NULL;
CREATE INDEX contracts_by_end ON jobs(tenant_id,ends_on,status) WHERE kind <> 'one_off';
CREATE TABLE job_team_members (
  tenant_id uuid NOT NULL REFERENCES tenants(id), job_id uuid NOT NULL, member_id uuid NOT NULL,
  PRIMARY KEY (tenant_id,job_id,member_id),
  FOREIGN KEY(tenant_id,job_id) REFERENCES jobs(tenant_id,id),
  FOREIGN KEY(tenant_id,member_id) REFERENCES members(tenant_id,id)
);
CREATE TABLE job_visit_earnings (
  tenant_id uuid NOT NULL REFERENCES tenants(id),visit_id uuid NOT NULL,job_id uuid NOT NULL,
  completed_at timestamptz NOT NULL,currency char(3) NOT NULL,revenue_minor bigint NOT NULL,line_cost_minor bigint NOT NULL,
  PRIMARY KEY(tenant_id,visit_id),FOREIGN KEY(tenant_id,visit_id) REFERENCES visits(tenant_id,id),
  FOREIGN KEY(tenant_id,job_id) REFERENCES jobs(tenant_id,id)
);
CREATE TRIGGER seal_visit_earnings BEFORE DELETE OR UPDATE ON job_visit_earnings
FOR EACH ROW EXECUTE FUNCTION reject_document_rewrite();
ALTER TABLE job_team_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE job_team_members FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON job_team_members AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
CREATE POLICY tenant_access ON job_team_members USING(true) WITH CHECK(true);
ALTER TABLE job_visit_earnings ENABLE ROW LEVEL SECURITY;
ALTER TABLE job_visit_earnings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON job_visit_earnings AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
CREATE POLICY tenant_access ON job_visit_earnings USING(true) WITH CHECK(true);
CREATE VIEW fsm.job_access WITH (security_invoker=true) AS
SELECT j.tenant_id,j.id,coalesce(j.created_by,j.salesperson_id,q.created_by,c.created_by) AS owner_id,
  ARRAY(SELECT m.member_id FROM job_team_members m WHERE (m.tenant_id,m.job_id)=(j.tenant_id,j.id)
    UNION SELECT a.member_id FROM visits v JOIN schedule_assignments a ON(a.tenant_id,a.schedule_item_id)=(v.tenant_id,v.schedule_item_id)
      WHERE (v.tenant_id,v.job_id)=(j.tenant_id,j.id) AND a.source_crew_id IS NULL) member_ids,
  ARRAY(SELECT DISTINCT a.crew_id FROM visits v JOIN schedule_crews a ON(a.tenant_id,a.schedule_item_id)=(v.tenant_id,v.schedule_item_id)
      WHERE(v.tenant_id,v.job_id)=(j.tenant_id,j.id)) crew_ids
FROM jobs j JOIN clients c ON(c.tenant_id,c.id)=(j.tenant_id,j.client_id)
LEFT JOIN quotes q ON(q.tenant_id,q.id)=(j.tenant_id,j.quote_id);
GRANT SELECT ON fsm.job_access TO fsm_app_runtime;
GRANT SELECT,INSERT,DELETE ON job_team_members TO fsm_app_runtime;
GRANT SELECT,INSERT ON job_visit_earnings,service_rounds,job_imports TO fsm_app_runtime;
GRANT SELECT,INSERT,UPDATE ON visit_patterns,billing_schedules TO fsm_app_runtime;
GRANT UPDATE(title,instructions,starts_on,ends_on,job_number,property_id,status,version,arrival_window_minutes,job_type) ON jobs TO fsm_app_runtime;
GRANT UPDATE(instruction_override,completed_at,completed_by) ON visits TO fsm_app_runtime;
GRANT UPDATE(state,property_id,title,version) ON schedule_items TO fsm_app_runtime;
GRANT UPDATE(description,quantity,unit_price_minor,unit_cost_minor,position),DELETE ON job_lines TO fsm_app_runtime;
GRANT DELETE ON schedule_assignments TO fsm_app_runtime;
INSERT INTO role_capabilities(role_key,capability,action,scope)
SELECT role_key,capability,action,'all' FROM unnest(ARRAY['owner','admin','manager']) r(role_key)
CROSS JOIN (VALUES ('visits','complete'),('payments','auto_charge')) a(capability,action)
ON CONFLICT DO NOTHING;
INSERT INTO role_capabilities VALUES ('owner','jobs','import','all'),('admin','jobs','import','all')
ON CONFLICT DO NOTHING;
