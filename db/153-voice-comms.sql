-- Call admission, delegated live streams and durable message delivery.
ALTER TABLE receptionist_settings ADD COLUMN fallback_greeting text NOT NULL DEFAULT 'Our team is unavailable. Please call back during office hours.', ADD COLUMN callback_owner uuid, ADD COLUMN recovery_enabled boolean NOT NULL DEFAULT false;
ALTER TABLE receptionist_settings ADD FOREIGN KEY(tenant_id,callback_owner) REFERENCES members(tenant_id,id);
ALTER TABLE receptionist_conversations ADD COLUMN greeting_snapshot text, ADD COLUMN greeting_id uuid, ADD COLUMN stream_hash bytea, ADD COLUMN stream_expires timestamptz, ADD COLUMN recognized_contact uuid, ADD COLUMN caller_verified boolean NOT NULL DEFAULT false, ADD COLUMN voice_settings jsonb NOT NULL DEFAULT '{}', ADD COLUMN last_frame_at timestamptz;
ALTER TABLE receptionist_conversations ADD FOREIGN KEY(tenant_id,recognized_contact) REFERENCES contacts(tenant_id,id);
ALTER TABLE receptionist_turns ADD COLUMN event_key text, ADD UNIQUE(tenant_id,conversation_id,event_key);
CREATE UNIQUE INDEX one_receptionist_callback ON receptionist_callbacks(tenant_id,conversation_id);
CREATE TABLE receptionist_transfers (
 tenant_id uuid NOT NULL REFERENCES tenants(id), conversation_id uuid NOT NULL, rule_id uuid NOT NULL,
 destination text NOT NULL, state text NOT NULL CHECK(state IN ('pending','submitted','answered','unavailable','uncertain')),provider_ref text,created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(tenant_id,conversation_id), FOREIGN KEY(tenant_id,conversation_id) REFERENCES receptionist_conversations(tenant_id,id), FOREIGN KEY(tenant_id,rule_id) REFERENCES receptionist_rules(tenant_id,id));
CREATE TABLE receptionist_tool_results (
 tenant_id uuid NOT NULL REFERENCES tenants(id),conversation_id uuid NOT NULL,event_key text NOT NULL,kind text NOT NULL,input_hash bytea NOT NULL,result jsonb NOT NULL,
 PRIMARY KEY(tenant_id,conversation_id,event_key), FOREIGN KEY(tenant_id,conversation_id) REFERENCES receptionist_conversations(tenant_id,id));
CREATE TABLE comms_simulator_keys (
 tenant_id uuid PRIMARY KEY REFERENCES tenants(id),secret bytea NOT NULL DEFAULT gen_random_bytes(32) CHECK(octet_length(secret)=32));
CREATE TABLE comms_sms_queue (
 tenant_id uuid NOT NULL REFERENCES tenants(id),message_id uuid NOT NULL,local_number uuid NOT NULL,remote_address text NOT NULL,
 state text NOT NULL DEFAULT 'queued' CHECK(state IN ('queued','submitting','accepted','delivered','suppressed','failed','uncertain')),attempts int NOT NULL DEFAULT 0,next_at timestamptz NOT NULL DEFAULT now(),submitted_at timestamptz,provider_sid text,
 PRIMARY KEY(tenant_id,message_id),FOREIGN KEY(tenant_id,message_id) REFERENCES communication_messages(tenant_id,id),FOREIGN KEY(tenant_id,local_number) REFERENCES phone_numbers(tenant_id,id));
CREATE TABLE comms_sim_sms_mailbox (
 tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL,recipient text NOT NULL,body text NOT NULL,received_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(tenant_id,id), FOREIGN KEY(tenant_id,id) REFERENCES communication_messages(tenant_id,id));
CREATE INDEX voice_reservations ON receptionist_conversations(tenant_id,cycle_id,stream_expires) WHERE state='offered' AND NOT is_test;
CREATE INDEX comms_due ON comms_sms_queue(tenant_id,next_at) WHERE state='queued';
DO $$ DECLARE n text; BEGIN FOREACH n IN ARRAY ARRAY['receptionist_transfers','receptionist_tool_results','comms_simulator_keys','comms_sms_queue','comms_sim_sms_mailbox'] LOOP
 EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',n); EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',n);
 EXECUTE format('CREATE POLICY tenant_fence ON %I AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id())',n);
 EXECUTE format('CREATE POLICY tenant_access ON %I USING(true) WITH CHECK(true)',n);
END LOOP; END $$;
GRANT SELECT,INSERT,UPDATE ON receptionist_settings,receptionist_knowledge,receptionist_greetings,receptionist_ivr_options,receptionist_rules,receptionist_test_numbers,receptionist_cycles,receptionist_conversations,receptionist_callbacks,receptionist_transfers,missed_call_recoveries,phone_numbers,communication_threads,communication_messages,comms_sms_queue,channel_suppressions TO fsm_app_runtime;
GRANT SELECT,INSERT ON receptionist_tool_results,receptionist_turns,receptionist_charges,comms_simulator_keys,message_delivery_events,message_recipients,message_media TO fsm_app_runtime;
GRANT SELECT,INSERT,UPDATE ON communication_settings,reply_routing_rules,reminder_rules,appointment_notices,satisfaction_surveys,message_templates TO fsm_app_runtime;
GRANT SELECT ON receptionist_settings,phone_numbers,communication_messages,comms_simulator_keys,contacts,contact_methods,channel_suppressions,communication_threads,addon_subscriptions,subscriptions TO fsm_worker_runtime;
GRANT SELECT,UPDATE ON communication_messages,comms_sms_queue,missed_call_recoveries TO fsm_worker_runtime;
GRANT SELECT,INSERT ON comms_sim_sms_mailbox,message_delivery_events TO fsm_worker_runtime;
ALTER TABLE receptionist_conversations ADD COLUMN offered_slot jsonb;
CREATE TABLE receptionist_test_challenges (
 tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL DEFAULT gen_random_uuid(),requested_by uuid NOT NULL,e164 text NOT NULL,code_hash bytea NOT NULL,expires_at timestamptz NOT NULL,consumed_at timestamptz,
 PRIMARY KEY(tenant_id,id),FOREIGN KEY(tenant_id,requested_by) REFERENCES members(tenant_id,id));
