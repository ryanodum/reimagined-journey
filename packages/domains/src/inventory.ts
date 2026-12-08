import { sendHubNotification } from './client-hub-mail.ts';
import { renderPurchaseOrderPdf } from './order-pdf.ts';
import type { PoolClient } from 'pg';
import {
  access,
  bad,
  command,
  config,
  conflict,
  day,
  deny,
  id,
  lost,
  note,
  tenantTarget,
  workJob,
  type WorkContext,
} from './workforce-access.ts';
type Db = PoolClient;
type Context = WorkContext;
type Command = { commandId: string };
type StockKey = { locationId: string; catalogItemId: string };
type Movement = Command & StockKey & { quantity: string; notes?: string };
type JobMaterial = Movement & { jobId: string; visitId?: string; billToJob?: boolean };
type Filter = { locationId?: string; lowStockOnly?: boolean };
const fieldRole = (c: Context) =>
  ['field_crew', 'crew_lead', 'senior_field_crew'].includes(c.policy.principal.role ?? '');
function scope(c: Context, action: 'read' | 'edit' | 'configure', all = false) {
  const decision = access(
    c,
    'OPS001',
    { ...tenantTarget(c), collection: action === 'read' },
    action === 'read' ? 'read' : 'write',
    action + 'Inventory',
  );
  if (action === 'configure' && !['owner', 'admin'].includes(c.policy.principal.role ?? '')) deny();
  if (all && (decision.scope !== 'all' || fieldRole(c))) deny();
  return fieldRole(c) ? 'assigned' : decision.scope;
}
async function location(db: Db, c: Context, key: string, action: 'read' | 'edit') {
  const r = (
    await db.query('SELECT id,kind,member_id,active FROM inventory_locations WHERE tenant_id=$1 AND id=$2', [
      c.actor.tenantId,
      id(key),
    ])
  ).rows[0];
  if (!r) return lost('Location unavailable.');
  if (fieldRole(c) && (r.kind !== 'truck' || r.member_id !== c.actor.memberId)) deny();
  access(
    c,
    'OPS001',
    {
      tenantId: c.actor.tenantId,
      id: r.id,
      memberIds: r.kind === 'truck' && r.member_id ? [r.member_id] : [],
    },
    action === 'read' ? 'read' : 'write',
    action + 'Inventory',
  );
  if (action === 'edit' && !r.active) return conflict('Location is archived.');
  return r;
}
function decimal(value: string, signed = false, zero = false) {
  if (
    typeof value !== 'string' ||
    !/^-?\d{1,12}(\.\d{1,4})?$/.test(value) ||
    (!signed && value.startsWith('-')) ||
    (!zero && Number(value) === 0)
  )
    bad('Enter a valid quantity with up to four decimal places.');
  return value;
}
function requiredName(value: string) {
  return note(value, 180) || bad('A name is required.');
}
const vendorFields =
  'id,name,code,contact_name "contactName",email,phone,account_number "accountNumber",payment_terms "paymentTerms",notes,active';
