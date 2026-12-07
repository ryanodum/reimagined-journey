-- Worker recovery and ledger integrity.
ALTER TABLE membership_billing_cycles DROP CONSTRAINT membership_billing_cycles_status_check,
 ADD CHECK(status IN ('pending','paid','failed','past_due','needs_review'));

CREATE FUNCTION fsm.membership_due_on_or_after(anchor date,due date,cadence interval,earliest date)
RETURNS date LANGUAGE plpgsql IMMUTABLE STRICT SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 WHILE due<earliest LOOP
   due:=fsm.next_membership_date(anchor,due,cadence);
 END LOOP;
 RETURN due;
END $$;

-- Historical renewal boundaries also drive benefit periods. Preserve them without
-- queuing customer notices or billing events for dates before enrollment.
ALTER TABLE service_memberships ADD billing_starts_on date;
GRANT SELECT(billing_starts_on),INSERT(billing_starts_on) ON service_memberships TO fsm_app_runtime;
GRANT SELECT(billing_starts_on) ON service_memberships TO fsm_worker_runtime;
UPDATE service_memberships m SET billing_starts_on=(e.recorded_at AT TIME ZONE t.timezone)::date
 FROM outbox_events e JOIN tenants t ON t.id=e.tenant_id WHERE (e.tenant_id,e.aggregate_id)=(m.tenant_id,m.id)
 AND e.topic='membership.enrolled';
CREATE FUNCTION fsm.record_enrollment_history() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
 SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE cadence interval; boundary date; following date;
BEGIN
 SELECT renewal_period INTO STRICT cadence FROM membership_offers WHERE tenant_id=NEW.tenant_id AND id=NEW.offer_id;
 boundary:=fsm.next_membership_date(NEW.starts_on,NEW.starts_on,cadence);
 WHILE boundary<NEW.renews_on LOOP
   following:=fsm.next_membership_date(NEW.starts_on,boundary,cadence);
   INSERT INTO membership_renewal_events(tenant_id,membership_id,renewal_date,next_renewal_date,billable)
     VALUES(NEW.tenant_id,NEW.id,boundary,following,false);
   boundary:=following;
 END LOOP;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION fsm.record_enrollment_history() FROM PUBLIC;
CREATE TRIGGER record_enrollment_history AFTER INSERT ON service_memberships FOR EACH ROW
 WHEN (NEW.starts_on<NEW.billing_starts_on) EXECUTE FUNCTION fsm.record_enrollment_history();

CREATE OR REPLACE FUNCTION fsm.process_membership_renewals() RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
  t uuid := fsm.tenant_id();
  today date;
  agreement record;
  next_date date;
  event uuid;
  count_events integer := 0;
BEGIN
  SELECT (statement_timestamp() AT TIME ZONE timezone)::date INTO today
    FROM public.tenants WHERE id=t AND access_state='open';
  IF today IS NULL THEN RETURN 0; END IF;
  FOR agreement IN
    SELECT m.id,m.client_id,m.starts_on,m.renews_on,o.renewal_period,m.billing_starts_on,o.fee_minor
    FROM public.service_memberships m JOIN public.membership_offers o ON(o.tenant_id,o.id)=(m.tenant_id,m.offer_id)
    WHERE m.tenant_id=t AND m.state='active' AND m.auto_renew AND m.renews_on<=today
    ORDER BY m.renews_on,m.id LIMIT 64 FOR UPDATE OF m SKIP LOCKED
  LOOP
    IF agreement.renews_on<coalesce(agreement.billing_starts_on,today) AND agreement.fee_minor>0 THEN
      next_date:=fsm.membership_due_on_or_after(agreement.starts_on,agreement.renews_on,agreement.renewal_period,coalesce(agreement.billing_starts_on,today));
      UPDATE public.service_memberships SET renews_on=next_date WHERE tenant_id=t AND id=agreement.id;
      CONTINUE;
    END IF;
    next_date := fsm.next_membership_date(agreement.starts_on,agreement.renews_on,agreement.renewal_period);
    INSERT INTO public.membership_renewal_events(tenant_id,membership_id,renewal_date,next_renewal_date)
      VALUES(t,agreement.id,agreement.renews_on,next_date) RETURNING event_id INTO event;
    INSERT INTO public.outbox_events(tenant_id,id,topic,aggregate_type,aggregate_id,aggregate_version,correlation_id,payload)
      VALUES(t,event,'membership.renewed','service_membership',agreement.id,
        (agreement.renews_on - DATE '0001-01-01')::bigint+1,event,jsonb_build_object(
          'membershipId',agreement.id,'clientId',agreement.client_id,'renewalDate',agreement.renews_on,'nextRenewalDate',next_date));
    UPDATE public.service_memberships SET renews_on=next_date WHERE tenant_id=t AND id=agreement.id;
    count_events := count_events + 1;
  END LOOP;
  RETURN count_events;
