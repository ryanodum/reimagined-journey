import type { PoolClient } from 'pg';
import { issueInvoiceDocument } from './financial-invoices.ts';
import { financialCommand, money, postJournal } from './financial-ledger.ts';
import {
  access,
  bad,
  command,
  conflict,
  day,
  id,
  lost,
  note,
  tenantTarget,
  type WorkContext,
} from './workforce-access.ts';

type Db = PoolClient;
type Context = WorkContext;
type Command = { commandId: string };
type ProjectKey = { projectId: string };
type Terms = {
  name: string;
  description?: string | null;
  status?: string;
  contractValueMinor: string;
  retainageBps?: number;
  startOn?: string | null;
  targetEndOn?: string | null;
};
type Billing = Command & { amountMinor: string; issuedOn: string; dueOn: string };
const required = (v: string, max: number) => note(v, max) || bad('A name or number is required.');
const statuses = ['planning', 'active', 'on_hold', 'completed', 'closed'];

function scope(c: Context, write = false) {
  access(
    c,
    'OPS001',
    tenantTarget(c),
    write ? 'write' : 'read',
    write ? 'editCommercialProjects' : 'readCommercialProjects',
  );
}
function terms(i: Terms) {
  if (!statuses.includes(i.status ?? 'planning')) bad('Unknown project status.');
  if (!Number.isInteger(i.retainageBps ?? 0) || (i.retainageBps ?? 0) < 0 || (i.retainageBps ?? 0) > 5000)
    bad('Retainage must be between 0 and 5,000 basis points.');
  if (i.startOn && i.targetEndOn && i.startOn > i.targetEndOn) bad('The target end precedes the start.');
  return [
    required(i.name, 240),
    note(i.description, 4000) || null,
    i.status ?? 'planning',
    money(i.contractValueMinor).toString(),
    i.retainageBps ?? 0,
    i.startOn ? day(i.startOn) : null,
    i.targetEndOn ? day(i.targetEndOn) : null,
  ];
}

const projectFields = `p.id,p.project_number "projectNumber",p.client_id "clientId",p.property_id "propertyId",
  p.name,p.description,p.status,p.currency,p.contract_value_minor::text "contractValueMinor",p.retainage_bps "retainageBps",
  p.start_on::text "startOn",p.target_end_on::text "targetEndOn"`;

async function project(db: Db, c: Context, key: string) {
  return (
    (
      await db.query(`SELECT ${projectFields} FROM commercial_projects p WHERE p.tenant_id=$1 AND p.id=$2`, [
        c.actor.tenantId,
        id(key),
      ])
    ).rows[0] ?? lost('Project unavailable.')
  );
}

export async function listCommercialProjects(db: Db, c: Context) {
  scope(c);
  return (
    await db.query(
      `SELECT ${projectFields}, coalesce((SELECT jsonb_agg(jsonb_build_object(
    'jobId',j.job_id,'phaseName',j.phase_name,'phasePosition',j.phase_position,'budgetMinor',j.budget_minor::text)
    ORDER BY j.phase_position,j.job_id) FROM project_jobs j WHERE (j.tenant_id,j.project_id)=(p.tenant_id,p.id)), '[]') phases
    FROM commercial_projects p WHERE p.tenant_id=$1 ORDER BY p.project_number`,
      [c.actor.tenantId],
    )
  ).rows;
}

export async function createCommercialProject(
  db: Db,
  c: Context,
  i: Command &
    Terms & {
      projectNumber: string;
      clientId: string;
      propertyId?: string;
      currency: string;
    },
) {
  scope(c, true);
  if (!/^[A-Z]{3}$/.test(i.currency)) bad('Enter an ISO currency.');
  return command(
    db,
    c,
    'project.create',
    i,
    async () =>
      (
        await db.query(
          `INSERT INTO commercial_projects(tenant_id,project_number,client_id,property_id,currency,created_by,
        name,description,status,contract_value_minor,retainage_bps,start_on,target_end_on)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) ON CONFLICT(tenant_id,project_number) DO NOTHING RETURNING id`,
          [
            c.actor.tenantId,
            required(i.projectNumber, 120),
            id(i.clientId),
            i.propertyId ? id(i.propertyId) : null,
            i.currency,
            c.actor.memberId,
            ...terms(i),
          ],
        )
      ).rows[0] ?? conflict('Project number is already in use.'),
  );
}

