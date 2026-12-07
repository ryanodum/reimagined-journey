import { batchInvoiceRecipients } from './invoice-batch-recipients.ts';
import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import { grantedScope } from '../../policy/src/facts.ts';
import type { Scope } from '../../policy/src/types.ts';
import { clientVisibilityPredicate } from './crm.ts';
import { bad, id, type WorkContext, WorkError } from './workforce-access.ts';
import { savedLineInvoiceState, financialPermission, financialInvoicePageRows, financialPreview } from './financial-staff.ts';

export type InvoicePageInput = {
  first?: number;
  after?: string;
  search?: string;
  status?: string;
  jobId?: string;
  clientId?: string;
  currency?: string;
};
export type ChoiceInput = Omit<InvoicePageInput, 'status'> & { kind: string; purpose?: string; id?: string };
type CursorPart = { column: string; cast: 'uuid' | 'date' | 'text' | 'bigint' | 'timestamptz' };
class Parameters {
  values: unknown[] = [];
  add(value: unknown) {
    this.values.push(value);
    return '$' + this.values.length;
  }
}
function filters(input: InvoicePageInput) {
  const first = input.first ?? 50,
    search = (input.search ?? '').trim().toLowerCase(),
    currency = input.currency || null;
  if (
    !Number.isInteger(first) ||
    first < 1 ||
    first > 100 ||
    search.length > 160 ||
    (currency && !/^[A-Z]{3}$/.test(currency))
  )
    return bad('Invalid billing page size, search or currency.');
  return { first, search, currency, clientId: input.clientId ? id(input.clientId) : null };
}
function paging(
  input: InvoicePageInput,
  c: WorkContext,
  tag: unknown,
  parts: CursorPart[],
  p: Parameters,
  desc = false,
) {
  const digest = createHash('sha256')
    .update(JSON.stringify([1, c.actor.tenantId, c.actor.memberId, tag]))
    .digest('base64url');
  const first = filters(input).first;
  let predicate = 'true';
  if (input.after != null) {
    try {
      if (input.after.length > 4096 || !/^[A-Za-z0-9_-]+$/.test(input.after)) throw Error();
      const [key, values] = JSON.parse(Buffer.from(input.after, 'base64url').toString());
      if (key !== digest || !Array.isArray(values) || values.length !== parts.length) throw Error();
      const args = parts.map(({ cast }, i) => {
        const value = values[i];
        if (typeof value !== 'string' || value.length > 1024) throw Error();
        if (cast === 'uuid') id(value);
        if (cast === 'bigint' && !/^\d{1,18}$/.test(value)) throw Error();
        if (
          cast === 'date' &&
          !(
            value === 'infinity' ||
            (/^\d{4}-\d{2}-\d{2}$/.test(value) &&
              Number.isFinite(Date.parse(value)) &&
              new Date(value).toISOString().slice(0, 10) === value)
          )
        )
          throw Error();
        if (
          cast === 'timestamptz' &&
          (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/.test(value) || !Number.isFinite(Date.parse(value)))
        )
          throw Error();
        return p.add(value) + '::' + cast;
      });
      predicate =
        '(' + parts.map((x) => x.column).join(',') + ') ' + (desc ? '<' : '>') + ' (' + args.join(',') + ')';
    } catch {
      return bad('This billing cursor is invalid for the selected filters.');
    }
  }
  return {
    first,
    predicate,
    order: parts.map((x) => x.column + (desc ? ' DESC' : ' ASC')).join(','),
    token: (values: string[]) => Buffer.from(JSON.stringify([digest, values])).toString('base64url'),
  };
}
const config = async (db: PoolClient, t: string) =>
  (
    await db.query<{ today: string; currency: string }>(
      "SELECT currency,to_char(now() AT TIME ZONE timezone,'YYYY-MM-DD') today FROM tenants WHERE id=$1",
      [t],
    )
  ).rows[0]!;
