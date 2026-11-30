-- Operational issue receipts bind a fully priced invoice to its immutable (and replayable) source.
ALTER TABLE invoices ADD COLUMN financial_source_key text, ADD COLUMN issue_hash bytea,
 ADD COLUMN issue_entry_id uuid, ADD COLUMN created_by uuid, ADD COLUMN billing_schedule_id uuid, ADD COLUMN billing_cycle_on date,
 ADD UNIQUE(tenant_id,financial_source_key),ADD UNIQUE(tenant_id,billing_schedule_id,billing_cycle_on),
 ADD FOREIGN KEY(tenant_id,issue_entry_id) REFERENCES journal_entries(tenant_id,id),
 ADD FOREIGN KEY(tenant_id,created_by) REFERENCES members(tenant_id,id),
 ADD FOREIGN KEY(tenant_id,billing_schedule_id) REFERENCES billing_schedules(tenant_id,id),
 ADD CHECK ((billing_schedule_id IS NULL)=(billing_cycle_on IS NULL));
ALTER TABLE progress_stages ADD COLUMN calculation text NOT NULL DEFAULT 'fixed' CHECK(calculation IN('fixed','percentage','remainder','deposit')),
 ADD COLUMN target_credit_id uuid, ADD FOREIGN KEY(tenant_id,target_credit_id) REFERENCES client_credits(tenant_id,id);
CREATE UNIQUE INDEX progress_residual_once ON progress_stages(tenant_id,contract_id) WHERE calculation='remainder';
CREATE UNIQUE INDEX progress_deposit_credit_once ON progress_stages(tenant_id,target_credit_id) WHERE target_credit_id IS NOT NULL;
CREATE TABLE progress_scope_history(tenant_id uuid NOT NULL REFERENCES tenants(id),contract_id uuid NOT NULL,version int NOT NULL,
  scope_total_minor bigint NOT NULL,reason text NOT NULL,approved_by uuid NOT NULL,approved_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(tenant_id,contract_id,version),FOREIGN KEY(tenant_id,contract_id) REFERENCES progress_contracts(tenant_id,id),
  FOREIGN KEY(tenant_id,approved_by) REFERENCES members(tenant_id,id));
CREATE TRIGGER retain_progress_scope BEFORE UPDATE OR DELETE ON progress_scope_history FOR EACH ROW EXECUTE FUNCTION protect_posted_record();
CREATE TABLE finance_commands(tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL,member_id uuid NOT NULL,hash bytea NOT NULL,receipt jsonb NOT NULL,
 PRIMARY KEY(tenant_id,id),FOREIGN KEY(tenant_id,member_id) REFERENCES members(tenant_id,id));
DO $$DECLARE r text;BEGIN FOREACH r IN ARRAY ARRAY['progress_scope_history','finance_commands'] LOOP
 EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',r);EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',r);
 EXECUTE format('CREATE POLICY tenant_fence ON %I AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id())',r);
 EXECUTE format('CREATE POLICY tenant_access ON %I USING(true) WITH CHECK(true)',r); END LOOP;END $$;
ALTER TABLE payment_attempts ADD COLUMN reservation_kind text CHECK(reservation_kind IN('customer','autopay')),
 ADD COLUMN reservation_hash bytea,ADD COLUMN finance_actor_id uuid,ADD FOREIGN KEY(tenant_id,finance_actor_id) REFERENCES members(tenant_id,id);
CREATE INDEX live_invoice_reservations ON payment_attempts(tenant_id,invoice_id) WHERE reservation_kind IS NOT NULL AND state IN('created','processing','requires_action');
CREATE FUNCTION fsm.financial_invoice_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF OLD.issue_entry_id IS NOT NULL THEN
  IF TG_OP='DELETE' OR (to_jsonb(NEW)-ARRAY['state','revision','total_minor','allow_ach','allow_card','allow_customer_partial'])<>(to_jsonb(OLD)-ARRAY['state','revision','total_minor','allow_ach','allow_card','allow_customer_partial'])
  THEN RAISE EXCEPTION 'Issued invoice financial snapshot is immutable'; END IF;
 END IF; IF TG_OP='DELETE' THEN RETURN OLD; END IF;RETURN NEW;