export async function catalogAndMemberChoices(db: Db, t: string) {
  return {
    items: (
      await db.query(
        'SELECT id,name FROM catalog_items WHERE tenant_id=$1 AND archived_at IS NULL ORDER BY name',
        [t],
      )
    ).rows,
    members: (
      await db.query(
        "SELECT id,display_name name FROM members WHERE tenant_id=$1 AND state='active' ORDER BY display_name",
        [t],
      )
    ).rows,
    categories: (
      await db.query(
        'SELECT id,name FROM catalog_categories WHERE tenant_id=$1 AND archived_at IS NULL ORDER BY name',
        [t],
      )
    ).rows,
  };
}
export async function inventoryChoices(db: Db, c: Context) {
  scope(c, 'read', true);
  return catalogAndMemberChoices(db, c.actor.tenantId);
}
export async function listVendors(db: Db, c: Context) {
  scope(c, 'read', true);
  return (
    await db.query('SELECT ' + vendorFields + ' FROM vendors WHERE tenant_id=$1 ORDER BY active DESC,name', [
      c.actor.tenantId,
    ])
  ).rows;
}
export async function saveVendor(
  db: Db,
  c: Context,
  i: Command & {
    id?: string;
    name: string;
    code?: string;
    contactName?: string;
    email?: string;
    phone?: string;
    accountNumber?: string;
    paymentTerms?: string;
    notes?: string;
  },
) {
  scope(c, 'configure');
  const values = [
    c.actor.tenantId,
    i.id ? id(i.id) : id(i.commandId),
    requiredName(i.name),
    i.code,
    i.contactName,
    i.email,
    i.phone,
    i.accountNumber,
    i.paymentTerms,
    i.notes,
  ];
  return command(
    db,
    c,
    'inventory.vendor',
    i,
    async () =>
      (
        await db.query(
          i.id
            ? 'UPDATE vendors SET name=$3,code=$4,contact_name=$5,email=$6,phone=$7,account_number=$8,payment_terms=$9,notes=$10,updated_at=now() WHERE tenant_id=$1 AND id=$2 RETURNING id'
            : 'INSERT INTO vendors(tenant_id,id,name,code,contact_name,email,phone,account_number,payment_terms,notes) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id',
          values,
        )
      ).rows[0] ?? lost('Vendor unavailable.'),
  );
}
export async function archiveVendor(db: Db, c: Context, i: Command & { id: string }) {
  scope(c, 'configure');
  return command(
    db,
    c,
    'inventory.archiveVendor',
    i,
    async () =>
      (
        await db.query(
          'UPDATE vendors SET active=false,updated_at=now() WHERE tenant_id=$1 AND id=$2 RETURNING id',
          [c.actor.tenantId, id(i.id)],
        )
      ).rows[0] ?? lost('Vendor unavailable.'),
  );
}
export async function listInventoryLocations(db: Db, c: Context) {
  return (
    await db.query(
      `SELECT id,name,kind,member_id "memberId",address,active FROM inventory_locations WHERE tenant_id=$1 AND ($2 OR kind='truck' AND member_id=$3) ORDER BY name`,
      [c.actor.tenantId, scope(c, 'read') === 'all', c.actor.memberId],
    )
  ).rows;
}
export async function saveInventoryLocation(
  db: Db,
  c: Context,
  i: Command & {
    id?: string;
    name: string;
    kind: string;
    memberId?: string;
    address?: string;
    active?: boolean;
  },
) {
  scope(c, 'configure');
  if (!['truck', 'warehouse'].includes(i.kind) || (i.memberId && i.kind !== 'truck'))
    bad('Only trucks can be assigned to technicians.');
  return command(
    db,
    c,
    'inventory.location',
    i,
    async () =>
      (
        await db.query(
          i.id
            ? 'UPDATE inventory_locations SET name=$3,kind=$4,member_id=$5,address=$6,active=$7,updated_at=now() WHERE tenant_id=$1 AND id=$2 RETURNING id'
            : 'INSERT INTO inventory_locations(tenant_id,id,name,kind,member_id,address,active) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id',
          [
            c.actor.tenantId,
            id(i.id ?? i.commandId),
            requiredName(i.name),
            i.kind,
            i.memberId,
            i.address,
            i.active ?? true,
          ],
        )
      ).rows[0] ?? lost('Location unavailable.'),
  );
}
const levelFields = `s.id,s.location_id "locationId",l.name "locationName",s.catalog_item_id "catalogItemId",item.name "itemName",item.sku,
 s.quantity_on_hand::text "quantityOnHand",s.quantity_allocated::text "quantityAllocated",s.reorder_point::text "reorderPoint",s.reorder_quantity::text "reorderQuantity"`;
async function filter(db: Db, c: Context, i?: Filter) {
  if (i?.locationId) await location(db, c, i.locationId, 'read');
  return [c.actor.tenantId, scope(c, 'read') === 'all', c.actor.memberId, i?.locationId ?? null];
}
const visible =
  "l.tenant_id=$1 AND ($2 OR l.kind='truck' AND l.member_id=$3) AND ($4::uuid IS NULL OR l.id=$4)";
