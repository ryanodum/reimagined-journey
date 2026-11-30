ALTER TABLE ai_quote_settings ADD COLUMN revision integer NOT NULL DEFAULT 1,
 ADD COLUMN configured_at timestamptz NOT NULL DEFAULT now(),
 ADD COLUMN notify_members uuid[] NOT NULL DEFAULT '{}';
ALTER TABLE ai_draft_proposals ADD COLUMN model text NOT NULL DEFAULT 'legacy',
 ADD COLUMN submitted_by uuid, ADD FOREIGN KEY(tenant_id,submitted_by) REFERENCES members(tenant_id,id);
CREATE UNIQUE INDEX ai_proposal_quote ON ai_draft_proposals(tenant_id,quote_id);
CREATE UNIQUE INDEX ai_one_active_proposal ON ai_draft_proposals(tenant_id,request_id) WHERE state IN('draft','reviewed');
CREATE TABLE request_ai_queue(
 tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL DEFAULT gen_random_uuid(),request_id uuid NOT NULL,
 sponsor_id uuid NOT NULL,setting_revision int NOT NULL,attempts smallint NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 5),
 due_at timestamptz NOT NULL,state text NOT NULL DEFAULT 'queued' CHECK(state IN('queued','complete','skipped','failed')),
 reason text,PRIMARY KEY(tenant_id,id),UNIQUE(tenant_id,request_id),FOREIGN KEY(tenant_id,request_id) REFERENCES requests(tenant_id,id),
 FOREIGN KEY(tenant_id,sponsor_id) REFERENCES members(tenant_id,id)
);
CREATE INDEX request_ai_due ON request_ai_queue(tenant_id,due_at,id) WHERE state='queued';
CREATE TABLE request_ai_notifications(
 tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL DEFAULT gen_random_uuid(),alert_id uuid NOT NULL,recipient_id uuid NOT NULL,
 read_at timestamptz,PRIMARY KEY(tenant_id,id),UNIQUE(tenant_id,alert_id,recipient_id),FOREIGN KEY(tenant_id,alert_id) REFERENCES quote_value_alerts(tenant_id,id),
 FOREIGN KEY(tenant_id,recipient_id) REFERENCES members(tenant_id,id)
);
CREATE TABLE request_ai_cleanup_log(
 tenant_id uuid NOT NULL REFERENCES tenants(id), id uuid NOT NULL DEFAULT gen_random_uuid(),config_id uuid NOT NULL,sponsor_id uuid NOT NULL,
 setting_revision integer NOT NULL,request_id uuid,quote_id uuid,source_updated_at timestamptz NOT NULL,decided_at timestamptz NOT NULL,
 outcome text NOT NULL CHECK(outcome IN('archived','skipped')),PRIMARY KEY(tenant_id,id),
 FOREIGN KEY(tenant_id,config_id) REFERENCES ai_quote_settings(tenant_id,id),FOREIGN KEY(tenant_id,sponsor_id) REFERENCES members(tenant_id,id),
 FOREIGN KEY(tenant_id,request_id) REFERENCES requests(tenant_id,id),FOREIGN KEY(tenant_id,quote_id) REFERENCES quotes(tenant_id,id),
 CHECK(num_nonnulls(request_id,quote_id)=1)
);
CREATE UNIQUE INDEX ai_cleanup_request_once ON request_ai_cleanup_log(tenant_id,request_id,setting_revision,source_updated_at) WHERE request_id IS NOT NULL;
CREATE UNIQUE INDEX ai_cleanup_quote_once ON request_ai_cleanup_log(tenant_id,quote_id,setting_revision,source_updated_at) WHERE quote_id IS NOT NULL;
DO $$ DECLARE rel text;BEGIN FOREACH rel IN ARRAY ARRAY['request_ai_queue','request_ai_notifications','request_ai_cleanup_log'] LOOP
 EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',rel);
 EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',rel);
 EXECUTE format('CREATE POLICY tenant_fence ON %I AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id())',rel);
 EXECUTE format('CREATE POLICY tenant_access ON %I USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id())',rel);
END LOOP;END $$;
ALTER TABLE requests ADD COLUMN ai_activity_at timestamptz;
ALTER TABLE quotes ADD COLUMN ai_activity_at timestamptz;
CREATE FUNCTION fsm.stamp_request_ai_activity() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN NEW.ai_activity_at=fsm.retention_now();RETURN NEW;END $$;
CREATE TRIGGER request_ai_activity_time BEFORE INSERT OR UPDATE OF summary,answers,client_id,property_id,status ON requests FOR EACH ROW EXECUTE FUNCTION fsm.stamp_request_ai_activity();
CREATE TRIGGER quote_ai_activity_time BEFORE INSERT OR UPDATE OF revision,status,issued_at ON quotes FOR EACH ROW EXECUTE FUNCTION fsm.stamp_request_ai_activity();
CREATE ROLE fsm_request_ai_writer NOLOGIN NOBYPASSRLS;
GRANT USAGE ON SCHEMA public,fsm TO fsm_request_ai_writer;
GRANT SELECT ON ai_quote_settings,retention_sim_clock TO fsm_request_ai_writer;
ALTER FUNCTION fsm.stamp_request_ai_activity() OWNER TO fsm_request_ai_writer;
REVOKE ALL ON FUNCTION fsm.stamp_request_ai_activity() FROM PUBLIC;
GRANT SELECT(id),UPDATE(id) ON tenants TO fsm_request_ai_writer;
GRANT INSERT ON request_ai_queue TO fsm_request_ai_writer;
GRANT EXECUTE ON FUNCTION fsm.retention_now() TO fsm_request_ai_writer;
CREATE FUNCTION fsm.queue_ai_intake() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
 IF NEW.tenant_id<>fsm.tenant_id() THEN RAISE EXCEPTION 'tenant mismatch';END IF;
 INSERT INTO request_ai_queue(tenant_id,request_id,sponsor_id,setting_revision,due_at)
 SELECT NEW.tenant_id,NEW.id,approved_by,revision,fsm.retention_now() FROM ai_quote_settings WHERE tenant_id=NEW.tenant_id AND auto_draft;
 RETURN NEW;
