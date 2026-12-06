ALTER TABLE membership_offers ADD COLUMN description text,
    ADD COLUMN discount_mode text NOT NULL DEFAULT 'none' CHECK(discount_mode IN ('none','percent','fixed')),
    ADD COLUMN discount_bps integer NOT NULL DEFAULT 0 CHECK(discount_bps BETWEEN 0 AND 10000),
    ADD COLUMN discount_fixed_minor bigint NOT NULL DEFAULT 0 CHECK(discount_fixed_minor>=0),
    ADD COLUMN discount_category_id uuid, ADD COLUMN priority_booking boolean NOT NULL DEFAULT false,
    ADD COLUMN active boolean NOT NULL DEFAULT true, ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now(),
    ADD FOREIGN KEY(tenant_id,discount_category_id) REFERENCES catalog_categories(tenant_id,id),
    ADD CHECK ((discount_mode='none' AND discount_bps=0 AND discount_fixed_minor=0) OR
               (discount_mode='percent' AND discount_bps>0 AND discount_fixed_minor=0) OR
               (discount_mode='fixed' AND discount_bps=0 AND discount_fixed_minor>0));
ALTER TABLE service_memberships DROP CONSTRAINT service_memberships_state_check,
    ADD CHECK(state IN ('active','past_due','paused','expired','canceled')),
    ADD COLUMN payment_method_id uuid, ADD COLUMN auto_charge boolean NOT NULL DEFAULT false,
    ADD COLUMN past_due_since date, ADD COLUMN canceled_at timestamptz, ADD COLUMN cancel_reason text,
    ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now(),
    ADD FOREIGN KEY(tenant_id,payment_method_id) REFERENCES payment_methods(tenant_id,id);
