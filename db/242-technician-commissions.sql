CREATE TABLE commission_rules (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    name text NOT NULL,
    mode text NOT NULL CHECK(mode IN ('flat','percent_revenue','percent_gross_profit','tiered','spiff')),
    trigger_event text NOT NULL DEFAULT 'job_completed' CHECK(trigger_event IN ('job_completed','invoice_paid')),
    applies_to_member_id uuid,
    applies_to_role_key text CHECK(applies_to_role_key IN ('owner','admin','manager','crew_lead','senior_field_crew','field_crew')),
    applies_to_category_id uuid,
    applies_to_catalog_item_id uuid,
    flat_amount_minor bigint CHECK(flat_amount_minor>=0),
    rate_bps integer CHECK(rate_bps BETWEEN 0 AND 10000),
    split_mode text NOT NULL DEFAULT 'equal' CHECK(split_mode IN ('equal','assigned_only','salesperson')),
    active boolean NOT NULL DEFAULT true,
    priority integer NOT NULL DEFAULT 100,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY(tenant_id,id),
    UNIQUE(tenant_id,name),
    FOREIGN KEY(tenant_id,applies_to_member_id) REFERENCES members(tenant_id,id),
    FOREIGN KEY(tenant_id,applies_to_category_id) REFERENCES catalog_categories(tenant_id,id),
    FOREIGN KEY(tenant_id,applies_to_catalog_item_id) REFERENCES catalog_items(tenant_id,id),
    CHECK(mode NOT IN ('flat','spiff') OR flat_amount_minor IS NOT NULL),
    CHECK(mode NOT LIKE 'percent_%' OR rate_bps IS NOT NULL),
    CHECK(mode<>'spiff' OR coalesce(applies_to_catalog_item_id,applies_to_category_id) IS NOT NULL)
);

CREATE TABLE commission_tiers (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    rule_id uuid NOT NULL,
    position smallint NOT NULL CHECK(position>=1),
    min_amount_minor bigint NOT NULL CHECK(min_amount_minor>=0),
    max_amount_minor bigint CHECK(max_amount_minor>min_amount_minor),
    rate_bps integer NOT NULL CHECK(rate_bps BETWEEN 0 AND 10000),
    PRIMARY KEY(tenant_id,id),
    UNIQUE(tenant_id,rule_id,position),
    FOREIGN KEY(tenant_id,rule_id) REFERENCES commission_rules(tenant_id,id) ON DELETE CASCADE
);

CREATE TABLE commission_entries (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    rule_id uuid NOT NULL,
    member_id uuid NOT NULL,
    job_id uuid,
    invoice_id uuid,
    payment_id uuid,
    currency char(3) NOT NULL,
    basis_amount_minor bigint NOT NULL,
    commission_amount_minor bigint NOT NULL CHECK(commission_amount_minor>=0),
    calculation_detail jsonb NOT NULL,
    earned_on date NOT NULL,
    status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','paid','void')),
    pay_period_id uuid,
    paid_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY(tenant_id,id),
    FOREIGN KEY(tenant_id,rule_id) REFERENCES commission_rules(tenant_id,id),
    FOREIGN KEY(tenant_id,member_id) REFERENCES members(tenant_id,id),
    FOREIGN KEY(tenant_id,job_id) REFERENCES jobs(tenant_id,id),
    FOREIGN KEY(tenant_id,invoice_id) REFERENCES invoices(tenant_id,id),
    FOREIGN KEY(tenant_id,payment_id) REFERENCES payments(tenant_id,id),
    FOREIGN KEY(tenant_id,pay_period_id) REFERENCES pay_periods(tenant_id,id),
    CHECK(coalesce(job_id,invoice_id) IS NOT NULL),
    CHECK((status='paid')=(paid_at IS NOT NULL AND pay_period_id IS NOT NULL))
);

