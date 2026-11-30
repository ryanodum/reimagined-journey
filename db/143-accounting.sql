ALTER TABLE accounting_connections ADD COLUMN authorized_by uuid, ADD COLUMN authorized_at timestamptz NOT NULL DEFAULT now(),
 ADD COLUMN remote_settings jsonb NOT NULL DEFAULT '{}',
 ADD FOREIGN KEY(tenant_id,authorized_by) REFERENCES members(tenant_id,id);
CREATE UNIQUE INDEX one_managed_book_per_provider ON accounting_connections(tenant_id,provider) WHERE active AND authorized_by IS NOT NULL;
CREATE TABLE accounting_authorizations(
 tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL DEFAULT gen_random_uuid(),member_id uuid NOT NULL,provider text NOT NULL CHECK(provider IN('qbo','xero')),
 mode text NOT NULL CHECK(mode IN('simulator','production')),state_hash bytea NOT NULL UNIQUE,code_hash bytea,expires_at timestamptz NOT NULL,consumed_at timestamptz,
 PRIMARY KEY(tenant_id,id),FOREIGN KEY(tenant_id,member_id) REFERENCES members(tenant_id,id));
CREATE TABLE accounting_tokens(
 tenant_id uuid NOT NULL,id uuid NOT NULL,encrypted_token text NOT NULL,expires_at timestamptz NOT NULL,
 PRIMARY KEY(tenant_id,id),FOREIGN KEY(tenant_id,id) REFERENCES accounting_connections(tenant_id,id));
ALTER TABLE accounting_sync_items ADD COLUMN sequence bigint GENERATED ALWAYS AS IDENTITY,
 ADD COLUMN reason text, ADD COLUMN completed_at timestamptz;
CREATE INDEX accounting_work ON accounting_sync_items(tenant_id,connection_id,state,retry_at,sequence);
ALTER TABLE accounting_mappings ADD COLUMN last_sequence bigint NOT NULL DEFAULT 0;
CREATE TABLE accounting_import_candidates(
 tenant_id uuid NOT NULL,id uuid NOT NULL DEFAULT gen_random_uuid(),connection_id uuid NOT NULL,kind text NOT NULL CHECK(kind IN('customer','item')),
 external_ref text NOT NULL,data jsonb NOT NULL,candidate_ids uuid[] NOT NULL,local_id uuid,resolved_at timestamptz,
 PRIMARY KEY(tenant_id,id),FOREIGN KEY(tenant_id,connection_id) REFERENCES accounting_connections(tenant_id,id),UNIQUE(tenant_id,connection_id,kind,external_ref));
CREATE TABLE accounting_sim_objects(
 tenant_id uuid NOT NULL,id uuid NOT NULL DEFAULT gen_random_uuid(),connection_id uuid NOT NULL,entity text NOT NULL,external_ref text NOT NULL,
 data jsonb NOT NULL,remote_version integer NOT NULL DEFAULT 1,fail_next text,
 PRIMARY KEY(tenant_id,id),FOREIGN KEY(tenant_id,connection_id) REFERENCES accounting_connections(tenant_id,id),UNIQUE(tenant_id,connection_id,entity,external_ref));
CREATE TABLE accounting_sim_receipts(
 tenant_id uuid NOT NULL,id uuid NOT NULL DEFAULT gen_random_uuid(),connection_id uuid NOT NULL,command_ref text NOT NULL,reply jsonb NOT NULL,
 PRIMARY KEY(tenant_id,id),UNIQUE(tenant_id,connection_id,command_ref),FOREIGN KEY(tenant_id,connection_id) REFERENCES accounting_connections(tenant_id,id));
CREATE TABLE accounting_callbacks(
 tenant_id uuid NOT NULL,id uuid NOT NULL DEFAULT gen_random_uuid(),connection_id uuid NOT NULL,event_ref text NOT NULL,received_at timestamptz NOT NULL DEFAULT now(),
 event_kind text NOT NULL,applied boolean NOT NULL,PRIMARY KEY(tenant_id,id),UNIQUE(tenant_id,connection_id,event_ref),FOREIGN KEY(tenant_id,connection_id) REFERENCES accounting_connections(tenant_id,id));
