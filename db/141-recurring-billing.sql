ALTER TABLE billing_schedules ADD COLUMN authorized_by uuid,ADD COLUMN configured_at timestamptz NOT NULL DEFAULT now(),
 ADD COLUMN retry_at timestamptz NOT NULL DEFAULT now(),ADD COLUMN billing_error text,
 ADD FOREIGN KEY(tenant_id,authorized_by) REFERENCES members(tenant_id,id);
UPDATE billing_schedules b SET authorized_by=coalesce(j.created_by,j.salesperson_id,
 (SELECT m.id FROM members m WHERE m.tenant_id=j.tenant_id AND m.state='active' AND m.role_key='owner' ORDER BY m.id LIMIT 1))
FROM jobs j WHERE (j.tenant_id,j.id)=(b.tenant_id,b.job_id);
CREATE INDEX automatic_schedules_due ON billing_schedules(tenant_id,retry_at,next_bill_at) WHERE autocollect AND stopped_at IS NULL;

CREATE TABLE recurring_mandate_requests (
 tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL DEFAULT gen_random_uuid(),job_id uuid NOT NULL,client_id uuid NOT NULL,
 contact_id uuid NOT NULL,requested_by uuid NOT NULL,requested_at timestamptz NOT NULL DEFAULT now(),terms jsonb NOT NULL,
 accepted_at timestamptz,accepted_session_id uuid,method_id uuid,revoked_at timestamptz,
 PRIMARY KEY(tenant_id,id),FOREIGN KEY(tenant_id,job_id) REFERENCES jobs(tenant_id,id),
 FOREIGN KEY(tenant_id,client_id) REFERENCES clients(tenant_id,id),FOREIGN KEY(tenant_id,contact_id) REFERENCES contacts(tenant_id,id),
 FOREIGN KEY(tenant_id,requested_by) REFERENCES members(tenant_id,id),FOREIGN KEY(tenant_id,accepted_session_id) REFERENCES portal_sessions(tenant_id,id),
 FOREIGN KEY(tenant_id,method_id,client_id) REFERENCES payment_methods(tenant_id,id,client_id),
 CHECK((accepted_at IS NULL)=(method_id IS NULL)),CHECK((accepted_session_id IS NULL)=(accepted_at IS NULL)));
CREATE UNIQUE INDEX live_recurring_mandate_request ON recurring_mandate_requests(tenant_id,job_id) WHERE accepted_at IS NULL AND revoked_at IS NULL;
ALTER TABLE autopay_instructions ADD COLUMN request_id uuid, ADD FOREIGN KEY(tenant_id,request_id) REFERENCES recurring_mandate_requests(tenant_id,id);
CREATE TABLE job_mandate_history(
 tenant_id uuid NOT NULL REFERENCES tenants(id), id uuid NOT NULL DEFAULT gen_random_uuid(),job_id uuid NOT NULL,instruction_id uuid NOT NULL,
 state text NOT NULL,method_id uuid,consent_ref text,request_id uuid,recorded_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(tenant_id,id),FOREIGN KEY(tenant_id,instruction_id) REFERENCES autopay_instructions(tenant_id,id),
 FOREIGN KEY(tenant_id,request_id) REFERENCES recurring_mandate_requests(tenant_id,id));
CREATE FUNCTION fsm.record_job_mandate() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='INSERT' OR ROW(OLD.state,OLD.payment_method_id,OLD.consent_ref,OLD.request_id) IS DISTINCT FROM ROW(NEW.state,NEW.payment_method_id,NEW.consent_ref,NEW.request_id) THEN
   INSERT INTO job_mandate_history(tenant_id,job_id,instruction_id,state,method_id,consent_ref,request_id)
    VALUES(NEW.tenant_id,NEW.job_id,NEW.id,NEW.state,NEW.payment_method_id,NEW.consent_ref,NEW.request_id);
 END IF;RETURN NEW;
END $$;
INSERT INTO job_mandate_history(tenant_id,job_id,instruction_id,state,method_id,consent_ref)
SELECT tenant_id,job_id,id,state,payment_method_id,consent_ref FROM autopay_instructions;
CREATE TRIGGER record_job_mandate AFTER INSERT OR UPDATE ON autopay_instructions FOR EACH ROW EXECUTE FUNCTION fsm.record_job_mandate();
CREATE FUNCTION fsm.stop_job_mandate() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN IF NEW.status IN ('closed','archived') AND OLD.status IS DISTINCT FROM NEW.status THEN
 UPDATE autopay_instructions SET state='cancelled' WHERE tenant_id=NEW.tenant_id AND job_id=NEW.id AND state<>'cancelled';
 UPDATE recurring_mandate_requests SET revoked_at=clock_timestamp() WHERE tenant_id=NEW.tenant_id AND job_id=NEW.id AND accepted_at IS NULL AND revoked_at IS NULL;
 END IF; RETURN NEW; END $$;
CREATE TRIGGER stop_job_mandate AFTER UPDATE OF status ON jobs FOR EACH ROW EXECUTE FUNCTION fsm.stop_job_mandate();