END $$;

CREATE FUNCTION fsm.membership_invoice_reopened() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE cycle record;
BEGIN
 UPDATE membership_billing_cycles SET status='past_due',updated_at=now(),failure_reason='Invoice reopened'
 WHERE tenant_id=NEW.tenant_id AND invoice_id=NEW.id AND status='paid' RETURNING membership_id,cycle_date INTO cycle;
 IF FOUND THEN
   UPDATE service_memberships SET state='past_due',past_due_since=coalesce(past_due_since,cycle.cycle_date),updated_at=now()
   WHERE tenant_id=NEW.tenant_id AND id=cycle.membership_id AND state='active';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER membership_reopened AFTER UPDATE OF state ON invoices FOR EACH ROW
 WHEN (OLD.state='paid' AND NEW.state='issued') EXECUTE FUNCTION fsm.membership_invoice_reopened();

ALTER TABLE membership_billing_cycles ADD submit_started_at timestamptz;
ALTER TABLE membership_notice_queue ADD attempts integer NOT NULL DEFAULT 0, ADD next_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE membership_benefit_reminders ADD attempts integer NOT NULL DEFAULT 0, ADD next_at timestamptz NOT NULL DEFAULT now();
GRANT UPDATE(attempts,next_at) ON membership_notice_queue TO fsm_worker_runtime;
ALTER TABLE invoice_notice_dispatch ADD send_started_at timestamptz;
-- Pre-migration claims may have reached the provider without an acknowledgement.
UPDATE invoice_notice_dispatch SET send_started_at=next_at WHERE phase='claim';
GRANT SELECT(send_started_at),UPDATE(send_started_at) ON invoice_notice_dispatch TO fsm_worker_runtime;

CREATE OR REPLACE FUNCTION fsm.protect_project_billing() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF EXISTS(SELECT FROM project_retainage_entries WHERE tenant_id=OLD.tenant_id AND source_invoice_id=OLD.id)
       OR EXISTS(SELECT FROM project_billing_documents WHERE tenant_id=OLD.tenant_id AND invoice_id=OLD.id AND (released_entry_id IS NOT NULL OR sov_snapshot IS NOT NULL)) THEN
        RAISE EXCEPTION 'Project invoices with posted retainage cannot be voided or reverted';
    END IF;
    RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION fsm.queue_accounting_void() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
 SET search_path=pg_catalog,public,fsm,pg_temp AS $$
BEGIN
 IF NEW.state IN ('void','reverted') AND OLD.state IS DISTINCT FROM NEW.state THEN
   INSERT INTO accounting_sync_items(tenant_id,connection_id,entity_type,local_id,local_version,direction,state,reason)
   SELECT NEW.tenant_id,c.id,'invoice',NEW.id,'void/'||NEW.revision,'outbound','queued','void'
   FROM accounting_connections c WHERE c.tenant_id=NEW.tenant_id AND (
     EXISTS(SELECT FROM accounting_mappings m WHERE m.tenant_id=c.tenant_id AND m.connection_id=c.id AND m.entity_type='invoice' AND m.local_id=NEW.id)
     OR EXISTS(SELECT FROM accounting_sync_items s WHERE s.tenant_id=c.tenant_id AND s.connection_id=c.id AND s.entity_type='invoice' AND s.local_id=NEW.id AND s.direction='outbound'))
   ON CONFLICT DO NOTHING;
 END IF;
 RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION fsm.worker_batch_ready(assignment uuid,batch text) RETURNS boolean
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,public,pg_temp SET fsm.tenant_id='' AS $$
BEGIN
    IF fsm.worker_batch_ready_before_accounting_pull(assignment,batch) THEN RETURN true; END IF;
    IF batch <> 'finance' THEN RETURN false; END IF;
    PERFORM set_config('fsm.tenant_id',assignment::text,true);
    RETURN EXISTS (SELECT FROM field_mention_pushes WHERE tenant_id=assignment AND state IN ('queued','ticket') AND next_attempt<=now())
       OR EXISTS (SELECT FROM accounting_connections
        WHERE tenant_id=assignment AND active AND authorized_by IS NOT NULL AND sync_direction='two_way'
          AND (last_pull_at IS NULL OR last_pull_at<=now()-interval '10 minutes')
          AND (pull_retry_at IS NULL OR pull_retry_at<=now()));
