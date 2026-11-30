CREATE TABLE fsm.support_operators(identity_id uuid PRIMARY KEY REFERENCES identities(id),display_name text NOT NULL,queues text[] NOT NULL CHECK(cardinality(queues)>0 AND queues<@ARRAY['standard','priority','onboarding','migration','api_specialist']),active boolean NOT NULL DEFAULT true);
CREATE TABLE fsm.support_sessions(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),token_digest bytea NOT NULL UNIQUE CHECK(octet_length(token_digest)=32),operator_id uuid NOT NULL REFERENCES fsm.support_operators(identity_id),expires_at timestamptz NOT NULL,revoked_at timestamptz);
GRANT SELECT ON fsm.support_operators TO fsm_identity_runtime,fsm_app_runtime;
GRANT SELECT,INSERT,UPDATE(revoked_at) ON fsm.support_sessions TO fsm_identity_runtime;
CREATE TABLE support_messages(tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL DEFAULT gen_random_uuid(),case_id uuid NOT NULL,member_id uuid,operator_id uuid REFERENCES identities(id),body text NOT NULL CHECK(length(body) BETWEEN 1 AND 6000),created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(tenant_id,id),FOREIGN KEY(tenant_id,case_id) REFERENCES support_cases(tenant_id,id),FOREIGN KEY(tenant_id,member_id) REFERENCES members(tenant_id,id),CHECK(num_nonnulls(member_id,operator_id)=1));
CREATE TABLE support_previews(tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL DEFAULT gen_random_uuid(),grant_id uuid NOT NULL,operator_session uuid NOT NULL REFERENCES fsm.support_sessions(id),token_digest bytea UNIQUE NOT NULL CHECK(octet_length(token_digest)=32),expires_at timestamptz NOT NULL,PRIMARY KEY(tenant_id,id),FOREIGN KEY(tenant_id,grant_id) REFERENCES support_grants(tenant_id,id));
CREATE TABLE support_denials(tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL DEFAULT gen_random_uuid(),case_id uuid NOT NULL,operator_id uuid NOT NULL REFERENCES identities(id),action text NOT NULL,reason text NOT NULL,happened_at timestamptz NOT NULL DEFAULT clock_timestamp(),PRIMARY KEY(tenant_id,id),FOREIGN KEY(tenant_id,case_id) REFERENCES support_cases(tenant_id,id));
CREATE TABLE support_import_files(tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL DEFAULT gen_random_uuid(),import_id uuid NOT NULL,format text NOT NULL CHECK(format IN('csv','tsv','psv','vcard')),content bytea NOT NULL CHECK(octet_length(content)<2500000),validation_error text,PRIMARY KEY(tenant_id,id),FOREIGN KEY(tenant_id,import_id) REFERENCES assisted_imports(tenant_id,id),UNIQUE(tenant_id,import_id));
CREATE TABLE support_export_receipts(tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL DEFAULT gen_random_uuid(),case_id uuid NOT NULL,member_id uuid NOT NULL,transfer_id uuid NOT NULL,issued_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(tenant_id,id),FOREIGN KEY(tenant_id,case_id) REFERENCES support_cases(tenant_id,id),FOREIGN KEY(tenant_id,member_id) REFERENCES members(tenant_id,id), FOREIGN KEY(tenant_id,transfer_id) REFERENCES data_transfers(tenant_id,id));
ALTER TABLE onboarding_sessions ADD COLUMN sandbox_id uuid;
ALTER TABLE onboarding_sessions ADD FOREIGN KEY(tenant_id,sandbox_id) REFERENCES developer_sandboxes(tenant_id,id);
ALTER TABLE onboarding_sessions ADD COLUMN booked_by uuid;
ALTER TABLE onboarding_sessions ADD FOREIGN KEY(tenant_id,booked_by) REFERENCES members(tenant_id,id);
ALTER TABLE onboarding_sessions ADD COLUMN ends_at timestamptz;
UPDATE onboarding_sessions SET ends_at=starts_at+minutes*interval '1 minute';
ALTER TABLE onboarding_sessions ALTER COLUMN ends_at SET NOT NULL;
CREATE FUNCTION fsm.set_support_session_end() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN NEW.ends_at=NEW.starts_at+NEW.minutes*interval '1 minute';RETURN NEW;END $$;
CREATE TRIGGER support_session_end BEFORE INSERT OR UPDATE ON onboarding_sessions FOR EACH ROW EXECUTE FUNCTION fsm.set_support_session_end();
ALTER TABLE onboarding_sessions ADD CONSTRAINT non_overlapping_support_training EXCLUDE USING gist(specialist_id WITH =,tstzrange(starts_at,ends_at,'[)') WITH &&) WHERE(status='scheduled' AND specialist_id IS NOT NULL);
CREATE UNIQUE INDEX case_open_grant ON support_grants(tenant_id,case_id,authorized_by,specialist_id) WHERE revoked_at IS NULL;
CREATE INDEX support_roster_cases ON support_cases(assigned_specialist,status,created_at);
CREATE FUNCTION fsm.assigned_support_cases(digest bytea) RETURNS TABLE(id uuid,tenant_id uuid,business text,operator_id uuid,operator_session uuid,expires_at timestamptz,queue text,summary text,status text) LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
 SELECT c.id,c.tenant_id,t.display_name,s.operator_id,s.id,s.expires_at,c.queue,c.summary,c.status
 FROM fsm.support_sessions s JOIN fsm.support_operators o ON o.identity_id=s.operator_id JOIN public.support_cases c ON c.assigned_specialist=o.identity_id AND c.queue=ANY(o.queues)
 JOIN public.tenants t ON t.id=c.tenant_id WHERE s.token_digest=digest AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp() AND o.active AND t.access_state='open' ORDER BY c.created_at DESC LIMIT 500;
