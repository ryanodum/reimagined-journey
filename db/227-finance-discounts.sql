ALTER TABLE quote_lines DROP CONSTRAINT quote_lines_unit_price_minor_check;
ALTER TABLE quote_lines ADD COLUMN discount_fixed_minor bigint NOT NULL DEFAULT 0
 CHECK (discount_fixed_minor>=0 AND (discount_fixed_minor=0 OR discount_bps=0));
ALTER TABLE quotes ADD COLUMN discount_fixed_minor bigint NOT NULL DEFAULT 0
 CHECK (discount_fixed_minor>=0 AND (discount_fixed_minor=0 OR global_discount_bps=0));
ALTER TABLE job_lines ADD COLUMN discount_fixed_minor bigint NOT NULL DEFAULT 0
 CHECK (discount_fixed_minor>=0 AND (discount_fixed_minor=0 OR coalesce(quote_line_discount_bps,0)=0));
ALTER TABLE jobs ADD COLUMN discount_fixed_minor bigint NOT NULL DEFAULT 0
 CHECK (discount_fixed_minor>=0 AND (discount_fixed_minor=0 OR coalesce(quote_discount_bps,0)=0));
GRANT SELECT(discount_fixed_minor) ON jobs,job_lines TO fsm_worker_runtime;
-- Expose the pre-tax valuation of each job line using the same rounding and stable
-- allocation as the signed proposal. Consumers include visits, costing and invoices.
CREATE FUNCTION fsm.job_pricing_lines(t uuid,j uuid)
 RETURNS TABLE(id uuid,gross bigint,discount bigint,cost bigint) LANGUAGE sql STABLE SECURITY INVOKER AS $$
 WITH lines AS (
  SELECT l.id,l.position,round(l.quantity*l.unit_price_minor) g,round(l.quantity*l.unit_cost_minor) c,
    coalesce(l.quote_line_discount_bps,0) lb,l.discount_fixed_minor lf,
    coalesce(job.quote_discount_bps,0) gb,job.discount_fixed_minor gf,
    CASE WHEN d.discount_order='proportional' THEN 0
      WHEN coalesce(l.quote_line_tax_bps,0)>0 OR (l.quote_line_tax_bps IS NULL AND l.tax_code IS NOT NULL AND
      lower(l.tax_code) NOT IN('exempt','nontaxable','none') AND EXISTS(SELECT FROM jsonb_array_elements(d.effective_rates) tax WHERE (tax->>'rate')::numeric>0)) THEN 1 ELSE 0 END grp
  FROM job_lines l JOIN jobs job ON(job.tenant_id,job.id)=(l.tenant_id,l.job_id)
  LEFT JOIN document_tax_overrides d ON(d.tenant_id,d.job_id)=(job.tenant_id,job.id)
  WHERE l.tenant_id=t AND l.job_id=j
 ), applied AS (
  SELECT *,CASE WHEN g<=0 THEN 0 WHEN lf>0 THEN lf+round((g-lf)*gb/10000)
    ELSE round(g*(100000000-(10000-lb)::numeric*(10000-gb))/100000000) END ld FROM lines
 ), weights AS (
  SELECT *,greatest(g-ld,0) w FROM applied
 ), amounts AS (
  SELECT *,sum(w) OVER(PARTITION BY grp) gtotal,coalesce(sum(w) FILTER(WHERE grp=0) OVER(),0) exempt FROM weights
 ), shares AS (
  SELECT *,least(gtotal,greatest(gf-CASE WHEN grp=0 THEN 0 ELSE exempt END,0)) target FROM amounts
 ), floors AS (
  SELECT *,coalesce(floor(target*w/nullif(gtotal,0)),0) base,coalesce(mod(target*w,nullif(gtotal,0)),0) frac FROM shares
 ), allocation AS (
  SELECT *,sum(base) OVER(PARTITION BY grp) bases,row_number() OVER(PARTITION BY grp ORDER BY frac DESC,position,id) rk FROM floors
 ) SELECT id,g::bigint,(ld+base+CASE WHEN rk<=target-bases THEN 1 ELSE 0 END)::bigint,c::bigint FROM allocation
$$;
REVOKE ALL ON FUNCTION fsm.job_pricing_lines(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fsm.job_pricing_lines(uuid,uuid) TO fsm_app_runtime,fsm_worker_runtime;
GRANT UPDATE(quote_discount_bps,discount_fixed_minor) ON jobs TO fsm_app_runtime;
GRANT UPDATE(quote_line_discount_bps,discount_fixed_minor) ON job_lines TO fsm_app_runtime;
