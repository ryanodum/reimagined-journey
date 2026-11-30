ALTER TABLE invoices ADD COLUMN applied_term_label text;
ALTER TABLE billing_terms ADD COLUMN active boolean NOT NULL DEFAULT true;
GRANT SELECT,INSERT,UPDATE(name,mode,net_days,active) ON billing_terms TO fsm_app_runtime;
CREATE FUNCTION fsm.freeze_invoice_terms() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 IF OLD.state<>'draft' AND ROW(NEW.billing_terms_id,NEW.applied_term_label) IS DISTINCT FROM ROW(OLD.billing_terms_id,OLD.applied_term_label) THEN RAISE EXCEPTION 'Posted payment terms are immutable'; END IF;RETURN NEW; END $$;
CREATE TRIGGER freeze_invoice_terms BEFORE UPDATE OF billing_terms_id,applied_term_label ON invoices FOR EACH ROW EXECUTE FUNCTION fsm.freeze_invoice_terms();
CREATE TABLE overdue_invoice_rules(
 tenant_id uuid PRIMARY KEY REFERENCES tenants(id), author_id uuid NOT NULL, first_days smallint, second_days smallint,
 first_message text NOT NULL,second_message text NOT NULL,updated_at timestamptz NOT NULL DEFAULT now(),
 FOREIGN KEY(tenant_id,author_id) REFERENCES members(tenant_id,id),
 CHECK(first_days IS NULL OR first_days BETWEEN 1 AND 90),
 CHECK(second_days IS NULL OR (first_days IS NOT NULL AND second_days>first_days AND second_days<=90))
);
ALTER TABLE invoice_deliveries ADD COLUMN contact_id uuid, ADD COLUMN sending_member_id uuid, ADD COLUMN original_delivery_id uuid, ADD COLUMN provider_ref text,
 ADD FOREIGN KEY(tenant_id,contact_id) REFERENCES contacts(tenant_id,id), ADD FOREIGN KEY(tenant_id,sending_member_id) REFERENCES members(tenant_id,id),
 ADD FOREIGN KEY(tenant_id,original_delivery_id) REFERENCES invoice_deliveries(tenant_id,id);
-- Batch email from older builds embeds the original contact and command in its durable attempt key.
UPDATE invoice_deliveries d SET contact_id=c.id,sending_member_id=f.member_id FROM contacts c,finance_commands f WHERE
 (d.tenant_id,d.batch_key)=(f.tenant_id,f.id) AND d.tenant_id=c.tenant_id AND d.kind='delivery' AND d.channel='email'
 AND d.attempt_key='batch/'||f.id::text||'/'||d.invoice_id::text||'/'||c.id::text;
CREATE INDEX invoice_notice_candidates ON invoice_deliveries(tenant_id,invoice_id,contact_id,due_at DESC,id) WHERE kind='delivery' AND channel IN('email','sms') AND state='sent';
CREATE UNIQUE INDEX invoice_reminder_once ON invoice_deliveries(tenant_id,invoice_id,contact_id,kind) WHERE kind IN('overdue_1','overdue_2') AND contact_id IS NOT NULL;
CREATE TABLE invoice_notice_dispatch(
 tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL,body text NOT NULL,subject text NOT NULL,reply_to text,include_pdf boolean NOT NULL DEFAULT false,
 phase text NOT NULL DEFAULT 'ready' CHECK(phase IN('ready','claim','accepted','unknown','suppressed','failed')),attempts int NOT NULL DEFAULT 0 CHECK(attempts>=0),
 next_at timestamptz NOT NULL DEFAULT now(),reason text,PRIMARY KEY(tenant_id,id),FOREIGN KEY(tenant_id,id) REFERENCES invoice_deliveries(tenant_id,id)
);
CREATE INDEX invoice_notice_ready ON invoice_notice_dispatch(tenant_id,next_at,id) WHERE phase='ready';
CREATE TABLE invoice_sms_mailbox(
 tenant_id uuid NOT NULL REFERENCES tenants(id),id uuid NOT NULL,recipient text NOT NULL,message text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(tenant_id,id),FOREIGN KEY(tenant_id,id) REFERENCES invoice_deliveries(tenant_id,id)
);
DO $$ DECLARE n text;BEGIN FOREACH n IN ARRAY ARRAY['overdue_invoice_rules','invoice_notice_dispatch','invoice_sms_mailbox'] LOOP
 EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',n);EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',n);
 EXECUTE format('CREATE POLICY tenant_fence ON %I AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id())',n);
 EXECUTE format('CREATE POLICY tenant_access ON %I USING(true) WITH CHECK(true)',n); END LOOP;END $$;