export async function updateCommercialProject(db: Db, c: Context, i: Command & ProjectKey & Partial<Terms>) {
  scope(c, true);
  return command(db, c, 'project.update', i, async () => {
    const current = await project(db, c, i.projectId);
    return (
      await db.query(
        `UPDATE commercial_projects SET name=$3,description=$4,status=$5,contract_value_minor=$6,
      retainage_bps=$7,start_on=$8,target_end_on=$9,updated_at=now() WHERE tenant_id=$1 AND id=$2 RETURNING id`,
        [c.actor.tenantId, current.id, ...terms({ ...current, ...i } as Terms)],
      )
    ).rows[0];
  });
}

export async function linkProjectJob(
  db: Db,
  c: Context,
  i: Command &
    ProjectKey & {
      jobId: string;
      phaseName: string;
      phasePosition?: number;
      budgetMinor?: string;
    },
) {
  scope(c, true);
  return command(db, c, 'project.link', i, async () => {
    if (
      !Number.isInteger(i.phasePosition ?? 1) ||
      (i.phasePosition ?? 1) < 1 ||
      (i.phasePosition ?? 1) > 32767
    )
      return bad('Enter a phase position between 1 and 32,767.');
    const p = await project(db, c, i.projectId);
    const result = await db.query(
      `INSERT INTO project_jobs(tenant_id,project_id,job_id,phase_name,phase_position,budget_minor)
      SELECT tenant_id,$2,id,$4,$5,$6 FROM jobs WHERE tenant_id=$1 AND id=$3 AND client_id=$7 AND currency=$8
        AND ($9::uuid IS NULL OR property_id=$9)
      ON CONFLICT(tenant_id,job_id) DO UPDATE SET phase_name=excluded.phase_name,phase_position=excluded.phase_position,
        budget_minor=excluded.budget_minor WHERE project_jobs.project_id=excluded.project_id RETURNING job_id id`,
      [
        c.actor.tenantId,
        p.id,
        id(i.jobId),
        required(i.phaseName, 240),
        i.phasePosition ?? 1,
        money(i.budgetMinor ?? '0'),
        p.clientId,
        p.currency,
        p.propertyId,
      ],
    );
    return (
      result.rows[0] ?? conflict('Choose an unassigned job with the project customer, site and currency.')
    );
  });
}

// Read the posted asset account for the original hold and every release. Cached status fields never authorize money.
const retainageBalances = `WITH movements AS (
  SELECT r.id,r.hold_journal_id entry_id FROM project_retainage_entries r WHERE r.tenant_id=$1 AND r.project_id=$2
  UNION ALL
  SELECT d.released_entry_id,i.issue_entry_id FROM project_billing_documents d
    JOIN invoices i ON (i.tenant_id,i.id)=(d.tenant_id,d.invoice_id)
    WHERE d.tenant_id=$1 AND d.project_id=$2 AND d.released_entry_id IS NOT NULL
), balances AS (
  SELECT m.id,sum(l.debit_minor) retained,sum(l.credit_minor) released,sum(l.debit_minor-l.credit_minor) held
  FROM movements m JOIN journal_entries j ON j.tenant_id=$1 AND j.id=m.entry_id AND j.posted
  JOIN journal_lines l ON (l.tenant_id,l.entry_id)=(j.tenant_id,j.id)
  JOIN chart_accounts a ON (a.tenant_id,a.id)=(l.tenant_id,l.account_id)
  WHERE a.control_role='retainage_receivable' GROUP BY m.id
)`;

export async function listProjectRetainage(db: Db, c: Context, i: ProjectKey) {
  scope(c);
  return (
    await db.query(
      `${retainageBalances} SELECT b.id,r.source_invoice_id "sourceInvoiceId",i.number,
    b.retained::text "retainedMinor",b.released::text "releasedMinor",b.held::text "heldMinor",r.status
    FROM balances b JOIN project_retainage_entries r ON r.tenant_id=$1 AND r.id=b.id
    JOIN invoices i ON (i.tenant_id,i.id)=(r.tenant_id,r.source_invoice_id) ORDER BY i.number`,
      [c.actor.tenantId, id(i.projectId)],
    )
  ).rows;
}

