-- Idempotent development fixture. Re-applying this seed preserves the current
-- simulation time and remote object state. The strings below are fake local keys.
BEGIN;
SET LOCAL search_path=sim,public;
INSERT INTO worlds VALUES('local',448,'2026-01-05 13:00:00Z','2026-01-05 13:00:00Z') ON CONFLICT DO NOTHING;

INSERT INTO bindings(world_id,binding,provider,remote_account,fixture_key,signature_protocol)
SELECT 'local',provider||'-local',provider,remote_account,
       digest('fsm-simulator-448-'||provider,'sha256'),protocol FROM (VALUES
 ('stripe','acct_fsm_fixture','stripe_v1'),('twilio','AC_fixture_voice','twilio_form'),('telnyx','tel_fixture','telnyx_ed25519'),
 ('qbo','realm_fixture','intuit_hmac'),('xero','org_fixture','xero_hmac'),('plaid','item_fixture','fixture_hmac'),
 ('openai','model_fixture_1','fixture_hmac'),('anthropic','model_fixture_2','fixture_hmac'),('gemini','model_fixture_3','fixture_hmac')
) AS fixtures(provider,remote_account,protocol) ON CONFLICT DO NOTHING;
INSERT INTO phone_numbers VALUES('local','twilio-local','twilio','+12025550141',true,true),
 ('local','telnyx-local','telnyx','+12025550142',true,true) ON CONFLICT DO NOTHING;
INSERT INTO captures(world_id,binding,provider,capture_key,request_key,currency,principal,tip,fee,method,state,settlement_state,due_at)
VALUES ('local','stripe-local','stripe','ch_fixture_day_2','collect_day_2','USD',12000,1500,422,'card','succeeded','pending','2026-01-07 13:00:00Z')
ON CONFLICT DO NOTHING;
INSERT INTO accounting_documents VALUES ('local','qbo-local','qbo','client_fixture','client','USD'),
 ('local','xero-local','xero','contact_fixture','client','USD') ON CONFLICT DO NOTHING;
SELECT append_external_revision('local','qbo-local','client_fixture',0,'initial_import','qbo-seed-client',NULL,'Fixture client',NULL);
SELECT append_external_revision('local','xero-local','contact_fixture',0,'initial_import','xero-seed-contact',NULL,'Fixture client',NULL);
INSERT INTO bank_changes VALUES('local','plaid-local','plaid',1,'bank_fixture','txn_pending_01',2050,'USD','pending',NULL,'2026-01-05 13:00:00Z')
ON CONFLICT DO NOTHING;
INSERT INTO model_turns VALUES
 ('local','openai-local','openai','call-intake',0,0,0,'text',convert_to('How can I help you today?','UTF8')),
 ('local','anthropic-local','anthropic','draft-request',0,0,0,'tool_json_fragment',convert_to('{"tool":"create_request",','UTF8')),
 ('local','anthropic-local','anthropic','draft-request',0,1,20,'tool_json_fragment',convert_to('"arguments":{"summary":"Heater repair"}}','UTF8')),
 ('local','gemini-local','gemini','call-intake',0,0,0,'audio',decode('fffe','hex')),
 ('local','gemini-local','gemini','call-intake',0,1,20,'interrupt',decode('','hex'))
ON CONFLICT DO NOTHING;
COMMIT;
