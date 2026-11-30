CREATE TABLE finance_export_files(
 tenant_id uuid NOT NULL REFERENCES tenants(id), asset_id uuid NOT NULL, pdf bytea NOT NULL CHECK(substring(pdf from 1 for 5)=convert_to('%PDF-','UTF8')),
 PRIMARY KEY(tenant_id,asset_id), FOREIGN KEY(tenant_id,asset_id) REFERENCES media_assets(tenant_id,id)
);
ALTER TABLE finance_export_files ENABLE ROW LEVEL SECURITY;
ALTER TABLE finance_export_files FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON finance_export_files AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
CREATE POLICY tenant_access ON finance_export_files USING(true) WITH CHECK(true);
GRANT SELECT,INSERT ON finance_export_files,statement_exports TO fsm_app_runtime;
ALTER TABLE fsm_hub_mail.local_mailbox ADD COLUMN attachments jsonb NOT NULL DEFAULT '[]' CHECK(jsonb_typeof(attachments)='array');
-- A combined document can be viewed only by delegates with every underlying property.
CREATE FUNCTION fsm.invoice_property_scope(t uuid,inv uuid,who uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER AS $$
 WITH sources AS (
 SELECT j.property_id FROM invoice_sources s JOIN jobs j ON(j.tenant_id,j.id)=(s.tenant_id,s.job_id) WHERE s.tenant_id=t AND s.invoice_id=inv
 UNION SELECT i.property_id FROM invoices i WHERE i.tenant_id=t AND i.id=inv AND NOT EXISTS(SELECT FROM invoice_sources s WHERE(s.tenant_id,s.invoice_id)=(t,inv))
 ), delegated AS (SELECT property_id FROM property_contacts WHERE tenant_id=t AND contact_id=who)
 SELECT t=fsm.tenant_id() AND EXISTS(SELECT FROM invoices i JOIN contacts c ON(c.tenant_id,c.client_id)=(i.tenant_id,i.client_id) WHERE(i.tenant_id,i.id,c.id)=(t,inv,who))
 AND (NOT EXISTS(SELECT FROM delegated) OR (EXISTS(SELECT FROM sources) AND NOT EXISTS(SELECT FROM sources s WHERE s.property_id IS NULL OR NOT EXISTS(SELECT FROM delegated d WHERE d.property_id=s.property_id))))
$$;
REVOKE ALL ON FUNCTION fsm.invoice_property_scope(uuid,uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fsm.invoice_property_scope(uuid,uuid,uuid) TO fsm_app_runtime,fsm_worker_runtime;
GRANT SELECT,INSERT,UPDATE ON billing_reminders TO fsm_app_runtime;
CREATE FUNCTION fsm.on_job_billing_reminder() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE j uuid; t uuid; ready boolean; BEGIN
 t:=NEW.tenant_id;
 IF TG_TABLE_NAME='jobs' THEN j:=NEW.id; ready:=NEW.kind='one_off' AND NEW.status IN ('requires_invoicing','closed');
 ELSE
 j:=NEW.job_id;
 SELECT EXISTS(SELECT FROM jobs b WHERE(b.tenant_id,b.id)=(t,j) AND b.kind='one_off' AND b.status<>'archived'
 AND NOT EXISTS(SELECT FROM visits v JOIN schedule_items s ON(s.tenant_id,s.id)=(v.tenant_id,v.schedule_item_id) WHERE(v.tenant_id,v.job_id)=(t,j) AND s.state<>'cancelled' AND v.completed_at IS NULL)) INTO ready;
 END IF;
 IF ready AND NOT EXISTS(SELECT FROM invoice_sources s JOIN invoices i ON(i.tenant_id,i.id)=(s.tenant_id,s.invoice_id) WHERE(s.tenant_id,s.job_id)=(t,j) AND i.state NOT IN('void','reverted')) THEN
 INSERT INTO billing_reminders(tenant_id,job_id,due_at,kind,occurrence_key) VALUES(t,j,now(),'job_complete','job/'||j) ON CONFLICT DO NOTHING;
 END IF; RETURN NEW;
END $$;
CREATE TRIGGER job_ready_bill AFTER INSERT OR UPDATE OF status ON jobs FOR EACH ROW EXECUTE FUNCTION fsm.on_job_billing_reminder();
CREATE TRIGGER visit_ready_bill AFTER UPDATE OF completed_at ON visits FOR EACH ROW WHEN(OLD.completed_at IS NULL AND NEW.completed_at IS NOT NULL) EXECUTE FUNCTION fsm.on_job_billing_reminder();
INSERT INTO billing_reminders(tenant_id,job_id,due_at,kind,occurrence_key)
 SELECT j.tenant_id,j.id,now(),'job_complete','job/'||j.id FROM jobs j WHERE j.kind='one_off' AND j.status IN('requires_invoicing','closed')
 AND NOT EXISTS(SELECT FROM invoice_sources s JOIN invoices i ON(i.tenant_id,i.id)=(s.tenant_id,s.invoice_id) WHERE(s.tenant_id,s.job_id)=(j.tenant_id,j.id) AND i.state NOT IN('void','reverted'))
 ON CONFLICT DO NOTHING;
CREATE FUNCTION fsm_hub_mail.ack_invoice() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
 IF NEW.tenant_id=fsm.tenant_id() THEN
  UPDATE public.invoice_deliveries SET state=CASE WHEN NEW.acknowledged_at IS NOT NULL THEN 'sent' ELSE 'failed' END
  WHERE tenant_id=NEW.tenant_id AND id=NEW.id AND channel='email' AND state='queued';
 END IF; RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION fsm_hub_mail.ack_invoice() FROM PUBLIC;
CREATE TRIGGER mail_invoice_state AFTER UPDATE OF acknowledged_at,dead_at ON fsm_hub_mail.deliveries FOR EACH ROW
 WHEN(NEW.acknowledged_at IS NOT NULL OR NEW.dead_at IS NOT NULL) EXECUTE FUNCTION fsm_hub_mail.ack_invoice();

CREATE OR REPLACE FUNCTION fsm.receipt_contact_scope(t uuid, pay uuid, who uuid) RETURNS boolean
 LANGUAGE sql STABLE SECURITY INVOKER AS $$
 WITH payment AS (SELECT id,client_id,posted_entry_id FROM payments WHERE tenant_id=t AND id=pay AND t=fsm.tenant_id()),
 related AS (SELECT DISTINCT a.invoice_id FROM payment_allocations a JOIN payment p ON a.payment_id=p.id WHERE a.tenant_id=t),
 source_properties AS (
  SELECT j.property_id FROM related r JOIN invoice_sources s ON(s.tenant_id,s.invoice_id)=(t,r.invoice_id) JOIN jobs j ON(j.tenant_id,j.id)=(s.tenant_id,s.job_id)
  UNION SELECT i.property_id FROM related r JOIN invoices i ON i.tenant_id=t AND i.id=r.invoice_id WHERE NOT EXISTS(SELECT FROM invoice_sources s WHERE(s.tenant_id,s.invoice_id)=(i.tenant_id,i.id))
  UNION SELECT j.property_id FROM payment p JOIN journal_lines l ON l.tenant_id=t AND l.entry_id=p.posted_entry_id JOIN jobs j ON(j.tenant_id,j.id)=(l.tenant_id,l.job_id)
  UNION SELECT q.property_id FROM client_credits b JOIN quotes q ON(q.tenant_id,q.id)=(b.tenant_id,b.quote_id) WHERE b.tenant_id=t AND b.payment_id=pay
 ),
 delegated AS (SELECT property_id,billing_contact FROM property_contacts WHERE tenant_id=t AND contact_id=who)
 SELECT EXISTS (
   SELECT FROM contacts c JOIN payment p ON c.client_id=p.client_id
   WHERE c.tenant_id=t AND c.id=who AND c.hub_access
   AND (c.billing_contact OR EXISTS(SELECT FROM delegated d JOIN source_properties s ON d.property_id=s.property_id WHERE d.billing_contact))
   AND (NOT EXISTS(SELECT FROM delegated) OR (EXISTS(SELECT FROM source_properties) AND NOT EXISTS (
      SELECT FROM source_properties s WHERE s.property_id IS NULL OR NOT EXISTS(SELECT FROM delegated d WHERE d.property_id=s.property_id))))
   AND NOT EXISTS(SELECT FROM related r WHERE NOT EXISTS(SELECT FROM invoice_deliveries d
     WHERE(d.tenant_id,d.invoice_id)=(t,r.invoice_id) AND d.state='sent'
     AND (d.recipient_ref=c.id::text OR EXISTS(SELECT FROM contact_methods cm WHERE(cm.tenant_id,cm.contact_id)=(t,who)
       AND cm.kind='email' AND lower(cm.normalized_value)=lower(d.recipient_ref)))))
 )
$$;
GRANT SELECT ON consumer_financing TO fsm_app_runtime;
GRANT UPDATE(release_entry_id) ON credit_applications TO fsm_app_runtime;
GRANT UPDATE(state) ON invoice_deliveries TO fsm_app_runtime;
