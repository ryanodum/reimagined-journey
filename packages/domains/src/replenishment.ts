import type { PoolClient } from 'pg';
import { transferStock, createInternalPurchaseOrder } from './inventory.ts';
import {
  access,
  bad,
  command,
  conflict,
  id,
  lost,
  tenantTarget,
  type WorkContext,
} from './workforce-access.ts';

type Command = { commandId: string };
type Run = Command & { runId: string };
type Approval = { lineId: string; approvedQuantity: string; vendorId?: string };

function guard(c: WorkContext, write = true) {
  access(
    c,
    'OPS001',
    tenantTarget(c),
    write ? 'write' : 'read',
    write ? 'editReplenishment' : 'readReplenishment',
  );
}
export async function listReplenishmentRuns(db: PoolClient, c: WorkContext) {
  guard(c, false);
  return (
    await db.query(
      `SELECT r.id,r.run_number "runNumber",r.status,r.warehouse_location_id "warehouseLocationId",w.name "warehouseName",
    coalesce((SELECT jsonb_agg(jsonb_build_object('id',b.id,'targetLocationId',b.target_location_id,'targetName',d.name,'catalogItemId',b.catalog_item_id,
      'itemName',s.name,'actionKind',b.action_kind,'onHandSnapshot',b.on_hand_snapshot::text,'reorderPointSnapshot',b.reorder_point_snapshot::text,
      'suggestedQuantity',b.suggested_quantity::text,'approvedQuantity',b.approved_quantity::text,'vendorId',b.vendor_id,'purchaseOrderId',b.purchase_order_id)
      ORDER BY b.action_kind,d.name,s.name,b.id) FROM replenishment_lines b JOIN inventory_locations d ON (d.tenant_id,d.id)=(b.tenant_id,b.target_location_id)
      JOIN catalog_items s ON (s.tenant_id,s.id)=(b.tenant_id,b.catalog_item_id) WHERE (b.tenant_id,b.run_id)=(r.tenant_id,r.id)),'[]') lines
    FROM replenishment_runs r JOIN inventory_locations w ON (w.tenant_id,w.id)=(r.tenant_id,r.warehouse_location_id)
    WHERE r.tenant_id=$1 ORDER BY r.created_at DESC,r.id`,
      [c.actor.tenantId],
    )
  ).rows;
}
export async function generateReplenishmentRun(
  db: PoolClient,
  c: WorkContext,
  i: Command & { warehouseLocationId: string; defaultVendorId?: string },
) {
  guard(c);
  return command(db, c, 'replenishment.generate', i, async () => {
    const t = c.actor.tenantId,
      warehouse = id(i.warehouseLocationId);
    await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [t + '/replenishment']);
    if (
      (
        await db.query(
          "SELECT FROM replenishment_runs WHERE tenant_id=$1 AND warehouse_location_id=$2 AND status IN ('draft','approved')",
          [t, warehouse],
        )
      ).rowCount
    )
      return conflict('Fulfill or cancel the open run for this warehouse first.');
    const r =
      (
        await db.query(
          `INSERT INTO replenishment_runs(tenant_id,run_number,warehouse_location_id,created_by)
      SELECT tenant_id,$3,id,$4 FROM inventory_locations WHERE tenant_id=$1 AND id=$2 AND active AND kind='warehouse' RETURNING id,status`,
          [t, warehouse, 'REP-' + i.commandId, c.actor.memberId],
        )
      ).rows[0] ?? lost('Active warehouse unavailable.');
    const vendor = i.defaultVendorId ? id(i.defaultVendorId) : null;
    if (
      vendor &&
      !(await db.query('SELECT FROM vendors WHERE tenant_id=$1 AND id=$2 AND active', [t, vendor])).rowCount
    )
      return lost('Active vendor unavailable.');
    await populateRun(db, t, warehouse, r.id, vendor);
    return r;
  });
}