export async function listStockLevels(db: Db, c: Context, i?: Filter, activeTrucksOnly = false) {
  return (
    await db.query(
      `SELECT ${levelFields} FROM inventory_stock_levels s JOIN inventory_locations l ON(l.tenant_id,l.id)=(s.tenant_id,s.location_id)
 JOIN catalog_items item ON(item.tenant_id,item.id)=(s.tenant_id,s.catalog_item_id) WHERE ${visible} AND (NOT $5 OR s.reorder_point>0 AND s.quantity_on_hand<=s.reorder_point) AND (NOT $6 OR l.kind='truck' AND l.active) ORDER BY l.name,item.name,s.id`,
      [...(await filter(db, c, i)), i?.lowStockOnly ?? false, activeTrucksOnly],
    )
  ).rows;
}
async function lockStock(db: Db, t: string, i: StockKey) {
  const args = [t, id(i.locationId), id(i.catalogItemId)];
  await db.query(
    'INSERT INTO inventory_stock_levels(tenant_id,location_id,catalog_item_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',
    args,
  );
  return (
    await db.query(
      'SELECT id FROM inventory_stock_levels WHERE tenant_id=$1 AND location_id=$2 AND catalog_item_id=$3 FOR UPDATE',
      args,
    )
  ).rows[0]!.id as string;
}
async function evaluateAlert(db: Db, t: string, key: string, commandId: string) {
  const s = (
    await db.query(
      'SELECT *,reorder_point>0 AND quantity_on_hand<=reorder_point low FROM inventory_stock_levels WHERE tenant_id=$1 AND id=$2',
      [t, key],
    )
  ).rows[0]!;
  const args = [t, s.location_id, s.catalog_item_id, s.quantity_on_hand, s.reorder_point];
  if (!s.low) {
    await db.query(
      "UPDATE inventory_alerts SET status='resolved',resolved_at=now(),quantity_on_hand=$4,reorder_point=$5 WHERE tenant_id=$1 AND location_id=$2 AND catalog_item_id=$3 AND status IN ('open','acknowledged')",
      args,
    );
    return;
  }
  const opened = (
    await db.query(
      `INSERT INTO inventory_alerts(tenant_id,location_id,catalog_item_id,quantity_on_hand,reorder_point) VALUES($1,$2,$3,$4,$5)
 ON CONFLICT (tenant_id,location_id,catalog_item_id) WHERE status IN ('open','acknowledged')
 DO UPDATE SET quantity_on_hand=excluded.quantity_on_hand,reorder_point=excluded.reorder_point,version=inventory_alerts.version+1
 WHERE (inventory_alerts.quantity_on_hand,inventory_alerts.reorder_point) IS DISTINCT FROM (excluded.quantity_on_hand,excluded.reorder_point)
 RETURNING id,version`,
      args,
    )
  ).rows[0];
  if (opened)
    await db.query(
      `INSERT INTO outbox_events(tenant_id,topic,aggregate_type,aggregate_id,aggregate_version,payload,correlation_id)
 VALUES($1,'inventory.low_stock','inventory_alert',$2,$8,jsonb_build_object('locationId',$3::uuid,'catalogItemId',$4::uuid,'quantityOnHand',$5::numeric,'reorderPoint',$6::numeric),$7)`,
      [t, opened.id, ...args.slice(1), commandId, opened.version],
    );
}
type Posting = Command &
  StockKey & {
    notes?: string;
    jobId?: string;
    visitId?: string;
    orderId?: string;
    unitCostMinor?: string;
    counterparty?: string;
    billToJob?: boolean;
  };
