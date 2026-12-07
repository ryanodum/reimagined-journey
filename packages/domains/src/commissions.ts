import type { PoolClient } from 'pg';
import { catalogAndMemberChoices } from './inventory.ts';
import {
  access,
  bad,
  command,
  conflict,
  deny,
  id,
  lost,
  note,
  tenantTarget,
  type WorkContext,
} from './workforce-access.ts';
type Command = { commandId: string };
type RuleInput = Command & {
  id?: string;
  name: string;
  mode: string;
  triggerEvent?: string;
  appliesToMemberId?: string;
  appliesToRoleKey?: string;
  appliesToCategoryId?: string;
  appliesToCatalogItemId?: string;
  flatAmountMinor?: string;
  rateBps?: number;
  splitMode?: string;
  priority?: number;
  tiers?: { minAmountMinor: string; maxAmountMinor?: string; rateBps: number }[];
};
function administrator(c: WorkContext) {
  return ['owner', 'admin'].includes(c.policy.principal.role ?? '');
}
function configure(c: WorkContext) {
  if (!administrator(c)) deny();
  return access(c, 'OPS001', tenantTarget(c), 'write', 'configureCommissions');
}
const ruleColumns = `id,name,mode,trigger_event "triggerEvent",applies_to_member_id "appliesToMemberId",applies_to_role_key "appliesToRoleKey",
 applies_to_category_id "appliesToCategoryId",applies_to_catalog_item_id "appliesToCatalogItemId",flat_amount_minor::text "flatAmountMinor",rate_bps "rateBps",
 split_mode "splitMode",active,priority,(SELECT coalesce(jsonb_agg(jsonb_build_object('minAmountMinor',min_amount_minor::text,'maxAmountMinor',max_amount_minor::text,'rateBps',rate_bps) ORDER BY position),'[]')
 FROM commission_tiers k WHERE(k.tenant_id,k.rule_id)=(r.tenant_id,r.id)) tiers`;