GRANT SELECT,INSERT,UPDATE ON overdue_invoice_rules TO fsm_app_runtime;
GRANT SELECT ON overdue_invoice_rules TO fsm_worker_runtime;
GRANT SELECT,INSERT,UPDATE(phase,attempts,next_at,reason) ON invoice_notice_dispatch TO fsm_app_runtime,fsm_worker_runtime;
GRANT SELECT,INSERT,UPDATE(state,provider_ref) ON invoice_deliveries TO fsm_app_runtime,fsm_worker_runtime;
GRANT SELECT,INSERT ON invoice_sms_mailbox TO fsm_worker_runtime;
GRANT SELECT ON invoices,contacts,properties,clients,invoice_sources,portal_settings,invoice_publications,invoice_media TO fsm_worker_runtime;
GRANT INSERT ON fsm_hub_mail.local_mailbox,fsm_hub_mail.deliveries TO fsm_worker_runtime;
-- The encrypted common mail queue can wait through an outage. Recheck recipient, balance
-- and opt-outs at the last point before the outbound Resend API call.
CREATE FUNCTION fsm.suppress_stale_invoice_mail(t uuid,mail_id uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE item record; eligible boolean;
BEGIN
 IF t IS DISTINCT FROM fsm.tenant_id() THEN RAISE EXCEPTION 'Tenant mismatch'; END IF;
 SELECT d.*,i.client_id,i.state AS invoice_state INTO item FROM public.invoice_deliveries d JOIN public.invoices i ON(i.tenant_id,i.id)=(d.tenant_id,d.invoice_id)
 WHERE d.tenant_id=t AND d.id=mail_id AND d.channel='email' AND d.contact_id IS NOT NULL;
 IF NOT FOUND THEN RETURN false; END IF;
 SELECT EXISTS(SELECT FROM public.contacts c JOIN public.contact_methods m ON(m.tenant_id,m.contact_id)=(c.tenant_id,c.id)
 JOIN public.members staff ON(staff.tenant_id,staff.id)=(c.tenant_id,item.sending_member_id)
 JOIN public.tenants a ON a.id=c.tenant_id
 WHERE c.tenant_id=t AND c.id=item.contact_id AND c.client_id=item.client_id AND c.hub_access AND m.kind='email'
 AND lower(m.normalized_value)=lower(item.recipient_ref) AND staff.state='active' AND a.access_state='open'
 AND coalesce((c.communication_preferences->>'billingEmail')::boolean,true) AND coalesce((c.communication_preferences->>'emailAllowed')::boolean,true)
 AND fsm.invoice_property_scope(t,item.invoice_id,c.id)
 AND (c.billing_contact OR EXISTS(SELECT FROM public.property_contacts pc JOIN public.properties p ON(p.tenant_id,p.id)=(pc.tenant_id,pc.property_id)
 WHERE(pc.tenant_id,pc.contact_id)=(t,c.id) AND pc.billing_contact AND p.client_id=c.client_id))
 AND NOT EXISTS(SELECT FROM public.channel_suppressions x WHERE x.tenant_id=t AND x.channel='email' AND lower(x.address)=lower(item.recipient_ref) AND x.scope='all' AND x.resumed_at IS NULL)
 AND item.invoice_state IN('issued','paid')
 AND (item.kind='delivery' OR (item.invoice_state='issued' AND public.invoice_unallocated(t,item.invoice_id)>0
 AND EXISTS(SELECT FROM public.overdue_invoice_rules r WHERE r.tenant_id=t AND CASE WHEN item.kind='overdue_1' THEN r.first_days ELSE r.second_days END IS NOT NULL)
 AND NOT EXISTS(SELECT FROM public.contact_notice_preferences pref WHERE (pref.tenant_id,pref.contact_id,pref.purpose)=(t,c.id,'invoice_followup') AND NOT pref.allowed)))) INTO eligible;
 IF NOT eligible THEN
  UPDATE fsm_hub_mail.deliveries SET dead_at=now(),encrypted_envelope=''::bytea WHERE tenant_id=t AND id=mail_id AND acknowledged_at IS NULL;
  UPDATE public.invoice_deliveries SET state='suppressed' WHERE tenant_id=t AND id=mail_id;
  UPDATE public.invoice_notice_dispatch SET phase='suppressed',reason='authorization_changed' WHERE tenant_id=t AND id=mail_id;
 END IF;
 RETURN NOT eligible;
END $$;
REVOKE ALL ON FUNCTION fsm.suppress_stale_invoice_mail(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fsm.suppress_stale_invoice_mail(uuid,uuid) TO fsm_hub_mail_delivery;
