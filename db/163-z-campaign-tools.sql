ALTER TABLE campaign_drafts ADD COLUMN format text NOT NULL DEFAULT 'paragraphs' CHECK(format IN('paragraphs','bullets')),
 ADD COLUMN trigger_delay_days smallint CHECK(trigger_delay_days BETWEEN 0 AND 730);
ALTER TABLE campaign_runs ADD COLUMN automated boolean NOT NULL DEFAULT false;
ALTER TABLE retention_deliveries ADD COLUMN body_html text;
ALTER TABLE retention_mailbox ADD COLUMN body_html text;
CREATE TABLE campaign_pictures (
 tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL DEFAULT gen_random_uuid(),campaign_id uuid NOT NULL,
 asset_id uuid NOT NULL,origin_key text NOT NULL,ordering smallint NOT NULL CHECK(ordering BETWEEN 0 AND 9),approved_by uuid NOT NULL,
 PRIMARY KEY(tenant_id,id),UNIQUE(tenant_id,campaign_id,ordering),UNIQUE(tenant_id,campaign_id,asset_id),
 FOREIGN KEY(tenant_id,campaign_id) REFERENCES campaign_drafts(tenant_id,id),
 FOREIGN KEY(tenant_id,asset_id) REFERENCES media_assets(tenant_id,id),FOREIGN KEY(tenant_id,approved_by) REFERENCES members(tenant_id,id)
);
CREATE TABLE campaign_delivered_pictures (
 tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL DEFAULT gen_random_uuid(),run_id uuid NOT NULL,asset_id uuid NOT NULL,origin_key text NOT NULL,
 token_digest bytea NOT NULL CHECK(octet_length(token_digest)=32),approved_by uuid NOT NULL,image_bytes bytea NOT NULL CHECK(octet_length(image_bytes)<5000000),
 PRIMARY KEY(tenant_id,id),UNIQUE(tenant_id,token_digest),FOREIGN KEY(tenant_id,run_id) REFERENCES campaign_runs(tenant_id,id),
 FOREIGN KEY(tenant_id,asset_id) REFERENCES media_assets(tenant_id,id),FOREIGN KEY(tenant_id,approved_by) REFERENCES members(tenant_id,id)
);
CREATE TABLE campaign_diagnostics (
 tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL DEFAULT gen_random_uuid(),member_id uuid NOT NULL,
 sender_id uuid,campaign_id uuid,recipient text NOT NULL,subject text NOT NULL,body text NOT NULL,sent_at timestamptz,
 state text NOT NULL DEFAULT 'queued' CHECK(state IN('queued','accepted','failed','uncertain')),
 attempts integer NOT NULL DEFAULT 0,due_at timestamptz NOT NULL DEFAULT now(),provider_ref text,expires_at timestamptz NOT NULL,
 PRIMARY KEY(tenant_id,id),CHECK(num_nonnulls(sender_id,campaign_id)=1),FOREIGN KEY(tenant_id,member_id) REFERENCES members(tenant_id,id),
 FOREIGN KEY(tenant_id,sender_id) REFERENCES sender_identities(tenant_id,id),FOREIGN KEY(tenant_id,campaign_id) REFERENCES campaign_drafts(tenant_id,id)
);
CREATE TABLE campaign_diagnostic_mailbox (
 tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL,recipient text NOT NULL,subject text NOT NULL,body text NOT NULL,
 PRIMARY KEY(tenant_id,id),FOREIGN KEY(tenant_id,id) REFERENCES campaign_diagnostics(tenant_id,id)
);
CREATE TABLE campaign_triggers (
 tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL DEFAULT gen_random_uuid(),campaign_id uuid NOT NULL,revision int NOT NULL,sponsor_id uuid NOT NULL,
 trigger_kind text NOT NULL CHECK(trigger_kind IN('inactive_client','lost_lead','awaiting_quote','referral')),
 delay_days smallint NOT NULL CHECK(delay_days BETWEEN 0 AND 730),activated_at timestamptz NOT NULL,disabled_at timestamptz,
 PRIMARY KEY(tenant_id,id),FOREIGN KEY(tenant_id,campaign_id) REFERENCES campaign_drafts(tenant_id,id),FOREIGN KEY(tenant_id,sponsor_id) REFERENCES members(tenant_id,id)
);
CREATE UNIQUE INDEX campaign_trigger_one_active ON campaign_triggers(tenant_id,campaign_id) WHERE disabled_at IS NULL;
CREATE TABLE campaign_matches (
 tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL DEFAULT gen_random_uuid(),trigger_id uuid NOT NULL,client_id uuid NOT NULL,
 source_id uuid NOT NULL,occurred_at timestamptz NOT NULL,state text NOT NULL CHECK(state IN('queued','excluded')),
 PRIMARY KEY(tenant_id,id),UNIQUE(tenant_id,trigger_id,client_id,source_id),FOREIGN KEY(tenant_id,trigger_id) REFERENCES campaign_triggers(tenant_id,id),
 FOREIGN KEY(tenant_id,client_id) REFERENCES clients(tenant_id,id)
);
DO $$ DECLARE tab text;BEGIN FOREACH tab IN ARRAY ARRAY['campaign_pictures','campaign_delivered_pictures','campaign_diagnostics','campaign_diagnostic_mailbox','campaign_triggers','campaign_matches'] LOOP
 EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',tab);EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',tab);
 EXECUTE format('CREATE POLICY tenant_fence ON %I AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id())',tab);
 EXECUTE format('CREATE POLICY tenant_access ON %I USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id())',tab);
END LOOP;END $$;
GRANT SELECT,INSERT,UPDATE ON sender_identities,campaign_diagnostics,campaign_triggers TO fsm_app_runtime;
GRANT SELECT,INSERT,DELETE ON campaign_pictures TO fsm_app_runtime;
GRANT SELECT,INSERT ON campaign_delivered_pictures TO fsm_app_runtime,fsm_worker_runtime;
GRANT UPDATE(disabled_at) ON campaign_triggers TO fsm_worker_runtime;
GRANT SELECT ON campaign_pictures,campaign_triggers,sender_identities,pipeline_opportunities TO fsm_worker_runtime;
GRANT SELECT,UPDATE(state,sent_at,provider_ref,attempts,due_at) ON campaign_diagnostics TO fsm_worker_runtime;
GRANT SELECT,INSERT ON campaign_diagnostic_mailbox,campaign_matches,hub_referral_links TO fsm_worker_runtime;
GRANT SELECT ON campaign_matches TO fsm_app_runtime;
INSERT INTO principal_capabilities(principal,capability,action) VALUES('worker','marketing','configure') ON CONFLICT DO NOTHING;

ALTER TABLE retention_deliveries ADD COLUMN campaign_sender_id uuid, ADD COLUMN includes_referral boolean NOT NULL DEFAULT false, ADD FOREIGN KEY(tenant_id,campaign_sender_id) REFERENCES sender_identities(tenant_id,id);
GRANT SELECT(tenant_id,show_referrals) ON portal_settings TO fsm_worker_runtime;
GRANT SELECT(tenant_id,is_default,status) ON booking_forms TO fsm_worker_runtime;
