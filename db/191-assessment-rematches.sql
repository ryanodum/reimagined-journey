-- Earlier customer rematches could leave an assessment on its former confirmation revision.
-- Advance the live schedule and retain all original confirmation and delivery evidence.
UPDATE schedule_items s
SET version = s.version + 1
FROM assessments a
JOIN requests r ON (r.tenant_id,r.id) = (a.tenant_id,a.request_id)
WHERE (s.tenant_id,s.id) = (a.tenant_id,a.schedule_item_id)
  AND s.state = 'open'
  AND (
    EXISTS (
      SELECT FROM appointment_confirmations c
      WHERE (c.tenant_id,c.schedule_item_id,c.schedule_revision) = (s.tenant_id,s.id,s.version)
        AND c.client_id <> r.client_id
    )
    OR EXISTS (
      SELECT FROM appointment_notices n
      JOIN service_notice_deliveries d ON (d.tenant_id,d.notice_id) = (n.tenant_id,n.id)
      WHERE (n.tenant_id,n.schedule_item_id,n.revision) = (s.tenant_id,s.id,s.version)
        AND d.client_id <> r.client_id
    )
  );
