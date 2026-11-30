import type { PoolClient } from 'pg';
import { financialPermission } from './financial-staff.ts';
import { financialCommand, id, day, bad, lost } from './financial-ledger.ts';
import type { WorkContext } from './workforce-access.ts';
export type Term = { mode: 'net' | 'month_end'; days?: number };
export function checkedTerm(v: Term) {
  if (
    !v ||
    !['net', 'month_end'].includes(v.mode) ||
    (v.mode === 'net' &&
      (typeof v.days !== 'number' || !Number.isInteger(v.days) || v.days < 0 || v.days > 32767)) ||
    (v.mode === 'month_end' && v.days != null)
  )
    return bad('Choose month-end or a nonnegative number of net days.');
  return {
    mode: v.mode,
    days: v.mode === 'net' ? v.days! : null,
    label: v.mode === 'month_end' ? 'End of month' : v.days === 0 ? 'Due on receipt' : 'Net ' + v.days,
  };
}
export async function resolveInvoiceTerms(
  db: PoolClient,
  t: string,
  clientId: string,
  issued: string,
  override?: Term | null,
  exactDue?: string | null
) {
  const date = day(issued);
  const row = (
    await db.query(
      `SELECT b.id,b.mode,b.net_days days,b.name FROM clients c LEFT JOIN LATERAL(
 SELECT b.* FROM billing_terms b WHERE b.tenant_id=c.tenant_id AND b.active AND ((b.audience='client' AND b.client_id=c.id) OR b.audience=CASE WHEN c.kind='company' THEN 'commercial' ELSE 'residential' END)
 ORDER BY (b.audience='client') DESC LIMIT 1)b ON true WHERE c.tenant_id=$1 AND c.id=$2`,
      [t, id(clientId)]
    )
  ).rows[0];
  if (!row) return lost('Client unavailable.');
  const term = override
    ? checkedTerm(override)
    : checkedTerm(row.id ? { mode: row.mode, days: row.days } : { mode: 'net', days: 0 });
  const due = exactDue
    ? day(exactDue)
    : (
        await db.query(
          "SELECT to_char(CASE WHEN $2='month_end' THEN (date_trunc('month',$1::date)+interval '1 month - 1 day')::date ELSE $1::date+$3::integer END,'YYYY-MM-DD') due",
          [date, term.mode, term.days]
        )
      ).rows[0].due;
  if (due < date) return bad('The invoice due date cannot precede the issue date.');
  return {
    dueOn: due,
    termId: override || exactDue ? null : row.id,
    label: exactDue ? 'Due ' + due : term.label,
  };
}
export async function setBillingTerms(
  db: PoolClient,
  c: WorkContext,
  i: {
    commandId: string;
    audience: 'residential' | 'commercial' | 'client';
    clientId?: string;
    term?: Term | null;
  }
) {
  const t = c.actor.tenantId;
  financialPermission(c, 'FIN-030', { tenantId: t, id: t }, true);
  if (
    !['residential', 'commercial', 'client'].includes(i.audience) ||
    (i.audience === 'client') !== !!i.clientId
  )
    return bad('Select the client or residential/commercial defaults.');
  return financialCommand(db, c, 'billing.terms.set', i, async () => {
    const client = i.clientId ? id(i.clientId) : null;
    if (
      client &&
      !(await db.query('SELECT FROM clients WHERE tenant_id=$1 AND id=$2 AND merged_into IS NULL', [t, client]))
        .rowCount
    )
      return lost('Client unavailable.');
    if (!i.term) {
      if (!client) return bad('Choose a default payment term.');
      await db.query(
        "UPDATE billing_terms SET active=false WHERE tenant_id=$1 AND client_id=$2 AND audience='client'",
        [t, client]
      );
      return { audience: i.audience, clientId: client, inherited: true };
    }
    const term = checkedTerm(i.term);
    await db.query(
      `INSERT INTO billing_terms(tenant_id,audience,client_id,name,mode,net_days) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(tenant_id,audience,client_id) DO UPDATE SET name=excluded.name,mode=excluded.mode,net_days=excluded.net_days,active=true`,
      [t, i.audience, client, term.label, term.mode, term.days]
    );
    return { ...term, audience: i.audience, clientId: client };
  });
}
