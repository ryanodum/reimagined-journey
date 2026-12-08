ALTER TABLE job_change_orders
  ADD COLUMN signature_method text CHECK (signature_method IN ('typed','drawn')),
  ADD COLUMN signature_svg_path text,
  ADD CHECK ((signature_method IS NOT DISTINCT FROM 'drawn') = (signature_svg_path IS NOT NULL));

ALTER TABLE quote_deliveries ADD COLUMN deposit_link boolean NOT NULL DEFAULT false;

CREATE FUNCTION fsm.guard_quote_delivery_message() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.customer_message IS DISTINCT FROM OLD.customer_message
     AND (OLD.customer_message IS NOT NULL OR OLD.delivery_state <> 'queued') THEN
    RAISE EXCEPTION 'A quote delivery message cannot be changed.' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION fsm.guard_quote_delivery_message() FROM PUBLIC;
CREATE TRIGGER guard_quote_delivery_message BEFORE UPDATE OF customer_message ON quote_deliveries
  FOR EACH ROW EXECUTE FUNCTION fsm.guard_quote_delivery_message();

CREATE OR REPLACE FUNCTION fsm.earn_commissions(t uuid, job uuid, invoice uuid, earned date)
RETURNS integer LANGUAGE sql VOLATILE SECURITY INVOKER SET search_path=pg_catalog,public,pg_temp AS $$
 WITH subject AS (
   SELECT j.currency,coalesce(q.salesperson_id,j.salesperson_id) seller
   FROM jobs j LEFT JOIN quotes q ON(q.tenant_id,q.id)=(j.tenant_id,j.quote_id)
   WHERE j.tenant_id=t AND j.id=job AND invoice IS NULL AND (j.status='closed' OR j.kind='one_off' AND j.status='requires_invoicing')
   UNION ALL SELECT i.currency,i.salesperson_id FROM invoices i WHERE i.tenant_id=t AND i.id=invoice AND job IS NULL AND i.state='paid'
 ), source_jobs AS MATERIALIZED (
   SELECT job AS id WHERE job IS NOT NULL UNION SELECT job_id FROM invoice_sources WHERE tenant_id=t AND invoice_id=invoice
   UNION SELECT job_id FROM invoice_lines WHERE tenant_id=t AND invoice_id=invoice AND job_id IS NOT NULL
 ), workers AS (
   SELECT DISTINCT a.member_id FROM source_jobs j JOIN visits v ON v.tenant_id=t AND v.job_id=j.id
   JOIN schedule_assignments a ON(a.tenant_id,a.schedule_item_id)=(v.tenant_id,v.schedule_item_id)
 ), technicians AS (
   SELECT member_id FROM workers UNION SELECT m.member_id FROM source_jobs j JOIN job_team_members m
   ON m.tenant_id=t AND m.job_id=j.id WHERE NOT EXISTS(SELECT FROM workers)
 ), lines AS MATERIALIZED (
   SELECT job job_id,l.catalog_item_id,l.quantity,(p.gross-p.discount) revenue,p.cost material FROM job_lines l
   JOIN fsm.job_pricing_lines(t,job) p ON p.id=l.id WHERE l.tenant_id=t AND l.job_id=job
   UNION ALL SELECT coalesce(l.job_id,(SELECT min(id::text)::uuid FROM source_jobs HAVING count(*)=1)),
     l.catalog_item_id,l.quantity,l.net_minor,round(l.quantity*coalesce(l.unit_cost_minor,0))::bigint
     FROM invoice_lines l WHERE l.tenant_id=t AND l.invoice_id=invoice
   UNION ALL SELECT j.id,m.catalog_item_id,0,0,round(-m.quantity_delta*m.unit_cost_minor)::bigint
     FROM source_jobs j JOIN public.inventory_movements m ON m.tenant_id=t AND m.job_id=j.id
     JOIN public.tenants n ON n.id=t
     WHERE m.cost_only AND m.created_at < (earned+1)::timestamp AT TIME ZONE n.timezone
 ), overhead AS MATERIALIZED (
   SELECT j.id,coalesce(p.revenue,(SELECT sum(gross-discount) FROM fsm.job_pricing_lines(t,j.id)),0) job_revenue,
     coalesce(p.labor,(SELECT round(sum(extract(epoch FROM least(e.ended_at,cutoff)-e.started_at)*e.frozen_hourly_minor/3600))
       FROM time_entries e WHERE e.tenant_id=t AND e.job_id=j.id AND e.is_payable AND e.ended_at IS NOT NULL AND e.started_at<cutoff),0) labor,
     coalesce(p.expenses,(SELECT sum(amount_minor) FROM expenses WHERE tenant_id=t AND job_id=j.id AND expense_on<=earned),0) expenses
   FROM source_jobs j JOIN tenants a ON a.id=t
   CROSS JOIN LATERAL (SELECT (earned+1)::timestamp AT TIME ZONE a.timezone cutoff) d
   LEFT JOIN LATERAL fsm.one_off_profit(t,j.id,earned) p ON true
 ), rules AS (
   SELECT r.*,s.currency,s.seller FROM commission_rules r CROSS JOIN subject s WHERE r.tenant_id=t AND r.active
     AND r.trigger_event=CASE WHEN invoice IS NULL THEN 'job_completed' ELSE 'invoice_paid' END
 ), amounts AS (
   SELECT r.*,a.revenue,a.material,a.quantity,a.labor,a.expenses FROM rules r CROSS JOIN LATERAL (
     SELECT coalesce(sum(g.revenue),0) revenue,coalesce(sum(g.material),0) material,coalesce(sum(g.quantity),0) quantity,
       round(coalesce(sum(h.labor*w.share),0)) labor,round(coalesce(sum(h.expenses*w.share),0)) expenses
     FROM (SELECT l.job_id,sum(l.revenue) revenue,sum(l.material) material,sum(l.quantity) quantity FROM lines l
       LEFT JOIN catalog_items c ON c.tenant_id=t AND c.id=l.catalog_item_id
       WHERE (r.applies_to_catalog_item_id IS NULL OR l.catalog_item_id=r.applies_to_catalog_item_id)
         AND (r.applies_to_category_id IS NULL OR c.category_id=r.applies_to_category_id) GROUP BY l.job_id) g
     LEFT JOIN overhead h ON h.id=g.job_id
     CROSS JOIN LATERAL (SELECT CASE WHEN job IS NOT NULL AND r.applies_to_catalog_item_id IS NULL AND r.applies_to_category_id IS NULL THEN 1
       ELSE least(1,greatest(0,g.revenue/nullif(h.job_revenue,0))) END share) w
   ) a WHERE a.quantity>0 OR (r.applies_to_catalog_item_id IS NULL AND r.applies_to_category_id IS NULL)
 ), valued AS (
   SELECT a.*,b.basis,round(CASE mode WHEN 'flat' THEN flat_amount_minor WHEN 'spiff' THEN flat_amount_minor*quantity
     WHEN 'tiered' THEN coalesce((SELECT sum(greatest(0,least(b.basis,coalesce(k.max_amount_minor,b.basis))-k.min_amount_minor)*k.rate_bps/10000)
       FROM commission_tiers k WHERE k.tenant_id=t AND k.rule_id=a.id),0) ELSE b.basis*rate_bps/10000 END)::bigint total
   FROM amounts a CROSS JOIN LATERAL (SELECT greatest(0,CASE WHEN mode='percent_gross_profit' THEN revenue-material-labor-expenses ELSE revenue END) basis) b
 ), shares AS (
   SELECT v.*,m.id recipient,row_number() OVER(PARTITION BY v.id ORDER BY m.id) ordinal,count(*) OVER(PARTITION BY v.id) recipients
   FROM valued v JOIN members m ON m.tenant_id=t
     AND (CASE WHEN v.split_mode='salesperson' THEN m.id=v.seller ELSE m.id IN(SELECT member_id FROM technicians) END)
     AND (v.applies_to_member_id IS NULL OR v.applies_to_member_id=m.id) AND (v.applies_to_role_key IS NULL OR v.applies_to_role_key=m.role_key)
 ), earned_entries AS (
   INSERT INTO commission_entries(tenant_id,rule_id,member_id,job_id,invoice_id,payment_id,currency,basis_amount_minor,commission_amount_minor,calculation_detail,earned_on)
   SELECT t,id,recipient,job,invoice,(SELECT p.id FROM payment_allocations pa JOIN payments p ON(p.tenant_id,p.id)=(pa.tenant_id,pa.payment_id)
       WHERE pa.tenant_id=t AND pa.invoice_id=invoice ORDER BY p.received_at DESC,p.id LIMIT 1),currency,basis,
     CASE WHEN split_mode='equal' THEN total/recipients+CASE WHEN ordinal<=total%recipients THEN 1 ELSE 0 END ELSE total END,
     jsonb_build_object('mode',mode,'revenueMinor',revenue::text,'materialMinor',material::text,'laborMinor',labor::text,
       'expensesMinor',expenses::text,'quantity',quantity::text,'recipients',recipients,'splitMode',split_mode),earned
   FROM shares ON CONFLICT DO NOTHING RETURNING id
 ) SELECT count(*)::integer FROM earned_entries
$$;
REVOKE ALL ON FUNCTION fsm.earn_commissions(uuid,uuid,uuid,date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fsm.earn_commissions(uuid,uuid,uuid,date) TO fsm_app_runtime;