ALTER TABLE receptionist_test_challenges ENABLE ROW LEVEL SECURITY;ALTER TABLE receptionist_test_challenges FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON receptionist_test_challenges AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());CREATE POLICY tenant_access ON receptionist_test_challenges USING(true) WITH CHECK(true);
GRANT SELECT,INSERT,UPDATE(consumed_at) ON receptionist_test_challenges TO fsm_app_runtime;
CREATE TABLE comms_image_bytes (
 tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL,thread_id uuid NOT NULL,uploader_id uuid,bytes bytea NOT NULL CHECK(octet_length(bytes) BETWEEN 1 AND 5000000),command_id uuid NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(tenant_id,id),UNIQUE(tenant_id,command_id),FOREIGN KEY(tenant_id,id) REFERENCES media_assets(tenant_id,id),FOREIGN KEY(tenant_id,thread_id) REFERENCES communication_threads(tenant_id,id),FOREIGN KEY(tenant_id,uploader_id) REFERENCES members(tenant_id,id));
ALTER TABLE comms_image_bytes ENABLE ROW LEVEL SECURITY;ALTER TABLE comms_image_bytes FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON comms_image_bytes AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());CREATE POLICY tenant_access ON comms_image_bytes USING(true) WITH CHECK(true);
GRANT SELECT,INSERT ON comms_image_bytes TO fsm_app_runtime;GRANT SELECT ON comms_image_bytes,message_media,media_assets TO fsm_worker_runtime;
ALTER TABLE communication_messages ADD COLUMN body_key_version smallint CHECK(body_key_version=1);
CREATE TABLE comms_sim_inbound_media (
 tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL DEFAULT gen_random_uuid(),message_sid text NOT NULL,media_type text NOT NULL,bytes bytea NOT NULL CHECK(octet_length(bytes) BETWEEN 1 AND 5000000),expires_at timestamptz NOT NULL DEFAULT now()+interval '10 minutes',PRIMARY KEY(tenant_id,id));
ALTER TABLE comms_sim_inbound_media ENABLE ROW LEVEL SECURITY;ALTER TABLE comms_sim_inbound_media FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON comms_sim_inbound_media AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());CREATE POLICY tenant_access ON comms_sim_inbound_media USING(true) WITH CHECK(true);
GRANT SELECT,INSERT,DELETE ON comms_sim_inbound_media TO fsm_app_runtime;
ALTER TABLE comms_sim_sms_mailbox ADD COLUMN media_hashes text[] NOT NULL DEFAULT '{}';
ALTER TABLE receptionist_conversations ADD COLUMN possession_verified_at timestamptz, ADD COLUMN challenge_hash bytea, ADD COLUMN challenge_expires timestamptz, ADD COLUMN challenge_attempts smallint NOT NULL DEFAULT 0;
CREATE TABLE receptionist_visit_changes (
 tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL DEFAULT gen_random_uuid(),conversation_id uuid NOT NULL,visit_id uuid NOT NULL,job_id uuid NOT NULL,note text NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(tenant_id,id),FOREIGN KEY(tenant_id,conversation_id) REFERENCES receptionist_conversations(tenant_id,id),FOREIGN KEY(tenant_id,visit_id) REFERENCES visits(tenant_id,id),FOREIGN KEY(tenant_id,job_id) REFERENCES jobs(tenant_id,id));
ALTER TABLE receptionist_visit_changes ENABLE ROW LEVEL SECURITY;ALTER TABLE receptionist_visit_changes FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON receptionist_visit_changes AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());CREATE POLICY tenant_access ON receptionist_visit_changes USING(true) WITH CHECK(true);
GRANT SELECT,INSERT ON receptionist_visit_changes TO fsm_app_runtime;
ALTER TABLE receptionist_settings ADD COLUMN record_calls boolean NOT NULL DEFAULT false;
CREATE TABLE receptionist_audio_segments (
 tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL DEFAULT gen_random_uuid(),conversation_id uuid NOT NULL,track text NOT NULL CHECK(track IN ('inbound','outbound')),sample_offset integer NOT NULL CHECK(sample_offset>=0 AND sample_offset<28800000),sample_count integer NOT NULL CHECK(sample_count BETWEEN 1 AND 240000),ciphertext bytea NOT NULL,
 PRIMARY KEY(tenant_id,id),UNIQUE(tenant_id,conversation_id,track,sample_offset),FOREIGN KEY(tenant_id,conversation_id) REFERENCES receptionist_conversations(tenant_id,id));
ALTER TABLE receptionist_audio_segments ENABLE ROW LEVEL SECURITY;ALTER TABLE receptionist_audio_segments FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON receptionist_audio_segments AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());CREATE POLICY tenant_access ON receptionist_audio_segments USING(true) WITH CHECK(true);
GRANT SELECT,INSERT ON receptionist_audio_segments TO fsm_app_runtime;
ALTER TABLE receptionist_visit_changes ADD COLUMN prior_start timestamptz, ADD COLUMN new_start timestamptz;

GRANT SELECT ON members,role_capabilities,member_permissions,clients,crm_client_families,jobs,visits,schedule_assignments,schedule_crews,crew_memberships TO fsm_worker_runtime;
