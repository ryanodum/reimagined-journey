ALTER TABLE media_index_jobs ADD COLUMN requested_by uuid NOT NULL,ADD COLUMN origin_key text NOT NULL,
 ADD FOREIGN KEY(tenant_id,requested_by) REFERENCES members(tenant_id,id);
GRANT SELECT,INSERT,UPDATE(requested_by,origin_key,state,due_at,attempts,last_error) ON media_index_jobs TO fsm_app_runtime;
INSERT INTO principal_capabilities(principal,capability,action) VALUES('worker','media','read') ON CONFLICT DO NOTHING;
