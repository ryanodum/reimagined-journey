import type { PoolClient } from 'pg';
import { grantedScope } from '../../policy/src/facts.ts';
import {
  access,
  bad,
  command,
  config,
  deny,
  day,
  id,
  lost,
  note,
  tenantTarget,
  type WorkContext,
} from './workforce-access.ts';

type RecordKind = 'client' | 'quote' | 'job' | 'invoice' | 'member';
type UnitInput = {
  commandId: string;
  id?: string;
  code: string;
  name: string;
  divisionKind?: string;
  glClassCode?: string;
  phoneNumberId?: string;
  defaultWarehouseId?: string;
  monthlyRevenueGoalMinor?: string;
  currency?: string;
  active?: boolean;
};
const columns = `id,code,name,division_kind "divisionKind",gl_class_code "glClassCode",phone_number_id "phoneNumberId",
  default_warehouse_id "defaultWarehouseId",monthly_revenue_goal_minor::text "monthlyRevenueGoalMinor",currency,active`;
export async function listBusinessUnits(db: PoolClient, c: WorkContext) {
  access(c, 'OPS001', tenantTarget(c), 'read', 'businessUnits');
  return (
    await db.query('SELECT ' + columns + ' FROM business_units WHERE tenant_id=$1 ORDER BY active DESC,name,id', [
      c.actor.tenantId,
    ])
  ).rows;
}
export async function saveBusinessUnit(db: PoolClient, c: WorkContext, i: UnitInput) {
  access(c, 'OPS001', tenantTarget(c), 'write', 'configureBusinessUnits');
  const name = note(i.name, 160),
    code = note(i.code, 60),
    kind = i.divisionKind ?? 'service',
    goal = i.monthlyRevenueGoalMinor ?? '0';
  if (
    !name ||
    !code ||
    !['service', 'install', 'maintenance', 'commercial', 'other'].includes(kind) ||
    !/^\d{1,18}$/.test(goal)
  )
    bad('Supply a division code, name, kind and nonnegative revenue goal.');
  return command(db, c, 'division.save', i, async () => {
    const t = c.actor.tenantId,
      currency = i.currency ?? (await config(db, t)).currency;
    if (!/^[A-Z]{3}$/.test(currency)) bad('Use a three-letter currency code.');
    if (
      i.defaultWarehouseId &&
      !(
        await db.query("SELECT FROM inventory_locations WHERE tenant_id=$1 AND id=$2 AND kind='warehouse'", [
          t,
          id(i.defaultWarehouseId),
        ])
      ).rowCount
    )
      bad('Select a warehouse in this workspace.');
    const args = [
      t,
      id(i.id ?? i.commandId),
      code,
      name,
      kind,
      note(i.glClassCode, 80) || null,
      i.phoneNumberId && id(i.phoneNumberId),
      i.defaultWarehouseId || null,
      goal,
      currency,
      i.active ?? true,
    ];
    const sql = i.id
      ? `UPDATE business_units SET code=$3,name=$4,division_kind=$5,gl_class_code=$6,phone_number_id=$7,
      default_warehouse_id=$8,monthly_revenue_goal_minor=$9,currency=$10,active=$11,updated_at=now() WHERE tenant_id=$1 AND id=$2`
      : `INSERT INTO business_units(tenant_id,id,code,name,division_kind,gl_class_code,phone_number_id,default_warehouse_id,
        monthly_revenue_goal_minor,currency,active) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`;
    return (await db.query(sql + ' RETURNING id', args)).rows[0] ?? lost('Division unavailable.');
  });
}
export async function archiveBusinessUnit(db: PoolClient, c: WorkContext, i: { commandId: string; id: string }) {
  access(c, 'OPS001', tenantTarget(c), 'write', 'configureBusinessUnits');
  return command(
    db,
    c,
    'division.archive',
    i,
    async () =>
      (
        await db.query(
          'UPDATE business_units SET active=false,updated_at=now() WHERE tenant_id=$1 AND id=$2 RETURNING id',
          [c.actor.tenantId, id(i.id)],
        )
      ).rows[0] ?? lost('Division unavailable.'),
  );
}
export async function assignRecordBusinessUnit(
  db: PoolClient,
  c: WorkContext,
  i: {
    commandId: string;
    recordKind: RecordKind;
    recordId: string;
    businessUnitId?: string | null;
    zoneLabel?: string;
  },
) {
  access(c, 'OPS001', tenantTarget(c), 'write', 'configureBusinessUnits');
  const tables = { client: 'clients', quote: 'quotes', job: 'jobs', invoice: 'invoices', member: 'members' };
  if (!Object.hasOwn(tables, i.recordKind) || (i.zoneLabel != null && i.recordKind !== 'job'))
    bad('Select a supported record.');
  return command(db, c, 'division.assign', i, async () => {
    const t = c.actor.tenantId,
      unit = i.businessUnitId && id(i.businessUnitId);
    if (
      unit &&
      !(await db.query('SELECT FROM business_units WHERE tenant_id=$1 AND id=$2 AND active', [t, unit])).rowCount
    )
      return lost('Active division unavailable.');
    const args = [t, id(i.recordId), unit ?? null];
    let set = 'business_unit_id=$3';
    if (i.zoneLabel != null) {
      set += ',dispatch_zone_label=$4';
      args.push(note(i.zoneLabel, 100) || 'default');
    }
    return (
      (
        await db.query(
          'UPDATE ' + tables[i.recordKind] + ' SET ' + set + ' WHERE tenant_id=$1 AND id=$2 RETURNING id',
          args,
        )
      ).rows[0] ?? lost('Record unavailable.')
    );
  });
}

