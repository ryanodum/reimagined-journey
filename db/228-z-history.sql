ALTER TABLE communication_threads ADD COLUMN removed boolean NOT NULL DEFAULT false,
  ADD COLUMN hidden_through timestamptz NOT NULL DEFAULT '-infinity';
ALTER TABLE communication_messages ADD COLUMN sent_for_client uuid,
  ADD FOREIGN KEY (tenant_id,sent_for_client) REFERENCES clients(tenant_id,id);
UPDATE communication_messages m SET sent_for_client=t.client_id FROM communication_threads t
 WHERE (t.tenant_id,t.id)=(m.tenant_id,m.thread_id) AND m.source='manual' AND m.direction='outbound' AND t.client_id IS NOT NULL;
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
  JOIN communication_messages m ON (m.tenant_id,m.thread_id)=(t.tenant_id,t.id) WHERE m.alert_member_id IS NULL AND NOT t.removed AND m.recorded_at>t.hidden_through;
