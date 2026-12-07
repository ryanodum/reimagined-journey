import {resolveInvoiceTerms,type Term} from './invoice-terms.ts';
import type { PoolClient, QueryResultRow } from 'pg';
import { authorize, authorizeNamed, type Target } from '../../policy/src/index.ts';
import { grantedScope } from '../../policy/src/facts.ts';
import { clientPolicyTarget, clientPolicyTargets } from './crm.ts';
import { mayPrice, staffQuoteContext } from './quotes-access.ts';
import { jobTarget } from './jobs-access.ts';
import { WorkError, deny, type WorkContext } from './workforce-access.ts';
import { bad, conflict, day, financeTenant, financialCommand, id, lost, note } from './financial-ledger.ts';
import { issueInvoiceDocument, readInvoiceMoney, readInvoiceMoneyBatch, type InvoiceLine } from './financial-invoices.ts';
import {
  issueStage,
  newProgress,
  progressSchedule,
  projectLines,
  reviseProgress,
  type StageSpec,
} from './financial-progress.ts';
import { applyDeposit, recordDeposit, recordInvoicePayment } from './financial-payments.ts';

type Viewer = WorkContext;
export async function financialViewer<C extends Viewer>(db: PoolClient, c: C): Promise<C> {
  const crewIds = (
    await db.query('SELECT crew_id FROM fsm.current_crew_memberships WHERE tenant_id=$1 AND member_id=$2', [
      c.actor.tenantId,
      c.actor.memberId,
    ])
  ).rows.map((x) => x.crew_id);
  return {
    ...c,
    policy: {
      ...c.policy,
      principal: { ...c.policy.principal, crewIds },
      transaction: db,
      evidence: { ...c.policy.evidence, payment: { transitionAllowed: true, postedImmutable: true } },
    },
  };
}
export function financialPermission(
  c: Pick<Viewer,'policy'>,
  featureId: string,
  target: Target,
  write: boolean,
  named?: string
) {
  if (!grantedScope(c.policy.grants, 'pricing', 'read') && write) return deny();
  const scope = {
    surface: 'api' as const,
    operation: write ? ('write' as const) : ('read' as const),
    featureId,
    target,
  };
  const d = named ? authorizeNamed(c.policy, named, scope) : authorize(c.policy, scope);
  if (!d.allowed) return deny();
  return d;
}
const can = (fn: () => unknown) => {
  try {
    fn();
    return true;
  } catch (e) {
    if (e instanceof WorkError) return false;
    throw e;
  }
};
type FinancialTargetContext={actor:Pick<Viewer['actor'],'tenantId'>;policy:Viewer['policy']};
export async function financialClientTarget(db: PoolClient, c: FinancialTargetContext, k: string) {
  return {
    tenantId: c.actor.tenantId,
    id: id(k),
    customerId: k,
    ...(await clientPolicyTarget(db, c.actor, k)),
  };
}
export async function financialInvoiceTarget(db: PoolClient, c: FinancialTargetContext, k: string) {
  const row = (
    await db.query('SELECT client_id,created_by FROM invoices WHERE tenant_id=$1 AND id=$2', [
      c.actor.tenantId,
      id(k),
    ])
  ).rows[0];
  if (!row) return lost('Invoice unavailable.');
  const sources = (
    await db.query('SELECT job_id FROM invoice_sources WHERE tenant_id=$1 AND invoice_id=$2', [
      c.actor.tenantId,
      k,
    ])
  ).rows;
  if (!sources.length) {
    const a = await financialClientTarget(db, c, row.client_id);
    return { ...a, id: k, ownerId: row.created_by ?? a.ownerId };
  }
  const targets: Target[] = [];
  for (const s of sources) targets.push(await jobTarget(db, c.actor.tenantId, s.job_id));
  return invoiceJobTarget(c, k, row.client_id, row.created_by, targets);
}