CREATE TABLE recurring_invoice_cycles(
 tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL DEFAULT gen_random_uuid(),job_id uuid NOT NULL,schedule_id uuid NOT NULL,
 source_key text NOT NULL,cycle_on date NOT NULL,visit_id uuid,invoice_id uuid NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(tenant_id,id),UNIQUE(tenant_id,job_id,source_key),UNIQUE(tenant_id,invoice_id),FOREIGN KEY(tenant_id,schedule_id) REFERENCES billing_schedules(tenant_id,id),
 FOREIGN KEY(tenant_id,job_id,visit_id) REFERENCES visits(tenant_id,job_id,id),FOREIGN KEY(tenant_id,invoice_id) REFERENCES invoices(tenant_id,id));
CREATE TABLE recurring_charge_dispatch(
 tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL,cycle_id uuid NOT NULL,authorized_by uuid NOT NULL,send_started_at timestamptz,retry_at timestamptz NOT NULL DEFAULT now(),tries int NOT NULL DEFAULT 0,error_code text,
 PRIMARY KEY(tenant_id,id),FOREIGN KEY(tenant_id,id) REFERENCES payment_attempts(tenant_id,id),FOREIGN KEY(tenant_id,cycle_id) REFERENCES recurring_invoice_cycles(tenant_id,id),
 FOREIGN KEY(tenant_id,authorized_by) REFERENCES members(tenant_id,id));
CREATE TABLE recurring_payment_recoveries(
 tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL DEFAULT gen_random_uuid(),cycle_id uuid NOT NULL,latest_attempt_id uuid NOT NULL,
 reason text NOT NULL,opened_at timestamptz NOT NULL DEFAULT now(),resolved_at timestamptz,
 PRIMARY KEY(tenant_id,id),UNIQUE(tenant_id,cycle_id),FOREIGN KEY(tenant_id,cycle_id) REFERENCES recurring_invoice_cycles(tenant_id,id),
 FOREIGN KEY(tenant_id,latest_attempt_id) REFERENCES payment_attempts(tenant_id,id));
CREATE FUNCTION fsm.recurring_payment_outcome() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE cycle uuid;
BEGIN
 IF NEW.channel<>'autopay' OR NEW.state=OLD.state THEN RETURN NEW; END IF;
 SELECT cycle_id INTO cycle FROM recurring_charge_dispatch WHERE tenant_id=NEW.tenant_id AND id=NEW.id;
 IF cycle IS NULL THEN RETURN NEW; END IF;
 IF NEW.state IN ('failed','requires_action') THEN
   INSERT INTO recurring_payment_recoveries(tenant_id,cycle_id,latest_attempt_id,reason)
   VALUES(NEW.tenant_id,cycle,NEW.id,coalesce(NEW.error_code,NEW.state)) ON CONFLICT(tenant_id,cycle_id) DO UPDATE
   SET latest_attempt_id=excluded.latest_attempt_id,reason=excluded.reason,resolved_at=NULL;
 ELSIF NEW.state='succeeded' THEN UPDATE recurring_payment_recoveries SET resolved_at=clock_timestamp() WHERE tenant_id=NEW.tenant_id AND cycle_id=cycle AND resolved_at IS NULL;
 END IF;RETURN NEW;
END $$;
CREATE TRIGGER record_recurring_outcome AFTER UPDATE OF state ON payment_attempts FOR EACH ROW EXECUTE FUNCTION fsm.recurring_payment_outcome();

DO $$ DECLARE tab text; BEGIN
 FOREACH tab IN ARRAY ARRAY['recurring_mandate_requests','job_mandate_history','recurring_invoice_cycles','recurring_charge_dispatch','recurring_payment_recoveries'] LOOP
  EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',tab);EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',tab);
  EXECUTE format('CREATE POLICY tenant_fence ON %I AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id())',tab);
  EXECUTE format('CREATE POLICY tenant_access ON %I USING(true) WITH CHECK(true)',tab);
 END LOOP;
END $$;
GRANT SELECT,INSERT,UPDATE(accepted_at,accepted_session_id,method_id,revoked_at) ON recurring_mandate_requests TO fsm_app_runtime;
GRANT SELECT,INSERT ON job_mandate_history TO fsm_app_runtime;
GRANT SELECT ON job_mandate_history,recurring_mandate_requests,wallet_customers TO fsm_worker_runtime;
GRANT INSERT,UPDATE(state,request_id,request_channel) ON autopay_instructions TO fsm_app_runtime;
GRANT SELECT,INSERT ON recurring_invoice_cycles,recurring_charge_dispatch TO fsm_app_runtime,fsm_worker_runtime;
GRANT SELECT,INSERT,UPDATE(latest_attempt_id,reason,resolved_at) ON recurring_payment_recoveries TO fsm_app_runtime,fsm_worker_runtime;
GRANT UPDATE(send_started_at,retry_at,tries,error_code) ON recurring_charge_dispatch TO fsm_worker_runtime;
GRANT UPDATE(next_bill_at,retry_at,billing_error) ON billing_schedules TO fsm_worker_runtime;

GRANT SELECT ON crm_client_families TO fsm_worker_runtime;