async function post(db: Db, c: Context, i: Posting, kind: string, delta: string) {
  const t = c.actor.tenantId,
    key = await lockStock(db, t, i);
  const allocation = kind === 'allocate' || kind === 'release';
  const r = await db.query(
    `UPDATE inventory_stock_levels SET quantity_on_hand=quantity_on_hand+$3,quantity_allocated=quantity_allocated+$4,updated_at=now()
 WHERE tenant_id=$1 AND id=$2 AND quantity_allocated+$4 BETWEEN 0 AND quantity_on_hand+$3 RETURNING id`,
    [t, key, allocation ? '0' : delta, allocation ? delta : '0'],
  );
  if (!r.rowCount) return conflict('Insufficient available stock or allocation.');
  let unitCostMinor = i.unitCostMinor;
  if (kind === 'deduct' && i.jobId) {
    const item = (await db.query(`SELECT c.unit_cost_minor FROM catalog_items c
      JOIN jobs j ON j.tenant_id=c.tenant_id AND j.currency=c.currency
      WHERE c.tenant_id=$1 AND c.id=$2 AND j.id=$3 FOR SHARE OF c`, [t, i.catalogItemId, i.jobId])).rows[0];
    if (!item) return conflict('Catalog and job currencies must match.');
    unitCostMinor = item.unit_cost_minor;
  }
  const movement = await db.query(
    `INSERT INTO inventory_movements(tenant_id,location_id,counterparty_location_id,catalog_item_id,kind,quantity_delta,unit_cost_minor,job_id,visit_id,purchase_order_id,notes,created_by,cost_only)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id`,
    [
      t,
      i.locationId,
      i.counterparty,
      i.catalogItemId,
      kind,
      delta,
      unitCostMinor,
      i.jobId,
      i.visitId,
      i.orderId,
      i.notes,
      c.actor.memberId,
      kind === 'deduct' && !!i.jobId && i.billToJob === false,
    ],
  );
  if (kind === 'deduct' && i.jobId && (i.billToJob ?? true)) {
    await db.query('UPDATE jobs SET version=version+1 WHERE tenant_id=$1 AND id=$2', [t, i.jobId]);
    const billed = await db.query(
      `INSERT INTO job_lines(tenant_id,job_id,position,description,catalog_item_id,quantity,
      unit_price_minor,unit_cost_minor,tax_code,inventory_movement_id,inventory_visit_id)
      SELECT $1,$2,coalesce((SELECT max(position)+1 FROM job_lines WHERE tenant_id=$1 AND job_id=$2),0),
        name,id,-($4::numeric),unit_price_minor,coalesce(unit_cost_minor,0),
        CASE WHEN taxable THEN 'taxable' ELSE 'exempt' END,$5,$6
      FROM catalog_items WHERE tenant_id=$1 AND id=$3 AND currency=(SELECT currency FROM jobs WHERE tenant_id=$1 AND id=$2)`,
      [t, i.jobId, i.catalogItemId, delta, movement.rows[0].id, i.visitId ?? null],
    );
    if (!billed.rowCount) return conflict("Catalog and job currencies must match.");
  }
  await evaluateAlert(db, t, key, i.commandId);
  return { id: key };
}
export async function configureStockLevel(
  db: Db,
  c: Context,
  i: Command & StockKey & { initialQuantity?: string; reorderPoint: string; reorderQuantity: string },
) {
  scope(c, 'configure');
  await location(db, c, i.locationId, 'edit');
  return command(db, c, 'inventory.configure', i, async () => {
    const t = c.actor.tenantId;
    if (
      i.initialQuantity != null &&
      (
        await db.query(
          'SELECT FROM inventory_stock_levels WHERE tenant_id=$1 AND location_id=$2 AND catalog_item_id=$3',
          [t, i.locationId, i.catalogItemId],
        )
      ).rowCount
    )
      return conflict('Initial quantity applies only to a new stock level.');
    const key = await lockStock(db, t, i);
    await db.query(
      'UPDATE inventory_stock_levels SET reorder_point=$3,reorder_quantity=$4,updated_at=now() WHERE tenant_id=$1 AND id=$2',
      [t, key, decimal(i.reorderPoint, false, true), decimal(i.reorderQuantity, false, true)],
    );
    if (i.initialQuantity != null && Number(decimal(i.initialQuantity, false, true)) > 0)
      await post(db, c, i, 'adjust', i.initialQuantity);
    else await evaluateAlert(db, t, key, i.commandId);
    return { id: key };
  });
}
export async function adjustStock(db: Db, c: Context, i: Movement) {
  await location(db, c, i.locationId, 'edit');
  return command(db, c, 'inventory.adjust', i, () => post(db, c, i, 'adjust', decimal(i.quantity, true)));
}
export async function transferStock(db: Db, c: Context, i: Movement & { destinationLocationId: string }) {
  if (id(i.locationId) === id(i.destinationLocationId)) bad('Choose two different locations.');
  await location(db, c, i.locationId, 'edit');
  await location(db, c, i.destinationLocationId, 'edit');
  return command(db, c, 'inventory.transfer', i, async () => {
    await post(
      db,
      c,
      { ...i, counterparty: i.destinationLocationId },
      'transfer_out',
      '-' + decimal(i.quantity),
    );
    return post(
      db,
      c,
      { ...i, locationId: i.destinationLocationId, counterparty: i.locationId },
      'transfer_in',
      i.quantity,
    );
  });
}
async function jobMaterial(db: Db, c: Context, i: JobMaterial, kind: 'allocate' | 'release' | 'deduct') {
  await location(db, c, i.locationId, 'edit');
  await workJob(db, c, i.jobId);
  const t = c.actor.tenantId,
    q = decimal(i.quantity);
  if (
    i.visitId &&
    !(
      await db.query('SELECT FROM visits WHERE tenant_id=$1 AND id=$2 AND job_id=$3', [
        t,
        id(i.visitId),
        i.jobId,
      ])
    ).rowCount
  )
    return lost('Visit unavailable for this job.');
  return command(db, c, 'inventory.' + kind, i, async () => {
    if (kind !== 'allocate') {
      await lockStock(db, t, i);
      const held = (
        await db.query(
          `SELECT least($5::numeric,coalesce(sum(quantity_delta),0))::text usable,coalesce(sum(quantity_delta),0)>=$5 enough
 FROM inventory_movements WHERE tenant_id=$1 AND location_id=$2 AND catalog_item_id=$3 AND job_id=$4 AND kind IN ('allocate','release')`,
          [t, i.locationId, i.catalogItemId, i.jobId, q],
        )
      ).rows[0]!;
      if (kind === 'release' && !held.enough) return conflict('This job has insufficient allocated stock.');
      if (kind === 'deduct' && Number(held.usable) > 0) await post(db, c, i, 'release', '-' + held.usable);
    }
    return post(db, c, i, kind, kind === 'allocate' ? q : '-' + q);
  });
}
export const allocateJobMaterial = (db: Db, c: Context, i: JobMaterial) => jobMaterial(db, c, i, 'allocate');
export const releaseJobMaterial = (db: Db, c: Context, i: JobMaterial) => jobMaterial(db, c, i, 'release');
export const deductJobMaterial = (db: Db, c: Context, i: JobMaterial) => jobMaterial(db, c, i, 'deduct');
export async function listInventoryMovements(db: Db, c: Context, i?: Filter) {
  return (
    await db.query(
      `SELECT m.id,m.location_id "locationId",m.catalog_item_id "catalogItemId",m.job_id "jobId",m.visit_id "visitId",m.purchase_order_id "purchaseOrderId",m.kind,m.quantity_delta::text "quantityDelta",m.notes,
 CASE WHEN $2 THEN m.counterparty_location_id END "counterpartyLocationId",CASE WHEN $2 THEN m.unit_cost_minor::text END "unitCostMinor",
 to_char(m.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') "createdAt"
 FROM inventory_movements m JOIN inventory_locations l ON(l.tenant_id,l.id)=(m.tenant_id,m.location_id) WHERE ${visible} ORDER BY m.created_at DESC,m.id LIMIT 250`,
      await filter(db, c, i),
    )
  ).rows;
}
export async function listInventoryAlerts(db: Db, c: Context, i?: Filter) {
  return (
    await db.query(
      `SELECT a.id,a.location_id "locationId",a.catalog_item_id "catalogItemId",l.name "locationName",item.name "itemName",a.quantity_on_hand::text "quantityOnHand",a.reorder_point::text "reorderPoint",a.status
 FROM inventory_alerts a JOIN inventory_locations l ON(l.tenant_id,l.id)=(a.tenant_id,a.location_id) JOIN catalog_items item ON(item.tenant_id,item.id)=(a.tenant_id,a.catalog_item_id) WHERE ${visible} ORDER BY a.created_at DESC LIMIT 250`,
      await filter(db, c, i),
    )
  ).rows;
}
export async function acknowledgeInventoryAlert(db: Db, c: Context, i: Command & { id: string }) {
  const t = c.actor.tenantId,
    r = (
      await db.query('SELECT location_id FROM inventory_alerts WHERE tenant_id=$1 AND id=$2', [t, id(i.id)])
    ).rows[0];
  if (!r) return lost('Alert unavailable.');
  await location(db, c, r.location_id, 'edit');
  return command(
    db,
    c,
    'inventory.acknowledge',
    i,
    async () =>
      (
        await db.query(
          "UPDATE inventory_alerts SET status='acknowledged',acknowledged_by=$3,acknowledged_at=now() WHERE tenant_id=$1 AND id=$2 AND status='open' RETURNING id,status",
          [t, i.id, c.actor.memberId],
        )
      ).rows[0] ?? conflict('Alert is no longer open.'),
  );
}
export async function listInternalPurchaseOrders(db: Db, c: Context, orderId?: string) {
  scope(c, 'read', true);
  return (
    await db.query(
      `SELECT p.id,p.number,p.currency,p.sent_at "sentAt",p.delivery_ref "deliveryRef",p.status,p.vendor_id "vendorId",p.destination_location_id "destinationLocationId",p.notes,p.expected_on::text "expectedOn",p.job_id "jobId",v.name "vendorName",l.name "locationName",
 (SELECT jsonb_agg(jsonb_build_object('id',b.id,'catalogItemId',b.catalog_item_id,'name',b.description,'quantity',b.quantity::text,'receivedQuantity',b.received_quantity::text,'unitCostMinor',b.unit_cost_minor::text) ORDER BY b.id) FROM purchase_order_lines b WHERE (b.tenant_id,b.order_id)=(p.tenant_id,p.id)) lines
 FROM purchase_orders p JOIN vendors v ON(v.tenant_id,v.id)=(p.tenant_id,p.vendor_id) JOIN inventory_locations l ON(l.tenant_id,l.id)=(p.tenant_id,p.destination_location_id) WHERE p.tenant_id=$1 AND ($2::uuid IS NULL OR p.id=$2) ORDER BY p.number DESC`,
      [c.actor.tenantId, orderId ?? null],
    )
  ).rows;
}
type PurchaseLine = { catalogItemId: string; quantity: string; unitCostMinor: string };
export async function createInternalPurchaseOrder(
  db: Db,
  c: Context,
  i: Command & {
    vendorId: string;
    destinationLocationId: string;
    jobId?: string;
    expectedOn?: string;
    notes?: string;
    lines: PurchaseLine[];
  },
) {
  scope(c, 'edit', true);
  await location(db, c, i.destinationLocationId, 'edit');
  if (i.jobId) await workJob(db, c, i.jobId);
  if (
    !i.lines?.length ||
    i.lines.length > 100 ||
    new Set(i.lines.map((l) => id(l.catalogItemId))).size !== i.lines.length
  )
    bad('Choose up to 100 distinct items.');
  return command(db, c, 'inventory.order', i, async () => {
    const t = c.actor.tenantId,
      r = (
        await db.query(
          `INSERT INTO purchase_orders(tenant_id,id,number,vendor_id,supplier_ref,destination_location_id,job_id,expected_on,notes,currency,status,created_by)
 SELECT $1,$2,$3,id,name,$5,$6,$7,$8,$9,'draft',$10 FROM vendors WHERE tenant_id=$1 AND id=$4 AND active RETURNING id,status`,
          [
            t,
            i.commandId,
            'PO-' + i.commandId,
            id(i.vendorId),
            i.destinationLocationId,
            i.jobId,
            i.expectedOn ? day(i.expectedOn) : null,
            i.notes,
            (await config(db, t)).currency,
            c.actor.memberId,
          ],
        )
      ).rows[0];
    if (!r) return lost('Active vendor unavailable.');
    for (const line of i.lines) {
      if (!/^\d{1,18}$/.test(line.unitCostMinor)) bad('Enter a nonnegative unit cost in minor units.');
      if (
        !(
          await db.query(
            `INSERT INTO purchase_order_lines(tenant_id,order_id,catalog_item_id,description,quantity,unit_cost_minor)
 SELECT tenant_id,$2,id,name,$4,$5 FROM catalog_items WHERE tenant_id=$1 AND id=$3 AND currency=(SELECT currency FROM purchase_orders WHERE tenant_id=$1 AND id=$2)`,
            [t, r.id, id(line.catalogItemId), decimal(line.quantity), line.unitCostMinor],
          )
        ).rowCount
      )
        return conflict('Choose an available catalog item in the purchase order currency.');
    }
    return r;
  });
}
type OrderAction = Command & { orderId: string };
async function transition(db: Db, c: Context, i: OrderAction, status: 'sent' | 'canceled') {
  scope(c, 'edit', true);
  return command(
    db,
    c,
    'inventory.order.' + status,
    i,
    async () =>
      (
        await db.query(
          `UPDATE purchase_orders SET status=$3 WHERE tenant_id=$1 AND id=$2 AND vendor_id IS NOT NULL AND (status='draft' OR status='sent' AND $3='canceled') RETURNING id,status`,
          [c.actor.tenantId, id(i.orderId), status],
        )
      ).rows[0] ?? conflict('Order cannot change from its current status.'),
  );
}
export async function purchaseOrderPdf(db: Db, c: Context, id: string) {
  const [order] = await listInternalPurchaseOrders(db, c, id);
  if (!order) return lost('Purchase order unavailable.');
  return renderPurchaseOrderPdf(order as Parameters<typeof renderPurchaseOrderPdf>[0]);
}
export async function sendInternalPurchaseOrder(db: Db, c: Context, i: OrderAction) {
  scope(c, 'edit', true);
  return command(db, c, 'inventory.order.sent', i, async () => {
    const t = c.actor.tenantId;
    const vendor = (
      await db.query(
        `SELECT v.email,p.number FROM purchase_orders p JOIN vendors v ON(v.tenant_id,v.id)=(p.tenant_id,p.vendor_id)
      WHERE p.tenant_id=$1 AND p.id=$2 AND p.status='draft' FOR UPDATE OF p`,
        [t, id(i.orderId)],
      )
    ).rows[0];
    if (!vendor) return conflict('Only draft orders can be sent.');
    const pdf = await purchaseOrderPdf(db, c, i.orderId);
    if (vendor.email)
      await sendHubNotification(
        db,
        t,
        null,
        {
          recipient: vendor.email,
          subject: 'Purchase order ' + vendor.number,
          body: 'Please supply the items on the attached purchase order.',
          attachments: [{ filename: vendor.number + '.pdf', content: pdf.toString('base64') }],
        },
        i.commandId,
      );
    return (
      await db.query(
        `UPDATE purchase_orders SET status='sent',sent_at=now(),delivery_ref=$3
      WHERE tenant_id=$1 AND id=$2 RETURNING id,status`,
        [t, i.orderId, vendor.email ? i.commandId : null],
      )
    ).rows[0];
  });
}
export const cancelInternalPurchaseOrder = (db: Db, c: Context, i: OrderAction) =>
  transition(db, c, i, 'canceled');