export async function commissionRuleChoices(db: PoolClient, c: WorkContext) {
  configure(c);
  return catalogAndMemberChoices(db, c.actor.tenantId);
}
export async function listCommissionRules(db: PoolClient, c: WorkContext) {
  const decision = access(c, 'OPS001', { ...tenantTarget(c), collection: true }, 'read', 'readCommissions');
  if (decision.scope !== 'all' || !['owner', 'admin', 'manager'].includes(c.policy.principal.role ?? ''))
    deny();
  return (
    await db.query(
      'SELECT ' + ruleColumns + ' FROM commission_rules r WHERE tenant_id=$1 ORDER BY priority,name',
      [c.actor.tenantId],
    )
  ).rows;
}
function amount(v: string | undefined) {
  if (v == null || !/^\d{1,18}$/.test(v)) return bad('Enter a nonnegative amount in minor units.');
  return BigInt(v);
}
function rate(v: number | undefined) {
  if (v == null || !Number.isInteger(v) || v < 0 || v > 10000)
    bad('Choose a rate from 0 to 10000 basis points.');
}
export async function saveCommissionRule(db: PoolClient, c: WorkContext, i: RuleInput) {
  configure(c);
  if (
    !note(i.name, 180) ||
    !['flat', 'percent_revenue', 'percent_gross_profit', 'tiered', 'spiff'].includes(i.mode)
  )
    bad('Choose a name and commission mode.');
  if (['flat', 'spiff'].includes(i.mode)) amount(i.flatAmountMinor);
  if (i.mode.startsWith('percent_')) rate(i.rateBps);
  if (i.mode === 'spiff' && !i.appliesToCatalogItemId && !i.appliesToCategoryId)
    bad('Select the item or category earning the spiff.');
  const tiers = i.tiers ?? [];
  if ((i.mode === 'tiered') !== Boolean(tiers.length) || tiers.length > 100)
    bad('Tiered commissions require one to 100 brackets.');
  for (const [index, tier] of tiers.entries()) {
    const min = amount(tier.minAmountMinor),
      prior = tiers[index - 1];
    rate(tier.rateBps);
    if (
      (tier.maxAmountMinor != null && amount(tier.maxAmountMinor) <= min) ||
      (prior && (prior.maxAmountMinor == null || amount(prior.maxAmountMinor) > min))
    )
      bad('Commission brackets must be ordered and cannot overlap.');
  }
  return command(db, c, 'commissions.rule', i, async () => {
    const t = c.actor.tenantId,
      key = id(i.id ?? i.commandId);
    const args = [
      t,
      key,
      i.name.trim(),
      i.mode,
      i.triggerEvent ?? 'job_completed',
      i.appliesToMemberId,
      i.appliesToRoleKey,
      i.appliesToCategoryId,
      i.appliesToCatalogItemId,
      i.flatAmountMinor,
      i.rateBps,
      i.splitMode ?? 'equal',
      i.priority ?? 100,
    ];
    const r = await db.query(
      i.id
        ? `UPDATE commission_rules SET name=$3,mode=$4,trigger_event=$5,applies_to_member_id=$6,applies_to_role_key=$7,applies_to_category_id=$8,
 applies_to_catalog_item_id=$9,flat_amount_minor=$10,rate_bps=$11,split_mode=$12,priority=$13,updated_at=now() WHERE tenant_id=$1 AND id=$2 RETURNING id`
        : `INSERT INTO commission_rules(tenant_id,id,name,mode,trigger_event,applies_to_member_id,applies_to_role_key,applies_to_category_id,applies_to_catalog_item_id,flat_amount_minor,rate_bps,split_mode,priority)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id`,
      args,
    );
    if (!r.rowCount) return lost('Commission rule unavailable.');
    if (i.id) await db.query('DELETE FROM commission_tiers WHERE tenant_id=$1 AND rule_id=$2', [t, key]);
    for (const [n, k] of tiers.entries())
      await db.query(
        'INSERT INTO commission_tiers(tenant_id,rule_id,position,min_amount_minor,max_amount_minor,rate_bps) VALUES($1,$2,$3,$4,$5,$6)',
        [t, key, n + 1, k.minAmountMinor, k.maxAmountMinor, k.rateBps],
      );
    return { id: key };
  });
}
export async function archiveCommissionRule(db: PoolClient, c: WorkContext, i: Command & { id: string }) {
  configure(c);
  return command(
    db,
    c,
    'commissions.archive',
    i,
    async () =>
      (
        await db.query(
          'UPDATE commission_rules SET active=false,updated_at=now() WHERE tenant_id=$1 AND id=$2 RETURNING id',
          [c.actor.tenantId, id(i.id)],
        )
      ).rows[0] ?? lost('Rule unavailable.'),
  );
}
async function calculate(
  db: PoolClient,
  c: WorkContext,
  i: Command,
  job: string | null,
  invoice: string | null,
) {
  configure(c);
  return command(db, c, 'commissions.calculate', i, async () => {
    const t = c.actor.tenantId;
    const source = await db.query(
      job
        ? `SELECT coalesce(max(v.completed_at),now()) earned FROM jobs j LEFT JOIN visits v ON(v.tenant_id,v.job_id)=(j.tenant_id,j.id) WHERE j.tenant_id=$1 AND j.id=$2 AND (j.status='closed' OR j.kind='one_off' AND j.status='requires_invoicing') GROUP BY j.id`
        : `SELECT coalesce(max(p.received_at),now()) earned FROM invoices i LEFT JOIN payment_allocations pa ON(pa.tenant_id,pa.invoice_id)=(i.tenant_id,i.id) LEFT JOIN payments p ON(p.tenant_id,p.id)=(pa.tenant_id,pa.payment_id) WHERE i.tenant_id=$1 AND i.id=$2 AND i.state='paid' GROUP BY i.id`,
      [t, job ?? invoice],
    );
    if (!source.rowCount)
      return conflict('Complete the job or settle the invoice before calculating commissions.');
    return (
      await db.query(
        'SELECT fsm.earn_commissions(id,$2,$3,($4::timestamptz AT TIME ZONE timezone)::date) AS created FROM tenants WHERE id=$1',
        [t, job, invoice, source.rows[0].earned],
      )
    ).rows[0];
  });
}
export const calculateJobCommissions = (db: PoolClient, c: WorkContext, i: Command & { jobId: string }) =>
  calculate(db, c, i, id(i.jobId), null);
