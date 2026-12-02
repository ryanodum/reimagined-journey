-- Void only documents in this connection's export history (including pending creates).
CREATE FUNCTION fsm.queue_accounting_void() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
 SET search_path=pg_catalog,public,fsm AS $$
BEGIN
 IF NEW.state='void' AND OLD.state<>'void' THEN
   INSERT INTO accounting_sync_items(tenant_id,connection_id,entity_type,local_id,local_version,direction,state,reason)
   SELECT NEW.tenant_id,c.id,'invoice',NEW.id,'void/'||NEW.revision,'outbound','queued','void'
   FROM accounting_connections c WHERE c.tenant_id=NEW.tenant_id AND (
     EXISTS(SELECT FROM accounting_mappings m WHERE m.tenant_id=c.tenant_id AND m.connection_id=c.id AND m.entity_type='invoice' AND m.local_id=NEW.id)
     OR EXISTS(SELECT FROM accounting_sync_items s WHERE s.tenant_id=c.tenant_id AND s.connection_id=c.id AND s.entity_type='invoice' AND s.local_id=NEW.id AND s.direction='outbound'))
   ON CONFLICT DO NOTHING;
 END IF;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION fsm.queue_accounting_void() FROM PUBLIC;
CREATE TRIGGER queue_accounting_void AFTER UPDATE OF state ON invoices FOR EACH ROW EXECUTE FUNCTION fsm.queue_accounting_void();

INSERT INTO accounting_sync_items(tenant_id,connection_id,entity_type,local_id,local_version,direction,state,reason)
 SELECT i.tenant_id,v.connection_id,'invoice',i.id,'void/'||i.revision,'outbound','queued','void'
 FROM invoices i JOIN (
   SELECT tenant_id,connection_id,local_id FROM accounting_mappings WHERE entity_type='invoice'
   UNION SELECT tenant_id,connection_id,local_id FROM accounting_sync_items WHERE entity_type='invoice' AND direction='outbound'
 ) v ON(v.tenant_id,v.local_id)=(i.tenant_id,i.id) WHERE i.state='void' ON CONFLICT DO NOTHING;

-- The old provider ID represented the original application. Preserve it as the
-- original journal's mapping. An already exported inverse is corrected by restoring
-- that journal and issuing a separate reversal on its own date.
UPDATE accounting_mappings m SET local_id=a.entry_id,last_sequence=0 FROM credit_applications a
 WHERE (a.tenant_id,a.id)=(m.tenant_id,m.local_id) AND m.entity_type='deposit_application';
UPDATE accounting_sync_items s SET state='queued',retry_at=NULL,error_code=NULL,message=NULL,attempt_count=0,completed_at=NULL
 FROM credit_applications a, accounting_connections c
 WHERE (a.tenant_id,a.id)=(s.tenant_id,s.local_id) AND (c.tenant_id,c.id)=(s.tenant_id,s.connection_id)
 AND c.provider='qbo' AND s.entity_type='deposit_application' AND a.release_entry_id IS NOT NULL AND s.direction='outbound'
 AND s.state IN('sent','warning','dead_letter','manual');

-- Correct already delivered deposit refunds with an idempotency key distinct from
-- the original request. The provider's old refund journal retains its external ID.
INSERT INTO accounting_sync_items(tenant_id,connection_id,entity_type,local_id,local_version,direction,state,reason)
 SELECT r.tenant_id,m.connection_id,'refund',r.id,'refund-account/'||r.entry_id,'outbound','queued','correct deposit refund'
 FROM refunds r JOIN accounting_mappings m ON(m.tenant_id,m.local_id)=(r.tenant_id,r.id) AND m.entity_type='refund'
 JOIN accounting_connections c ON(c.tenant_id,c.id)=(m.tenant_id,m.connection_id)
 WHERE r.credit_id IS NOT NULL AND r.state='settled' AND c.provider='qbo' ON CONFLICT DO NOTHING;