END $$;
CREATE TRIGGER seal_financial_invoice BEFORE UPDATE OR DELETE ON invoices FOR EACH ROW EXECUTE FUNCTION fsm.financial_invoice_guard();
CREATE FUNCTION fsm.freeze_financial_detail() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP<>'INSERT' AND EXISTS(SELECT FROM invoices WHERE (tenant_id,id)=(OLD.tenant_id,OLD.invoice_id) AND issue_entry_id IS NOT NULL)
 OR TG_OP<>'DELETE' AND EXISTS(SELECT FROM invoices WHERE (tenant_id,id)=(NEW.tenant_id,NEW.invoice_id) AND issue_entry_id IS NOT NULL)
 THEN RAISE EXCEPTION 'Issued invoice detail cannot change';END IF;IF TG_OP='DELETE' THEN RETURN OLD;END IF;RETURN NEW;
END $$;
DO $$DECLARE rel text;BEGIN FOREACH rel IN ARRAY ARRAY['invoice_lines','invoice_sources','invoice_discounts','invoice_tax_lines'] LOOP
 EXECUTE format('CREATE TRIGGER freeze_issued_detail BEFORE INSERT OR UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION fsm.freeze_financial_detail()',rel);
END LOOP;END $$;
GRANT SELECT,INSERT,UPDATE ON invoices,progress_contracts,progress_stages,payment_attempts TO fsm_app_runtime,fsm_worker_runtime;
GRANT SELECT,INSERT ON invoice_lines,invoice_sources,invoice_discounts,invoice_tax_lines,invoice_changes,invoice_deliveries,portal_invoice_presentations,
 chart_accounts,journal_entries,journal_lines,payments,payment_allocations,client_credits,credit_applications TO fsm_app_runtime,fsm_worker_runtime;
GRANT UPDATE(posted) ON journal_entries TO fsm_app_runtime,fsm_worker_runtime;
GRANT UPDATE(id) ON payments,client_credits TO fsm_app_runtime,fsm_worker_runtime;
GRANT SELECT,INSERT ON progress_scope_history,finance_commands TO fsm_app_runtime;
GRANT SELECT ON property_tax_settings,tax_profiles,tax_components,tax_rates,billing_terms,job_lines,contacts,properties,billing_schedules,
 property_contacts,book_periods TO fsm_app_runtime,fsm_worker_runtime;
GRANT SELECT ON refunds,referral_redemptions,payment_methods,payment_gateways,autopay_instructions TO fsm_worker_runtime;
GRANT SELECT,UPDATE(id) ON tenants TO fsm_worker_runtime;
CREATE TABLE financial_document_sequences(tenant_id uuid PRIMARY KEY REFERENCES tenants(id),last_invoice bigint NOT NULL CHECK(last_invoice>0));
ALTER TABLE financial_document_sequences ENABLE ROW LEVEL SECURITY;
ALTER TABLE financial_document_sequences FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON financial_document_sequences AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
CREATE POLICY tenant_access ON financial_document_sequences USING(true) WITH CHECK(true);
GRANT SELECT,INSERT,UPDATE ON financial_document_sequences TO fsm_app_runtime,fsm_worker_runtime;
GRANT SELECT ON clients,jobs TO fsm_worker_runtime;
GRANT INSERT,SELECT ON outbox_events TO fsm_worker_runtime;
ALTER TABLE progress_contracts ADD COLUMN tax_snapshot jsonb NOT NULL DEFAULT '[]', ADD COLUMN tax_profile_id uuid,
 ADD FOREIGN KEY(tenant_id,tax_profile_id) REFERENCES tax_profiles(tenant_id,id);
ALTER TABLE progress_stages ADD COLUMN tax_snapshot jsonb NOT NULL DEFAULT '[]';
ALTER TABLE progress_scope_history ADD COLUMN tax_snapshot jsonb NOT NULL DEFAULT '[]';
GRANT DELETE ON progress_stages TO fsm_app_runtime;
ALTER TABLE invoice_lines ALTER COLUMN quantity TYPE numeric(25,6),ALTER COLUMN unit_price_minor TYPE numeric(22,4),ALTER COLUMN unit_cost_minor TYPE numeric(22,4);
CREATE TABLE financial_receipt_files (
 tenant_id uuid NOT NULL REFERENCES tenants(id),receipt_id uuid NOT NULL,asset_id uuid NOT NULL,payment_id uuid NOT NULL,refund_id uuid,
 issued_at timestamptz NOT NULL DEFAULT now(),customer_copy jsonb NOT NULL,processor_fee_minor bigint NOT NULL DEFAULT 0 CHECK(processor_fee_minor>=0),
 pdf bytea NOT NULL CHECK(octet_length(pdf)>0 AND substring(pdf from 1 for 5)=convert_to('%PDF-','UTF8')),
 PRIMARY KEY(tenant_id,receipt_id),UNIQUE NULLS NOT DISTINCT(tenant_id,payment_id,refund_id),UNIQUE(tenant_id,asset_id),
 FOREIGN KEY(tenant_id,receipt_id) REFERENCES payment_receipts(tenant_id,id),FOREIGN KEY(tenant_id,asset_id) REFERENCES media_assets(tenant_id,id),
 FOREIGN KEY(tenant_id,payment_id) REFERENCES payments(tenant_id,id),FOREIGN KEY(tenant_id,refund_id) REFERENCES refunds(tenant_id,id)
);
CREATE TABLE financial_receipt_recipients(tenant_id uuid NOT NULL REFERENCES tenants(id),receipt_id uuid NOT NULL,contact_id uuid NOT NULL,
 published_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(tenant_id,receipt_id,contact_id),
 FOREIGN KEY(tenant_id,receipt_id) REFERENCES financial_receipt_files(tenant_id,receipt_id),
 FOREIGN KEY(tenant_id,contact_id) REFERENCES contacts(tenant_id,id));
