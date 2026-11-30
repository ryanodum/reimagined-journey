-- Customer-approved knowledge revisions and possession-verified telephone destinations.
ALTER TABLE receptionist_knowledge ADD COLUMN family_id uuid;
UPDATE receptionist_knowledge SET family_id=id;
ALTER TABLE receptionist_knowledge ALTER COLUMN family_id SET DEFAULT gen_random_uuid(),
  ALTER COLUMN family_id SET NOT NULL;
CREATE UNIQUE INDEX receptionist_knowledge_revision ON receptionist_knowledge(tenant_id,family_id,revision);
CREATE UNIQUE INDEX receptionist_published_knowledge ON receptionist_knowledge(tenant_id,family_id) WHERE active;
CREATE TABLE receptionist_call_knowledge(
 tenant_id uuid NOT NULL REFERENCES tenants(id),conversation_id uuid NOT NULL,knowledge_id uuid NOT NULL,
 PRIMARY KEY(tenant_id,conversation_id,knowledge_id),
 FOREIGN KEY(tenant_id,conversation_id) REFERENCES receptionist_conversations(tenant_id,id),
 FOREIGN KEY(tenant_id,knowledge_id) REFERENCES receptionist_knowledge(tenant_id,id)
);
INSERT INTO receptionist_call_knowledge SELECT c.tenant_id,c.id,k.id FROM receptionist_conversations c
 JOIN receptionist_knowledge k ON k.tenant_id=c.tenant_id AND k.active
 WHERE c.state IN ('offered','engaged');
CREATE TABLE receptionist_external_lines(
 tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL DEFAULT gen_random_uuid(),line_id uuid NOT NULL,
 external_e164 text NOT NULL CHECK(external_e164 ~ '^\+[1-9][0-9]{7,14}$'),
 purpose text NOT NULL CHECK(purpose IN ('inbound','outbound')), requested_by uuid NOT NULL,
 requested_at timestamptz NOT NULL DEFAULT now(),expires_at timestamptz NOT NULL,code_hash bytea NOT NULL,
 attempts smallint NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 5),verified_at timestamptz,last_forward_at timestamptz,
 PRIMARY KEY(tenant_id,id), FOREIGN KEY(tenant_id,line_id) REFERENCES phone_numbers(tenant_id,id),
 FOREIGN KEY(tenant_id,requested_by) REFERENCES members(tenant_id,id),
 UNIQUE(tenant_id,line_id,external_e164,purpose)
);
CREATE INDEX receptionist_external_line_lookups ON receptionist_external_lines(tenant_id,line_id,external_e164) WHERE verified_at IS NOT NULL;
CREATE TABLE receptionist_verification_attempts(
 tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL DEFAULT gen_random_uuid(),
 challenge_id uuid NOT NULL,remote_e164 text NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(tenant_id,id),FOREIGN KEY(tenant_id,challenge_id) REFERENCES receptionist_external_lines(tenant_id,id)
);
CREATE INDEX receptionist_verification_rates ON receptionist_verification_attempts(tenant_id,created_at DESC);
CREATE TABLE receptionist_sim_verification_calls(
 tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL DEFAULT gen_random_uuid(),
 destination text NOT NULL,announcement text NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(tenant_id,id)
);
DO $$ DECLARE rel text; BEGIN
 FOREACH rel IN ARRAY ARRAY['receptionist_call_knowledge','receptionist_external_lines','receptionist_sim_verification_calls','receptionist_verification_attempts'] LOOP
 EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',rel);
 EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',rel);
 EXECUTE format('CREATE POLICY tenant_fence ON %I AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id())',rel);
 EXECUTE format('CREATE POLICY tenant_access ON %I USING(true) WITH CHECK(true)',rel);
 END LOOP; END $$;
GRANT SELECT,INSERT ON receptionist_verification_attempts,receptionist_call_knowledge TO fsm_app_runtime;
GRANT SELECT,INSERT,UPDATE ON receptionist_external_lines TO fsm_app_runtime;
GRANT INSERT ON receptionist_sim_verification_calls TO fsm_app_runtime;
GRANT UPDATE(active) ON receptionist_knowledge TO fsm_app_runtime;
CREATE FUNCTION fsm.freeze_receptionist_knowledge() RETURNS trigger LANGUAGE plpgsql
SET search_path=pg_catalog,public AS $$
BEGIN
 INSERT INTO public.receptionist_call_knowledge(tenant_id,conversation_id,knowledge_id)
 SELECT NEW.tenant_id,NEW.id,k.id FROM public.receptionist_knowledge k WHERE k.tenant_id=NEW.tenant_id AND k.active AND k.approved_by IS NOT NULL;
 RETURN NEW;
END $$;
CREATE TRIGGER receptionist_knowledge_snapshot AFTER INSERT ON receptionist_conversations FOR EACH ROW EXECUTE FUNCTION fsm.freeze_receptionist_knowledge();
CREATE FUNCTION fsm.registered_phone_destination(p_e164 text) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
 SET search_path=pg_catalog,pg_temp AS $$ SELECT EXISTS(SELECT FROM public.phone_numbers WHERE e164=p_e164 AND registration_state='verified') $$;
REVOKE ALL ON FUNCTION fsm.registered_phone_destination(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fsm.registered_phone_destination(text) TO fsm_app_runtime;