END $$;

CREATE FUNCTION fsm.closed_workspaces_with_cleanup() RETURNS SETOF uuid LANGUAGE sql STABLE SECURITY DEFINER
 SET search_path=pg_catalog,pg_temp AS $$
 SELECT DISTINCT d.tenant_id FROM public.media_object_deletions d JOIN public.tenants t ON t.id=d.tenant_id
 WHERE t.access_state<>'open'
 UNION SELECT e.tenant_id FROM public.data_exports e JOIN public.tenants t ON t.id=e.tenant_id
 WHERE t.access_state<>'open' AND e.resource_kind='workspace' AND e.expires_at<=now() AND EXISTS (SELECT FROM public.portability_files b
   WHERE (b.tenant_id,b.export_id)=(e.tenant_id,e.id)) ORDER BY 1 LIMIT 128
$$;
REVOKE ALL ON FUNCTION fsm.closed_workspaces_with_cleanup() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fsm.closed_workspaces_with_cleanup() TO fsm_worker_runtime;

-- A disputed charge does not identify individual components. Attribute the lost gross
-- proportionately and round once per payment. A complete offline reversal takes precedence.
CREATE FUNCTION fsm.net_payroll_tip(t uuid,pay uuid) RETURNS bigint LANGUAGE sql STABLE
 SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT CASE WHEN EXISTS(SELECT FROM public.offline_payment_reversals o WHERE (o.tenant_id,o.payment_id)=(t,pay)) THEN 0
 ELSE greatest(0,p.tip_minor-coalesce((SELECT sum(r.tip_minor) FROM public.refunds r
 WHERE (r.tenant_id,r.payment_id)=(t,pay) AND r.state='settled'),0)
 - round(p.tip_minor*coalesce((SELECT sum(d.amount_minor) FROM public.payment_disputes d
 WHERE (d.tenant_id,d.payment_id)=(t,pay) AND d.state='lost'),0)/(p.principal_minor::numeric+p.tip_minor))) END::bigint
 FROM public.payments p WHERE t=fsm.tenant_id() AND (p.tenant_id,p.id)=(t,pay)
