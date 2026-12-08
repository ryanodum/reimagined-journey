import { signatureEvidence } from './signature-evidence.ts';
import type { AttachSignature } from './quotes-types.ts';
import { renderChangeOrderPdf } from './order-pdf.ts';
import type { PoolClient } from 'pg';
import { createHash } from 'node:crypto';
import { sendCustomerNotice, hubLink } from './customer-plan-notices.ts';
import { crmMutation } from './crm.ts';
import { projectLines, reviseProgress } from './financial-progress.ts';
import { priceInvoice } from './financial-invoices.ts';
import {
  conflict,
  crewContext,
  invalid,
  jobTarget,
  priceAccess,
  forbidden,
  missing,
  permit,
  str,
  type JobContext,
} from './jobs-access.ts';

interface Line {
  action: 'add' | 'modify' | 'remove';
  targetJobLineId?: string;
  catalogItemId?: string;
  description: string;
  quantity: string;
  unitPriceMinor: string;
  unitCostMinor?: string;
  taxCode?: 'taxable' | 'exempt';
}
type Key = { jobId: string; changeOrderId: string; requestId: string };
const orderFields = `id,job_id AS "jobId",change_order_number AS number,version,title,scope_summary AS "scopeSummary",status,currency,
  subtotal_delta_minor::text AS "subtotalDeltaMinor",tax_delta_minor::text AS "taxDeltaMinor",total_delta_minor::text AS "totalDeltaMinor",
  approved_by_name AS "approvedByName",approval_channel AS "approvalChannel"`;
const lineFields = `action,original_job_line_id AS "targetJobLineId",catalog_item_id AS "catalogItemId",description,
  quantity::text,unit_price_minor::text AS "unitPriceMinor",unit_cost_minor::text AS "unitCostMinor",tax_code AS "taxCode"`;

