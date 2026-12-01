ALTER TABLE security_factors ADD COLUMN recovery_digest bytea;
ALTER TABLE security_challenge_contexts ADD COLUMN replacement_ciphertext bytea;
GRANT UPDATE(replacement_ciphertext) ON security_challenge_contexts TO fsm_app_runtime;
GRANT UPDATE(expires_at) ON security_remembered_devices TO fsm_app_runtime;