export async function listProjectInvoices(db: Db, c: Context, i: ProjectKey) {
  scope(c);
  return (
    await db.query(
      `SELECT v.id,v.number,v.total_minor::text "totalMinor",d.released_entry_id IS NOT NULL "isRelease"
    FROM project_billing_documents d JOIN invoices v ON (v.tenant_id,v.id)=(d.tenant_id,d.invoice_id)
    WHERE d.tenant_id=$1 AND d.project_id=$2 ORDER BY v.issued_on DESC,v.number DESC`,
      [c.actor.tenantId, id(i.projectId)],
    )
  ).rows;
}

export async function issueProjectProgressInvoice(db: Db, c: Context, i: Billing & ProjectKey) {
  scope(c, true);
  return financialCommand(db, c, 'project.draw', i, async () => {
    const p = await project(db, c, i.projectId),
      t = c.actor.tenantId;
    const gross = money(i.amountMinor, true),
      retained = (gross * BigInt(p.retainageBps) + 5000n) / 10000n;
    const lines = [
      {
        description: p.projectNumber + ' progress billing',
        quantity: '1',
        unitPriceMinor: gross.toString(),
        taxable: false,
      },
    ];
    if (retained)
      lines.push({
        description: 'Less retainage withheld',
        quantity: '1',
        unitPriceMinor: (-retained).toString(),
        taxable: false,
      });
    const invoice = await issueInvoiceDocument(db, {
      tenantId: t,
      clientId: p.clientId,
      propertyId: p.propertyId,
      memberId: c.actor.memberId,
      projectBilling: 'progress',
      sourceKey: 'project/draw/' + i.commandId,
      issuedOn: day(i.issuedOn),
      dueOn: day(i.dueOn),
      currency: p.currency,
      lines,
    });
    await db.query(
      'INSERT INTO project_billing_documents(tenant_id,project_id,invoice_id) VALUES($1,$2,$3)',
      [t, p.id, invoice.id],
    );
    let retainageEntryId: string | null = null;
    if (retained) {
      const journal = await postJournal(db, {
        tenantId: t,
        key: 'project/hold/' + invoice.id,
        document: 'invoice/' + invoice.id,
        event: 'project.retainage_held',
        date: i.issuedOn,
        currency: p.currency,
        memo: invoice.number + ' retainage withheld',
        actor: c.actor.memberId,
        lines: [
          { account: 'retainage_receivable', amount: retained, clientId: p.clientId },
          { account: 'accounts_receivable', amount: -retained, clientId: p.clientId },
        ],
      });
      retainageEntryId = (
        await db.query(
          `INSERT INTO project_retainage_entries(tenant_id,project_id,source_invoice_id,currency,retained_minor,hold_journal_id)
        VALUES($1,$2,$3,$4,$5,$6) RETURNING id`,
          [t, p.id, invoice.id, p.currency, retained, journal],
        )
      ).rows[0].id;
    }
    return { id: invoice.id, number: invoice.number, totalMinor: invoice.totalMinor, retainageEntryId };
  });
}