async function access(db: PoolClient, c: JobContext, job: string, write: boolean) {
  const context = await crewContext(db, c),
    target = await jobTarget(db, c.actor.tenantId, job);
  const pricing = priceAccess(context, target);
  if (!pricing.price) forbidden();
  permit(
    context,
    target,
    'OPS001',
    write ? 'write' : 'read',
    write ? 'editJobChangeOrders' : 'readJobChangeOrders',
  );
  return pricing;
}
export async function readChangeOrders(db: PoolClient, t: string, job: string, customer = false) {
  const orders = (
    await db.query(
      `SELECT ${orderFields},original_total_minor::text AS "originalTotalMinor",
        (original_total_minor+total_delta_minor)::text AS "revisedTotalMinor" FROM job_change_orders WHERE tenant_id=$1 AND job_id=$2
    AND (NOT $3 OR status IN ('sent','approved','declined')) ORDER BY version DESC`,
      [t, job, customer],
    )
  ).rows;
  for (const order of orders) {
    const lines = (
      await db.query<Line>(
        `SELECT ${lineFields}, coalesce(original_unit_price_minor,CASE WHEN action='remove' THEN unit_price_minor END)::text AS "originalUnitPriceMinor",
        CASE WHEN action='add' THEN '0' WHEN action='remove' THEN round(quantity*unit_price_minor)::text ELSE round(original_quantity*original_unit_price_minor)::text END AS "originalLineTotalMinor",
        CASE WHEN action='remove' THEN NULL ELSE unit_price_minor::text END AS "revisedUnitPriceMinor",
        CASE WHEN action='remove' THEN '0' ELSE round(quantity*unit_price_minor)::text END AS "revisedLineTotalMinor"
        FROM job_change_order_lines
      WHERE tenant_id=$1 AND change_order_id=$2 ORDER BY position`,
        [t, order.id],
      )
    ).rows;
    order.lines = lines.map(({ unitCostMinor: _cost, ...line }) => line);
  }
  return orders;
}
export async function listJobChangeOrders(db: PoolClient, c: JobContext, job: string) {
  await access(db, c, job, false);
  return readChangeOrders(db, c.actor.tenantId, job);
}
export async function staffChangeOrderPdf(db: PoolClient, c: JobContext, id: string) {
  const row =
    (
      await db.query('SELECT job_id FROM job_change_orders WHERE tenant_id=$1 AND id=$2', [
        c.actor.tenantId,
        id,
      ])
    ).rows[0] ?? missing();
  const order = (await listJobChangeOrders(db, c, row.job_id)).find((o) => o.id === id) ?? missing();
  return changeOrderPdf(db,c.actor.tenantId,order);
}
export async function changeOrderPdf(db: PoolClient, tenant: string, order: Record<string,any>) {
  const row = (await db.query(`SELECT signature_method,signature_svg_path,signature_data
    FROM job_change_orders WHERE tenant_id=$1 AND id=$2`,[tenant,order.id])).rows[0];
  let signatureSvgPath=row?.signature_svg_path;
  // Earlier portal versions saved drawn strokes as JSON in the text column.
  if (!row?.signature_method && row?.signature_data?.startsWith('[') && row.signature_data.length<=180000) {
    try {
      signatureSvgPath=signatureEvidence({method:'drawn',name:order.approvedByName,consent:true,
        strokes:JSON.parse(row.signature_data)}).svgPath;
    } catch { /* Historical unvalidated ink cannot be rendered. */ }
  }
  return renderChangeOrderPdf({...order,signatureSvgPath} as Parameters<typeof renderChangeOrderPdf>[0]);
}
async function lockJob(db: PoolClient, t: string, id: string) {
  const job =
    (
      await db.query(
        `SELECT j.*, (now() AT TIME ZONE n.timezone)::date::text today FROM jobs j
    JOIN tenants n ON n.id=j.tenant_id WHERE j.tenant_id=$1 AND j.id=$2 FOR UPDATE OF j`,
        [t, id],
      )
    ).rows[0] ?? missing();
  if (!['active', 'action_required', 'requires_invoicing'].includes(job.status))
    conflict('Choose an active job.');
  return job;
}
async function valuation(db: PoolClient, t: string, job: Awaited<ReturnType<typeof lockJob>>) {
  const lines = await projectLines(db, t, job.id);
  if (!lines.length) return { total: 0n, tax: 0n, lines: [] };
  return priceInvoice(db, {
    tenantId: t,
    clientId: job.client_id,
    propertyId: job.property_id,
    jobId: job.id,
    currency: job.currency,
    issuedOn: job.today,
    dueOn: job.today,
    sourceKey: 'change-order',
    lines,
  });
}
async function applyLines(db: PoolClient, t: string, job: string, lines: Line[]) {
  for (const l of lines) {
    if (l.action === 'add') {
      if (l.targetJobLineId) invalid('An added line cannot replace an existing line.');
      await db.query(
        `INSERT INTO job_lines(tenant_id,job_id,position,description,quantity,unit_price_minor,unit_cost_minor,tax_code,catalog_item_id)
        SELECT $1,$2,coalesce(max(position),-1)+1,$3,$4,$5,$6,$7,$8 FROM job_lines WHERE tenant_id=$1 AND job_id=$2`,
        [
          t,
          job,
          l.description,
          l.quantity,
          l.unitPriceMinor,
          l.unitCostMinor ?? '0',
          l.taxCode ?? 'taxable',
          l.catalogItemId ?? null,
        ],
      );
    } else {
      const changed =
        l.action === 'remove'
          ? await db.query('DELETE FROM job_lines WHERE tenant_id=$1 AND job_id=$2 AND id=$3 AND inventory_movement_id IS NULL', [
              t,
              job,
              l.targetJobLineId,
            ])
          : await db.query(
              `UPDATE job_lines SET description=$4,quantity=$5,unit_price_minor=$6,unit_cost_minor=$7,tax_code=$8,catalog_item_id=coalesce($9,catalog_item_id),quote_line_tax_bps=NULL
          WHERE tenant_id=$1 AND job_id=$2 AND id=$3 AND inventory_movement_id IS NULL`,
              [
                t,
                job,
                l.targetJobLineId,
                l.description,
                l.quantity,
                l.unitPriceMinor,
                l.unitCostMinor ?? '0',
                l.taxCode ?? 'taxable',
                l.catalogItemId ?? null,
              ],
            );
      if (!changed.rowCount) conflict('A target line is unavailable on this job.');
    }
  }
}
async function valueChange(
  db: PoolClient,
  t: string,
  job: Awaited<ReturnType<typeof lockJob>>,
  order: string,
  preview: boolean,
) {
  const base = (
    await db.query('SELECT * FROM job_lines WHERE tenant_id=$1 AND job_id=$2 AND inventory_movement_id IS NULL ORDER BY position FOR UPDATE', [
      t,
      job.id,
    ])
  ).rows;
  const lines = (
    await db.query<Line>(
      `SELECT ${lineFields} FROM job_change_order_lines WHERE tenant_id=$1 AND change_order_id=$2 ORDER BY position`,
      [t, order],
    )
  ).rows;
  const before = await valuation(db, t, job);
  if (preview) await db.query('SAVEPOINT proposed_scope');
  await applyLines(db, t, job.id, lines);
  const after = await valuation(db, t, job);
  if (preview) {
    await db.query('ROLLBACK TO proposed_scope');
    await db.query('RELEASE proposed_scope');
  }
  const total = after.total - before.total,
    tax = after.tax - before.tax;
  const parts = new Map<string, { id: string | null; name: string; rate: string; minor: string }>();
  for (const [sign, v] of [
    [-1n, before],
    [1n, after],
  ] as const)
    for (const l of v.lines)
      for (const p of l.taxes) {
        const key = JSON.stringify(p.rate),
          prior = parts.get(key);
        parts.set(key, { ...p.rate, minor: (BigInt(prior?.minor ?? '0') + p.amount * sign).toString() });
      }
  const taxDeltas = [...parts.values()].filter((x) => x.minor !== '0');
  const terms = (
    await db.query(
      'SELECT change_order_number,version,title,scope_summary,currency FROM job_change_orders WHERE tenant_id=$1 AND id=$2',
      [t, order],
    )
  ).rows[0];
  const digest = createHash('sha256')
    .update(
      JSON.stringify([
        order,
        terms,
        base.map(({ inventory_movement_id: _movement, inventory_visit_id: _visit, ...line }) => line),
        lines,
        total.toString(),
        taxDeltas,
      ]),
    )
    .digest();
  return {
    originalTotal: before.total.toString(),
    base,
    subtotal: (total - tax).toString(),
    tax: tax.toString(),
    total: total.toString(),
    digest,
    taxDeltas,
  };
}
export async function createJobChangeOrder(
  db: PoolClient,
  c: JobContext,
  i: { requestId: string; jobId: string; title: string; scopeSummary: string; lines: Line[] },
) {
  const pricing = await access(db, c, i.jobId, true);
  if (!pricing.cost && i.lines.some((l) => l.unitCostMinor != null)) forbidden();
  return crmMutation(db, c.actor, 'job_change_order.created', i, 'job', i.jobId, async () => {
    const t = c.actor.tenantId,
      j = await lockJob(db, t, i.jobId);
    if (!i.lines.length || i.lines.length > 100) invalid('Use one to one hundred change order lines.');
    const order = (
      await db.query(
        `WITH next AS (SELECT coalesce(max(version),0)+1 n FROM job_change_orders WHERE tenant_id=$1 AND job_id=$2)
      INSERT INTO job_change_orders(tenant_id,job_id,change_order_number,version,title,scope_summary,status,currency,created_by)
      SELECT $1,$2,'CO-'||$3::text||'-'||n,n,$4,$5,'draft',$6,$7 FROM next RETURNING id`,
        [t, j.id, j.job_number, str(i.title, 200), str(i.scopeSummary, 4000), j.currency, c.actor.memberId],
      )
    ).rows[0].id;
    for (const [idx, l] of i.lines.entries()) {
      const target = l.targetJobLineId
        ? ((
            await db.query(
              'SELECT description,quantity,unit_price_minor,unit_cost_minor,tax_code,catalog_item_id FROM job_lines WHERE tenant_id=$1 AND job_id=$2 AND id=$3 AND inventory_movement_id IS NULL',
              [t, j.id, l.targetJobLineId],
            )
          ).rows[0] ?? missing())
        : null;
      await db.query(
        `INSERT INTO job_change_order_lines(tenant_id,change_order_id,position,action,
      target_job_line_id,original_job_line_id,catalog_item_id,description,quantity,unit_price_minor,unit_cost_minor,tax_code,original_unit_price_minor,original_quantity)
      VALUES($1,$2,$3,$4,$5,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
        [
          t,
          order,
          idx + 1,
          l.action,
          l.targetJobLineId ?? null,
          l.action === 'remove' ? target?.catalog_item_id : (l.catalogItemId ?? null),
          l.action === 'remove' ? target?.description : str(l.description, 800),
          l.action === 'remove' ? target?.quantity : l.quantity,
          l.action === 'remove' ? target?.unit_price_minor : l.unitPriceMinor,
          l.action === 'remove'
            ? target?.unit_cost_minor
            : (l.unitCostMinor ?? target?.unit_cost_minor ?? '0'),
          l.taxCode ?? 'taxable',
          target?.unit_price_minor ?? null,
          target?.quantity ?? null,
        ],
      );
    }
    const p = await valueChange(db, t, j, order, true);
    await db.query(
      'UPDATE job_change_orders SET subtotal_delta_minor=$3,tax_delta_minor=$4,total_delta_minor=$5,revision_digest=$6,original_total_minor=$7 WHERE tenant_id=$1 AND id=$2',
      [t, order, p.subtotal, p.tax, p.total, p.digest,p.originalTotal],
    );
    return { id: order };
  });
}
export interface ChangeOrderResponse {
  method?: AttachSignature['method'];
  strokes?: AttachSignature['strokes'];
  name?: string;
  signature?: string;
  consent?: boolean;
  reason?: string;
}
export async function transitionChangeOrder(
  db: PoolClient,
  t: string,
  jobId: string,
  id: string,
  status: 'sent' | 'approved' | 'declined' | 'void',
  channel: 'portal' | 'on_site' | 'staff_manual',
  input: ChangeOrderResponse,
) {
  const job = await lockJob(db, t, jobId);
  const o =
    (
      await db.query(
        'SELECT * FROM job_change_orders WHERE tenant_id=$1 AND job_id=$2 AND id=$3 FOR UPDATE',
        [t, jobId, id],
      )
    ).rows[0] ?? missing();
  if (!(status === 'void' ? ['draft', 'sent'] : status === 'sent' ? ['draft'] : ['sent']).includes(o.status))
    conflict('This revision no longer accepts that action.');
  let evidence: ReturnType<typeof signatureEvidence> | undefined;
  if (status === 'approved' || status === 'sent') {
    const v = await valueChange(db, t, job, id, status === 'sent');
    if (!o.revision_digest.equals(v.digest)) conflict('The job scope changed. Create a new change order.');
    // A pre-migration draft or sent order can still acquire a trustworthy snapshot
    // when its saved digest matches the locked job scope.
    if (o.original_total_minor===null) {
      await db.query('UPDATE job_change_orders SET original_total_minor=$3 WHERE tenant_id=$1 AND id=$2',
        [t,id,v.originalTotal]);
      const original=v.base.map(l=>({id:l.id,price:l.unit_price_minor,quantity:l.quantity}));
      await db.query(`UPDATE job_change_order_lines l SET original_unit_price_minor=b.price,original_quantity=b.quantity
        FROM jsonb_to_recordset($3::jsonb) AS b(id uuid,price bigint,quantity numeric)
        WHERE l.tenant_id=$1 AND l.change_order_id=$2 AND l.original_job_line_id=b.id`,[t,id,JSON.stringify(original)]);
    }
    if (status === 'approved') {
      if (!input.consent || !input.name?.trim() || (channel !== 'staff_manual' && input.method !== 'drawn' && !input.signature?.trim()))
        invalid('Customer consent and signature are required.');
      if (channel !== 'staff_manual') {
        const method = input.method ?? 'typed';
        if (method === 'drawn' && input.signature || (input.signature?.length ?? 0) > 2000)
          invalid('Invalid signature.');
        evidence = signatureEvidence({method, name:input.name!, consent:true, strokes:input.strokes});
      }
      const contract = (
        await db.query('SELECT version FROM progress_contracts WHERE tenant_id=$1 AND job_id=$2 FOR UPDATE', [
          t,
          jobId,
        ])
      ).rows[0];
      if (contract)
        await reviseProgress(
          db,
          t,
          o.created_by,
          {
            jobId,
            expectedVersion: contract.version,
            approvedOn: job.today,
            changeMinor: v.subtotal,
            taxable: false,
            reason: o.title,
          },
          { taxDeltas: v.taxDeltas },
        );
      await db.query('UPDATE jobs SET version=version+1 WHERE tenant_id=$1 AND id=$2', [t, jobId]);
      await db.query(
        `INSERT INTO outbox_events(tenant_id,topic,aggregate_type,aggregate_id,aggregate_version,correlation_id,payload)
        VALUES($1,'job.change_order_approved','job_change_order',$2,$3,$2,jsonb_build_object('jobId',$4::uuid))`,
        [t, id, o.version, jobId],
      );
    }
  }
  await db.query(
    `UPDATE job_change_orders SET status=$3,updated_at=now(),sent_at=CASE WHEN $3='sent' THEN now() ELSE sent_at END,
    approved_at=CASE WHEN $3='approved' THEN now() END, approved_by_name=$4,signature_data=$5,approval_channel=CASE WHEN $3='approved' THEN $6 END,
    declined_at=CASE WHEN $3='declined' THEN now() END,decline_reason=$7,signature_method=$8,signature_svg_path=$9 WHERE tenant_id=$1 AND id=$2`,
    [t, id, status, input.name ?? null, input.signature ?? null, channel, input.reason ?? null, evidence?.method ?? null, evidence?.svgPath ?? null],
  );
  if (status === 'sent') {
    await db.query('SAVEPOINT customer_delivery');
    let delivery;
    try {
      delivery = await sendCustomerNotice(
        db,
        t,
        job.client_id,
        id,
        'Review change order ' + o.change_order_number,
        o.title +
          ' — ' +
          o.scope_summary +
          '\nReview and approve in your Client Hub: ' +
          hubLink(t, 'change-order-' + id),
        'general',
        job.property_id,
      );
    } catch {
      await db.query('ROLLBACK TO customer_delivery');
      delivery = { delivered: false, reason: 'delivery_failed' };
    } finally {
      await db.query('RELEASE customer_delivery');
    }
    const notificationSent = delivery.delivered;
    await db.query(
      `INSERT INTO outbox_events(tenant_id,topic,aggregate_type,aggregate_id,aggregate_version,correlation_id,payload)
       VALUES($1,'job.change_order.sent','job_change_order',$2,$3,$2,
         jsonb_build_object('jobId',$4::uuid,'notificationSent',$5::boolean))`,
      [t, id, o.version, jobId, notificationSent],
    );
    return { id, status, notificationSent, deliveryStatus: notificationSent ? 'sent' : 'undelivered', warning: delivery.reason };
  }
  return { id, status };
}
function staffTransition(status: 'sent' | 'approved' | 'declined' | 'void') {
  return async (db: PoolClient, c: JobContext, i: Key & ChangeOrderResponse) => {
    await access(db, c, i.jobId, true);
    return crmMutation(db, c.actor, 'job_change_order.' + status, i, 'job', i.jobId, () =>
      transitionChangeOrder(
        db,
        c.actor.tenantId,
        i.jobId,
        i.changeOrderId,
        status,
        i.signature ? 'on_site' : 'staff_manual',
        i,
      ),
    );
  };
}
export const sendJobChangeOrder = staffTransition('sent'),
  approveJobChangeOrder = staffTransition('approved'),
  declineJobChangeOrder = staffTransition('declined'),
  voidJobChangeOrder = staffTransition('void');