// Inclusive tenant-local dates. Each touched calendar month contributes one monthly goal.
// Sales and material snapshots follow the posting date, including a later-period void.
export async function divisionalPnlReport(
  db: PoolClient,
  c: WorkContext,
  i: { startDate: string; endDate: string; businessUnitId?: string },
) {
  access(c, 'OPS001', tenantTarget(c), 'read', 'divisionalPnl');
  const start = day(i.startDate),
    end = day(i.endDate);
  if (end < start) bad('The report end must follow its start.');
  const costs =
    ['owner', 'admin'].includes(c.policy.principal.role ?? '') &&
    grantedScope(c.policy.grants, 'margin', 'read') === 'all';
  const { timezone } = await config(db, c.actor.tenantId);
  return (
    await db.query(
      `WITH units AS (
    SELECT id,name,currency,monthly_revenue_goal_minor FROM business_units WHERE tenant_id=$1 AND ($4::uuid IS NULL OR id=$4)
    UNION ALL SELECT NULL::uuid,'Unassigned',currency,NULL FROM tenants WHERE id=$1 AND $4 IS NULL
  ), postings AS (
    SELECT i.id invoice,i.business_unit_id unit,i.currency,e.id entry,CASE WHEN e.id=i.issue_entry_id THEN 1 ELSE -1 END sign
      ,e.id=i.issue_entry_id AND NOT EXISTS (SELECT FROM journal_entries rev WHERE rev.tenant_id=i.tenant_id
        AND rev.reversal_of=e.id AND rev.posted AND rev.effective_on<=$3) current_ticket
    FROM invoices i JOIN journal_entries e ON e.tenant_id=i.tenant_id AND (e.id=i.issue_entry_id OR e.reversal_of=i.issue_entry_id)
    WHERE i.tenant_id=$1 AND e.posted AND e.effective_on BETWEEN $2 AND $3
  ), sales AS (
    SELECT coalesce(p.unit,j.business_unit_id) unit,p.currency,sum(l.credit_minor-l.debit_minor) revenue,
      count(DISTINCT p.invoice) FILTER(WHERE p.current_ticket) tickets,
      sum(l.credit_minor-l.debit_minor) FILTER(WHERE p.current_ticket) issued
    FROM postings p JOIN journal_lines l ON l.tenant_id=$1 AND l.entry_id=p.entry
    JOIN chart_accounts a ON a.tenant_id=$1 AND a.id=l.account_id AND a.control_role IN ('sales_revenue','sales_discounts')
    LEFT JOIN jobs j ON j.tenant_id=$1 AND j.id=l.job_id GROUP BY 1,2
  ), cash_events AS (
    SELECT a.invoice_id,a.amount_minor amount,a.entry_id FROM payment_allocations a WHERE a.tenant_id=$1
    UNION ALL SELECT a.invoice_id,a.amount_minor,a.entry_id FROM credit_applications a JOIN client_credits cr
      ON (cr.tenant_id,cr.id)=(a.tenant_id,a.credit_id) WHERE a.tenant_id=$1 AND cr.payment_id IS NOT NULL
    UNION ALL SELECT a.invoice_id,-a.amount_minor,a.release_entry_id FROM credit_applications a JOIN client_credits cr
      ON (cr.tenant_id,cr.id)=(a.tenant_id,a.credit_id) WHERE a.tenant_id=$1 AND cr.payment_id IS NOT NULL AND a.release_entry_id IS NOT NULL
    UNION ALL SELECT a.invoice_id,-r.principal_minor,r.entry_id FROM refunds r JOIN payment_allocations a
      ON (a.tenant_id,a.id)=(r.tenant_id,r.allocation_id) WHERE r.tenant_id=$1 AND r.state='settled'
  ), receipts AS (
    SELECT i.id,i.business_unit_id unit,i.currency,sum(c.amount) amount FROM cash_events c
    JOIN invoices i ON i.tenant_id=$1 AND i.id=c.invoice_id JOIN journal_entries e ON e.tenant_id=$1 AND e.id=c.entry_id
    WHERE e.posted AND e.effective_on BETWEEN $2 AND $3 GROUP BY i.tenant_id,i.id
  ), cash AS (
    SELECT unit,currency,sum(amount) collected FROM (
      SELECT unit,currency,amount FROM receipts WHERE unit IS NOT NULL
      UNION ALL
      SELECT s.unit,r.currency,
        round(r.amount*s.running/nullif(s.total,0))-round(r.amount*(s.running-s.weight)/nullif(s.total,0))
      FROM receipts r CROSS JOIN LATERAL (
        SELECT j.business_unit_id unit,sum(l.net_minor) weight,
          sum(sum(l.net_minor)) OVER (ORDER BY j.business_unit_id) running,sum(sum(l.net_minor)) OVER () total
        FROM invoice_lines l LEFT JOIN jobs j ON j.tenant_id=$1 AND j.id=l.job_id
        WHERE l.tenant_id=$1 AND l.invoice_id=r.id GROUP BY j.business_unit_id
      ) s WHERE r.unit IS NULL
    ) x GROUP BY 1,2
  ), quotes_kpi AS (
    SELECT business_unit_id unit,currency,round(100.0*count(*) FILTER(WHERE status IN ('approved','converted') AND coalesce(approved_at,converted_at,issued_at)<($3::date+1)::timestamp AT TIME ZONE $5)/count(*),2) conversion
    FROM quotes WHERE tenant_id=$1 AND issued_at >= $2::date::timestamp AT TIME ZONE $5
      AND issued_at < ($3::date+1)::timestamp AT TIME ZONE $5 AND reverted_at IS NULL GROUP BY 1,2
  ), costs AS (
    SELECT unit,currency,sum(material) material,sum(labor) labor,sum(expenses) expenses FROM (
      SELECT coalesce(p.unit,j.business_unit_id) unit,p.currency,sum(p.sign*round(l.quantity*l.unit_cost_minor)) material,0 labor,0 expenses
      FROM postings p JOIN invoice_lines l ON l.tenant_id=$1 AND l.invoice_id=p.invoice LEFT JOIN jobs j ON j.tenant_id=$1 AND j.id=l.job_id
      WHERE $6 GROUP BY 1,2
      UNION ALL SELECT j.business_unit_id,j.currency,sum(round(-m.quantity_delta*m.unit_cost_minor)),0,0
      FROM inventory_movements m JOIN jobs j ON (j.tenant_id,j.id)=(m.tenant_id,m.job_id)
      WHERE $6 AND m.tenant_id=$1 AND m.cost_only AND m.created_at >= $2::date::timestamp AT TIME ZONE $5
        AND m.created_at < ($3::date+1)::timestamp AT TIME ZONE $5 GROUP BY 1,2
      UNION ALL SELECT j.business_unit_id,e.currency,0,
        round(sum(extract(epoch FROM least(e.ended_at,($3::date+1)::timestamp AT TIME ZONE $5)-greatest(e.started_at,$2::date::timestamp AT TIME ZONE $5))*e.frozen_hourly_minor/3600)),0
      FROM time_entries e JOIN jobs j ON (j.tenant_id,j.id)=(e.tenant_id,e.job_id) WHERE $6 AND e.tenant_id=$1 AND e.is_payable
        AND e.ended_at > $2::date::timestamp AT TIME ZONE $5 AND e.started_at < ($3::date+1)::timestamp AT TIME ZONE $5 GROUP BY 1,2
      UNION ALL SELECT j.business_unit_id,e.currency,0,0,sum(e.amount_minor) FROM expenses e JOIN jobs j ON (j.tenant_id,j.id)=(e.tenant_id,e.job_id)
        WHERE $6 AND e.tenant_id=$1 AND e.expense_on BETWEEN $2 AND $3 GROUP BY 1,2
    ) amounts GROUP BY 1,2
  ), currencies AS (
    SELECT id unit,currency FROM units WHERE id IS NOT NULL UNION SELECT unit,currency FROM sales UNION SELECT unit,currency FROM cash
    UNION SELECT unit,currency FROM quotes_kpi UNION SELECT unit,currency FROM costs
  ), totals AS (
    SELECT u.id,u.name,k.currency,coalesce(s.revenue,0) revenue,coalesce(c.collected,0) collected,
      coalesce(costs.material,0) material,coalesce(costs.labor,0) labor,coalesce(costs.expenses,0) expenses,
      q.conversion,round(s.issued/nullif(s.tickets,0)) ticket,
      CASE WHEN k.currency=u.currency THEN u.monthly_revenue_goal_minor END goal
    FROM currencies k JOIN units u ON u.id IS NOT DISTINCT FROM k.unit LEFT JOIN sales s ON s.unit IS NOT DISTINCT FROM k.unit AND s.currency=k.currency
    LEFT JOIN cash c ON c.unit IS NOT DISTINCT FROM k.unit AND c.currency=k.currency LEFT JOIN costs ON costs.unit IS NOT DISTINCT FROM k.unit AND costs.currency=k.currency
    LEFT JOIN quotes_kpi q ON q.unit IS NOT DISTINCT FROM k.unit AND q.currency=k.currency
  ) SELECT coalesce(id::text,'unassigned') "businessUnitId",name,currency,revenue::text "invoicedRevenueMinor",collected::text "collectedRevenueMinor",
    CASE WHEN $6 THEN material::text END "materialCostMinor",CASE WHEN $6 THEN labor::text END "laborCostMinor",
    CASE WHEN $6 THEN expenses::text END "expensesMinor",CASE WHEN $6 THEN (revenue-material-labor-expenses)::text END "grossProfitMinor",
    CASE WHEN $6 THEN round(100*(revenue-material-labor-expenses)/nullif(revenue,0),2)::float8 END "grossMarginPct",
    conversion::float8 "quoteConversionPct",ticket::text "averageTicketMinor",goal::text "monthlyRevenueGoalMinor",
    round(100*revenue/nullif(goal*(1+12*(extract(year FROM $3::date)-extract(year FROM $2::date))+
      extract(month FROM $3::date)-extract(month FROM $2::date)),0),2)::float8 "goalAttainmentPct"
    FROM totals ORDER BY name,currency`,
      [c.actor.tenantId, start, end, i.businessUnitId && id(i.businessUnitId), timezone, costs],
    )
  ).rows;
}

