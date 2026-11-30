ALTER TABLE service_receipt_mail
  ADD COLUMN requested_by uuid,
  ADD FOREIGN KEY (tenant_id,requested_by) REFERENCES members(tenant_id,id),
  DROP CONSTRAINT service_receipt_mail_tenant_id_receipt_id_contact_id_key;
CREATE UNIQUE INDEX receipt_automatic_message ON service_receipt_mail(tenant_id,receipt_id,contact_id) WHERE requested_by IS NULL;
GRANT SELECT,INSERT ON service_receipt_mail TO fsm_app_runtime;

-- Configured automatic receipts apply to collections. Refunds remain available for an explicit send.
CREATE OR REPLACE FUNCTION fsm.queue_billing_receipt_mail() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  IF EXISTS (SELECT FROM public.financial_receipt_files f
      JOIN public.contact_notice_preferences p ON p.tenant_id=f.tenant_id
      WHERE f.tenant_id=NEW.tenant_id AND f.receipt_id=NEW.receipt_id AND f.refund_id IS NULL
        AND p.contact_id=NEW.contact_id AND p.purpose='receipt' AND p.allowed) THEN
    INSERT INTO public.service_receipt_mail(tenant_id,receipt_id,contact_id)
    VALUES(NEW.tenant_id,NEW.receipt_id,NEW.contact_id) ON CONFLICT DO NOTHING;
  END IF;
  RETURN NEW;
END $$;
UPDATE service_receipt_mail m SET state='suppressed'
FROM financial_receipt_files f WHERE (f.tenant_id,f.receipt_id)=(m.tenant_id,m.receipt_id)
  AND f.refund_id IS NOT NULL AND m.requested_by IS NULL AND m.state='pending';
