-- Legacy credit notes have no immutable Fieldwork identifier. A queued record may
-- have been committed remotely immediately before a worker crash or an edited reference.
UPDATE accounting_sync_items s
SET state='manual',error_code='legacy_refund_review',retry_at=NULL,updated_at=now(),
    message='Review this pre-upgrade refund directly in Xero. Confirm the existing credit note and cash payment before recording any missing entry.'
FROM accounting_connections c
WHERE (c.tenant_id,c.id)=(s.tenant_id,s.connection_id) AND c.provider='xero'
  AND c.credential_ref NOT LIKE 'simulator:%' AND s.direction='outbound' AND s.entity_type='refund'
  AND s.state IN ('queued','retry','dead_letter','manual')
  AND NOT EXISTS(SELECT FROM accounting_mappings m WHERE (m.tenant_id,m.connection_id,m.entity_type,m.local_id)=
    (s.tenant_id,s.connection_id,s.entity_type,s.local_id));