CREATE UNIQUE INDEX commission_earned_once ON commission_entries(tenant_id,rule_id,member_id,job_id,invoice_id) NULLS NOT DISTINCT WHERE status<>'void';
CREATE TRIGGER guard_paid_commission BEFORE UPDATE OR DELETE ON commission_entries FOR EACH ROW EXECUTE FUNCTION field_block_paid_edit();
ALTER TABLE payroll_extras DROP CONSTRAINT payroll_extras_kind_check, ADD CHECK(kind IN ('invoice_tip','expense_reimbursement','commission'));
-- Voiding an approved commission can retract only its unpaid, unassigned payroll extra.
CREATE FUNCTION fsm.retract_commission_extra(entry uuid) RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 DELETE FROM public.payroll_extras WHERE tenant_id=fsm.tenant_id() AND kind='commission' AND source_id=entry AND paid_at IS NULL AND pay_period_id IS NULL
$$;
REVOKE ALL ON FUNCTION fsm.retract_commission_extra(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fsm.retract_commission_extra(uuid) TO fsm_app_runtime;
ALTER TABLE members ADD COLUMN technician_bio text, ADD COLUMN avatar_asset_id uuid, ADD COLUMN avatar_preview bytea, ADD FOREIGN KEY(tenant_id,avatar_asset_id) REFERENCES media_assets(tenant_id,id);
GRANT SELECT(technician_bio,avatar_asset_id,avatar_preview),UPDATE(technician_bio,avatar_asset_id,avatar_preview) ON members TO fsm_app_runtime;
ALTER TABLE invoice_lines ADD COLUMN catalog_item_id uuid, ADD FOREIGN KEY(tenant_id,catalog_item_id) REFERENCES catalog_items(tenant_id,id);
GRANT INSERT(catalog_item_id),SELECT(catalog_item_id) ON invoice_lines TO fsm_worker_runtime,fsm_app_runtime;

ALTER TABLE commission_rules ENABLE ROW LEVEL SECURITY;
ALTER TABLE commission_rules FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON commission_rules AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
CREATE POLICY tenant_access ON commission_rules USING(true) WITH CHECK(true);
ALTER TABLE commission_tiers ENABLE ROW LEVEL SECURITY;
ALTER TABLE commission_tiers FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON commission_tiers AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
CREATE POLICY tenant_access ON commission_tiers USING(true) WITH CHECK(true);
ALTER TABLE commission_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE commission_entries FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON commission_entries AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
CREATE POLICY tenant_access ON commission_entries USING(true) WITH CHECK(true);
GRANT SELECT,INSERT,UPDATE,DELETE ON commission_rules,commission_tiers,commission_entries TO fsm_app_runtime;
GRANT SELECT ON commission_rules,commission_tiers TO fsm_worker_runtime;
GRANT SELECT,INSERT ON commission_entries TO fsm_worker_runtime;

-- Both automatic settlement and a staff recalculation use the same, transaction-local valuation.
CREATE FUNCTION fsm.earn_commissions(t uuid, job uuid, invoice uuid, earned date)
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

CREATE FUNCTION fsm.commission_on_transition() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE job_event boolean := TG_TABLE_NAME='jobs'; earned date;
BEGIN
  IF EXISTS(SELECT FROM commission_rules WHERE tenant_id=NEW.tenant_id AND active
      AND trigger_event=CASE WHEN job_event THEN 'job_completed' ELSE 'invoice_paid' END) THEN
    SELECT (now() AT TIME ZONE timezone)::date INTO earned FROM tenants WHERE id=NEW.tenant_id;
    PERFORM fsm.earn_commissions(NEW.tenant_id,CASE WHEN job_event THEN NEW.id END,CASE WHEN NOT job_event THEN NEW.id END,earned);
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION fsm.commission_on_transition() FROM PUBLIC;
CREATE TRIGGER job_commission AFTER UPDATE OF status ON jobs FOR EACH ROW
 WHEN (NEW.status IS DISTINCT FROM OLD.status AND (NEW.status='closed' OR NEW.kind='one_off' AND NEW.status='requires_invoicing'))
 EXECUTE FUNCTION fsm.commission_on_transition();
CREATE TRIGGER paid_invoice_commission AFTER UPDATE OF state ON invoices FOR EACH ROW
 WHEN (NEW.state='paid' AND OLD.state<>'paid') EXECUTE FUNCTION fsm.commission_on_transition();

-- Keep all expiration, installation, visit revision, assignment and vehicle freshness checks in live_arrival.
CREATE FUNCTION fsm.arrival_status(token bytea) RETURNS TABLE(latitude float8,longitude float8,motion text,"observedAt" timestamptz,
 "expiresAt" timestamptz,"etaMinutes" integer,technician jsonb,destination jsonb,"arrivalWindowMinutes" integer,"scheduledStart" timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
 SELECT live.*,jsonb_build_object('displayName',m.display_name,'bio',m.technician_bio,'photoRef',asset.id,
   'avatarUrl',CASE WHEN asset.id IS NOT NULL AND m.avatar_preview IS NOT NULL THEN 'data:image/jpeg;base64,'||replace(encode(m.avatar_preview,'base64'),E'\n','') END),
   CASE WHEN p.location IS NOT NULL THEN jsonb_build_object('latitude',ST_Y(p.location::geometry),'longitude',ST_X(p.location::geometry)) END,
   coalesce(j.arrival_window_minutes,fs.arrival_window_minutes),s.starts_at
 FROM fsm.live_arrival(token) live JOIN provider_arrival_shares a ON a.token_digest=token
 JOIN members m ON(m.tenant_id,m.id)=(a.tenant_id,a.member_id) AND m.state='active'
 JOIN visits v ON(v.tenant_id,v.id)=(a.tenant_id,a.visit_id) JOIN jobs j ON(j.tenant_id,j.id)=(v.tenant_id,v.job_id)
 JOIN schedule_items s ON(s.tenant_id,s.id)=(v.tenant_id,v.schedule_item_id)
 JOIN properties p ON(p.tenant_id,p.id)=(j.tenant_id,j.property_id)
 LEFT JOIN field_settings fs ON fs.tenant_id=a.tenant_id
 LEFT JOIN media_assets asset ON(asset.tenant_id,asset.id)=(m.tenant_id,m.avatar_asset_id) AND asset.scan_state='ready' AND asset.mime_type IN ('image/png','image/jpeg','image/webp')

$$;
REVOKE ALL ON FUNCTION fsm.arrival_status(bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fsm.arrival_status(bytea) TO fsm_app_runtime;