async function populateRun(
  db: PoolClient,
  t: string,
  warehouse: string,
  runId: string,
  vendor: string | null,
  scheduled = false,
  lastWarehouse = true,
) {
  return db.query(
    `WITH needs AS (
      SELECT s.location_id,s.catalog_item_id,s.quantity_on_hand,s.reorder_point,
        greatest(0,coalesce(nullif(s.reorder_quantity,0),s.reorder_point-s.quantity_on_hand)
          -coalesce(open_picks.planned,0)) qty
      FROM inventory_stock_levels s JOIN inventory_locations l ON (l.tenant_id,l.id)=(s.tenant_id,s.location_id)
      JOIN catalog_items a ON (a.tenant_id,a.id)=(s.tenant_id,s.catalog_item_id)
      LEFT JOIN LATERAL (
        SELECT sum(b.suggested_quantity) planned FROM replenishment_lines b JOIN replenishment_runs r ON(r.tenant_id,r.id)=(b.tenant_id,b.run_id)
        WHERE b.tenant_id=s.tenant_id AND b.target_location_id=s.location_id AND b.catalog_item_id=s.catalog_item_id
          AND b.action_kind='warehouse_transfer' AND r.status IN ('draft','approved')) open_picks ON true
      WHERE s.tenant_id=$1 AND l.kind='truck' AND l.active AND a.archived_at IS NULL AND ($5 OR open_picks.planned IS NULL)
        AND s.reorder_point>0 AND s.quantity_on_hand<=s.reorder_point
    ), warehouse AS (
      SELECT a.id item,coalesce(s.quantity_on_hand,0) on_hand,coalesce(s.quantity_allocated,0) allocated,
        coalesce(s.reorder_point,0) point,coalesce(s.reorder_quantity,0) batch,
        coalesce((SELECT sum(n.qty) FROM needs n WHERE n.catalog_item_id=a.id),0) demand,
        coalesce((SELECT sum(b.quantity-b.received_quantity) FROM purchase_order_lines b JOIN purchase_orders p ON (p.tenant_id,p.id)=(b.tenant_id,b.order_id)
          WHERE b.tenant_id=$1 AND b.catalog_item_id=a.id AND p.destination_location_id=$2 AND p.status IN ('draft','sent','partially_received')),0) incoming
      FROM catalog_items a LEFT JOIN inventory_stock_levels s ON s.tenant_id=a.tenant_id AND s.catalog_item_id=a.id AND s.location_id=$2
      WHERE a.tenant_id=$1 AND a.archived_at IS NULL AND (s.id IS NOT NULL OR EXISTS(SELECT FROM needs n WHERE n.catalog_item_id=a.id))
    ), picks AS (
      SELECT n.*,greatest(0,w.on_hand-w.allocated-coalesce(sum(n.qty) OVER(PARTITION BY n.catalog_item_id ORDER BY n.location_id
        ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING),0)) available FROM needs n JOIN warehouse w ON w.item=n.catalog_item_id
    ), supply AS (
      SELECT *,on_hand-allocated-CASE WHEN $6 THEN demand ELSE least(demand,greatest(0,on_hand-allocated)) END+incoming projected FROM warehouse
    ) INSERT INTO replenishment_lines(tenant_id,run_id,target_location_id,catalog_item_id,action_kind,on_hand_snapshot,reorder_point_snapshot,
        suggested_quantity,approved_quantity,vendor_id)
      SELECT $1,$3::uuid,location_id,catalog_item_id,'warehouse_transfer',quantity_on_hand,reorder_point,CASE WHEN $6 THEN qty ELSE least(qty,available) END,least(qty,available),NULL::uuid
        FROM picks WHERE qty>0 AND (NOT $5 OR available>0 OR $6 AND EXISTS (
          SELECT FROM supply w WHERE w.item=picks.catalog_item_id AND w.projected<=w.point
          AND (w.point>0 OR w.projected<0) AND greatest(w.batch,w.point-w.projected)>0))
      UNION ALL SELECT $1,$3,$2,item,'vendor_po',on_hand,point,greatest(batch,point-projected),greatest(batch,point-projected),$4
        FROM supply WHERE projected<=point AND (point>0 OR projected<0) AND greatest(batch,point-projected)>0`,
    [t, warehouse, runId, vendor, scheduled,lastWarehouse],
  );
}