export async function receiveInternalPurchaseOrder(
  db: Db,
  c: Context,
  i: OrderAction & { lines: { lineId: string; quantity: string }[] },
) {
  scope(c, 'edit', true);
  if (!i.lines?.length || new Set(i.lines.map((l) => id(l.lineId))).size !== i.lines.length)
    bad('Choose distinct order lines to receive.');
  return command(db, c, 'inventory.receipt', i, async () => {
    const t = c.actor.tenantId,
      p = (
        await db.query(
          "SELECT destination_location_id,job_id FROM purchase_orders WHERE tenant_id=$1 AND id=$2 AND vendor_id IS NOT NULL AND status IN ('sent','partially_received') FOR UPDATE",
          [t, id(i.orderId)],
        )
      ).rows[0];
    if (!p) return conflict('Only outstanding orders can be received.');
    await location(db, c, p.destination_location_id, 'edit');
    for (const line of i.lines) {
      const q = decimal(line.quantity),
        l = (
          await db.query(
            `UPDATE purchase_order_lines SET received_quantity=received_quantity+$4 WHERE tenant_id=$1 AND order_id=$2 AND id=$3 AND received_quantity+$4<=quantity RETURNING catalog_item_id,unit_cost_minor`,
            [t, i.orderId, line.lineId, q],
          )
        ).rows[0];
      if (!l) return conflict('Receipt exceeds the outstanding line quantity.');
      await post(
        db,
        c,
        {
          ...i,
          locationId: p.destination_location_id,
          catalogItemId: l.catalog_item_id,
          jobId: p.job_id,
          unitCostMinor: l.unit_cost_minor,
        },
        'receive',
        q,
      );
    }
    return (
      await db.query(
        `WITH remaining AS (SELECT EXISTS(SELECT FROM purchase_order_lines WHERE tenant_id=$1 AND order_id=$2 AND received_quantity<quantity) outstanding)
 UPDATE purchase_orders SET status=CASE WHEN outstanding THEN 'partially_received' ELSE 'received' END,received_at=CASE WHEN NOT outstanding THEN now() END FROM remaining WHERE tenant_id=$1 AND id=$2 RETURNING id,status`,
        [t, i.orderId],
      )
    ).rows[0];
  });
}