export async function releaseProjectRetainage(
  db: Db,
  c: Context,
  i: Billing & ProjectKey & { retainageEntryId: string },
) {
  scope(c, true);
  return financialCommand(db, c, 'project.release', i, async () => {
    const p = await project(db, c, i.projectId),
      t = c.actor.tenantId,
      amount = money(i.amountMinor, true);
    const balance = (
      await db.query(
        `${retainageBalances} SELECT b.*,v.issued_on::text draw_on FROM balances b
      JOIN project_retainage_entries r ON r.tenant_id=$1 AND r.id=b.id
      JOIN invoices v ON (v.tenant_id,v.id)=(r.tenant_id,r.source_invoice_id) WHERE b.id=$3`,
        [t, p.id, id(i.retainageEntryId)],
      )
    ).rows[0];
    if (!balance) return lost('Retainage entry unavailable.');
    if (amount > BigInt(balance.held)) return conflict('Release exceeds the outstanding retainage.');
    if (day(i.issuedOn) < balance.draw_on) return bad('Release date precedes the original draw.');
    const invoice = await issueInvoiceDocument(db, {
      tenantId: t,
      clientId: p.clientId,
      propertyId: p.propertyId,
      memberId: c.actor.memberId,
      sourceKey: 'project/release/' + i.commandId,
      projectBilling: 'release',
      issuedOn: i.issuedOn,
      dueOn: day(i.dueOn),
      currency: p.currency,
      lines: [
        {
          description: p.projectNumber + ' retainage release',
          quantity: '1',
          unitPriceMinor: amount.toString(),
          taxable: false,
        },
      ],
    });
    await db.query(
      'INSERT INTO project_billing_documents(tenant_id,project_id,invoice_id,released_entry_id) VALUES($1,$2,$3,$4)',
      [t, p.id, invoice.id, balance.id],
    );
    await db.query(
      `UPDATE project_retainage_entries r SET released_minor=$4,status=$5,release_invoice_id=v.id,
      release_journal_id=v.issue_entry_id,updated_at=now() FROM invoices v WHERE r.tenant_id=$1 AND r.id=$2 AND v.tenant_id=$1 AND v.id=$3`,
      [
        t,
        balance.id,
        invoice.id,
        BigInt(balance.released) + amount,
        amount === BigInt(balance.held) ? 'released' : 'partially_released',
      ],
    );
    return {
      id: invoice.id,
      number: invoice.number,
      totalMinor: invoice.totalMinor,
      retainageEntryId: balance.id,
    };
  });
}

export async function projectWipReport(db: Db, c: Context, i: ProjectKey) {
  access(c, 'OPS001', tenantTarget(c), 'read', 'readProjectWip');
  return (
    (
      await db.query(
        `${retainageBalances}, phases AS (
    SELECT j.id,j.kind,pj.budget_minor FROM project_jobs pj JOIN jobs j ON (j.tenant_id,j.id)=(pj.tenant_id,pj.job_id)
    WHERE pj.tenant_id=$1 AND pj.project_id=$2
  ), costing AS (
    SELECT p.id,p.currency,p.contract_value_minor + coalesce((SELECT sum(o.total_delta_minor) FROM job_change_orders o JOIN phases j ON j.id=o.job_id
      WHERE o.tenant_id=$1 AND o.status='approved'),0) contract,
      coalesce((SELECT sum(budget_minor) FROM phases),0) budget,
      coalesce((SELECT sum(l.cost) FROM phases j CROSS JOIN LATERAL fsm.job_pricing_lines($1,j.id) l WHERE j.kind='one_off'),0)
        + coalesce((SELECT sum(v.line_cost_minor) FROM job_visit_earnings v JOIN phases j ON j.id=v.job_id WHERE v.tenant_id=$1 AND j.kind<>'one_off' AND v.completed_at<=now()),0)
        + coalesce((SELECT round(sum(extract(epoch FROM e.ended_at-e.started_at)*e.frozen_hourly_minor/3600))
          FROM time_entries e JOIN phases j ON j.id=e.job_id WHERE e.tenant_id=$1 AND e.is_payable AND e.ended_at<=now()),0)
        + coalesce((SELECT sum(e.amount_minor) FROM expenses e JOIN phases j ON j.id=e.job_id WHERE e.tenant_id=$1 AND e.expense_on<=(now() AT TIME ZONE t.timezone)::date),0) actual,
      coalesce((SELECT sum(l.credit_minor-l.debit_minor) FROM project_billing_documents d JOIN invoices v ON (v.tenant_id,v.id)=(d.tenant_id,d.invoice_id)
        JOIN journal_lines l ON (l.tenant_id,l.entry_id)=(v.tenant_id,v.issue_entry_id)
        JOIN chart_accounts a ON (a.tenant_id,a.id)=(l.tenant_id,l.account_id)
        WHERE d.tenant_id=$1 AND d.project_id=$2 AND d.released_entry_id IS NULL AND v.state IN ('issued','paid','written_off')
          AND a.control_role='sales_revenue'),0)
        + coalesce((SELECT sum(l.net_minor) FROM invoice_lines l JOIN phases j ON j.id=l.job_id
          JOIN invoices v ON (v.tenant_id,v.id)=(l.tenant_id,l.invoice_id) WHERE l.tenant_id=$1 AND v.state IN ('issued','paid','written_off')),0) billed,
      coalesce((SELECT sum(held) FROM balances),0) held
    FROM commercial_projects p JOIN tenants t ON t.id=p.tenant_id WHERE p.tenant_id=$1 AND p.id=$2
  ), earned AS (
    SELECT *,CASE WHEN budget=0 THEN 0 ELSE round(contract*least(budget,actual)/budget) END revenue FROM costing
  ) SELECT id "projectId",currency,contract::text "revisedContractMinor",budget::text "estimatedCostMinor",actual::text "actualCostMinor",
    CASE WHEN budget=0 THEN 0 ELSE round(10000*least(budget,actual)/budget)::int END "percentCompleteBps",revenue::text "earnedRevenueMinor",
    billed::text "billedToDateMinor",greatest(0,revenue-billed)::text "underbillingMinor",greatest(0,billed-revenue)::text "overbillingMinor",
    held::text "retainageHeldMinor" FROM earned`,
        [c.actor.tenantId, id(i.projectId)],
      )
    ).rows[0] ?? lost('Project unavailable.')
  );
}

