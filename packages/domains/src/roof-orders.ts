import { financePdf } from './financial-exports.ts';
import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import {
  EagleViewLive,
  EagleViewSimulator,
  type RoofRequest,
  type RoofRail,
} from '../../connectors/src/roof-orders.ts';
import { PartnerSimulator } from '../../connectors/src/partner-simulator.ts';
import { ProviderError } from '../../connectors/src/partner-rails.ts';
import { capability, installation, delegated, credentials, type Installed } from './partner-installs.ts';
import { tenantTransaction } from './partner-work.ts';
import { command, id, lost, conflict, bad, type WorkContext, WorkError } from './workforce-access.ts';
async function rail(db: PoolClient, t: string, x: Installed): Promise<RoofRail> {
  return x.mode === 'simulator'
    ? new EagleViewSimulator(new PartnerSimulator(db, t, x.id))
    : new EagleViewLive(await credentials(db, t, x));
}
async function allowed(db: PoolClient, c: WorkContext, x: Installed, scope: string) {
  for (const actor of [c, await delegated(db, c.actor.tenantId, x.member_id, x.grant_id)])
    capability(db, actor, x, scope, { resource: 'properties', action: 'read', id: x.id });
}
async function property(db: PoolClient, t: string, k: string) {
  const p = (
    await db.query(
      'SELECT p.id,p.revision,p.address_line AS street,p.city,p.region,p.postal_code AS postal,p.country_code AS country,ST_X(p.location::geometry) AS longitude,ST_Y(p.location::geometry) AS latitude,t.currency FROM properties p JOIN tenants t ON t.id=p.tenant_id WHERE p.tenant_id=$1 AND p.id=$2 AND p.merged_into IS NULL FOR SHARE OF p',
      [t, id(k)]
    )
  ).rows[0];
  if (!p || !['US', 'CA'].includes(p.country)) return lost('Choose a United States or Canadian property.');
  if (!p.city || !p.street || !p.region || !p.postal)
    return bad('Complete the street, city, region and postal code before requesting a report.');
  return p;
}
export async function roofWorkspace(db: PoolClient, c: WorkContext, propertyId: string) {
  const t = c.actor.tenantId,
    x = await installation(db, t, 'eagleview');
  await allowed(db, c, x, 'roof:read');
  const p = await property(db, t, propertyId);
  const rows = (
    await db.query(
      'SELECT id,phase,property_revision AS "propertyRevision",price_min_minor::text AS "minimum",price_max_minor::text AS "maximum",currency,expires_at AS "expiresAt",report_ref AS report,provider_status AS "status",roof_data AS "roofData",property_revision=$4 AS current FROM roof_orders WHERE tenant_id=$1 AND connection_id=$2 AND property_id=$3 ORDER BY created_at DESC LIMIT 100',
      [t, x.id, p.id, p.revision]
    )
  ).rows;
  return { revision: p.revision, products: await (await rail(db, t, x)).products(), orders: rows };
}
export async function estimateRoofReport(
  db: PoolClient,
  c: WorkContext,
  i: { commandId: string; propertyId: string; revision: number; product: number; delivery: number }
) {
  const t = c.actor.tenantId,
    x = await installation(db, t, 'eagleview');
  await allowed(db, c, x, 'roof:order');
  return command(db, c, 'roof.estimate', i, async () => {
    const p = await property(db, t, i.propertyId);
    if (p.revision !== i.revision) return conflict('The property address changed. Refresh its details.');
    const { id: k, revision, currency: workspaceCurrency, ...address } = p;
    const currency = x.mode === 'simulator' ? workspaceCurrency : (await credentials(db, t, x)).billingCurrency;
    if (!currency || !['USD', 'CAD'].includes(currency))
      return bad('Verify provider billing currency before requesting an estimate.');
    const r: RoofRequest = { reference: randomUUID(), address, product: i.product, delivery: i.delivery },
      port = await rail(db, t, x);
    const available = await port.products();
    if (!available.some((p) => p.id === r.product && p.deliveries.some((d) => d.id === r.delivery)))
      return bad('Select an available roof product and delivery service.');
    const price = await port.price(r);
    if (BigInt(price.maximum) < BigInt(price.minimum)) return bad('Invalid provider price range.');
    await db.query(
      "INSERT INTO roof_orders(tenant_id,id,connection_id,property_id,property_revision,requested_by,address,product,delivery,currency,price_min_minor,price_max_minor,expires_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,now()+interval '15 minutes')",
      [
        t,
        r.reference,
        x.id,
        k,
        revision,
        c.actor.memberId,
        address,
        r.product,
        r.delivery,
        currency,
        price.minimum,
        price.maximum,
      ]
    );
    return { id: r.reference, ...price, currency };
  });
}
export async function orderEagleviewReport(
  db: PoolClient,
  c: WorkContext,
  i: { commandId: string; estimateId: string; maxChargeMinor: string; acceptCharge: boolean }
) {
  const t = c.actor.tenantId,
    x = await installation(db, t, 'eagleview');
  await allowed(db, c, x, 'roof:order');
  if (i.acceptCharge !== true) return bad('Confirm the maximum vendor charge.');
  return command(db, c, 'roof.order', i, async () => {
    const order = (
      await db.query(
        "UPDATE roof_orders r SET phase='ready',consented_at=now(),consented_by=$4,check_after=now() FROM properties p WHERE (p.tenant_id,p.id,p.revision)=(r.tenant_id,r.property_id,r.property_revision) AND p.merged_into IS NULL AND r.tenant_id=$1 AND r.id=$2 AND r.connection_id=$3 AND r.phase='estimate' AND r.expires_at>now() AND r.price_max_minor::text=$5 RETURNING r.id,r.phase",
        [t, id(i.estimateId), x.id, c.actor.memberId, i.maxChargeMinor]
      )
    ).rows[0];
    return order ?? conflict('Refresh the estimate before authorizing charges.');
  });
}
export async function reconcileEagleviewOrder(
  db: PoolClient,
  c: WorkContext,
  i: { commandId: string; id: string; report: string }
) {
  const t = c.actor.tenantId,
    x = await installation(db, t, 'eagleview');
  await allowed(db, c, x, 'roof:order');
  return command(db, c, 'roof.reconcile', i, async () => {
    const k = id(i.id),
      report = await (await rail(db, t, x)).read(i.report);
    if (report.reference !== k) return lost('Report reference does not match this order.');
    const r = await db.query(
      "UPDATE roof_orders SET report_ref=$4,phase='ordered',check_after=now() WHERE tenant_id=$1 AND id=$2 AND connection_id=$3 AND phase IN('unknown','sending') RETURNING id,phase",
      [t, k, x.id, i.report]
    );
    return r.rows[0] ?? conflict('This order is not awaiting provider confirmation.');
  });
}
type Task = {
  id: string;
  address: RoofRequest['address'];
  property_id: string;
  property_revision: number;
  connection_id: string;
  consented_by: string;
  product: number;
  delivery: number;
  phase: string;
  report_ref: string;
  price_max_minor: string;
};
export async function drainRoofOrders(pool: Pool, t: string) {
  const pick = await tenantTransaction(pool, t, async (db) => {
    const row = (
      await db.query<Task>(
        "SELECT * FROM roof_orders WHERE tenant_id=$1 AND phase IN('ready','sending','ordered') AND check_after<=now() ORDER BY check_after,id LIMIT 1 FOR UPDATE SKIP LOCKED",
        [t]
      )
    ).rows[0];
    if (!row) return null;
    if (row.phase === 'sending') {
      await db.query(
        "UPDATE roof_orders SET phase='unknown',provider_status='Confirm report ID with EagleView' WHERE tenant_id=$1 AND id=$2",
        [t, row.id]
      );
      return { handled: true };
    }
    await db.query(
      "UPDATE roof_orders SET phase=CASE WHEN phase='ready' THEN 'sending' ELSE phase END,check_after=now()+interval '2 minutes' WHERE tenant_id=$1 AND id=$2",
      [t, row.id]
    );
    return { row };
  });
  if (!pick) return false;
  if (!pick.row) return true;
  const task = pick.row;
  try {
    await tenantTransaction(pool, t, async (db) => {
      const r = (
        await db.query<Task>('SELECT * FROM roof_orders WHERE tenant_id=$1 AND id=$2 FOR UPDATE', [t, task.id])
      ).rows[0]!;
      if (r.phase !== (task.phase === 'ready' ? 'sending' : 'ordered')) return;
      const x = await installation(db, t, 'eagleview', r.connection_id),
        actor = await delegated(db, t, r.consented_by, x.grant_id);
      await allowed(db, actor, x, task.phase === 'ready' ? 'roof:order' : 'roof:read');
      const p = (await db.query('SELECT fsm.lock_roof_order_property($1,$2) AS revision', [t, r.id])).rows[0];
      if (p.revision !== r.property_revision) {
        await db.query(
          "UPDATE roof_orders SET phase='stale',provider_status='Property address revision changed' WHERE tenant_id=$1 AND id=$2",
          [t, r.id]
        );
        return;
      }
      const port = await rail(db, t, x),
        req = { reference: r.id, address: r.address, product: r.product, delivery: r.delivery };
      if (task.phase === 'ready') {
        const price = await port.price(req);
        if (BigInt(price.maximum) > BigInt(r.price_max_minor)) {
          await db.query(
            "UPDATE roof_orders SET phase='stale',provider_status='Request a new estimate for the updated price' WHERE tenant_id=$1 AND id=$2",
            [t, r.id]
          );
          return;
        }
        const report = await port.order(req);
        await db.query(
          "UPDATE roof_orders SET phase='ordered',report_ref=$3,check_after=now() WHERE tenant_id=$1 AND id=$2",
          [t, r.id, report]
        );
        return;
      }
      const { reportUrl: _temporaryLink, ...report } = await port.read(r.report_ref);
      if (report.reference !== r.id || report.report !== r.report_ref)
        throw new ProviderError('invalid', 'Mismatched report reference.');
      if (report.complete)
        for (const m of report.measurements)
          await db.query(
            'INSERT INTO property_measurements(tenant_id,property_id,measured_by,custom_field_key,kind,quantity,unit,source,recorded_at,eagleview_order_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,now(),$9)',
            [
              t,
              r.property_id,
              r.consented_by,
              m.key,
              m.unit === 'sq_ft' ? 'area' : 'distance',
              m.quantity,
              m.unit,
              'eagleview/' + r.report_ref,
              r.id,
            ]
          );
      await db.query(
        'UPDATE roof_orders SET phase=$3,provider_status=$4,roof_data=$5,check_after=now()+$6::interval WHERE tenant_id=$1 AND id=$2',
        [
          t,
          r.id,
          report.complete ? 'complete' : 'ordered',
          report.status,
          report,
          x.mode === 'simulator' ? '0 seconds' : '5 minutes',
        ]
      );
    });
  } catch (e) {
    const known = e instanceof WorkError || e instanceof ProviderError;
    const terminal = e instanceof WorkError || (e instanceof ProviderError && e.category !== 'transient');
    await tenantTransaction(pool, t, (db) =>
      db.query(
        "UPDATE roof_orders SET phase=$3,provider_status=$4,check_after=now()+interval '5 minutes' WHERE tenant_id=$1 AND id=$2 AND phase=$5",
        [
          t,
          task.id,
          task.phase === 'ready' ? 'unknown' : terminal ? 'failed' : 'ordered',
          known ? e.message : 'Awaiting provider confirmation',
          task.phase === 'ready' ? 'sending' : 'ordered',
        ]
      )
    );
    if (!known) throw e;
  }
  return true;
}