CREATE TABLE processor_fees(
 tenant_id uuid NOT NULL,id uuid NOT NULL DEFAULT gen_random_uuid(),gateway_id uuid NOT NULL,payment_id uuid NOT NULL,provider_ref text NOT NULL,
 amount_minor bigint NOT NULL CHECK(amount_minor>0),currency text NOT NULL,entry_id uuid NOT NULL,charged_on date NOT NULL,
 PRIMARY KEY(tenant_id,id),FOREIGN KEY(tenant_id,gateway_id) REFERENCES payment_gateways(tenant_id,id),FOREIGN KEY(tenant_id,payment_id) REFERENCES payments(tenant_id,id),
 FOREIGN KEY(tenant_id,entry_id) REFERENCES journal_entries(tenant_id,id),UNIQUE(tenant_id,gateway_id,provider_ref));
CREATE TRIGGER freeze_processor_fee BEFORE UPDATE OR DELETE ON processor_fees FOR EACH ROW EXECUTE FUNCTION protect_posted_record();
CREATE TABLE processor_events(
 tenant_id uuid NOT NULL,id uuid NOT NULL DEFAULT gen_random_uuid(),gateway_id uuid NOT NULL,provider_event text NOT NULL,kind text NOT NULL,object_ref text NOT NULL,
 received_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(tenant_id,id),FOREIGN KEY(tenant_id,gateway_id) REFERENCES payment_gateways(tenant_id,id),UNIQUE(tenant_id,gateway_id,provider_event));
CREATE TABLE processor_sim_settlements(
 tenant_id uuid NOT NULL,id uuid NOT NULL DEFAULT gen_random_uuid(),gateway_id uuid NOT NULL,kind text NOT NULL,provider_ref text NOT NULL,payload jsonb NOT NULL,
 delivered_at timestamptz,PRIMARY KEY(tenant_id,id),FOREIGN KEY(tenant_id,gateway_id) REFERENCES payment_gateways(tenant_id,id),UNIQUE(tenant_id,gateway_id,kind,provider_ref));
DO $$DECLARE tab text;BEGIN
 FOREACH tab IN ARRAY ARRAY['accounting_authorizations','accounting_tokens','accounting_import_candidates','accounting_sim_objects','accounting_sim_receipts','accounting_callbacks','processor_fees','processor_events','processor_sim_settlements'] LOOP
 EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',tab);EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',tab);
 EXECUTE format('CREATE POLICY tenant_fence ON %I AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id())',tab);
 EXECUTE format('CREATE POLICY tenant_access ON %I USING(true) WITH CHECK(true)',tab);
 END LOOP;END $$;
GRANT SELECT,INSERT,UPDATE ON accounting_authorizations,accounting_import_candidates TO fsm_app_runtime;
GRANT SELECT,INSERT,UPDATE ON accounting_connections,accounting_mappings,accounting_sync_items,accounting_posting_map,accounting_tokens,accounting_sim_objects,processor_sim_settlements TO fsm_app_runtime,fsm_worker_runtime;
GRANT SELECT,INSERT ON accounting_sim_receipts,accounting_callbacks,processor_events,processor_fees TO fsm_app_runtime,fsm_worker_runtime;
GRANT SELECT,INSERT,UPDATE ON payouts,refunds,payment_disputes TO fsm_app_runtime,fsm_worker_runtime;
GRANT SELECT ON funding_offers,funding_repayments TO fsm_app_runtime,fsm_worker_runtime;
GRANT SELECT,INSERT ON payout_components,dispute_evidence TO fsm_app_runtime,fsm_worker_runtime;
GRANT SELECT ON members,role_capabilities,member_permissions,tenants,subscriptions,addon_subscriptions,clients,contacts,contact_methods,catalog_items,invoices,invoice_lines,
 invoice_tax_lines,invoice_deliveries,payments,payment_allocations,client_credits,credit_applications,chart_accounts,journal_entries,journal_lines,payment_gateways TO fsm_worker_runtime;