function invoiceJobTarget(
  c: FinancialTargetContext,
  id: string,
  customerId: string,
  createdBy: string | null,
  targets: Target[],
): Target {
  return {
    tenantId: c.actor.tenantId,
    id,
    customerId,
    ownerId:
      targets.length === 1
        ? (createdBy ?? targets[0].ownerId)
        : targets.every((x) => x.ownerId === targets[0].ownerId)
          ? targets[0].ownerId
          : undefined,
    memberIds: (targets[0].memberIds ?? []).filter((id) => targets.every((x) => x.memberIds?.includes(id))),
    crewIds:
      targets.length === 1
        ? targets[0].crewIds
        : targets.every((x) => x.crewIds?.some((id) => c.policy.principal.crewIds?.includes(id)))
          ? c.policy.principal.crewIds
          : [],
  };
}
interface BillingInvoiceRow {
  id: string;
  clientId: string;
  createdBy: string | null;
  recentPaidMinor: string;
}
interface JobPolicyFacts {
  ownerId: string | null;
  memberIds: string[];
  crewIds: string[];
}

// One transaction-scoped cursor at a time. Extra policy/amount data is bounded by a page;
// the response still contains the complete ordered lists required by existing callers.
async function* billingPages<R extends QueryResultRow>(db: PoolClient, select: string, args: unknown[]) {
  await db.query('DECLARE billing_workspace_rows NO SCROLL CURSOR FOR ' + select, args);
  for (;;) {
    const { rows } = await db.query<R>('FETCH FORWARD 500 FROM billing_workspace_rows');
    if (!rows.length) break;
    yield rows;
    if (rows.length < 500) break;
  }
  await db.query('CLOSE billing_workspace_rows');
}

async function invoicePageTargets(db: PoolClient, c: Viewer, rows: BillingInvoiceRow[]) {
  const tenantId = c.actor.tenantId;
  const sources = await db.query<
    JobPolicyFacts & { invoiceId: string; jobId: string; visibleId: string | null }
  >(
    `
    SELECT s.invoice_id AS "invoiceId",s.job_id AS "jobId",a.id AS "visibleId",
      a.owner_id AS "ownerId",a.member_ids AS "memberIds",a.crew_ids AS "crewIds"
    FROM invoice_sources s LEFT JOIN fsm.job_access a ON (a.tenant_id,a.id)=(s.tenant_id,s.job_id)
    WHERE s.tenant_id=$1 AND s.invoice_id=ANY($2::uuid[])`,
    [tenantId, rows.map((i) => i.id)],
  );
  const jobsByInvoice = new Map<string, Target[]>();
  for (const row of sources.rows) {
    if (!row.visibleId) return lost('Job unavailable.');
    const targets = jobsByInvoice.get(row.invoiceId) ?? [];
    targets.push({
      id: row.jobId,
      tenantId,
      ownerId: row.ownerId ?? undefined,
      memberIds: row.memberIds,
      crewIds: row.crewIds,
    });
    jobsByInvoice.set(row.invoiceId, targets);
  }
  const clients = await clientPolicyTargets(
    db,
    tenantId,
    rows.filter((row) => !jobsByInvoice.has(row.id)).map((row) => row.clientId),
  );
  const targets = new Map<string, Target>();
  for (const row of rows) {
    const jobs = jobsByInvoice.get(row.id);
    if (jobs) targets.set(row.id, invoiceJobTarget(c, row.id, row.clientId, row.createdBy, jobs));
    else {
      const facts = clients.get(row.clientId)!;
      targets.set(row.id, {
        id: row.id,
        tenantId,
        customerId: row.clientId,
        ownerId: row.createdBy ?? facts.ownerId ?? undefined,
        memberIds: facts.memberIds,
        crewIds: facts.crewIds,
      });
    }
  }
  return targets;
}

export function financialPreview(c: Viewer): Viewer {
  return {
    ...c,
    policy: {
      ...c.policy,
      evidence: {
        ...c.policy.evidence,
        transition: { expected: 'available', current: 'available', permitted: true },
      },
    },
  };
}