$$;
CREATE FUNCTION fsm.claim_support_case(digest bytea) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE recipient uuid;skills text[];target public.support_cases%ROWTYPE;
BEGIN
 SELECT o.identity_id,o.queues INTO STRICT recipient,skills FROM fsm.support_operators o JOIN fsm.support_sessions s ON s.operator_id=o.identity_id WHERE s.token_digest=digest AND o.active AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp();
 SELECT c.* INTO target FROM public.support_cases c JOIN public.tenants t ON t.id=c.tenant_id AND t.access_state='open' WHERE c.assigned_specialist IS NULL AND c.status='open' AND c.queue=ANY(skills) ORDER BY(c.queue='priority') DESC,c.created_at,c.id FOR UPDATE OF c SKIP LOCKED LIMIT 1;
 IF NOT FOUND THEN RETURN NULL;END IF;
 UPDATE public.support_cases SET assigned_specialist=recipient,status='assigned' WHERE tenant_id=target.tenant_id AND id=target.id;RETURN target.id;
END $$;
REVOKE ALL ON FUNCTION fsm.assigned_support_cases(bytea),fsm.claim_support_case(bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fsm.assigned_support_cases(bytea),fsm.claim_support_case(bytea) TO fsm_identity_runtime,fsm_app_runtime;
DO $$DECLARE n text;BEGIN FOREACH n IN ARRAY ARRAY['support_messages','support_previews','support_denials','support_import_files','support_export_receipts'] LOOP
 EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',n);EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',n);
 EXECUTE format('CREATE POLICY tenant_fence ON %I AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id())',n);
 EXECUTE format('CREATE POLICY tenant_runtime ON %I USING(true) WITH CHECK(true)',n);
END LOOP;END $$;
GRANT SELECT,INSERT,UPDATE ON support_cases,support_grants,onboarding_sessions,assisted_imports,support_import_files TO fsm_app_runtime;
GRANT SELECT,INSERT ON support_access_events,support_messages,support_previews,support_denials,support_export_receipts TO fsm_app_runtime;
CREATE TRIGGER immutable_support_denials BEFORE UPDATE OR DELETE ON support_denials FOR EACH ROW EXECUTE FUNCTION prohibit_platform_history_change();

CREATE TABLE security_factors(tenant_id uuid NOT NULL REFERENCES tenants(id),member_id uuid NOT NULL,phone_ciphertext bytea NOT NULL,verified_at timestamptz NOT NULL,id uuid NOT NULL DEFAULT gen_random_uuid(),
 PRIMARY KEY(tenant_id,id),UNIQUE(tenant_id,member_id),FOREIGN KEY(tenant_id,member_id) REFERENCES members(tenant_id,id));
CREATE TABLE security_challenge_contexts(tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL,member_id uuid NOT NULL,handle_digest bytea UNIQUE NOT NULL,phone_ciphertext bytea NOT NULL,arguments_hash bytea NOT NULL,session_ciphertext bytea,
 PRIMARY KEY(tenant_id,id),FOREIGN KEY(tenant_id,id) REFERENCES auth_challenges(tenant_id,id),FOREIGN KEY(tenant_id,member_id) REFERENCES members(tenant_id,id));
CREATE TABLE security_remembered_devices(tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL DEFAULT gen_random_uuid(),member_id uuid NOT NULL,device_digest bytea UNIQUE NOT NULL,expires_at timestamptz NOT NULL,
 PRIMARY KEY(tenant_id,id),FOREIGN KEY(tenant_id,member_id) REFERENCES members(tenant_id,id));
