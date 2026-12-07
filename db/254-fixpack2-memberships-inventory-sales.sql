-- Independently anchored benefit terms, job material provenance and sales document dates.
ALTER TABLE membership_offers ADD COLUMN benefit_period interval
  CHECK (benefit_period >= interval '1 month' AND benefit_period = date_trunc('month',benefit_period));
GRANT SELECT(benefit_period) ON membership_offers TO fsm_app_runtime,fsm_worker_runtime;
GRANT INSERT(benefit_period),UPDATE(benefit_period) ON membership_offers TO fsm_app_runtime;
CREATE FUNCTION fsm.benefit_period_start(anchor date, cadence interval, as_of date) RETURNS date
LANGUAGE sql IMMUTABLE STRICT SET search_path=pg_catalog,pg_temp AS $$
  WITH periods AS (
    SELECT greatest(0,((extract(year FROM as_of)-extract(year FROM anchor))*12
      +extract(month FROM as_of)-extract(month FROM anchor))::int /
      (extract(year FROM cadence)*12+extract(month FROM cadence))::int) AS n
  )
  SELECT (anchor + cadence * greatest(0,n-CASE WHEN (anchor+cadence*n)::date>as_of THEN 1 ELSE 0 END))::date
  FROM periods
$$;
REVOKE ALL ON FUNCTION fsm.benefit_period_start(date,interval,date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fsm.benefit_period_start(date,interval,date) TO fsm_app_runtime,fsm_worker_runtime;
ALTER TABLE job_lines ADD COLUMN inventory_movement_id uuid, ADD COLUMN inventory_visit_id uuid,
  ADD FOREIGN KEY(tenant_id,job_id,inventory_visit_id) REFERENCES visits(tenant_id,job_id,id),
  ADD CHECK(inventory_visit_id IS NULL OR inventory_movement_id IS NOT NULL),
  ADD FOREIGN KEY(tenant_id,inventory_movement_id) REFERENCES inventory_movements(tenant_id,id),
  ADD UNIQUE(tenant_id,inventory_movement_id);
GRANT SELECT(inventory_movement_id,inventory_visit_id),INSERT(inventory_movement_id,inventory_visit_id),UPDATE(inventory_visit_id) ON job_lines TO fsm_app_runtime;
ALTER TABLE purchase_orders ADD COLUMN sent_at timestamptz, ADD COLUMN delivery_ref uuid;
GRANT SELECT(sent_at,delivery_ref),UPDATE(sent_at,delivery_ref) ON purchase_orders TO fsm_app_runtime;
ALTER TABLE quotes ADD COLUMN expires_on date;
GRANT SELECT(expires_on),UPDATE(expires_on) ON quotes TO fsm_app_runtime;
-- Vendor mail is addressed to the vendor recorded on the PO, independently of CRM contacts.
ALTER TABLE fsm_hub_mail.local_mailbox ALTER COLUMN contact_id DROP NOT NULL;

CREATE TABLE membership_notice_queue (
  tenant_id uuid NOT NULL REFERENCES tenants(id), event_id uuid NOT NULL, membership_id uuid NOT NULL,
  topic text NOT NULL CHECK(topic IN ('membership.enrolled','membership.renewed','membership.payment_failed')),
  status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','sent','skipped')),
  PRIMARY KEY(tenant_id,event_id), FOREIGN KEY(tenant_id,event_id) REFERENCES outbox_events(tenant_id,id),
  FOREIGN KEY(tenant_id,membership_id) REFERENCES service_memberships(tenant_id,id)
);
CREATE INDEX membership_notices_pending ON membership_notice_queue(tenant_id,event_id) WHERE status='pending';
ALTER TABLE membership_notice_queue ENABLE ROW LEVEL SECURITY;
ALTER TABLE membership_notice_queue FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON membership_notice_queue AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
CREATE POLICY tenant_access ON membership_notice_queue USING(true) WITH CHECK(true);
GRANT SELECT,UPDATE(status) ON membership_notice_queue TO fsm_worker_runtime;
CREATE FUNCTION fsm.queue_membership_notice() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
  INSERT INTO membership_notice_queue(tenant_id,event_id,membership_id,topic)
    VALUES(NEW.tenant_id,NEW.id,CASE WHEN NEW.topic='membership.payment_failed'
      THEN (NEW.payload->>'membershipId')::uuid ELSE NEW.aggregate_id END,NEW.topic);
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION fsm.queue_membership_notice() FROM PUBLIC;
CREATE TRIGGER membership_notice AFTER INSERT ON outbox_events FOR EACH ROW
  WHEN (NEW.topic IN ('membership.enrolled','membership.renewed','membership.payment_failed'))
  EXECUTE FUNCTION fsm.queue_membership_notice();

-- Capture pre-upgrade events still awaiting outbox publication.
INSERT INTO membership_notice_queue(tenant_id,event_id,membership_id,topic)
SELECT e.tenant_id,e.id,m.id,e.topic FROM outbox_events e JOIN service_memberships m
  ON m.tenant_id=e.tenant_id AND m.id=CASE WHEN e.topic='membership.payment_failed'
    THEN (e.payload->>'membershipId')::uuid ELSE e.aggregate_id END
WHERE e.topic IN ('membership.enrolled','membership.renewed','membership.payment_failed')
  AND e.published_at IS NULL AND e.dead_at IS NULL;

CREATE TABLE transactional_sms_mailbox (
  tenant_id uuid NOT NULL REFERENCES tenants(id), id uuid NOT NULL, recipient text NOT NULL, body text NOT NULL,
  PRIMARY KEY(tenant_id,id)
);
ALTER TABLE transactional_sms_mailbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE transactional_sms_mailbox FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON transactional_sms_mailbox AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
CREATE POLICY tenant_access ON transactional_sms_mailbox USING(true) WITH CHECK(true);
GRANT INSERT ON transactional_sms_mailbox TO fsm_app_runtime,fsm_worker_runtime;

GRANT SELECT ON inventory_locations,inventory_stock_levels,replenishment_runs,replenishment_lines,
  purchase_orders,purchase_order_lines,services,catalog_items,property_contacts TO fsm_worker_runtime;
GRANT INSERT ON replenishment_runs,replenishment_lines TO fsm_worker_runtime;
CREATE OR REPLACE FUNCTION fsm.worker_batch_ready_before_accounting_pull(assignment uuid,batch text) RETURNS boolean
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,public,pg_temp SET fsm.tenant_id='' AS $$
BEGIN
    IF fsm.worker_batch_ready_before_service_plans(assignment,batch) THEN RETURN true; END IF;
    IF batch<>'integrations' THEN RETURN false; END IF;
    PERFORM set_config('fsm.tenant_id',assignment::text,true);
    RETURN EXISTS(SELECT FROM membership_notice_queue WHERE tenant_id=assignment AND status='pending')
      OR EXISTS(SELECT FROM service_memberships m JOIN tenants n ON n.id=m.tenant_id WHERE m.tenant_id=assignment
        AND m.state='active' AND NOT m.auto_renew AND m.renews_on<=(now() AT TIME ZONE n.timezone)::date)
      OR EXISTS(SELECT FROM membership_benefit_reminders r JOIN tenants n ON n.id=r.tenant_id
        JOIN service_memberships m ON(m.tenant_id,m.id)=(r.tenant_id,r.membership_id) WHERE r.tenant_id=assignment AND m.state NOT IN ('paused','past_due')
        AND r.status='pending' AND r.due_on<=(now() AT TIME ZONE n.timezone)::date)
      OR EXISTS(SELECT FROM membership_billing_cycles c WHERE c.tenant_id=assignment AND c.status='pending'
        AND c.attempt_id IS NOT NULL AND c.next_attempt_at<=now())
      OR EXISTS(SELECT FROM membership_renewal_events e JOIN service_memberships m
        ON(m.tenant_id,m.id)=(e.tenant_id,e.membership_id) WHERE e.tenant_id=assignment AND e.billable AND m.state='active'
        AND NOT EXISTS(SELECT FROM membership_billing_cycles c WHERE (c.tenant_id,c.membership_id,c.cycle_date)=(e.tenant_id,e.membership_id,e.renewal_date)))
      OR EXISTS(SELECT FROM service_memberships m JOIN tenants n ON n.id=m.tenant_id
        JOIN membership_offers o ON(o.tenant_id,o.id)=(m.tenant_id,m.offer_id)
        JOIN membership_benefits b ON(b.tenant_id,b.offer_id)=(m.tenant_id,m.offer_id)
        WHERE m.tenant_id=assignment AND m.state='active' AND b.included_quantity>0
        AND (statement_timestamp() AT TIME ZONE n.timezone)::date BETWEEN m.starts_on AND m.renews_on-1
        AND NOT EXISTS(SELECT FROM membership_benefit_reminders r WHERE (r.tenant_id,r.membership_id,r.benefit_id)=(m.tenant_id,m.id,b.id)
          AND r.period_start=coalesce(fsm.benefit_period_start(m.starts_on,o.benefit_period,(now() AT TIME ZONE n.timezone)::date),(SELECT max(renewal_date) FROM membership_renewal_events e WHERE e.tenant_id=m.tenant_id AND e.membership_id=m.id
            AND e.next_renewal_date=m.renews_on),m.starts_on)));
END $$;