CREATE TABLE membership_equipment (
    tenant_id uuid NOT NULL REFERENCES tenants(id), membership_id uuid NOT NULL, equipment_id uuid NOT NULL,
    linked_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(tenant_id,membership_id,equipment_id),
    FOREIGN KEY(tenant_id,membership_id) REFERENCES service_memberships(tenant_id,id),
    FOREIGN KEY(tenant_id,equipment_id) REFERENCES property_equipment(tenant_id,id)
);
CREATE TABLE membership_benefit_reminders (
    tenant_id uuid NOT NULL REFERENCES tenants(id), id uuid NOT NULL DEFAULT gen_random_uuid(),
    membership_id uuid NOT NULL, benefit_id uuid NOT NULL, period_start date NOT NULL, due_on date NOT NULL,
    status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','sent','booked','redeemed','skipped')),
    visit_id uuid, sent_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY(tenant_id,id), UNIQUE(tenant_id,membership_id,benefit_id,period_start),
    FOREIGN KEY(tenant_id,membership_id) REFERENCES service_memberships(tenant_id,id),
    FOREIGN KEY(tenant_id,benefit_id) REFERENCES membership_benefits(tenant_id,id),
    FOREIGN KEY(tenant_id,visit_id) REFERENCES visits(tenant_id,id)
);
CREATE TABLE membership_billing_cycles (
    tenant_id uuid NOT NULL REFERENCES tenants(id), id uuid NOT NULL DEFAULT gen_random_uuid(),
    membership_id uuid NOT NULL, cycle_date date NOT NULL, invoice_id uuid, payment_id uuid,
    status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','paid','failed','past_due')),
    attempt_id uuid, FOREIGN KEY(tenant_id,attempt_id) REFERENCES payment_attempts(tenant_id,id),
    next_attempt_at timestamptz NOT NULL DEFAULT now(),
    amount_minor bigint NOT NULL CHECK(amount_minor>=0), failure_reason text, created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(tenant_id,id), UNIQUE(tenant_id,membership_id,cycle_date),
    FOREIGN KEY(tenant_id,membership_id) REFERENCES service_memberships(tenant_id,id),
    FOREIGN KEY(tenant_id,invoice_id) REFERENCES invoices(tenant_id,id),
    FOREIGN KEY(tenant_id,payment_id) REFERENCES payments(tenant_id,id)
);
ALTER TABLE membership_equipment ENABLE ROW LEVEL SECURITY;
ALTER TABLE membership_equipment FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON membership_equipment AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
CREATE POLICY tenant_access ON membership_equipment USING(true) WITH CHECK(true);
GRANT SELECT,INSERT,UPDATE,DELETE ON membership_equipment TO fsm_app_runtime,fsm_worker_runtime;
ALTER TABLE membership_benefit_reminders ENABLE ROW LEVEL SECURITY;
ALTER TABLE membership_benefit_reminders FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON membership_benefit_reminders AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
CREATE POLICY tenant_access ON membership_benefit_reminders USING(true) WITH CHECK(true);
GRANT SELECT,INSERT,UPDATE,DELETE ON membership_benefit_reminders TO fsm_app_runtime,fsm_worker_runtime;
ALTER TABLE membership_billing_cycles ENABLE ROW LEVEL SECURITY;
ALTER TABLE membership_billing_cycles FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON membership_billing_cycles AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
CREATE POLICY tenant_access ON membership_billing_cycles USING(true) WITH CHECK(true);
GRANT SELECT,INSERT,UPDATE,DELETE ON membership_billing_cycles TO fsm_app_runtime,fsm_worker_runtime;
GRANT SELECT,INSERT,UPDATE,DELETE ON membership_offers,membership_benefits,service_memberships,membership_redemptions TO fsm_app_runtime;
GRANT SELECT ON membership_offers,membership_benefits,service_memberships,membership_redemptions,membership_renewal_events TO fsm_worker_runtime;
ALTER TABLE quotes ADD COLUMN member_discount jsonb;
ALTER TABLE invoices ADD COLUMN member_discount jsonb;
CREATE FUNCTION fsm.emit_membership_payment_failure() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
    IF NEW.tenant_id=fsm.tenant_id() AND NEW.status='failed' AND OLD.status<>'failed' AND (EXISTS (
        SELECT FROM public.payment_attempts a WHERE (a.tenant_id,a.id,a.invoice_id)=(NEW.tenant_id,NEW.attempt_id,NEW.invoice_id)
        AND a.state='failed'
    ) OR (NEW.attempt_id IS NULL AND EXISTS(SELECT FROM public.invoices i WHERE i.tenant_id=NEW.tenant_id AND i.id=NEW.invoice_id AND i.state='issued'))) THEN
        INSERT INTO public.outbox_events(tenant_id,topic,aggregate_type,aggregate_id,aggregate_version,correlation_id,payload)
        VALUES(NEW.tenant_id,'membership.payment_failed','membership_charge',coalesce(NEW.attempt_id,NEW.id),1,coalesce(NEW.attempt_id,NEW.id),
          jsonb_build_object('membershipId',NEW.membership_id,'cycleId',NEW.id,'attemptId',NEW.attempt_id))
        ON CONFLICT(tenant_id,topic,aggregate_type,aggregate_id,aggregate_version) DO NOTHING;
    END IF;
    RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION fsm.emit_membership_payment_failure() FROM PUBLIC;
CREATE TRIGGER membership_payment_failed AFTER UPDATE OF status ON membership_billing_cycles
    FOR EACH ROW EXECUTE FUNCTION fsm.emit_membership_payment_failure();
GRANT UPDATE(state,past_due_since,updated_at) ON service_memberships TO fsm_worker_runtime;
-- Renewals recorded before rollout already completed under the original billing contract.
ALTER TABLE membership_renewal_events ADD COLUMN billable boolean NOT NULL DEFAULT false;
ALTER TABLE membership_renewal_events ALTER COLUMN billable SET DEFAULT true;
CREATE INDEX membership_due_charge ON membership_billing_cycles(tenant_id,next_attempt_at)
    WHERE status='pending' AND attempt_id IS NOT NULL;