CREATE TABLE security_recovery_requests(tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL DEFAULT gen_random_uuid(),email text NOT NULL,requested_at timestamptz NOT NULL DEFAULT now(),completed_at timestamptz,PRIMARY KEY(tenant_id,id));
CREATE TABLE security_recovery_mailbox(tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL DEFAULT gen_random_uuid(),request_id uuid NOT NULL,recipient text NOT NULL,body text NOT NULL,delivered_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(tenant_id,id),UNIQUE(tenant_id,request_id),FOREIGN KEY(tenant_id,request_id) REFERENCES security_recovery_requests(tenant_id,id));
CREATE TABLE owner_payout_settings(tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL DEFAULT gen_random_uuid(),gateway_id uuid NOT NULL,schedule text NOT NULL CHECK(schedule IN('daily','weekly','monthly')),verified_by uuid NOT NULL,changed_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(tenant_id,id),UNIQUE(tenant_id,gateway_id),FOREIGN KEY(tenant_id,gateway_id) REFERENCES payment_gateways(tenant_id,id),FOREIGN KEY(tenant_id,verified_by) REFERENCES members(tenant_id,id));
DO $$DECLARE n text;BEGIN FOREACH n IN ARRAY ARRAY['security_factors','security_challenge_contexts','security_remembered_devices','security_recovery_requests','security_recovery_mailbox','owner_payout_settings'] LOOP
 EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',n);EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',n);
 EXECUTE format('CREATE POLICY tenant_fence ON %I AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id())',n);
 EXECUTE format('CREATE POLICY tenant_runtime ON %I USING(true) WITH CHECK(true)',n);
END LOOP;END $$;
CREATE INDEX recovery_due ON security_recovery_requests(tenant_id,requested_at) WHERE completed_at IS NULL;
GRANT SELECT,INSERT,UPDATE ON security_factors,auth_challenges,owner_payout_settings TO fsm_app_runtime;
GRANT SELECT,INSERT ON security_challenge_contexts,security_remembered_devices TO fsm_app_runtime;
GRANT INSERT ON security_recovery_requests TO fsm_app_runtime;
GRANT SELECT,UPDATE(completed_at) ON security_recovery_requests TO fsm_worker_runtime;
GRANT INSERT ON security_recovery_mailbox TO fsm_worker_runtime;
CREATE FUNCTION fsm.mint_queued_recovery(t uuid,request uuid,token bytea) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE a public.identities%ROWTYPE;
BEGIN
 IF t<>fsm.tenant_id() OR octet_length(token)<>32 THEN RAISE EXCEPTION 'Recovery unavailable';END IF;
 SELECT i.* INTO a FROM public.identities i JOIN public.security_recovery_requests r ON r.email=i.email AND r.tenant_id=t AND r.id=request AND r.completed_at IS NULL
 WHERE i.password_hash IS NOT NULL AND EXISTS(SELECT FROM public.members m WHERE m.tenant_id=t AND m.state='active' AND m.identity_id=i.id) FOR UPDATE OF i;
 IF NOT FOUND OR EXISTS(SELECT FROM public.credential_recovery cr WHERE cr.identity_id=a.id AND cr.used_at IS NULL AND cr.created_at>clock_timestamp()-interval '1 minute') THEN RETURN NULL;END IF;
 UPDATE public.credential_recovery SET used_at=now() WHERE identity_id=a.id AND used_at IS NULL;
 INSERT INTO public.credential_recovery(token_digest,identity_id,expires_at) VALUES(token,a.id,now()+interval '15 minutes');
 RETURN a.email;
END $$;
REVOKE ALL ON FUNCTION fsm.mint_queued_recovery(uuid,uuid,bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fsm.mint_queued_recovery(uuid,uuid,bytea) TO fsm_worker_runtime;
-- Password rotation also ends delegated operator sessions and remembered owner devices.
CREATE FUNCTION fsm.revoke_security_devices() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
 IF OLD.password_hash IS DISTINCT FROM NEW.password_hash THEN
 UPDATE public.security_remembered_devices d SET expires_at=clock_timestamp() FROM public.members m WHERE(m.tenant_id,m.id)=(d.tenant_id,d.member_id) AND m.identity_id=NEW.id AND d.expires_at>clock_timestamp();
 UPDATE fsm.support_sessions SET revoked_at=clock_timestamp() WHERE operator_id=NEW.id AND revoked_at IS NULL;
 UPDATE fsm.book_sessions SET revoked_at=clock_timestamp() WHERE identity_id=NEW.id AND revoked_at IS NULL;
 END IF;RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION fsm.revoke_security_devices() FROM PUBLIC;
CREATE TRIGGER revoke_security_devices AFTER UPDATE OF password_hash ON identities FOR EACH ROW EXECUTE FUNCTION fsm.revoke_security_devices();


-- Security-factor messages have a private test mailbox independent of customer correspondence.
CREATE TABLE security_sms_mailbox(tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL,
 recipient text NOT NULL,body text NOT NULL,delivered_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(tenant_id,id),FOREIGN KEY(tenant_id,id) REFERENCES auth_challenges(tenant_id,id));
ALTER TABLE security_sms_mailbox ENABLE ROW LEVEL SECURITY; ALTER TABLE security_sms_mailbox FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON security_sms_mailbox AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
CREATE POLICY local_sms_insert ON security_sms_mailbox FOR INSERT TO fsm_app_runtime WITH CHECK(tenant_id=fsm.tenant_id());
GRANT INSERT ON security_sms_mailbox TO fsm_app_runtime;