export async function financialInvoicePageRows(db: PoolClient, c: Viewer, page: BillingInvoiceRow[]) {
  if (!page.length || !grantedScope(c.policy.grants, 'pricing', 'read')) return [];
  const preview = financialPreview(c);
  const targets = await invoicePageTargets(db, c, page);
  const authorized = page.filter(row => can(() => financialPermission(c, 'FIN-037', targets.get(row.id)!, false)));
  const amounts = await readInvoiceMoneyBatch(db, c.actor.tenantId, authorized.map(row => row.id));
  return authorized.map(row => {
    const target = targets.get(row.id)!;
    return {
      ...amounts.get(row.id)!,
      recentPaidMinor: row.recentPaidMinor,
      canRecord: can(() => financialPermission(preview, 'FIN-066', target, true)),
      canCredit: can(() => financialPermission(preview, 'FIN-047', target, true)),
      canVoid: can(() => financialPermission(preview, 'FIN-038', target, true)),
      canWriteOff: can(() => financialPermission(preview, 'FIN-039', target, true)),
    };
  });
}

export async function staffBillingHome(db: PoolClient, c: Viewer) {
  const t = c.actor.tenantId,
    clients = [],
    jobs = [],
    invoices = [];
  const cfg = (
    await db.query<{ currency: string; today: string }>(
      "SELECT currency,to_char(now() AT TIME ZONE timezone,'YYYY-MM-DD') today FROM tenants WHERE id=$1",
      [t],
    )
  ).rows[0];
  const preview = financialPreview(c);
  const clientQuery = `SELECT c.id,c.display_name name FROM clients c
    WHERE c.tenant_id=$1 AND c.archived_at IS NULL AND c.merged_into IS NULL ORDER BY c.display_name,c.id`;
  for await (const page of billingPages<{ id: string; name: string }>(db, clientQuery, [t])) {
    const clientFacts = await clientPolicyTargets(
      db,
      t,
      page.map((row) => row.id),
    );
    for (const row of page) {
      const facts = clientFacts.get(row.id)!;
      const a = {
        id: row.id,
        tenantId: t,
        customerId: row.id,
        ownerId: facts.ownerId ?? undefined,
        memberIds: facts.memberIds,
        crewIds: facts.crewIds,
      };
      if (!can(() => financialPermission(c, 'OPS001', a, false))) continue;
      const create = can(() => financialPermission(preview, 'FIN-028', a, true)),
        statement = can(() => financialPermission(c, 'FIN-045', a, false)),
        deposit = can(() => financialPermission(preview, 'FIN-040', a, true));
      if (create || statement || deposit)
        clients.push({
          id: row.id,
          name: row.name,
          canCreate: create,
          canStatement: statement,
          canDeposit: deposit,
        });
    }
  }
  const jobQuery = `SELECT j.id,j.client_id AS "clientId",j.property_id AS "propertyId",j.title,j.kind,j.status,
    a.id AS "visibleId",a.owner_id AS "ownerId",a.member_ids AS "memberIds",a.crew_ids AS "crewIds"
    FROM jobs j LEFT JOIN fsm.job_access a ON (a.tenant_id,a.id)=(j.tenant_id,j.id)
    WHERE j.tenant_id=$1 AND j.status<>'archived' ORDER BY j.job_number`;
  type JobRow = JobPolicyFacts & {
    id: string;
    clientId: string;
    propertyId: string;
    title: string;
    kind: string;
    status: string;
    visibleId: string | null;
  };
  for await (const page of billingPages<JobRow>(db, jobQuery, [t])) {
    for (const { ownerId, memberIds, crewIds, visibleId, ...j } of page) {
      if (!visibleId) return lost('Job unavailable.');
      const a = { id: j.id, tenantId: t, ownerId: ownerId ?? undefined, memberIds, crewIds };
      if (
        can(() => financialPermission(c, 'OPS059', a, false)) &&
        can(() => financialPermission(c, 'FIN-037', a, false))
      )
        jobs.push({
          ...j,
          canCreate: can(() => financialPermission(preview, 'FIN-028', a, true)),
          canSchedule: can(() => financialPermission(preview, 'FIN-041', a, true)),
          canDeposit: can(() => financialPermission(preview, 'FIN-040', a, true)),
        });
    }
  }
  const invoiceQuery = `SELECT i.id,i.client_id AS "clientId",i.created_by AS "createdBy",coalesce(recent.amount,0)::text AS "recentPaidMinor"
    FROM invoices i LEFT JOIN (
      SELECT a.invoice_id,sum(a.amount_minor) amount FROM payment_allocations a
      JOIN payments p ON (p.tenant_id,p.id)=(a.tenant_id,a.payment_id)
      JOIN tenants t ON t.id=a.tenant_id
      WHERE a.tenant_id=$1 AND p.received_at>=(($2::date-29)::timestamp AT TIME ZONE t.timezone)
        AND p.received_at<(($2::date+1)::timestamp AT TIME ZONE t.timezone) GROUP BY a.invoice_id
    ) recent ON recent.invoice_id=i.id WHERE i.tenant_id=$1 AND i.state IN('draft','issued','paid','written_off','void')
    ORDER BY i.issued_on DESC,i.number DESC`;
  for await (const page of billingPages<BillingInvoiceRow>(db, invoiceQuery, [t, cfg.today])) {
    invoices.push(...await financialInvoicePageRows(db, c, page));
  }
  const eligible = clients.filter((client) => client.canStatement || client.canDeposit).map((c) => c.id);
  const credits = (
    await db.query(
      `SELECT c.id,c.client_id AS "clientId",c.currency,c.kind, (c.original_minor-coalesce((SELECT sum(a.amount_minor) FROM credit_applications a WHERE a.tenant_id=c.tenant_id AND a.credit_id=c.id AND a.release_entry_id IS NULL),0)-coalesce((SELECT sum(r.principal_minor) FROM refunds r WHERE r.tenant_id=c.tenant_id AND r.credit_id=c.id AND r.state NOT IN('paused','failed')),0))::text AS "availableMinor"
 FROM client_credits c WHERE c.tenant_id=$1 AND c.client_id=ANY($2::uuid[]) ORDER BY c.client_id,c.id`,
      [t, eligible],
    )
  ).rows.filter((x) => BigInt(x.availableMinor) > 0n);
  return { ...cfg, clients, jobs, invoices, credits };
}
// Evaluated against the authorized job alias j, both for display and under the issue command's job lock.
export const savedLineInvoiceState = `CASE WHEN EXISTS (
  SELECT FROM billing_schedules b WHERE (b.tenant_id,b.job_id)=(j.tenant_id,j.id)
  AND b.stopped_at IS NULL AND b.mode IN ('periodic','per_visit')
) THEN 'recurring' WHEN EXISTS (
  SELECT FROM invoices i WHERE i.tenant_id=j.tenant_id AND i.state NOT IN ('void','reverted')
  AND (EXISTS (SELECT FROM invoice_sources s WHERE (s.tenant_id,s.invoice_id,s.job_id)=(j.tenant_id,i.id,j.id))
    OR EXISTS (SELECT FROM invoice_lines l WHERE (l.tenant_id,l.invoice_id,l.job_id)=(j.tenant_id,i.id,j.id)))
) THEN 'invoiced' END`;