type Relation = 'client' | 'job' | 'invoice';
// Financial list features have record scopes and no secondary grants. Derive the scope
// from the same entitlement/guard decision as a concrete row; enforce it on each SQL
// target, including an external principal's target-ID restriction when present.
function recordScope(c: WorkContext, feature: string, write = false): Scope | null {
  const subject = c.actor.memberId,
    key = c.policy.principal.targetIds?.[0] ?? subject;
  try {
    return financialPermission(
      write ? financialPreview(c) : c,
      feature,
      { id: key, tenantId: c.actor.tenantId, ownerId: subject },
      write,
    ).scope;
  } catch (err) {
    if (err instanceof WorkError) return null;
    throw err;
  }
}
function visibility(c: WorkContext, p: Parameters, relation: Relation, feature: string, write = false) {
  const scope = recordScope(c, feature, write);
  if (!scope) return 'false';
  const col = relation === 'client' ? 'c.id' : relation === 'job' ? 'j.id' : 'i.id';
  const allowedIds = c.policy.principal.targetIds;
  const restrict = allowedIds ? col + '=ANY(' + p.add(allowedIds) + '::uuid[])' : 'true';
  if (scope === 'all') return restrict;
  const member = p.add(c.actor.memberId) + '::uuid';
  const crew =
    scope === 'crew' && relation !== 'client'
      ? p.add(c.policy.principal.crewIds ?? []) + '::uuid[]'
      : 'ARRAY[]::uuid[]';
  const label = "'" + scope + "'";
  let match;
  if (relation === 'client') match = clientVisibilityPredicate(member, label);
  else if (relation === 'job')
    match = `(a.owner_id=${member} OR ${scope !== 'own' ? `${member}=ANY(a.member_ids)` : 'false'} OR ${scope === 'crew' ? `a.crew_ids && ${crew}` : 'false'})`;
  else {
    const assigned = scope !== 'own' ? `bool_and(coalesce(${member}=ANY(a.member_ids),false))` : 'false';
    const crewMatch = scope === 'crew' ? `bool_and(coalesce(a.crew_ids && ${crew},false))` : 'false';
    // A consolidated invoice inherits the intersection of its job assignments.
    // A single job respects the invoice creator override; multiple jobs require
    // the same owner (and deliberately discard that override).
    match = `coalesce((SELECT CASE WHEN count(*)=0 THEN NULL WHEN count(*)=1 THEN
        coalesce(i.created_by=(${member}),bool_and(coalesce(a.owner_id=${member},false))) OR ${assigned} OR ${crewMatch}
      ELSE bool_and(coalesce(a.owner_id=${member},false)) OR ${assigned} OR ${crewMatch} END
      FROM invoice_sources src JOIN fsm.job_access a ON (a.tenant_id,a.id)=(src.tenant_id,src.job_id)
      WHERE (src.tenant_id,src.invoice_id)=(i.tenant_id,i.id)),
      ${clientVisibilityPredicate(member, label, 'coalesce(i.created_by,c.created_by)')})`;
  }
  return `(${restrict} AND (${col}=${member} OR ${match}))`;
}
function clientActions(c: WorkContext, p: Parameters) {
  const read = visibility(c, p, 'client', 'OPS001'),
    create = visibility(c, p, 'client', 'FIN-028', true),
    statement = visibility(c, p, 'client', 'FIN-045'),
    deposit = visibility(c, p, 'client', 'FIN-040', true);
  return {
    read,
    create,
    statement,
    deposit,
    visible: `(c.archived_at IS NULL AND c.merged_into IS NULL AND ${read} AND (${create} OR ${statement} OR ${deposit}))`,
  };
}
function invoiceFilter(
  c: WorkContext,
  input: InvoicePageInput,
  p: Parameters,
  oneId?: string,
  needsName = false,
) {
  const spec = filters(input),
    status = input.status || 'all',
    t = p.add(c.actor.tenantId);
  if (
    ![
      'all',
      'draft',
      'issued',
      'paid',
      'partially paid',
      'past due',
      'void',
      'written_off',
      'signable',
      'delivery',
    ].includes(status)
  )
    return bad('Invalid invoice status filter.');
  const clientName =
    needsName || spec.search
      ? 'CASE WHEN ' + clientActions(c, p).visible + ' THEN c.display_name END'
      : 'NULL::text';
  const sql = [`i.tenant_id=${t} AND ` + visibility(c, p, 'invoice', 'FIN-037')];
  if (!grantedScope(c.policy.grants, 'pricing', 'read')) sql.push('false');
  if (oneId) sql.push('i.id=' + p.add(id(oneId)));
  if (spec.clientId) sql.push('i.client_id=' + p.add(spec.clientId));
  if (input.jobId) {
    const job = p.add(id(input.jobId));
    sql.push(`EXISTS (SELECT FROM invoice_sources s WHERE (s.tenant_id,s.invoice_id)=(i.tenant_id,i.id) AND s.job_id=${job})`);
  }
  if (spec.currency) sql.push('i.currency=' + p.add(spec.currency));
  if (status === 'all') sql.push("i.state IN ('draft','issued','paid','written_off','void')");
  else if (status === 'signable') sql.push("i.state IN ('issued','paid')");
  else if (status === 'delivery') sql.push("i.state IN ('draft','issued','paid')");
  else if (status === 'partially paid' || status === 'past due') sql.push("i.state='issued'");
  else sql.push('i.state=' + p.add(status));
  if (status === 'past due') sql.push('i.due_on < (now() AT TIME ZONE ten.timezone)::date');
  if (spec.search)
    sql.push(`strpos(lower(i.number||' '||coalesce(${clientName},'')),${p.add(spec.search)})>0`);
  return {
    spec,
    status,
    clientName,
    predicate: sql.join(' AND '),
    t,
    from: `FROM invoices i JOIN clients c ON(c.tenant_id,c.id)=(i.tenant_id,i.client_id) JOIN tenants ten ON ten.id=i.tenant_id`,
  };
}
export async function financialInvoicePage(
  db: PoolClient,
  c: WorkContext,
  input: InvoicePageInput,
  oneId?: string,
) {
  const p = new Parameters(),
    f = invoiceFilter(c, input, p, oneId, true),
    cfg = await config(db, c.actor.tenantId);
  const issued = "coalesce(i.issued_on,'infinity'::date)";
  const page = paging(
    input,
    c,
    ['invoices', f.status, f.spec.search, f.spec.clientId, f.spec.currency, input.jobId ?? null],
    [
      { column: issued, cast: 'date' },
      { column: 'i.number', cast: 'text' },
      { column: 'i.id', cast: 'uuid' },
    ],
    p,
    true,
  );
  const partial =
    f.status === 'partially paid'
      ? ' AND invoice_unallocated(i.tenant_id,i.id) BETWEEN 1 AND i.total_minor-1'
      : '';
  const rows = (
    await db.query<{
      id: string;
      clientId: string;
      createdBy: string | null;
      clientName: string | null;
      delivery?: { hasBillingEmail: boolean; hasEmailOnlyRecipient: boolean };
      issued: string;
      number: string;
    }>(
      `
    SELECT i.id,i.client_id AS "clientId",i.created_by AS "createdBy",${f.clientName} AS "clientName",${issued}::text issued,i.number
    ${f.status === 'delivery' ? `,(SELECT json_build_object('hasBillingEmail',count(*) > 0,
      'hasEmailOnlyRecipient',coalesce(bool_or(NOT recipient.hub_access),false))
      FROM (${batchInvoiceRecipients}) recipient) AS delivery` : ''}
    ${f.from} WHERE ${f.predicate} AND ${page.predicate}${partial}
    ORDER BY ${page.order} LIMIT ${p.add(page.first + 1)}`,
      p.values,
    )
  ).rows;
  const ids = rows.slice(0, page.first);
  const recent = await db.query<{ id: string; amount: string }>(
    `
    SELECT a.invoice_id id,sum(a.amount_minor)::text amount FROM payment_allocations a
    JOIN payments pm ON(pm.tenant_id,pm.id)=(a.tenant_id,a.payment_id) JOIN tenants ten ON ten.id=a.tenant_id
    WHERE a.tenant_id=$1 AND a.invoice_id=ANY($2::uuid[])
      AND pm.received_at>=(($3::date-29)::timestamp AT TIME ZONE ten.timezone)
      AND pm.received_at<(($3::date+1)::timestamp AT TIME ZONE ten.timezone)
    GROUP BY a.invoice_id`,
    [c.actor.tenantId, ids.map((r) => r.id), cfg.today],
  );
  const paid = new Map(recent.rows.map((r) => [r.id, r.amount]));
  const data = await financialInvoicePageRows(
    db,
    c,
    ids.map((r) => ({ ...r, recentPaidMinor: paid.get(r.id) ?? '0' })),
  );
  const details = new Map(ids.map((r) => [r.id, r]));
  const last = ids.at(-1);
  return {
    ...cfg,
    items: data.map((r) => ({
      ...r,
      clientName: details.get(r.id)?.clientName ?? null,
      ...details.get(r.id)?.delivery,
    })),
    nextCursor: rows.length > page.first && last ? page.token([last.issued, last.number, last.id]) : null,
  };
}
export async function financialInvoiceTotals(db: PoolClient, c: WorkContext, input: InvoicePageInput) {
  const p = new Parameters(),
    f = invoiceFilter(c, input, p);
  // Compute scope in SQL before aggregating; do not return invoice IDs or
  // accumulate an unbounded array in the application or a single SQL aggregate.
  const r = await db.query<{
    currency: string;
    n: number;
    overdue: number;
    open: number;
    recent: number;
    due: string;
    future: string;
    receipts: string;
  }>(
    `
    WITH eligible AS MATERIALIZED (SELECT i.id,i.state,i.currency,i.total_minor,i.due_on,
      (now() AT TIME ZONE ten.timezone)::date today, (row_number() OVER ()-1)/500 batch
      ${f.from} WHERE ${f.predicate}),
    batches AS (SELECT array_agg(id) ids FROM eligible GROUP BY batch),
    balances AS (SELECT b.* FROM batches CROSS JOIN LATERAL fsm.invoice_balance_projection(${f.t},NULL,NULL,NULL,NULL,batches.ids)b),
    recent AS (SELECT a.invoice_id,sum(a.amount_minor) amount FROM payments pm
      JOIN payment_allocations a ON(a.tenant_id,a.payment_id)=(pm.tenant_id,pm.id) JOIN tenants ten ON ten.id=pm.tenant_id
      WHERE pm.tenant_id=${f.t} AND pm.received_at>=(((now() AT TIME ZONE ten.timezone)::date-29)::timestamp AT TIME ZONE ten.timezone)
      AND pm.received_at<(((now() AT TIME ZONE ten.timezone)::date+1)::timestamp AT TIME ZONE ten.timezone) GROUP BY a.invoice_id)
    SELECT e.currency, count(*)::int n,count(*) FILTER(WHERE e.state='issued' AND e.due_on<e.today)::int overdue,
      count(*) FILTER(WHERE e.state='issued' AND (e.due_on>=e.today OR e.due_on IS NULL))::int open,
      count(*) FILTER(WHERE r.amount>0)::int recent,
      coalesce(sum(b.outstanding_minor) FILTER(WHERE e.state='issued' AND e.due_on<e.today),0)::text due,
      coalesce(sum(b.outstanding_minor) FILTER(WHERE e.state='issued' AND (e.due_on>=e.today OR e.due_on IS NULL)),0)::text future,
      coalesce(sum(r.amount) FILTER(WHERE r.amount>0),0)::text receipts
    FROM eligible e JOIN balances b ON b.invoice_id=e.id LEFT JOIN recent r ON r.invoice_id=e.id
    ${f.status === 'partially paid' ? 'WHERE b.outstanding_minor BETWEEN 1 AND e.total_minor-1' : ''} GROUP BY e.currency ORDER BY e.currency`,
    p.values,
  );
  const metric = (count: 'overdue' | 'open' | 'recent', value: 'due' | 'future' | 'receipts') => ({
    count: r.rows.reduce((n, row) => n + row[count], 0),
    amounts: r.rows
      .filter((row) => row[count] > 0)
      .map((row) => ({ currency: row.currency, amountMinor: row[value] })),
  });
  return {
    totalCount: r.rows.reduce((n, row) => n + row.n, 0),
    overdue: metric('overdue', 'due'),
    open: metric('open', 'future'),
    recent: metric('recent', 'receipts'),
  };
}
export async function financialChoices(db: PoolClient, c: WorkContext, input: ChoiceInput) {
  const spec = filters(input),
    cfg = await config(db, c.actor.tenantId),
    purpose = input.purpose || '',
    p = new Parameters(),
    t = p.add(c.actor.tenantId),
    tag = ['choices', input.kind, purpose, spec.search, spec.clientId, spec.currency, input.id ?? null];
  const kind = input.kind;
  const comb: Record<string, string[]> = {
    clients: ['', 'create', 'deposit', 'statement'],
    jobs: ['', 'create', 'deposit', 'progress', 'ready'],
    credits: [''],
    reminders: [''],
    visits: [''],
  };
  if (!Object.hasOwn(comb, kind) || !comb[kind]!.includes(purpose))
    return bad('Invalid billing choice or purpose.');
  const where: string[] = [];
  let fields: string,
    from: string,
    order: CursorPart[],
    keys: string[],
    extraFields: string[] = [];
  if (kind === 'clients') {
    const acts = clientActions(c, p);
    fields = `c.id,c.display_name name,${acts.create} AS "canCreate",${acts.statement} AS "canStatement",${acts.deposit} AS "canDeposit"`;
    from = 'clients c';
    where.push('c.tenant_id=' + t, acts.visible);
    if (purpose === 'create' || purpose === 'deposit' || purpose === 'statement') where.push(acts[purpose]);
    if (spec.clientId) where.push('c.id=' + p.add(spec.clientId));
    if (spec.search) where.push('strpos(lower(c.display_name),' + p.add(spec.search) + ')>0');
    order = [
      { column: 'c.display_name', cast: 'text' },
      { column: 'c.id', cast: 'uuid' },
    ];
    keys = ['name', 'id'];
  } else if (kind === 'jobs') {
    const create = visibility(c, p, 'job', 'FIN-028', true),
      deposit = visibility(c, p, 'job', 'FIN-040', true),
      schedule = visibility(c, p, 'job', 'FIN-041', true);
    fields = `j.id,j.client_id AS "clientId",j.property_id AS "propertyId",j.title,j.kind,j.status,j.currency,
      ${create} AS "canCreate",${schedule} AS "canSchedule",${deposit} AS "canDeposit",j.job_number::text "sortNumber"`;
    if (purpose === 'create' && input.id) fields += `,${savedLineInvoiceState} AS "invoiceState"`;
    from = 'jobs j JOIN fsm.job_access a ON (a.tenant_id,a.id)=(j.tenant_id,j.id)';
    where.push(
      'j.tenant_id=' + t,
      "j.status<>'archived'",
      visibility(c, p, 'job', 'OPS059'),
      visibility(c, p, 'job', 'FIN-037'),
    );
    if (spec.currency) where.push('j.currency=' + p.add(spec.currency));
    if (spec.clientId) where.push('j.client_id=' + p.add(spec.clientId));
    if (purpose === 'create' || purpose === 'ready') where.push(create);
    if (purpose === 'deposit') where.push(deposit);
    if (purpose === 'progress') where.push("j.kind='one_off'");
    if (purpose === 'ready') where.push("j.status='requires_invoicing'");
    if (spec.search)
      where.push("strpos(lower(j.title||' '||j.job_number::text)," + p.add(spec.search) + ')>0');
    order = [
      { column: 'j.job_number', cast: 'bigint' },
      { column: 'j.id', cast: 'uuid' },
    ];
    keys = ['sortNumber', 'id'];
    extraFields = ['sortNumber'];
  } else if (kind === 'credits') {
    if (!spec.clientId) return bad('Select a customer to view available credits.');
    const acts = clientActions(c, p);
    from = `client_credits cr JOIN clients c ON(c.tenant_id,c.id)=(cr.tenant_id,cr.client_id)
      CROSS JOIN LATERAL (SELECT cr.original_minor-coalesce((SELECT sum(x.amount_minor) FROM credit_applications x
        WHERE (x.tenant_id,x.credit_id)=(cr.tenant_id,cr.id) AND x.release_entry_id IS NULL),0)-
        coalesce((SELECT sum(r.principal_minor) FROM refunds r WHERE (r.tenant_id,r.credit_id)=(cr.tenant_id,cr.id)
        AND r.state NOT IN('paused','failed')),0) available) amt`;
    where.push(
      'cr.tenant_id=' + t,
      'cr.client_id=' + p.add(spec.clientId),
      'amt.available>0',
      acts.visible,
      `(${acts.statement} OR ${acts.deposit})`,
    );
    if (spec.currency) where.push('cr.currency=' + p.add(spec.currency));
    if (spec.search) where.push("strpos(lower(cr.kind||' '||cr.id::text)," + p.add(spec.search) + ')>0');
    fields = 'cr.id,cr.client_id AS "clientId",cr.currency,cr.kind,amt.available::text AS "availableMinor"';
    order = [{ column: 'cr.id', cast: 'uuid' }];
    keys = ['id'];
  } else {
    from = `fsm.ready_billing_reminders r JOIN jobs j ON (j.tenant_id,j.id)=(r.tenant_id,r.job_id)
      JOIN clients c ON(c.tenant_id,c.id)=(j.tenant_id,j.client_id)
      JOIN fsm.job_access a ON(a.tenant_id,a.id)=(j.tenant_id,j.id)
      JOIN tenants ten ON ten.id=r.tenant_id`;
    where.push(
      'r.tenant_id=' + t,
      visibility(c, p, 'job', 'FIN-031'),
    );
    if (spec.clientId) where.push('j.client_id=' + p.add(spec.clientId));
    const visitsFrom = 'visits v JOIN schedule_items s ON(s.tenant_id,s.id)=(v.tenant_id,v.schedule_item_id)';
    const visitsWhere =
      "r.kind='job_complete' AND (v.tenant_id,v.job_id)=(j.tenant_id,j.id) AND v.completed_at IS NULL AND s.state='open'";
    if (kind === 'visits') {
      if (!input.id) return bad('Select a billing reminder to view its visits.');
      from += ' JOIN ' + visitsFrom + ' ON ' + visitsWhere;
      where.push('r.id=' + p.add(id(input.id)));
      if (spec.search) where.push('strpos(lower(s.title),' + p.add(spec.search) + ')>0');
      const sort = "coalesce(s.local_day,'infinity'::date)";
      fields = 'v.id,to_jsonb(s.version) AS version,s.title,' + sort + '::text AS "sortDay"';
      order = [
        { column: sort, cast: 'date' },
        { column: 'v.id', cast: 'uuid' },
      ];
      keys = ['sortDay', 'id'];
      extraFields = ['sortDay'];
    } else {
      if (spec.search)
        where.push(
          "strpos(lower(j.title||' '||c.display_name||' '||j.job_number::text)," + p.add(spec.search) + ')>0',
        );
      fields = `r.id,r.job_id AS "jobId",j.job_number::text AS number,j.title,j.client_id AS "clientId",c.display_name AS customer,
        to_char(r.due_at AT TIME ZONE ten.timezone,'YYYY-MM-DD') AS "dueOn",
        to_char(r.due_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "sortAt",
        coalesce((SELECT jsonb_agg(to_jsonb(open) ORDER BY open.ord,open.id) FROM (SELECT v.id,s.version,s.title,s.local_day ord
          FROM ${visitsFrom} WHERE ${visitsWhere} ORDER BY s.local_day,v.id LIMIT 21) open),'[]') visits`;
      order = [
        { column: 'r.due_at', cast: 'timestamptz' },
        { column: 'j.job_number', cast: 'bigint' },
        { column: 'r.id', cast: 'uuid' },
      ];
      keys = ['sortAt', 'number', 'id'];
      extraFields = ['sortAt'];
    }
  }
  if (input.id && kind !== 'visits') where.push(order.at(-1)!.column + '=' + p.add(id(input.id)));
  // The ready banner needs a count across all matching jobs, independently
  // of which page is open. It observes the same repeatable-read transaction.
  const totalCount =
    purpose === 'ready'
      ? (
          await db.query<{ n: number }>(
            `SELECT count(*)::int n FROM (SELECT ${fields} FROM ${from} WHERE ${where.join(' AND ')}) qualified`,
            p.values,
          )
        ).rows[0]!.n
      : undefined;
  const page = paging(input, c, tag, order, p);
  const rows = (
    await db.query(
      `SELECT ${fields} FROM ${from} WHERE ${where.join(' AND ')}
    AND ${page.predicate} ORDER BY ${page.order} LIMIT ${p.add(page.first + 1)}`,
      p.values,
    )
  ).rows;
  const last = rows[Math.min(rows.length, page.first) - 1],
    items = rows.slice(0, page.first).map((row) => {
      const out = { ...row };
      for (const key of extraFields) delete out[key];
      if (kind === 'reminders') {
        out.moreVisits = out.visits.length > 20;
        out.visits = out.visits.slice(0, 20).map(({ ord, ...v }: Record<string, unknown>) => v);
      }
      return out;
    });
  return {
    ...cfg,
    items,
    ...(totalCount !== undefined ? { totalCount } : {}),
    nextCursor: rows.length > page.first && last ? page.token(keys.map((k) => String(last[k]))) : null,
  };
}

export async function billingTermRows(db: PoolClient, c: WorkContext) {
  const p = new Parameters(),
    t = p.add(c.actor.tenantId);
  return (
    await db.query(
      `SELECT bt.audience,bt.client_id AS "clientId",bt.name,bt.mode,bt.net_days AS days,
    CASE WHEN ${clientActions(c, p).visible} THEN c.display_name END AS "clientName" FROM billing_terms bt
    LEFT JOIN clients c ON(c.tenant_id,c.id)=(bt.tenant_id,bt.client_id)
    WHERE bt.tenant_id=${t} AND bt.active ORDER BY bt.audience,bt.name,bt.id`,
      p.values,
    )
  ).rows;
}