export async function draftScheduledReplenishment(db: PoolClient, t: string) {
  // Manual and scheduled planners share a lock since multiple warehouses can serve the same truck.
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [t + '/replenishment']);
  const warehouses = (
    await db.query(
      `SELECT l.id FROM inventory_locations l WHERE l.tenant_id=$1 AND l.active
    AND l.kind='warehouse' AND NOT EXISTS(SELECT FROM replenishment_runs r WHERE r.tenant_id=$1
      AND r.warehouse_location_id=l.id AND r.status IN ('draft','approved'))
    AND EXISTS(SELECT FROM inventory_stock_levels s JOIN inventory_locations d ON(d.tenant_id,d.id)=(s.tenant_id,s.location_id)
      WHERE s.tenant_id=$1 AND d.active AND (s.location_id=l.id OR d.kind='truck') AND s.reorder_point>0
        AND s.quantity_on_hand<=s.reorder_point) ORDER BY l.id`,
      [t],
    )
  ).rows;
  for (const [index,warehouse] of warehouses.entries()) {
    await db.query('SAVEPOINT candidate_run');
    const run = (
      await db.query(
        `INSERT INTO replenishment_runs(tenant_id,run_number,warehouse_location_id)
      VALUES($1,'REP-'||gen_random_uuid(),$2) RETURNING id`,
        [t, warehouse.id],
      )
    ).rows[0];
    if (!(await populateRun(db, t, warehouse.id, run.id, null, true,index===warehouses.length-1)).rowCount)
      await db.query('ROLLBACK TO candidate_run');
    await db.query('RELEASE candidate_run');
  }
}

async function lockedRun(db: PoolClient, t: string, key: string) {
  return (
    (
      await db.query(
        'SELECT id,status,warehouse_location_id FROM replenishment_runs WHERE tenant_id=$1 AND id=$2 FOR UPDATE',
        [t, id(key)],
      )
    ).rows[0] ?? lost('Run unavailable.')
  );
}
export async function approveReplenishmentRun(
  db: PoolClient,
  c: WorkContext,
  i: Run & { lines?: Approval[]; defaultVendorId?: string },
) {
  guard(c);
  return command(db, c, 'replenishment.approve', i, async () => {
    const t = c.actor.tenantId,
      r = await lockedRun(db, t, i.runId);
    if (r.status !== 'draft') return conflict('Only draft runs can be approved.');
    for (const line of i.lines ?? []) {
      if (!/^\d{1,12}(\.\d{1,4})?$/.test(line.approvedQuantity))
        bad('Enter a nonnegative quantity with up to four decimal places.');
      const result = await db.query(
        `UPDATE replenishment_lines SET approved_quantity=$4,vendor_id=coalesce($5,vendor_id)
        WHERE tenant_id=$1 AND run_id=$2 AND id=$3 AND ($5::uuid IS NULL OR action_kind='vendor_po') AND $4<=suggested_quantity`,
        [t, r.id, id(line.lineId), line.approvedQuantity, line.vendorId ? id(line.vendorId) : null],
      );
      if (!result.rowCount) return bad('Invalid pick quantity or line for this run.');
    }
    if (i.defaultVendorId)
      await db.query(
        `UPDATE replenishment_lines SET vendor_id=$3 WHERE tenant_id=$1 AND run_id=$2
      AND action_kind='vendor_po' AND vendor_id IS NULL`,
        [t, r.id, id(i.defaultVendorId)],
      );
    if (
      (
        await db.query(
          `SELECT FROM replenishment_lines b WHERE b.tenant_id=$1 AND b.run_id=$2 AND b.action_kind='vendor_po'
      AND b.approved_quantity>0 AND NOT EXISTS(SELECT FROM vendors v WHERE v.tenant_id=b.tenant_id AND v.id=b.vendor_id AND v.active)`,
          [t, r.id],
        )
      ).rowCount
    )
      return bad('Choose an active vendor for every approved purchase.');
    return (
      await db.query(
        `UPDATE replenishment_runs SET status='approved',approved_by=$3,updated_at=now() WHERE tenant_id=$1 AND id=$2 RETURNING id,status`,
        [t, r.id, c.actor.memberId],
      )
    ).rows[0];
  });
}