export async function staffIssueInvoice(
  db: PoolClient,
  c: Viewer,
  i: {
    commandId: string;
    clientId: string;
    jobId?: string;
    requireUnbilledJob?: boolean;
    issuedOn: string;
    dueOn?: string;
    term?: Term;
    currency: string;
    lines?: InvoiceLine[];
    propertyId?: string;
    discountMinor?: string; discountBps?:number;
    taxProfileId?: string;
    allowPartial?: boolean;
    allowCard?: boolean;
    allowAch?: boolean;
  }
) {
  const t = c.actor.tenantId,
    a = i.jobId ? await jobTarget(db, t, id(i.jobId)) : await financialClientTarget(db, c, i.clientId);
  financialPermission(c, 'FIN-028', a, true);
  return financialCommand(db, c, 'invoice.issue', i, async () => {
    const j = i.jobId
      ? (
          await db.query('SELECT client_id,property_id,currency FROM jobs WHERE tenant_id=$1 AND id=$2 FOR UPDATE', [
            t,
            i.jobId,
          ])
        ).rows[0]
      : null;
    if (
      i.jobId &&
      (await db.query('SELECT FROM progress_contracts WHERE tenant_id=$1 AND job_id=$2', [t, i.jobId])).rowCount
    )
      return conflict('Issue this project through its progress schedule.');
    if (i.requireUnbilledJob && (!j || (await db.query(
      `SELECT ${savedLineInvoiceState} reason FROM jobs j WHERE tenant_id=$1 AND id=$2`, [t, i.jobId],
    )).rows[0].reason)) return conflict('The job has an invoice or an active billing schedule.');
    const terms=await resolveInvoiceTerms(db,t,i.clientId,i.issuedOn,i.term,i.dueOn);
    return issueInvoiceDocument(db, {
      tenantId: t,
      clientId: i.clientId,
      jobId: i.jobId,
      memberId: c.actor.memberId,
      propertyId: j?.property_id ?? i.propertyId,
      currency: i.currency,
      issuedOn: i.issuedOn,
      dueOn: terms.dueOn, appliedTerm:{id:terms.termId,label:terms.label},
      lines: i.lines ?? (i.jobId ? await projectLines(db, t, i.jobId) : []),
      sourceKey: 'staff/' + i.commandId,
      discountMinor: i.discountMinor, discountBps:i.discountBps,
      taxProfileId: i.taxProfileId,
      allowPartial: i.allowPartial,
      allowCard: i.allowCard,
      allowAch: i.allowAch,
    });
  });
}
export async function staffDeposit(
  db: PoolClient,
  c: Viewer,
  i: {
    commandId: string;
    clientId: string;
    jobId?: string;
    quoteId?: string;
    amountMinor: string;
    currency: string;
    receivedOn: string;
    method: string;
    reference?: string;
  }
) {
  const t = c.actor.tenantId,
    a = i.jobId ? await jobTarget(db, t, id(i.jobId)) : await financialClientTarget(db, c, i.clientId);
  financialPermission(c, 'FIN-040', a, true);
  if (i.quoteId) {
    const quote = await staffQuoteContext(db, c, id(i.quoteId));
    if (!mayPrice(quote)) return deny();
    financialPermission(c, 'FIN-040', quote.target, true);
  }
  return financialCommand(db, c, 'deposit.record', i, async () => {
    if (
      i.jobId &&
      !(
        await db.query('SELECT FROM jobs WHERE tenant_id=$1 AND id=$2 AND client_id=$3 AND currency=$4', [
          t,
          i.jobId,
          i.clientId,
          i.currency,
        ])
      ).rowCount
    )
      return conflict('Deposit job and customer differ.');
    if (
      i.quoteId &&
      !(
        await db.query('SELECT FROM quotes WHERE tenant_id=$1 AND id=$2 AND client_id=$3 AND currency=$4', [
          t,
          id(i.quoteId),
          i.clientId,
          i.currency,
        ])
      ).rowCount
    )
      return conflict('Deposit quote and customer differ.');
    return recordDeposit(db, { ...i, tenantId: t, memberId: c.actor.memberId });
  });
}
export async function staffProgress(db: PoolClient, c: Viewer, key: string) {
  const t = c.actor.tenantId,
    a = await jobTarget(db, t, id(key));
  financialPermission(c, 'FIN-037', a, false);
  if (!grantedScope(c.policy.grants, 'pricing', 'read')) return deny();
  const schedule = await progressSchedule(db, t, key);
  const credits = (
    await db.query(
      `SELECT c.id,c.original_minor::text AS "amountMinor",c.currency,(c.original_minor-coalesce((SELECT sum(x.amount_minor) FROM credit_applications x WHERE x.tenant_id=c.tenant_id AND x.credit_id=c.id AND x.release_entry_id IS NULL),0)-coalesce((SELECT sum(r.principal_minor) FROM refunds r WHERE r.tenant_id=c.tenant_id AND r.credit_id=c.id AND r.state NOT IN('failed','paused')),0))::text AS "remainingMinor"
 FROM client_credits c JOIN jobs j ON(j.tenant_id,j.client_id,j.currency)=(c.tenant_id,c.client_id,c.currency) WHERE j.tenant_id=$1 AND j.id=$2 AND c.kind='deposit' AND (c.quote_id IS NULL OR c.quote_id=j.quote_id)
 AND NOT EXISTS (SELECT FROM progress_stages s WHERE s.tenant_id=c.tenant_id AND s.target_credit_id=c.id) ORDER BY c.id`,
      [t, key]
    )
  ).rows.filter((r) => BigInt(r.remainingMinor) > 0n);
  return { schedule, credits };
}
export async function staffCreateProgress(
  db: PoolClient,
  c: Viewer,
  i: {
    commandId: string;
    jobId: string;
    issuedOn: string;
    depositCreditId?: string;
    depositMinor?: string;
    stages: StageSpec[];
  }
) {
  const a = await jobTarget(db, c.actor.tenantId, id(i.jobId));
  financialPermission(c, 'FIN-041', a, true);
  financialPermission(c, 'FIN-028', a, true);
  if (i.depositCreditId) financialPermission(c, 'FIN-040', a, true);
  return financialCommand(db, c, 'progress.create', i, () =>
    newProgress(db, c.actor.tenantId, c.actor.memberId, i)
  );
}
export async function staffModifyProgress(
  db: PoolClient,
  c: Viewer,
  i: Parameters<typeof reviseProgress>[3] & { commandId: string }
) {
  const a = await jobTarget(db, c.actor.tenantId, id(i.jobId));
  financialPermission(c, 'FIN-042', a, true);
  financialPermission(c, 'OPS060', a, true);
  return financialCommand(db, c, 'progress.modify', i, () =>
    reviseProgress(db, c.actor.tenantId, c.actor.memberId, i)
  );
}
export async function staffIssueStage(
  db: PoolClient,
  c: Viewer,
  i: { commandId: string; jobId: string; stageId: string; issuedOn: string }
) {
  const a = await jobTarget(db, c.actor.tenantId, id(i.jobId));
  financialPermission(c, 'FIN-041', a, true);
  financialPermission(c, 'FIN-028', a, true);
  return financialCommand(db, c, 'progress.issue', i, () =>
    issueStage(db, c.actor.tenantId, c.actor.memberId, i.jobId, i.stageId, i.issuedOn)
  );
}
export async function staffPayment(
  db: PoolClient,
  c: Viewer,
  i: Omit<Parameters<typeof recordInvoicePayment>[1], 'memberId' | 'tenantId'>
) {
  const a = await financialInvoiceTarget(db, c, id(i.invoiceId));
  financialPermission(c, 'FIN-066', a, true);
  return financialCommand(db, c, 'payment.record', i, () =>
    recordInvoicePayment(db, { ...i, tenantId: c.actor.tenantId, memberId: c.actor.memberId })
  );
}
export async function staffStatement(db: PoolClient, c: Viewer, key: string, currency: string) {
  const t = c.actor.tenantId,
    a = await financialClientTarget(db, c, key);
  const proof = financialPermission(c, 'FIN-045', a, false);
  if (proof.scope !== 'all' && !can(() => financialPermission(c, 'OPS001', a, false))) return deny();
  const entries = (
    await db.query(
      `SELECT je.id,je.document_key AS document,je.event_type AS event,to_char(je.effective_on,'YYYY-MM-DD') AS date,je.memo,
  sum(l.debit_minor-l.credit_minor) FILTER(WHERE ca.control_role='accounts_receivable')::text AS "arChangeMinor",
  coalesce(sum(l.debit_minor-l.credit_minor) FILTER(WHERE ca.control_role='client_credit_liability'),0)::text AS "creditChangeMinor",
  sum(l.debit_minor-l.credit_minor)::text AS "changeMinor" FROM journal_lines l JOIN journal_entries je ON(je.tenant_id,je.id)=(l.tenant_id,l.entry_id)
  JOIN chart_accounts ca ON(ca.tenant_id,ca.id)=(l.tenant_id,l.account_id) WHERE l.tenant_id=$1 AND l.client_id=$2 AND je.currency=$3 AND je.posted
  AND ca.control_role IN('accounts_receivable','client_credit_liability') GROUP BY je.tenant_id,je.id ORDER BY je.effective_on,je.created_at,je.id`,
      [t, key, currency]
    )
  ).rows;
  let balance = 0n;
  const lines = entries.map((e) => {
    balance += BigInt(e.changeMinor);
    return { ...e, balanceMinor: balance.toString() };
  });
  return { clientId: key, currency, balanceMinor: balance.toString(), lines };
}
export async function trialBalance(db: PoolClient, c: Viewer) {
  if (
    !['admin', 'owner'].includes(c.policy.principal.role ?? '') ||
    grantedScope(c.policy.grants, 'accounting', 'reconcile') !== 'all' ||
    grantedScope(c.policy.grants, 'ledger', 'read') !== 'all'
  )
    return deny();
  financialPermission(c, 'FIN-045', { id: c.actor.tenantId, tenantId: c.actor.tenantId }, false);
  return (
    await db.query(
      'SELECT j.currency,sum(l.debit_minor)::text AS "debitsMinor",sum(l.credit_minor)::text AS "creditsMinor" FROM journal_lines l JOIN journal_entries j ON(j.tenant_id,j.id)=(l.tenant_id,l.entry_id) WHERE j.tenant_id=$1 AND j.posted GROUP BY j.currency ORDER BY j.currency',
      [c.actor.tenantId]
    )
  ).rows;
}