GRANT UPDATE(state) ON invoices TO fsm_app_runtime,fsm_worker_runtime;

-- Enqueue the committed local revision. A retry does not create another remote record.
CREATE FUNCTION fsm.queue_accounting_change() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,fsm AS $$
DECLARE entity text; loc uuid; version text; event text; t uuid:=NEW.tenant_id;
BEGIN
 CASE TG_TABLE_NAME
 WHEN 'clients' THEN entity:='customer';loc:=NEW.id;version:=NEW.revision::text;
 WHEN 'catalog_items' THEN entity:='item';loc:=NEW.id;version:=encode(digest((to_jsonb(NEW)-'image_asset_id')::text,'sha256'),'hex');
 WHEN 'invoices' THEN
   IF NEW.issue_entry_id IS NULL OR NEW.state NOT IN('issued','paid') OR (TG_OP='UPDATE' AND OLD.state IN('issued','paid') AND OLD.issue_entry_id IS NOT DISTINCT FROM NEW.issue_entry_id) THEN RETURN NEW; END IF;
   entity:='invoice';loc:=NEW.id;version:=COALESCE(NEW.issue_entry_id::text,NEW.revision::text);event:='creation';
 WHEN 'invoice_deliveries' THEN
   IF NEW.kind<>'delivery' OR NEW.state<>'sent' THEN RETURN NEW; END IF;
   entity:='invoice';loc:=NEW.invoice_id;SELECT COALESCE(issue_entry_id::text,revision::text) INTO version FROM invoices WHERE tenant_id=t AND id=loc;event:='sent';
 WHEN 'funding_repayments' THEN entity:='repayment';loc:=NEW.id;version:=NEW.entry_id::text;
 WHEN 'payments' THEN entity:='payment';loc:=NEW.id;version:=NEW.posted_entry_id::text;
 WHEN 'refunds' THEN IF NEW.state<>'settled' THEN RETURN NEW;END IF;entity:='refund';loc:=NEW.id;version:=NEW.entry_id::text;
 WHEN 'payouts' THEN IF NEW.state<>'paid' THEN RETURN NEW;END IF;entity:='payout';loc:=NEW.id;version:=NEW.entry_id::text;
 WHEN 'processor_fees' THEN entity:='fee';loc:=NEW.id;version:=NEW.entry_id::text;
 WHEN 'credit_applications' THEN entity:='deposit_application';loc:=NEW.id;version:=COALESCE(NEW.release_entry_id,NEW.entry_id)::text;
 END CASE;
 INSERT INTO accounting_sync_items(tenant_id,connection_id,entity_type,local_id,local_version,direction,state,reason)
 SELECT t,c.id,entity,loc,version,'outbound','queued','change' FROM accounting_connections c JOIN members m ON(m.tenant_id,m.id)=(c.tenant_id,c.authorized_by)
 WHERE c.tenant_id=t AND c.active AND m.state='active' AND (event IS NULL OR c.sync_on=event)
 ON CONFLICT(tenant_id,connection_id,entity_type,local_id,local_version,direction) DO NOTHING;
 RETURN NEW;
END $$;
-- Domain services keep the financial mutations, their balanced postings and the queued export in one transaction.
DO $$DECLARE tab text;BEGIN
 FOREACH tab IN ARRAY ARRAY['clients','catalog_items','invoices','invoice_deliveries','funding_repayments','payments','refunds','payouts','processor_fees','credit_applications'] LOOP
 EXECUTE format('CREATE TRIGGER queue_accounting_change AFTER INSERT OR UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION fsm.queue_accounting_change()',tab);
 END LOOP;END $$;
