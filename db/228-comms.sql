-- SMS dialogue is encrypted using the conversation's existing content key.
ALTER TABLE receptionist_conversations ADD COLUMN sms_dialogue bytea;
ALTER TABLE communication_messages ADD COLUMN recorded_at timestamptz;
UPDATE communication_messages m SET recorded_at=COALESCE(m.sent_at,m.scheduled_at,
  (SELECT min(e.occurred_at) FROM message_delivery_events e WHERE (e.tenant_id,e.message_id)=(m.tenant_id,m.id)), statement_timestamp());
ALTER TABLE communication_messages ALTER COLUMN recorded_at SET DEFAULT clock_timestamp(), ALTER COLUMN recorded_at SET NOT NULL;
ALTER TABLE communication_messages ADD COLUMN alert_member_id uuid, ADD FOREIGN KEY(tenant_id,alert_member_id) REFERENCES members(tenant_id,id);
CREATE INDEX message_page_by_time ON communication_messages(tenant_id,thread_id,recorded_at DESC,id DESC) WHERE alert_member_id IS NULL;
CREATE INDEX thread_page_by_activity ON communication_threads(tenant_id,latest_activity_at DESC,id DESC);

CREATE OR REPLACE VIEW crm_history_rows WITH (security_invoker = true) AS
SELECT tenant_id,client_id,id,'request' AS kind,summary AS label,status AS state,created_at AS occurred_at FROM requests
UNION ALL SELECT tenant_id,client_id,id,'quote',quote_number,status,issued_at FROM quotes WHERE reverted_at IS NULL
UNION ALL SELECT tenant_id,client_id,id,'job',title,status,created_at FROM jobs
UNION ALL SELECT j.tenant_id,j.client_id,v.id,'visit',s.title,s.state,s.starts_at FROM jobs j
  JOIN visits v ON (v.tenant_id,v.job_id)=(j.tenant_id,j.id)
  JOIN schedule_items s ON (s.tenant_id,s.id)=(v.tenant_id,v.schedule_item_id)
UNION ALL SELECT tenant_id,client_id,id,'invoice',number,state,created_at FROM invoices
UNION ALL SELECT tenant_id,client_id,id,'payment',method,'received',received_at FROM payments
UNION ALL SELECT t.tenant_id,t.client_id,m.id,'message',m.channel,m.direction,m.sent_at FROM communication_threads t
  JOIN communication_messages m ON (m.tenant_id,m.thread_id)=(t.tenant_id,t.id) WHERE m.alert_member_id IS NULL;