GRANT INSERT(member_discount) ON invoices TO fsm_worker_runtime;
GRANT SELECT ON membership_renewal_events,membership_properties TO fsm_app_runtime;
-- A customer can pay a renewal invoice through any supported checkout or office workflow.
CREATE FUNCTION fsm.membership_invoice_paid() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE agreement uuid;
BEGIN
    UPDATE membership_billing_cycles SET status='paid',updated_at=now(),failure_reason=NULL,
      payment_id=(SELECT a.payment_id FROM payment_allocations a WHERE a.tenant_id=NEW.tenant_id AND a.invoice_id=NEW.id ORDER BY a.id DESC LIMIT 1)
      WHERE tenant_id=NEW.tenant_id AND invoice_id=NEW.id AND status<>'paid' RETURNING membership_id INTO agreement;
    IF agreement IS NOT NULL THEN
        UPDATE service_memberships m SET state='active',past_due_since=NULL,updated_at=now()
          WHERE m.tenant_id=NEW.tenant_id AND m.id=agreement AND m.state='past_due'
            AND NOT EXISTS(SELECT FROM membership_billing_cycles c WHERE c.tenant_id=m.tenant_id AND c.membership_id=m.id AND c.status<>'paid');
    END IF;
    RETURN NEW;
END $$;
CREATE UNIQUE INDEX membership_cycle_invoice ON membership_billing_cycles(tenant_id,invoice_id) WHERE invoice_id IS NOT NULL;
CREATE TRIGGER membership_paid AFTER UPDATE OF state ON invoices FOR EACH ROW
    WHEN (OLD.state IS DISTINCT FROM NEW.state AND NEW.state='paid') EXECUTE FUNCTION fsm.membership_invoice_paid();
GRANT UPDATE(member_discount) ON quotes,invoices TO fsm_app_runtime;

ALTER FUNCTION fsm.worker_batch_ready(uuid,text) RENAME TO worker_batch_ready_before_service_plans;
CREATE FUNCTION fsm.worker_batch_ready(assignment uuid,batch text) RETURNS boolean
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,public,pg_temp SET fsm.tenant_id='' AS $$
BEGIN
    IF fsm.worker_batch_ready_before_service_plans(assignment,batch) THEN RETURN true; END IF;
    IF batch<>'integrations' THEN RETURN false; END IF;
    PERFORM set_config('fsm.tenant_id',assignment::text,true);
    RETURN EXISTS(SELECT FROM membership_billing_cycles c WHERE c.tenant_id=assignment AND c.status='pending'
        AND c.attempt_id IS NOT NULL AND c.next_attempt_at<=now())
      OR EXISTS(SELECT FROM membership_renewal_events e JOIN service_memberships m
        ON(m.tenant_id,m.id)=(e.tenant_id,e.membership_id) WHERE e.tenant_id=assignment AND e.billable AND m.state='active'
        AND NOT EXISTS(SELECT FROM membership_billing_cycles c WHERE (c.tenant_id,c.membership_id,c.cycle_date)=(e.tenant_id,e.membership_id,e.renewal_date)))
      OR EXISTS(SELECT FROM service_memberships m JOIN tenants n ON n.id=m.tenant_id
        JOIN membership_benefits b ON(b.tenant_id,b.offer_id)=(m.tenant_id,m.offer_id)
        WHERE m.tenant_id=assignment AND m.state='active' AND b.included_quantity>0
        AND (statement_timestamp() AT TIME ZONE n.timezone)::date BETWEEN m.starts_on AND m.renews_on-1
        AND NOT EXISTS(SELECT FROM membership_benefit_reminders r WHERE (r.tenant_id,r.membership_id,r.benefit_id)=(m.tenant_id,m.id,b.id)
          AND r.period_start>=coalesce((SELECT max(renewal_date) FROM membership_renewal_events e WHERE e.tenant_id=m.tenant_id AND e.membership_id=m.id
            AND e.next_renewal_date=m.renews_on),m.starts_on)));
END $$;
REVOKE ALL ON FUNCTION fsm.worker_batch_ready(uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fsm.worker_batch_ready(uuid,text) TO fsm_worker_runtime;

