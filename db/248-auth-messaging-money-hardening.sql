ALTER TABLE portal_grants ADD COLUMN requester_digest bytea CHECK (octet_length(requester_digest)=32);
ALTER TABLE quote_message_queue ADD COLUMN requester_digest bytea CHECK (octet_length(requester_digest)=32);
GRANT INSERT(requester_digest) ON quote_message_queue TO fsm_app_runtime;
GRANT SELECT(requester_digest) ON quote_message_queue TO fsm_worker_runtime;
GRANT INSERT(requester_digest) ON portal_grants TO fsm_worker_runtime;
ALTER TABLE communication_messages ADD COLUMN inbound_issue text CHECK (inbound_issue IN ('media_unavailable','reply_unavailable'));
ALTER TABLE comms_sms_queue ADD COLUMN send_started_at timestamptz;
ALTER TABLE automation_notices ADD COLUMN send_started_at timestamptz;
ALTER TABLE service_notice_deliveries ADD COLUMN send_started_at timestamptz;

-- A provider may already have received a submission claimed by the previous worker version.
UPDATE comms_sms_queue SET send_started_at=submitted_at WHERE state='submitting';
UPDATE service_notice_deliveries SET send_started_at=submitted_at WHERE state='submitting';
UPDATE automation_notices SET send_started_at=retry_at WHERE state='sending';
GRANT UPDATE(send_started_at) ON automation_notices TO fsm_worker_runtime;
GRANT SELECT(inbound_issue),UPDATE(inbound_issue) ON communication_messages TO fsm_app_runtime;
GRANT SELECT(requester_digest),INSERT(requester_digest) ON portal_grants TO fsm_app_runtime;
ALTER TABLE tax_rates ADD COLUMN superseded_by_rate_id uuid,
  ADD FOREIGN KEY (tenant_id,superseded_by_rate_id) REFERENCES tax_rates(tenant_id,id),
  ADD CHECK (superseded_by_rate_id IS NULL OR (retired_on IS NOT NULL AND superseded_by_rate_id <> id));
GRANT UPDATE(retired_on,superseded_by_rate_id) ON tax_rates TO fsm_app_runtime;