export async function createProjectLienWaiver(
  db: Db,
  c: Context,
  i: Command &
    ProjectKey & {
      waiverKind: string;
      invoiceId?: string;
      throughDate: string;
      amountMinor: string;
    },
) {
  scope(c, true);
  return command(db, c, 'project.waiver', i, async () => {
    if (
      ![
        'conditional_progress',
        'unconditional_progress',
        'conditional_final',
        'unconditional_final',
      ].includes(i.waiverKind)
    )
      return bad('Unknown lien waiver type.');
    const p = await project(db, c, i.projectId),
      t = c.actor.tenantId;
    if (
      i.invoiceId &&
      !(
        await db.query(
          'SELECT FROM project_billing_documents WHERE tenant_id=$1 AND project_id=$2 AND invoice_id=$3',
          [t, p.id, id(i.invoiceId)],
        )
      ).rowCount
    )
      return lost('Invoice unavailable for this project.');
    return (
      await db.query(
        `INSERT INTO project_lien_waivers(tenant_id,project_id,invoice_id,waiver_kind,through_date,amount_minor,currency,created_by)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id,status`,
        [
          t,
          p.id,
          i.invoiceId,
          i.waiverKind,
          day(i.throughDate),
          money(i.amountMinor),
          p.currency,
          c.actor.memberId,
        ],
      )
    ).rows[0];
  });
}

export async function signProjectLienWaiver(
  db: Db,
  c: Context,
  i: Command & { waiverId: string; signedByName: string; signatureData: string },
) {
  scope(c, true);
  return command(
    db,
    c,
    'project.sign',
    i,
    async () =>
      (
        await db.query(
          `UPDATE project_lien_waivers SET signed_by_name=$3,
    signature_data=$4,signed_at=now(),updated_at=now(),status='signed' WHERE tenant_id=$1 AND id=$2 AND status IN ('draft','sent') RETURNING id,status`,
          [
            c.actor.tenantId,
            id(i.waiverId),
            required(i.signedByName, 200),
            required(i.signatureData, 128000),
          ],
        )
      ).rows[0] ?? conflict('Waiver cannot be signed.'),
  );
}

export async function listProjectLienWaivers(db: Db, c: Context, i: ProjectKey) {
  scope(c);
  return (
    await db.query(
      `SELECT id,project_id "projectId",invoice_id "invoiceId",waiver_kind "waiverKind",through_date::text "throughDate",
    amount_minor::text "amountMinor",currency,status,signed_by_name "signedByName",signed_at::text "signedAt",signature_data "signatureData"
    FROM project_lien_waivers WHERE tenant_id=$1 AND project_id=$2 ORDER BY created_at DESC,id`,
      [c.actor.tenantId, id(i.projectId)],
    )
  ).rows;
}