export const calculateInvoiceCommissions = (
  db: PoolClient,
  c: WorkContext,
  i: Command & { invoiceId: string },
) => calculate(db, c, i, null, id(i.invoiceId));
export async function listCommissionEntries(db: PoolClient, c: WorkContext, i?: { memberId?: string }) {
  const decision = access(c, 'OPS001', { ...tenantTarget(c), collection: true }, 'read', 'readCommissions');
  const crew = ['field_crew', 'senior_field_crew', 'crew_lead'].includes(c.policy.principal.role ?? '');
  const own = crew || decision.scope !== 'all',
    member = i?.memberId ? id(i.memberId) : undefined;
  if (own && member && member !== c.actor.memberId) deny();
  return (
    await db.query(
      `SELECT e.id,e.rule_id "ruleId",r.name "ruleName",e.member_id "memberId",m.display_name "memberName",j.title "jobName",i.number::text "invoiceNumber",e.job_id "jobId",e.invoice_id "invoiceId",e.currency,
 e.commission_amount_minor::text "commissionAmountMinor",e.status,e.earned_on::text "earnedOn",e.pay_period_id "payPeriodId",
 CASE WHEN $3 THEN e.basis_amount_minor::text END "basisAmountMinor",CASE WHEN $3 THEN e.calculation_detail END "calculationDetail"
 FROM commission_entries e JOIN commission_rules r ON(r.tenant_id,r.id)=(e.tenant_id,e.rule_id) JOIN members m ON(m.tenant_id,m.id)=(e.tenant_id,e.member_id)
 LEFT JOIN jobs j ON(j.tenant_id,j.id)=(e.tenant_id,e.job_id) LEFT JOIN invoices i ON(i.tenant_id,i.id)=(e.tenant_id,e.invoice_id)
 WHERE e.tenant_id=$1 AND ($2::uuid IS NULL OR e.member_id=$2) ORDER BY e.earned_on DESC,e.id`,
      [c.actor.tenantId, own ? c.actor.memberId : member, administrator(c)],
    )
  ).rows;
}
async function transition(
  db: PoolClient,
  c: WorkContext,
  i: Command & { id: string },
  status: 'approved' | 'void',
) {
  configure(c);
  return command(db, c, 'commissions.' + status, i, async () => {
    const t = c.actor.tenantId,
      row = (
        await db.query(
          'SELECT id,status,earned_on::text FROM commission_entries WHERE tenant_id=$1 AND id=$2 FOR UPDATE',
          [t, id(i.id)],
        )
      ).rows[0];
    if (!row) return lost('Commission unavailable.');
    if (row.status === status) return { id: row.id, status };
    if (row.status !== 'pending' && !(row.status === 'approved' && status === 'void'))
      return conflict('Commission is locked.');
    if (
      (
        await db.query(
          "SELECT FROM pay_periods WHERE tenant_id=$1 AND $2 BETWEEN starts_on AND ends_on AND status<>'open' FOR SHARE",
          [t, row.earned_on],
        )
      ).rowCount
    )
      return conflict('Pay period is locked.');
    if (status === 'approved')
      await db.query(
        `INSERT INTO payroll_extras(tenant_id,member_id,kind,source_id,amount_minor,currency,earned_on)
 SELECT tenant_id,member_id,'commission',id,commission_amount_minor,currency,earned_on FROM commission_entries WHERE tenant_id=$1 AND id=$2`,
        [t, row.id],
      );
    else if (row.status === 'approved') await db.query('SELECT fsm.retract_commission_extra($1)', [row.id]);
    return (
      await db.query(
        'UPDATE commission_entries SET status=$3,updated_at=now() WHERE tenant_id=$1 AND id=$2 RETURNING id,status',
        [t, row.id, status],
      )
    ).rows[0];
  });
}
export const approveCommissionEntry = (db: PoolClient, c: WorkContext, i: Command & { id: string }) =>
  transition(db, c, i, 'approved');
export const voidCommissionEntry = (db: PoolClient, c: WorkContext, i: Command & { id: string }) =>
  transition(db, c, i, 'void');