export async function roofReportFile(db: PoolClient, c: WorkContext, orderId: string) {
  const t = c.actor.tenantId,
    x = await installation(db, t, 'eagleview');
  await allowed(db, c, x, 'roof:read');
  const r = (
    await db.query(
      "SELECT id,report_ref,address,roof_data FROM roof_orders WHERE tenant_id=$1 AND connection_id=$2 AND id=$3 AND phase='complete'",
      [t, x.id, id(orderId)]
    )
  ).rows[0];
  if (!r) return lost('Completed report unavailable.');
  if (x.mode === 'production') {
    const report = await (await rail(db, t, x)).read(r.report_ref);
    if (report.reference !== r.id || !report.complete || !report.reportUrl)
      return lost('The provider has not issued an eligible download link.');
    return { url: report.reportUrl };
  }
  const bytes = await financePdf('Roof measurement report', (doc) => {
    doc.fontSize(20).text('Roof measurement report').moveDown();
    doc
      .fontSize(11)
      .text('Simulator report ' + r.report_ref)
      .text([r.address.street, r.address.city, r.address.region, r.address.postal].join(', '))
      .moveDown();
    for (const m of r.roof_data.measurements)
      doc.text(m.key.replaceAll('_', ' ') + '  ' + m.quantity + ' ' + (m.unit === 'sq_ft' ? 'sq ft' : 'ft'));
    doc
      .moveDown()
      .text('Primary pitch ' + (r.roof_data.pitch ?? '—'))
      .text('Roof facets ' + (r.roof_data.facets ?? '—'));
  });
  return { contents: bytes.toString('base64'), name: 'roof-' + r.report_ref + '.pdf' };
}
