ALTER TABLE portal_settings ADD COLUMN revision integer NOT NULL DEFAULT 1 CHECK(revision>0),
 ADD COLUMN show_assigned_staff boolean NOT NULL DEFAULT true;
GRANT INSERT ON portal_settings TO fsm_app_runtime;
GRANT UPDATE(public_business_name,public_contact,logo_asset_id,show_quotes,show_invoices,show_visit_times,
 show_assigned_staff,show_referrals,referral_message,revision) ON portal_settings TO fsm_app_runtime;

CREATE TABLE portal_invoice_presentations (
 tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL DEFAULT gen_random_uuid(),
 invoice_id uuid NOT NULL,revision integer NOT NULL,customer_copy jsonb NOT NULL,
 PRIMARY KEY(tenant_id,id),UNIQUE(tenant_id,invoice_id,revision),
 FOREIGN KEY(tenant_id,invoice_id) REFERENCES invoices(tenant_id,id)
);
ALTER TABLE portal_invoice_presentations ENABLE ROW LEVEL SECURITY;
ALTER TABLE portal_invoice_presentations FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON portal_invoice_presentations AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
CREATE POLICY tenant_access ON portal_invoice_presentations USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
CREATE TRIGGER sealed_portal_invoice BEFORE UPDATE OR DELETE ON portal_invoice_presentations FOR EACH ROW EXECUTE FUNCTION reject_document_rewrite();
GRANT SELECT,INSERT ON portal_invoice_presentations TO fsm_app_runtime;
GRANT SELECT(tenant_id,invoice_id,sequence,description,quantity,unit_price_minor,net_minor) ON invoice_lines TO fsm_app_runtime;

-- Capture only the fields that were actually shared. A later edit cannot leak as
-- the previously delivered invoice, even when the same permanent document URL is used.
CREATE FUNCTION capture_portal_invoice(t uuid,bill uuid,rev integer) RETURNS void LANGUAGE sql AS $$
 INSERT INTO portal_invoice_presentations(tenant_id,invoice_id,revision,customer_copy)
 SELECT i.tenant_id,i.id,i.revision,jsonb_build_object('number',i.number,'currency',i.currency,
   'subtotalMinor',i.subtotal_minor::text,'discountMinor',i.discount_minor::text,'taxMinor',i.tax_minor::text,'totalMinor',i.total_minor::text,
   'issuedOn',i.issued_on,'dueOn',i.due_on,'lines',coalesce((SELECT jsonb_agg(jsonb_build_object(
      'description',l.description,'quantity',l.quantity::text,'unitPriceMinor',l.unit_price_minor::text,'totalMinor',l.net_minor::text) ORDER BY l.sequence)
     FROM invoice_lines l WHERE (l.tenant_id,l.invoice_id)=(i.tenant_id,i.id)),'[]'::jsonb))
 FROM invoices i WHERE i.tenant_id=t AND i.id=bill AND i.revision=rev
 ON CONFLICT(tenant_id,invoice_id,revision) DO NOTHING
$$;
CREATE FUNCTION seal_delivered_portal_invoice() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.state='sent' THEN PERFORM capture_portal_invoice(NEW.tenant_id,NEW.invoice_id,NEW.document_revision); END IF;
 RETURN NULL;
END $$;
CREATE TRIGGER capture_delivered_portal_invoice AFTER INSERT OR UPDATE OF state ON invoice_deliveries
 FOR EACH ROW EXECUTE FUNCTION seal_delivered_portal_invoice();
SELECT capture_portal_invoice(tenant_id,invoice_id,document_revision) FROM
 (SELECT DISTINCT tenant_id,invoice_id,document_revision FROM invoice_deliveries WHERE state='sent') d;
GRANT SELECT(id,tenant_id,payment_id,principal_minor,tip_minor,state) ON refunds TO fsm_app_runtime;

-- Only a specifically attached public portrait can appear in the customer portal.
CREATE TABLE portal_staff_portraits (
 tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL DEFAULT gen_random_uuid(),member_id uuid NOT NULL,
 asset_id uuid, revision integer NOT NULL DEFAULT 1 CHECK(revision>0),
 PRIMARY KEY(tenant_id,id),UNIQUE(tenant_id,member_id),
 FOREIGN KEY(tenant_id,member_id) REFERENCES members(tenant_id,id),
 FOREIGN KEY(tenant_id,asset_id) REFERENCES brand_image_content(tenant_id,id)
);
ALTER TABLE portal_staff_portraits ENABLE ROW LEVEL SECURITY;
ALTER TABLE portal_staff_portraits FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON portal_staff_portraits AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
CREATE POLICY tenant_access ON portal_staff_portraits USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
GRANT SELECT,INSERT,UPDATE(asset_id,revision) ON portal_staff_portraits TO fsm_app_runtime;