export async function staffApplyCredit(
  db: PoolClient,
  c: Viewer,
  i: { commandId: string; invoiceId: string; creditId: string; amountMinor: string; appliedOn: string }
) {
  const t = c.actor.tenantId,
    target = await financialInvoiceTarget(db, c, id(i.invoiceId));
  financialPermission(c, 'FIN-047', target, true);
  return financialCommand(db, c, 'credit.apply', i, async () => {
    const inv = await readInvoiceMoney(db, t, i.invoiceId),
      credit = (
        await db.query(
          'SELECT client_id,currency,quote_id FROM client_credits WHERE tenant_id=$1 AND id=$2 FOR UPDATE',
          [t, id(i.creditId)]
        )
      ).rows[0];
    if (!credit || credit.client_id !== inv.clientId || credit.currency !== inv.currency)
      return lost('Customer credit unavailable.');
    const job =
      (
        await db.query(
          `SELECT s.job_id FROM invoice_sources s JOIN jobs j ON(j.tenant_id,j.id)=(s.tenant_id,s.job_id)
       WHERE s.tenant_id=$1 AND s.invoice_id=$2 AND ($3::uuid IS NULL OR j.quote_id=$3) ORDER BY s.job_id LIMIT 1`,
          [t, inv.id, credit.quote_id]
        )
      ).rows[0]?.job_id ?? null;
    if (credit.quote_id && !job) return conflict('This deposit belongs to work approved on another quote.');
    await applyDeposit(
      db,
      t,
      inv,
      i.creditId,
      job,
      c.actor.memberId,
      day(i.appliedOn),
      i.amountMinor,
      'credit/' + i.commandId
    );
    return readInvoiceMoney(db, t, inv.id);
  });
}