END $$;
ALTER FUNCTION fsm.queue_ai_intake() OWNER TO fsm_request_ai_writer;
REVOKE ALL ON FUNCTION fsm.queue_ai_intake() FROM PUBLIC;
CREATE TRIGGER durable_request_ai_submission AFTER INSERT ON requests FOR EACH ROW EXECUTE FUNCTION fsm.queue_ai_intake();
CREATE FUNCTION fsm.lock_ai_business(t uuid) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
 IF t IS DISTINCT FROM fsm.tenant_id() THEN RAISE EXCEPTION 'tenant mismatch';END IF;
 PERFORM id FROM tenants WHERE id=t FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'workspace unavailable';END IF;
END $$;
ALTER FUNCTION fsm.lock_ai_business(uuid) OWNER TO fsm_request_ai_writer;
REVOKE ALL ON FUNCTION fsm.lock_ai_business(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fsm.lock_ai_business(uuid) TO fsm_worker_runtime,fsm_app_runtime;
GRANT SELECT,INSERT,UPDATE ON ai_quote_settings TO fsm_app_runtime;
GRANT SELECT ON ai_quote_settings TO fsm_worker_runtime;
GRANT SELECT,INSERT ON ai_draft_proposals TO fsm_worker_runtime,fsm_app_runtime;
GRANT UPDATE(state) ON ai_draft_proposals TO fsm_worker_runtime,fsm_app_runtime;
GRANT SELECT ON request_ai_queue,request_ai_cleanup_log,quote_value_alerts,request_ai_notifications TO fsm_app_runtime;
GRANT UPDATE(read_at) ON request_ai_notifications TO fsm_app_runtime;
GRANT SELECT,UPDATE(state,attempts,reason,due_at) ON request_ai_queue TO fsm_worker_runtime;
GRANT SELECT,INSERT ON request_ai_cleanup_log,quote_value_alerts,request_ai_notifications TO fsm_worker_runtime;
GRANT SELECT ON quote_templates,quote_lines,quote_deliveries,catalog_items,requested_services,services,assessments TO fsm_worker_runtime;
GRANT UPDATE(status) ON requests TO fsm_worker_runtime;
GRANT INSERT(tenant_id,id,request_id,client_id,property_id,quote_number,created_by,client_message,currency,status) ON quotes TO fsm_worker_runtime;
GRANT INSERT(tenant_id,quote_id,position,name,description,quantity,unit_price_minor,unit_cost_minor,tax_bps,discount_bps) ON quote_lines TO fsm_worker_runtime;
GRANT INSERT ON audit_events TO fsm_worker_runtime;
-- This transition follows acceptance of a staff-authorized delivery by the mail/SMS rail.
GRANT SELECT ON ai_draft_proposals TO fsm_request_ai_writer;
GRANT UPDATE(state,reviewed_by,reviewed_at) ON ai_draft_proposals TO fsm_request_ai_writer;
GRANT SELECT(tenant_id,id,status),UPDATE(status) ON requests TO fsm_request_ai_writer;
CREATE FUNCTION fsm.record_ai_quote_delivery() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE source_request uuid;
BEGIN
 IF NEW.sent_at IS NULL OR OLD.sent_at IS NOT NULL OR NEW.tenant_id IS DISTINCT FROM fsm.tenant_id() THEN RETURN NEW;END IF;
 UPDATE ai_draft_proposals SET state='sent',reviewed_by=NEW.requested_by,reviewed_at=NEW.sent_at
 WHERE tenant_id=NEW.tenant_id AND quote_id=NEW.quote_id AND state IN('draft','reviewed') RETURNING request_id INTO source_request;
 IF source_request IS NOT NULL THEN
   UPDATE requests SET status='converted' WHERE tenant_id=NEW.tenant_id AND id=source_request AND status IN('new','assessed');
 END IF;
 RETURN NEW;
END $$;
ALTER FUNCTION fsm.record_ai_quote_delivery() OWNER TO fsm_request_ai_writer;
REVOKE ALL ON FUNCTION fsm.record_ai_quote_delivery() FROM PUBLIC;
CREATE TRIGGER ai_quote_delivery_accepted AFTER UPDATE OF sent_at ON quote_deliveries FOR EACH ROW EXECUTE FUNCTION fsm.record_ai_quote_delivery();
GRANT UPDATE(state,reason) ON request_ai_queue TO fsm_app_runtime;