// Assignment is an administrator operation. Apply the same policy to lookup results.
export async function businessUnitRecords(
  db: PoolClient,
  c: WorkContext,
  i: { kind: RecordKind | 'phone' | 'warehouse'; search?: string; recordId?: string },
) {
  access(c, 'OPS001', tenantTarget(c), 'read', 'businessUnits');
  if (grantedScope(c.policy.grants, 'business_units', 'configure') !== 'all') return deny();
  const sources = {
    client: "SELECT id,display_name name,business_unit_id FROM clients WHERE tenant_id=$1 AND merged_into IS NULL",
    member: "SELECT id,display_name name,business_unit_id FROM members WHERE tenant_id=$1 AND state='active'",
    job: "SELECT j.id,concat_ws(' · ',c.display_name,j.job_number,j.title) name,j.business_unit_id FROM jobs j JOIN clients c ON(c.tenant_id,c.id)=(j.tenant_id,j.client_id) WHERE j.tenant_id=$1",
    quote: "SELECT q.id,concat_ws(' · ',c.display_name,q.quote_number) name,q.business_unit_id FROM quotes q JOIN clients c ON(c.tenant_id,c.id)=(q.tenant_id,q.client_id) WHERE q.tenant_id=$1 AND q.reverted_at IS NULL",
    invoice: "SELECT i.id,concat_ws(' · ',c.display_name,i.number) name,i.business_unit_id FROM invoices i JOIN clients c ON(c.tenant_id,c.id)=(i.tenant_id,i.client_id) WHERE i.tenant_id=$1",
    phone: "SELECT id,e164 name,NULL::uuid business_unit_id FROM phone_numbers WHERE tenant_id=$1",
    warehouse: "SELECT id,name,NULL::uuid business_unit_id FROM inventory_locations WHERE tenant_id=$1 AND kind='warehouse'"
  };
  if (!Object.hasOwn(sources, i.kind)) bad('Choose a supported record type.');
  return (await db.query(`SELECT id,name,business_unit_id "businessUnitId" FROM (${sources[i.kind]}) records
    WHERE ($2::uuid IS NULL OR id=$2) AND strpos(lower(name),lower($3))>0 ORDER BY name,id LIMIT 100`,
    [c.actor.tenantId, i.recordId ? id(i.recordId) : null, note(i.search, 160)])).rows;
}