$$;
REVOKE ALL ON FUNCTION fsm.net_payroll_tip(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fsm.net_payroll_tip(uuid,uuid) TO fsm_app_runtime;

ALTER TABLE payroll_extras DROP CONSTRAINT payroll_extras_kind_check, DROP CONSTRAINT payroll_extras_amount_minor_check,
 ADD CHECK(kind IN ('invoice_tip','tip_adjustment','expense_reimbursement','commission')),
 ADD CHECK(CASE WHEN kind='tip_adjustment' THEN amount_minor<0 ELSE amount_minor>=0 END),
 ADD tip_payment_id uuid,
 ADD FOREIGN KEY(tenant_id,tip_payment_id) REFERENCES payments(tenant_id,id),
 ADD CHECK((kind='tip_adjustment')=(tip_payment_id IS NOT NULL));
CREATE INDEX tip_adjustments_by_payment ON payroll_extras(tenant_id,tip_payment_id) WHERE tip_payment_id IS NOT NULL;

CREATE FUNCTION fsm.adjust_allocated_tip(t uuid,pay uuid) RETURNS void LANGUAGE plpgsql SECURITY DEFINER
 SET search_path=pg_catalog,public,pg_temp SET fsm.tenant_id='' AS $$
DECLARE
 net bigint; recipients int; position int:=0; target bigint; adjustment bigint;
 x record; earned date; period_end date;
BEGIN
 PERFORM set_config('fsm.tenant_id',t::text,true);
 PERFORM 1 FROM payments WHERE tenant_id=t AND id=pay FOR UPDATE;
 SELECT count(*) INTO recipients FROM payroll_extras WHERE tenant_id=t AND kind='invoice_tip' AND source_id=pay;
 IF recipients=0 THEN RETURN; END IF;
 net:=fsm.net_payroll_tip(t,pay);
 FOR x IN SELECT e.* FROM payroll_extras e WHERE e.tenant_id=t AND e.kind='invoice_tip'
   AND e.source_id=pay ORDER BY e.member_id FOR UPDATE LOOP
   target:=net/recipients + (position<net%recipients)::int;
   position:=position+1;
   SELECT x.amount_minor+coalesce(sum(a.amount_minor),0)-target INTO adjustment FROM payroll_extras a
    WHERE a.tenant_id=x.tenant_id AND a.tip_payment_id=pay AND a.member_id=x.member_id;
   IF adjustment<=0 THEN CONTINUE; END IF;
   IF x.pay_period_id IS NULL AND x.paid_at IS NULL THEN
     UPDATE payroll_extras SET amount_minor=amount_minor-adjustment WHERE tenant_id=x.tenant_id AND id=x.id;
   ELSE
     SELECT greatest(x.earned_on,(now() AT TIME ZONE timezone)::date) INTO earned FROM tenants WHERE id=x.tenant_id;
     LOOP
       SELECT ends_on INTO period_end FROM pay_periods WHERE tenant_id=x.tenant_id AND status<>'open'
        AND earned BETWEEN starts_on AND ends_on;
       EXIT WHEN NOT FOUND;
       earned:=period_end+1;
     END LOOP;
     INSERT INTO payroll_extras(tenant_id,member_id,kind,source_id,amount_minor,currency,earned_on,tip_payment_id)
      VALUES(x.tenant_id,x.member_id,'tip_adjustment',gen_random_uuid(),-adjustment,x.currency,earned,pay);
   END IF;
 END LOOP;
 RETURN;
END $$;
REVOKE ALL ON FUNCTION fsm.adjust_allocated_tip(uuid,uuid) FROM PUBLIC;
CREATE FUNCTION fsm.reconcile_payroll_tip() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
 SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 PERFORM fsm.adjust_allocated_tip(NEW.tenant_id,NEW.payment_id);
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION fsm.reconcile_payroll_tip() FROM PUBLIC;
CREATE TRIGGER reconcile_refunded_tip AFTER INSERT OR UPDATE OF state ON refunds FOR EACH ROW
 WHEN (NEW.state='settled' AND NEW.tip_minor>0) EXECUTE FUNCTION fsm.reconcile_payroll_tip();
CREATE TRIGGER reconcile_reversed_tip AFTER INSERT ON offline_payment_reversals FOR EACH ROW EXECUTE FUNCTION fsm.reconcile_payroll_tip();
CREATE TRIGGER reconcile_disputed_tip AFTER INSERT OR UPDATE OF state ON payment_disputes FOR EACH ROW
 WHEN (NEW.state='lost') EXECUTE FUNCTION fsm.reconcile_payroll_tip();

-- Freeze the quote proportion at receipt. Applying or editing a quote later cannot
-- move cash between months or change the tax portion of an earlier receipt.
CREATE TABLE quote_deposit_recognition (
 tenant_id uuid NOT NULL, credit_id uuid NOT NULL,
 quote_net numeric NOT NULL, quote_total numeric NOT NULL CHECK (quote_total>0),
 PRIMARY KEY(tenant_id,credit_id), FOREIGN KEY(tenant_id,credit_id) REFERENCES client_credits(tenant_id,id)
);
ALTER TABLE quote_deposit_recognition ENABLE ROW LEVEL SECURITY;
ALTER TABLE quote_deposit_recognition FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON quote_deposit_recognition AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
CREATE POLICY tenant_access ON quote_deposit_recognition USING(true) WITH CHECK(true);

CREATE FUNCTION fsm.quote_deposit_prices(t uuid,q uuid,receipt_at timestamptz) RETURNS TABLE(total numeric,net numeric)
 LANGUAGE sql STABLE SET search_path=pg_catalog,public,pg_temp AS $$
 WITH RECURSIVE
 -- The signed selection and sealed revision are immutable. A draft uses the same
 -- recommended (or first) tier as the quote editor at the time cash is received.
 document AS (
   SELECT * FROM (
     SELECT 1 priority, r.render_input doc, a.payload evidence, a.total_minor total, a.accepted_at ts
       FROM quote_acceptances a JOIN quote_revisions r USING(tenant_id,quote_id,revision)
       WHERE (a.tenant_id,a.quote_id)=(t,q) AND a.accepted_at<=receipt_at
     UNION ALL SELECT 2,r.render_input,NULL,r.grand_total_minor,r.created_at FROM quote_revisions r
       WHERE (r.tenant_id,r.quote_id)=(t,q) AND r.created_at<=receipt_at
     UNION ALL SELECT 3,jsonb_build_object(
       'globalDiscountBps',h.global_discount_bps,'globalDiscountFixedMinor',h.discount_fixed_minor,
       'discountOrder',d.discount_order,'memberDiscount',h.member_discount,'lines',(
         SELECT jsonb_agg(jsonb_build_object(
           'id',l.id,'quantity',l.quantity,'unitPriceMinor',l.unit_price_minor,'discountBps',l.discount_bps,
           'discountFixedMinor',l.discount_fixed_minor,'taxBps',l.tax_bps,'componentRateUnits',
           CASE WHEN l.uses_document_tax THEN ARRAY(SELECT ((part->>'rate')::numeric*10000000)::int
             FROM jsonb_array_elements(d.effective_rates) part) END) ORDER BY l.position)
         FROM quote_lines l WHERE (l.tenant_id,l.quote_id)=(t,q)
           AND CASE WHEN l.option_id IS NULL THEN NOT l.is_optional OR l.is_selected
                    ELSE l.option_id=(SELECT o.id FROM quote_options o WHERE (o.tenant_id,o.quote_id)=(t,q)
                      ORDER BY o.is_recommended DESC,o.position LIMIT 1) END)),NULL,NULL,h.created_at
       FROM quotes h LEFT JOIN document_tax_overrides d ON (d.tenant_id,d.quote_id)=(h.tenant_id,h.id)
       WHERE (h.tenant_id,h.id)=(t,q)
   ) versions WHERE jsonb_typeof(doc->'lines')='array' ORDER BY priority,ts DESC LIMIT 1
 ), lines AS (
   SELECT row_number() OVER(ORDER BY ord) pos, line->>'id' id,
     round((line->>'quantity')::numeric*(line->>'unitPriceMinor')::numeric) gross,
     coalesce((line->>'discountFixedMinor')::numeric,0) fixed,coalesce((line->>'discountBps')::numeric,0) line_bps,
     coalesce((doc->>'globalDiscountBps')::numeric,0) doc_bps,coalesce((doc->>'globalDiscountFixedMinor')::numeric,0) doc_fixed,
     ARRAY(SELECT value::numeric/10000000 FROM jsonb_array_elements_text(
       CASE WHEN jsonb_typeof(line->'componentRateUnits')='array' THEN line->'componentRateUnits'
            ELSE jsonb_build_array(coalesce((line->>'taxBps')::numeric,0)*1000) END)) rates
   FROM document CROSS JOIN LATERAL jsonb_array_elements(doc->'lines') WITH ORDINALITY l(line,ord)
   WHERE coalesce(evidence->'selectedLineIds' ? (line->>'id'),(line->>'selected')::boolean,true)
 ), member_rules AS (
   SELECT rule,ord FROM document CROSS JOIN LATERAL jsonb_array_elements(nullif(doc->'memberDiscount','null'::jsonb)) WITH ORDINALITY r(rule,ord)
   WHERE coalesce((doc->>'globalDiscountBps')::numeric,0)=0 AND coalesce((doc->>'globalDiscountFixedMinor')::numeric,0)=0
 ), member_allocations(rule,ord,pos,remaining,saving) AS (
   SELECT rule,ord,0::bigint,(rule->>'fixedMinor')::numeric,0::numeric FROM member_rules
   UNION ALL
   SELECT m.rule,m.ord,l.pos,m.remaining-CASE WHEN available>percentage THEN available ELSE 0 END,
     greatest(available,percentage)
   FROM member_allocations m JOIN lines l ON l.pos=m.pos+1
   CROSS JOIN LATERAL (SELECT
     CASE WHEN l.fixed=0 AND l.line_bps=0 AND l.gross>0 AND m.rule->'eligibleIds' ? l.id
       THEN least(l.gross,m.remaining) ELSE 0 END available,
     CASE WHEN l.fixed=0 AND l.line_bps=0 AND l.gross>0
       THEN round(l.gross*coalesce((m.rule->'rates'->>l.id)::numeric,0)/10000) ELSE 0 END percentage) x
 ), best_rule AS (
   SELECT ord FROM member_allocations GROUP BY ord ORDER BY sum(saving) DESC,ord LIMIT 1
 ), discounted AS (
   SELECT l.*,l.gross-CASE WHEN l.fixed>0 THEN l.fixed+round((l.gross-l.fixed)*l.doc_bps/10000)
       ELSE round(greatest(l.gross,0)*(100000000-(10000-l.line_bps)*(10000-l.doc_bps))/100000000) END
       -coalesce(m.saving,0) base,
     CASE WHEN doc->>'discountOrder'='proportional' OR NOT (0<ANY(l.rates)) THEN 0 ELSE 1 END grp
   FROM lines l CROSS JOIN document LEFT JOIN member_allocations m ON m.pos=l.pos AND m.ord=(SELECT ord FROM best_rule)
 ), groups AS (
   SELECT grp,sum(greatest(base,0)) capacity FROM discounted GROUP BY grp
 ), shares AS (
   SELECT l.*,least(g.capacity,greatest(0,l.doc_fixed-coalesce((SELECT sum(a.capacity) FROM groups a WHERE a.grp<g.grp),0))) pot,
     g.capacity
   FROM discounted l JOIN groups g USING(grp)
 ), pennies AS (
   SELECT s.*,coalesce(div(pot*greatest(base,0),nullif(capacity,0)),0) whole,
     row_number() OVER(PARTITION BY grp ORDER BY mod(pot*greatest(base,0),nullif(capacity,0)) DESC,pos) rank
   FROM shares s
 ), priced AS (
   SELECT rates,base-whole-(rank<=pot-sum(whole) OVER(PARTITION BY grp))::int pretax FROM pennies
 ), sums AS (
   SELECT sum(pretax) net,sum(pretax+coalesce((SELECT sum(round(pretax*rate)) FROM unnest(rates) rate),0)) total FROM priced
 )
 SELECT CASE WHEN coalesce(d.total,s.total)>0 THEN coalesce(d.total,s.total) ELSE 1 END,
   CASE WHEN coalesce(d.total,s.total)>0 AND s.net IS NOT NULL THEN s.net ELSE coalesce(nullif(d.total,0),1) END
 FROM sums s LEFT JOIN document d ON true
$$;
REVOKE ALL ON FUNCTION fsm.quote_deposit_prices(uuid,uuid,timestamptz) FROM PUBLIC;
CREATE FUNCTION fsm.capture_quote_deposit_basis() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
 SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
 INSERT INTO quote_deposit_recognition(tenant_id,credit_id,quote_net,quote_total)
 SELECT NEW.tenant_id,NEW.id,p.net,p.total FROM fsm.quote_deposit_prices(NEW.tenant_id,NEW.quote_id,clock_timestamp()) p;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION fsm.capture_quote_deposit_basis() FROM PUBLIC;
CREATE TRIGGER capture_quote_deposit_basis AFTER INSERT ON client_credits FOR EACH ROW
 WHEN (NEW.kind='deposit' AND NEW.quote_id IS NOT NULL AND NEW.payment_id IS NOT NULL)
 EXECUTE FUNCTION fsm.capture_quote_deposit_basis();
INSERT INTO quote_deposit_recognition(tenant_id,credit_id,quote_net,quote_total)
 SELECT c.tenant_id,c.id,p.net,p.total FROM client_credits c JOIN journal_entries j ON(j.tenant_id,j.id)=(c.tenant_id,c.entry_id)
 CROSS JOIN LATERAL fsm.quote_deposit_prices(c.tenant_id,c.quote_id,j.created_at) p
 WHERE c.kind='deposit' AND c.quote_id IS NOT NULL AND c.payment_id IS NOT NULL;

CREATE OR REPLACE FUNCTION fsm.central_financial_basis(sid uuid,uid uuid)
RETURNS TABLE(source_id uuid,source_key text,basis text,business_date date,occurred_at timestamptz,currency text,pretax_minor bigint,tax_minor bigint,state text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 WITH loc AS (SELECT fsm.central_unit_source(sid,uid) id),
 inv AS (
  SELECT i.id,i.tenant_id,i.currency::text currency,i.issued_on,i.issue_entry_id,i.total_minor total,
    i.subtotal_minor-i.discount_minor net,i.tax_minor tax,j.created_at issued_at
  FROM public.invoices i JOIN loc l ON l.id=i.tenant_id JOIN public.journal_entries j ON(j.tenant_id,j.id)=(i.tenant_id,i.issue_entry_id) AND j.posted),
 allocations AS (
  SELECT a.id,a.payment_id,a.invoice_id,a.amount_minor,
    sum(a.amount_minor::numeric) OVER(PARTITION BY a.payment_id ORDER BY a.id) allocation_end,
    p.principal_minor,p.received_at,j.effective_on FROM public.payment_allocations a
    JOIN inv i ON i.tenant_id=a.tenant_id AND i.id=a.invoice_id
    JOIN public.payments p ON(p.tenant_id,p.id)=(a.tenant_id,a.payment_id)
    JOIN public.journal_entries j ON(j.tenant_id,j.id)=(p.tenant_id,p.posted_entry_id) AND j.posted),
 ref AS (
  SELECT md5('refund:'||r.id||'/'||a.id)::uuid id,'refund/'||r.id||'/'||a.id key,a.invoice_id,
    -CASE WHEN r.allocation_id IS NOT NULL THEN r.principal_minor ELSE
       round(r.principal_minor::numeric*a.allocation_end/nullif(a.principal_minor,0))
       -round(r.principal_minor::numeric*(a.allocation_end-a.amount_minor)/nullif(a.principal_minor,0)) END amt,
    j.effective_on AS day,j.created_at ts FROM public.refunds r JOIN loc l ON l.id=r.tenant_id
    JOIN allocations a ON a.payment_id=r.payment_id AND (r.allocation_id IS NULL OR a.id=r.allocation_id)
    JOIN public.journal_entries j ON(j.tenant_id,j.id)=(r.tenant_id,r.entry_id) AND j.posted
    WHERE r.state='settled' AND r.credit_id IS NULL AND r.principal_minor>0),
 credits AS (
  SELECT c.tenant_id,c.id,c.invoice_id,c.amount_minor,c.entry_id,c.release_entry_id,x.payment_id,(x.kind='deposit' AND x.quote_id IS NOT NULL) quote_deposit
  FROM public.credit_applications c JOIN inv i ON i.id=c.invoice_id AND i.tenant_id=c.tenant_id
  JOIN public.client_credits x ON(x.tenant_id,x.id)=(c.tenant_id,c.credit_id)),
 flow AS (
  SELECT a.id,'payment/'||a.id key,a.invoice_id,a.amount_minor::numeric amt,a.effective_on AS day,a.received_at ts,true cash FROM allocations a
  UNION ALL SELECT id,key,invoice_id,amt,day,ts,true FROM ref WHERE amt<>0
  UNION ALL SELECT c.id,'credit/'||c.id,c.invoice_id,c.amount_minor,j.effective_on,j.created_at,c.payment_id IS NOT NULL AND NOT c.quote_deposit
    FROM credits c JOIN public.journal_entries j ON(j.tenant_id,j.id)=(c.tenant_id,c.entry_id) AND j.posted
  UNION ALL SELECT j.id,'release/'||j.id,c.invoice_id,-c.amount_minor,j.effective_on,j.created_at,c.payment_id IS NOT NULL AND NOT c.quote_deposit
    FROM credits c JOIN public.journal_entries j ON(j.tenant_id,j.id)=(c.tenant_id,c.release_entry_id) AND j.posted
  UNION ALL SELECT j.id,'referral/'||j.id,r.invoice_id,
   CASE WHEN j.id=r.journal_id THEN r.amount_minor ELSE -r.amount_minor END,j.effective_on,j.created_at,false
   FROM public.referral_redemptions r JOIN loc l ON l.id=r.tenant_id JOIN public.journal_entries j
    ON j.tenant_id=r.tenant_id AND j.id IN(r.journal_id,r.reversal_journal_id) AND j.posted),
 deposits AS (
  SELECT x.*,j.effective_on,j.created_at,pricing.quote_net,pricing.quote_total
  FROM public.client_credits x JOIN loc l ON l.id=x.tenant_id
  JOIN public.journal_entries j ON(j.tenant_id,j.id)=(x.tenant_id,x.entry_id) AND j.posted
  JOIN public.quote_deposit_recognition pricing ON(pricing.tenant_id,pricing.credit_id)=(x.tenant_id,x.id)
  WHERE x.kind='deposit' AND x.quote_id IS NOT NULL AND x.payment_id IS NOT NULL),
 deposit_flow AS (
  SELECT d.id,'deposit/'||d.id key,d.currency,d.effective_on AS day,d.created_at ts,d.original_minor amount,round(d.original_minor*d.quote_net/d.quote_total)::bigint net FROM deposits d
  UNION ALL SELECT r.id,'deposit-refund/'||r.id,d.currency,j.effective_on,j.created_at,-r.principal_minor,
    (round((d.original_minor-running.total)*d.quote_net/d.quote_total)-round((d.original_minor-running.total+r.principal_minor)*d.quote_net/d.quote_total))::bigint
  FROM deposits d JOIN public.refunds r ON(r.tenant_id,r.credit_id)=(d.tenant_id,d.id) AND r.state='settled' AND r.principal_minor>0
  JOIN public.journal_entries j ON(j.tenant_id,j.id)=(r.tenant_id,r.entry_id) AND j.posted
  CROSS JOIN LATERAL (SELECT sum(x.principal_minor) total FROM public.refunds x JOIN public.journal_entries y
    ON(y.tenant_id,y.id)=(x.tenant_id,x.entry_id) AND y.posted WHERE (x.tenant_id,x.credit_id)=(d.tenant_id,d.id)
    AND x.state='settled' AND (y.effective_on,y.created_at,x.id)<=(j.effective_on,j.created_at,r.id)) running),
 cumulative AS (SELECT e.*,i.currency,i.total,i.net,i.tax,
   sum(e.amt) OVER(PARTITION BY i.id ORDER BY e.day,e.ts,e.id ROWS UNBOUNDED PRECEDING) total_applied,
   sum(CASE WHEN e.cash THEN e.amt ELSE 0 END) OVER(PARTITION BY i.id ORDER BY e.day,e.ts,e.id ROWS UNBOUNDED PRECEDING) cash_applied
   FROM flow e JOIN inv i ON i.id=e.invoice_id WHERE i.total>0),
 applied AS (SELECT a.*,
   round(a.cash_applied*a.net/a.total)-round((a.cash_applied-a.amt)*a.net/a.total) cash_net,
   CASE WHEN a.total_applied>=a.total AND a.total_applied-a.amt<a.total THEN 1
        WHEN a.total_applied<a.total AND a.total_applied-a.amt>=a.total THEN -1 ELSE 0 END crossing
   FROM cumulative a),
 edges AS (SELECT a.*,row_number() OVER(PARTITION BY invoice_id ORDER BY day,ts,id) nth FROM applied a WHERE crossing<>0)
 SELECT i.id,'issued/'||i.id,'issued_invoices',i.issued_on,i.issued_at,i.currency,i.net,i.tax,'issued' FROM inv i
 UNION ALL SELECT j.id,'void/'||j.id,'issued_invoices',j.effective_on,j.created_at,i.currency,-i.net,-i.tax,'void' FROM inv i
   JOIN public.journal_entries j ON(j.tenant_id,j.reversal_of)=(i.tenant_id,i.issue_entry_id) AND j.posted AND j.event_type IN ('invoice.voided','invoice_import_reverted')
 UNION ALL SELECT d.id,d.key,'payments',d.day,d.ts,d.currency,d.net,d.amount-d.net,CASE WHEN d.amount<0 THEN 'refunded' ELSE 'settled' END FROM deposit_flow d
 UNION ALL SELECT a.id,a.key,'payments',a.day,a.ts,a.currency,a.cash_net::bigint,(a.amt-a.cash_net)::bigint,
   CASE WHEN a.amt<0 THEN 'refunded' ELSE 'settled' END FROM applied a WHERE a.cash
 UNION ALL SELECT CASE WHEN e.nth=1 THEN e.invoice_id ELSE md5('paid-edge:'||e.key)::uuid END,
   CASE WHEN e.nth=1 THEN 'paid/'||e.invoice_id ELSE 'paid-edge/'||e.key END,'paid_invoices',e.day,e.ts,e.currency,e.crossing*e.net,e.crossing*e.tax,
   CASE WHEN e.crossing=1 THEN 'paid' ELSE 'reopened' END FROM edges e;
$$;

CREATE INDEX portability_expiry ON data_exports(tenant_id,expires_at,id) WHERE resource_kind='workspace';
CREATE FUNCTION fsm.prune_portability_parts() RETURNS integer LANGUAGE plpgsql SECURITY DEFINER
 SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE removed integer;
BEGIN
 WITH expired AS (SELECT b.tenant_id,b.export_id,b.part FROM portability_files b JOIN data_exports e
   ON(e.tenant_id,e.id)=(b.tenant_id,b.export_id) WHERE e.resource_kind='workspace' AND e.expires_at<=now() AND b.tenant_id=fsm.tenant_id()
   ORDER BY e.expires_at,b.export_id,b.part LIMIT 128 FOR UPDATE OF b SKIP LOCKED)
 DELETE FROM portability_files b USING expired x WHERE (b.tenant_id,b.export_id,b.part)=(x.tenant_id,x.export_id,x.part);
 GET DIAGNOSTICS removed=ROW_COUNT;
 RETURN removed;
END $$;
REVOKE ALL ON FUNCTION fsm.prune_portability_parts() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fsm.prune_portability_parts() TO fsm_worker_runtime;

-- Reconcile tips allocated before this migration as well as future provider settlements.
DO $$
DECLARE p record;
BEGIN
 FOR p IN SELECT DISTINCT x.tenant_id,x.source_id FROM payroll_extras x WHERE x.kind='invoice_tip' AND (
   EXISTS (SELECT FROM refunds r WHERE (r.tenant_id,r.payment_id)=(x.tenant_id,x.source_id) AND r.state='settled' AND r.tip_minor>0)
   OR EXISTS (SELECT FROM payment_disputes d WHERE (d.tenant_id,d.payment_id)=(x.tenant_id,x.source_id) AND d.state='lost')
   OR EXISTS (SELECT FROM offline_payment_reversals o WHERE (o.tenant_id,o.payment_id)=(x.tenant_id,x.source_id))) LOOP
   PERFORM fsm.adjust_allocated_tip(p.tenant_id,p.source_id);
 END LOOP;
END $$;