export async function cancelReplenishmentRun(db: PoolClient, c: WorkContext, i: Run) {
  guard(c);
  return command(
    db,
    c,
    'replenishment.cancel',
    i,
    async () =>
      (
        await db.query(
          `UPDATE replenishment_runs SET status='canceled',updated_at=now()
    WHERE tenant_id=$1 AND id=$2 AND status IN ('draft','approved') RETURNING id,status`,
          [c.actor.tenantId, id(i.runId)],
        )
      ).rows[0] ?? conflict('Run cannot be canceled.'),
  );
}

export async function fulfillReplenishmentRun(db: PoolClient, c: WorkContext, i: Run) {
  guard(c);
  return command(db, c, 'replenishment.fulfill', i, async () => {
    const t = c.actor.tenantId,
      r = await lockedRun(db, t, i.runId);
    if (r.status === 'fulfilled') return { id: r.id, status: r.status };
    if (r.status !== 'approved') return conflict('Approve this run before fulfillment.');
    const lines = (
      await db.query(
        `SELECT b.*,coalesce(a.unit_cost_minor,0)::text cost,s.quantity_on_hand=b.on_hand_snapshot+coalesce((SELECT sum(other.approved_quantity)
        FROM replenishment_lines other JOIN replenishment_runs sibling ON(sibling.tenant_id,sibling.id)=(other.tenant_id,other.run_id)
        JOIN replenishment_runs original ON(original.tenant_id,original.id)=(b.tenant_id,b.run_id)
        WHERE other.tenant_id=b.tenant_id AND other.target_location_id=b.target_location_id AND other.catalog_item_id=b.catalog_item_id
          AND other.action_kind='warehouse_transfer' AND sibling.created_at=original.created_at AND sibling.status='fulfilled'),0) current
      FROM replenishment_lines b JOIN catalog_items a ON (a.tenant_id,a.id)=(b.tenant_id,b.catalog_item_id)
      LEFT JOIN inventory_stock_levels s ON (s.tenant_id,s.location_id,s.catalog_item_id)=(b.tenant_id,b.target_location_id,b.catalog_item_id)
      WHERE b.tenant_id=$1 AND b.run_id=$2 AND b.approved_quantity>0 ORDER BY b.catalog_item_id,b.target_location_id`,
        [t, r.id],
      )
    ).rows;
    for (const l of lines.filter((l) => l.action_kind === 'warehouse_transfer')) {
      if (!l.current) return conflict('Truck stock has changed. Generate a fresh pick ticket.');
      await transferStock(db, c, {
        commandId: l.id,
        locationId: r.warehouse_location_id,
        destinationLocationId: l.target_location_id,
        catalogItemId: l.catalog_item_id,
        quantity: l.approved_quantity,
        notes: 'Replenishment ' + r.id,
      });
    }
    const purchases = lines.filter((l) => l.action_kind === 'vendor_po');
    for (const vendorId of new Set(purchases.map((l) => l.vendor_id))) {
      const group = purchases.filter((l) => l.vendor_id === vendorId);
      for (let start = 0; start < group.length; start += 100) {
        const batch = group.slice(start, start + 100);
        const order = await createInternalPurchaseOrder(db, c, {
          commandId: batch[0].id,
          vendorId,
          destinationLocationId: r.warehouse_location_id,
          notes: 'Replenishment ' + r.id,
          lines: batch.map((l) => ({
            catalogItemId: l.catalog_item_id,
            quantity: l.approved_quantity,
            unitCostMinor: l.cost,
          })),
        });
        await db.query(
          'UPDATE replenishment_lines SET purchase_order_id=$3 WHERE tenant_id=$1 AND id=ANY($2::uuid[])',
          [t, batch.map((l) => l.id), order.id],
        );
      }
    }
    await db.query('UPDATE replenishment_lines SET fulfilled_at=now() WHERE tenant_id=$1 AND run_id=$2', [
      t,
      r.id,
    ]);
    return (
      await db.query(
        `UPDATE replenishment_runs SET status='fulfilled',fulfilled_at=now(),updated_at=now() WHERE tenant_id=$1 AND id=$2 RETURNING id,status`,
        [t, r.id],
      )
    ).rows[0];
  });
}