CREATE FUNCTION fsm.disconnect_member_books() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,fsm AS $$
BEGIN IF NEW.state='deactivated' AND OLD.state IS DISTINCT FROM NEW.state THEN
 UPDATE accounting_connections SET active=false WHERE tenant_id=NEW.tenant_id AND authorized_by=NEW.id AND active; END IF;RETURN NEW;END $$;
CREATE TRIGGER disconnect_member_books AFTER UPDATE OF state ON members FOR EACH ROW EXECUTE FUNCTION fsm.disconnect_member_books();

REVOKE ALL ON FUNCTION fsm.queue_accounting_change(), fsm.disconnect_member_books() FROM PUBLIC;
ALTER TABLE accounting_connections ADD COLUMN callback_key bytea NOT NULL DEFAULT gen_random_bytes(32);
ALTER TABLE payment_gateways ADD COLUMN settlement_callback_key bytea NOT NULL DEFAULT gen_random_bytes(32);
CREATE TABLE processor_deposit_orders(
 tenant_id uuid NOT NULL,id uuid NOT NULL,client_id uuid NOT NULL,quote_id uuid,amount_minor bigint NOT NULL CHECK(amount_minor>0),currency text NOT NULL,
 gateway_id uuid NOT NULL,payment_id uuid,credit_id uuid,created_by uuid NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(tenant_id,id),FOREIGN KEY(tenant_id,client_id) REFERENCES clients(tenant_id,id),FOREIGN KEY(tenant_id,quote_id) REFERENCES quotes(tenant_id,id),
 FOREIGN KEY(tenant_id,gateway_id) REFERENCES payment_gateways(tenant_id,id),FOREIGN KEY(tenant_id,created_by) REFERENCES members(tenant_id,id),
 FOREIGN KEY(tenant_id,payment_id) REFERENCES payments(tenant_id,id),FOREIGN KEY(tenant_id,credit_id) REFERENCES client_credits(tenant_id,id));
ALTER TABLE processor_deposit_orders ENABLE ROW LEVEL SECURITY;ALTER TABLE processor_deposit_orders FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON processor_deposit_orders AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
CREATE POLICY tenant_access ON processor_deposit_orders USING(true) WITH CHECK(true);
GRANT SELECT,INSERT,UPDATE ON processor_deposit_orders TO fsm_app_runtime,fsm_worker_runtime;
GRANT SELECT ON payment_attempts,book_periods,dispute_evidence,media_assets TO fsm_worker_runtime;
GRANT INSERT,UPDATE(state) ON invoices TO fsm_worker_runtime;
CREATE UNIQUE INDEX mapped_processor_refund ON refunds(tenant_id,payment_id,provider_ref) WHERE provider_ref IS NOT NULL;
CREATE UNIQUE INDEX mapped_processor_deposit ON processor_deposit_orders(tenant_id,payment_id) WHERE payment_id IS NOT NULL;

CREATE TABLE processor_dispute_submissions(
 tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL,dispute_id uuid NOT NULL,submitted_by uuid NOT NULL,submitted_at timestamptz NOT NULL DEFAULT now(),
 evidence jsonb NOT NULL CHECK(jsonb_typeof(evidence)='object'),PRIMARY KEY(tenant_id,id),UNIQUE(tenant_id,dispute_id),
 FOREIGN KEY(tenant_id,dispute_id) REFERENCES payment_disputes(tenant_id,id),FOREIGN KEY(tenant_id,submitted_by) REFERENCES members(tenant_id,id));
ALTER TABLE processor_dispute_submissions ENABLE ROW LEVEL SECURITY;
ALTER TABLE processor_dispute_submissions FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON processor_dispute_submissions AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
CREATE POLICY tenant_access ON processor_dispute_submissions USING(true) WITH CHECK(true);
GRANT SELECT,INSERT ON processor_dispute_submissions TO fsm_app_runtime;