DO $$DECLARE rel text;BEGIN FOREACH rel IN ARRAY ARRAY['financial_receipt_files','financial_receipt_recipients'] LOOP
 EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',rel);EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',rel);
 EXECUTE format('CREATE POLICY tenant_fence ON %I AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id())',rel);
 EXECUTE format('CREATE POLICY tenant_access ON %I USING(true) WITH CHECK(true)',rel);
 EXECUTE format('GRANT SELECT,INSERT ON %I TO fsm_app_runtime,fsm_worker_runtime',rel);
END LOOP;END $$;
CREATE TRIGGER seal_posted_receipt BEFORE UPDATE OR DELETE ON financial_receipt_files FOR EACH ROW EXECUTE FUNCTION protect_posted_record();
GRANT SELECT,INSERT ON media_assets,payment_receipts TO fsm_app_runtime,fsm_worker_runtime;
GRANT SELECT ON contact_methods TO fsm_worker_runtime;
-- Source attachment fires the same custom-field and carry-forward note logic for staff and recurring issuance.
GRANT SELECT ON custom_field_cells,custom_field_values,custom_field_definitions,custom_field_copies,quotes,field_notes,note_links TO fsm_worker_runtime;
GRANT INSERT ON custom_field_copies,note_links TO fsm_worker_runtime;
GRANT UPDATE(precedence,value,area_unit) ON custom_field_copies TO fsm_worker_runtime;
GRANT UPDATE(converted_at,lifecycle,revision) ON clients TO fsm_worker_runtime;
ALTER POLICY worker_deactivation_events ON outbox_events TO fsm_worker_runtime
 USING(topic='identity.member.deactivated')
 WITH CHECK(topic='identity.member.deactivated'
 OR (topic='invoice.issued' AND aggregate_type='invoice' AND payload->>'invoiceId'=aggregate_id::text
 AND EXISTS(SELECT FROM invoices i JOIN journal_entries e ON(e.tenant_id,e.id)=(i.tenant_id,i.issue_entry_id)
 WHERE(i.tenant_id,i.id)=(outbox_events.tenant_id,outbox_events.aggregate_id) AND i.state IN('issued','paid')
 AND e.posted AND e.id::text=outbox_events.payload->>'journalId'))
 OR (topic='payment.settled' AND aggregate_type='payment' AND payload->>'paymentId'=aggregate_id::text
 AND EXISTS(SELECT FROM payments p JOIN journal_entries e ON(e.tenant_id,e.id)=(p.tenant_id,p.posted_entry_id)
 WHERE(p.tenant_id,p.id)=(outbox_events.tenant_id,outbox_events.aggregate_id)
 AND e.posted AND e.id::text=outbox_events.payload->>'journalId')));
-- Re-evaluate delegations when serving a frozen customer copy. Combined receipts span every source.
CREATE FUNCTION fsm.receipt_contact_scope(t uuid, pay uuid, who uuid) RETURNS boolean
 LANGUAGE sql STABLE SECURITY INVOKER AS $$
 WITH payment AS (SELECT id,client_id,posted_entry_id FROM payments WHERE tenant_id=t AND id=pay AND t=fsm.tenant_id()),
 related AS (SELECT DISTINCT a.invoice_id FROM payment_allocations a JOIN payment p ON a.payment_id=p.id WHERE a.tenant_id=t),
 source_properties AS (
  SELECT i.property_id FROM related r JOIN invoices i ON i.tenant_id=t AND i.id=r.invoice_id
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
REVOKE ALL ON FUNCTION fsm.receipt_contact_scope(uuid,uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fsm.receipt_contact_scope(uuid,uuid,uuid) TO fsm_worker_runtime,fsm_app_runtime;
