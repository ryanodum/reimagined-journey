import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import {
  LicensedSupply,
  SimulatorSupply,
  quantityPattern,
  type Supplier,
  type StockChange,
} from '../../connectors/src/material-supply.ts';
import { type WorkContext, bad, lost, conflict, id, note } from './workforce-access.ts';
import {
  admin,
  capability,
  installation,
  credentials,
  forbidden,
  type Installed,
} from './partner-installs.ts';
import type { QuoteContext } from './quotes-types.ts';
import { digest } from './intake-validation.ts';
import { decision, mayPrice, staffQuoteContext } from './quotes-access.ts';
import { crewContext, jobTarget, permit, priceAccess } from './jobs-access.ts';
import { saveQuoteDraft } from './quotes.ts';
export function supplier(v: string): Supplier {
  return v === 'home_depot' || v === 'ply' ? v : bad('Unknown material supplier.');
}
function qty(v: string) {
  if (!quantityPattern.test(v) || Number(v) <= 0)
    return bad('Enter a positive quantity with up to four decimal places.');
  return v;
}
type Source = { quoteId?: string; jobId?: string };
async function access(
  db: PoolClient,
  c: QuoteContext,
  provider: Supplier,
  scope: string,
  source: Source = {},
) {
  const t = c.actor.tenantId,
    x = await installation(db, t, provider);
  let receipt;
  if (source.quoteId) {
    const q = await staffQuoteContext(db, c, id(source.quoteId), scope === 'quote:write');
    receipt = decision(
      q,
      scope === 'quote:write' ? 'FIN-002' : 'FIN-013',
      scope === 'quote:write' ? 'write' : 'read',
    );
    if (!receipt.allowed || !mayPrice(q)) return forbidden('Quote material prices are unavailable.');
  } else if (source.jobId) {
    const j = await crewContext(db, c),
      target = await jobTarget(db, t, id(source.jobId));
    receipt = permit(j, target, 'OPS059', 'read');
    if (!priceAccess(j, target).price) return forbidden('Job material prices are unavailable.');
  } else receipt = admin(db, c);
  let feature: string | undefined;
  if (provider === 'home_depot' && scope === 'quote:write') {
    const legacy = (
      await db.query(
        "SELECT 1 FROM accounting_connections WHERE tenant_id=$1 AND provider='qbo' AND profile='legacy' AND active LIMIT 1",
        [t],
      )
    ).rowCount;
    c = {
      ...c,
      policy: {
        ...c.policy,
        evidence: {
          ...c.policy.evidence,
          accounting: { locationScoped: true, materialSyncCompatible: !legacy },
        },
      },
    };
    feature = 'AP-135';
  }
  capability(db, c, x, scope, undefined, { feature, sourceDecision: receipt });
  return x;
}
async function once<T>(
  db: PoolClient,
  c: QuoteContext,
  op: string,
  i: { commandId: string },
  fn: () => Promise<T>,
) {
  const t = c.actor.tenantId,
    k = id(i.commandId),
    fingerprint = digest({ op, input: i });
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [t + '/' + k]);
  const old = (
    await db.query(
      'SELECT member_id,fingerprint,result FROM supplier_commands WHERE tenant_id=$1 AND id=$2',
      [t, k],
    )
  ).rows[0];
  if (old) {
    if (old.member_id !== c.actor.memberId || !old.fingerprint.equals(fingerprint))
      return conflict('The material command ID has already been used.');
    return old.result as T;
  }
  const result = await fn();
  await db.query(
    'INSERT INTO supplier_commands(tenant_id,id,member_id,operation,fingerprint,result) VALUES($1,$2,$3,$4,$5,$6)',
    [t, k, c.actor.memberId, op, fingerprint, JSON.stringify(result)],
  );
  return result;
}
async function port(db: PoolClient, t: string, x: Installed) {
  const key = supplier(x.provider_key);
  if (x.mode === 'production') return new LicensedSupply(key, await credentials(db, t, x));
  const currency = (await db.query('SELECT currency FROM tenants WHERE id=$1', [t])).rows[0]?.currency;
  return new SimulatorSupply(db, t, key, currency);
}
export async function setBuyingLocation(
  db: PoolClient,
  c: QuoteContext,
  i: { address: string; latitude: number; longitude: number },
) {
  admin(db, c, true);
  const address = note(i.address, 600);
  if (
    address.length < 3 ||
    !Number.isFinite(i.latitude) ||
    Math.abs(i.latitude) > 90 ||
    !Number.isFinite(i.longitude) ||
    Math.abs(i.longitude) > 180
  )
    return bad('Enter a valid buying address and map coordinates.');
  await db.query(
    `INSERT INTO supplier_buying_locations(tenant_id,address,point,updated_by) VALUES($1,$2,ST_SetSRID(ST_MakePoint($3,$4),4326)::geography,$5) ON CONFLICT(tenant_id) DO UPDATE SET address=EXCLUDED.address,point=EXCLUDED.point,updated_by=EXCLUDED.updated_by,updated_at=now()`,
    [c.actor.tenantId, address, i.longitude, i.latitude, c.actor.memberId],
  );
  return { address };
}
export async function refreshMaterials(
  db: PoolClient,
  c: QuoteContext,
  i: Source & { provider: string; search?: string },
) {
  const provider = supplier(i.provider),
    x = await access(db, c, provider, 'materials:read', i),
    search = note(i.search, 120),
    t = c.actor.tenantId;
  const offers = await (await port(db, t, x)).offers(search);
  // Replace the matching supplier slice atomically. Reserved/ordered lines retain their historical offer ID.
  await db.query(
    "UPDATE supplier_offers SET catalog_active=false WHERE tenant_id=$1 AND connection_id=$2 AND (position(lower($3) in lower(name))>0 OR position(lower($3) in lower(supplier_sku))>0 OR $3='')",
    [t, x.id, search],
  );
  for (const o of offers) {
    await db.query(
      `INSERT INTO supplier_offers(tenant_id,connection_id,supplier_sku,store_key,store_location,name,specifications,on_hand,unit_price_minor,currency,observed_at,location_kind)
 VALUES($1,$2,$3,$4,CASE WHEN $5::numeric IS NULL THEN NULL ELSE ST_SetSRID(ST_MakePoint($6,$5),4326)::geography END,$7,$8,$9,$10,$11,now(),$12)
 ON CONFLICT(tenant_id,connection_id,supplier_sku,store_key) DO UPDATE SET store_location=EXCLUDED.store_location,name=EXCLUDED.name,specifications=EXCLUDED.specifications,
 on_hand=CASE WHEN $13::boolean THEN supplier_offers.on_hand ELSE EXCLUDED.on_hand END,unit_price_minor=EXCLUDED.unit_price_minor,currency=EXCLUDED.currency,observed_at=now(),location_kind=EXCLUDED.location_kind,catalog_active=true`,
      [
        t,
        x.id,
        o.sku,
        o.store,
        o.latitude,
        o.longitude,
        o.name,
        o.specifications,
        o.available,
        o.unitPriceMinor,
        o.currency,
        o.kind,
        x.mode === 'simulator',
      ],
    );
  }
  return { count: offers.length };
}
export async function materials(
  db: PoolClient,
  c: QuoteContext,
  i: Source & { provider: string; search?: string },
) {
  const provider = supplier(i.provider),
    x = await access(db, c, provider, 'materials:read', i),
    t = c.actor.tenantId,
    search = note(i.search, 120);
  const common = `SELECT o.id,o.supplier_sku sku,o.name,o.specifications,o.store_key location,o.location_kind kind,o.currency,o.unit_price_minor::text "unitPriceMinor",(o.on_hand-o.stock_reserved)::text available,o.observed_at "observedAt",ST_Distance(o.store_location,b.point)/1609.344 miles FROM supplier_offers o LEFT JOIN supplier_buying_locations b ON b.tenant_id=o.tenant_id WHERE o.tenant_id=$1 AND o.connection_id=$2 AND o.catalog_active AND ($3='' OR position(lower($3) in lower(o.name))>0 OR position(lower($3) in lower(o.supplier_sku))>0)`;
  const sql =
    provider === 'home_depot'
      ? `SELECT * FROM(SELECT DISTINCT ON(sku) * FROM(${common} AND (o.location_kind='online' OR (o.location_kind='store' AND o.on_hand>0 AND ST_DWithin(o.store_location,b.point,80467.2))))v ORDER BY sku,(kind='online'),miles NULLS LAST,location,id)offers ORDER BY name,id LIMIT 100`
      : common + ' ORDER BY o.name,o.store_key,o.id LIMIT 100';
  const location =
    (
      await db.query(
        'SELECT address,ST_Y(point::geometry) latitude,ST_X(point::geometry) longitude FROM supplier_buying_locations WHERE tenant_id=$1',
        [t],
      )
    ).rows[0] ?? null;
  return { provider, location, offers: (await db.query(sql, [t, x.id, search])).rows };
}
export async function addMaterial(
  db: PoolClient,
  c: QuoteContext,
  i: {
    provider: string;
    commandId: string;
    offerId: string;
    quoteId: string;
    revision: number;
    quantity: string;
    unitPriceMinor: string;
  },
) {
  const provider = supplier(i.provider),
    x = await access(db, c, provider, 'quote:write', i),
    t = c.actor.tenantId,
    q = id(i.quoteId),
    amount = qty(i.quantity);
  return once(db, c, 'supplier.quote', i, async () => {
    const prior = (
      await db.query(
        'SELECT supplier_sku FROM supplier_offers WHERE tenant_id=$1 AND id=$2 AND connection_id=$3',
        [t, id(i.offerId), x.id],
      )
    ).rows[0];
    if (!prior) return lost('Material unavailable.');
    if (x.mode === 'production')
      await refreshMaterials(db, c, { provider, search: prior.supplier_sku, quoteId: q });
    const offer = (
      await db.query(
        'SELECT id,supplier_sku sku,name,store_key,location_kind,unit_price_minor::text price,currency,observed_at FROM supplier_offers WHERE tenant_id=$1 AND connection_id=$2 AND id=$3 AND catalog_active',
        [t, x.id, id(i.offerId)],
      )
    ).rows[0];
    if (!offer) return lost('Material no longer available.');
    if (provider === 'home_depot') {
      const latest = (await materials(db, c, { provider, search: offer.sku, quoteId: q })).offers.find(
        (o) => o.sku === offer.sku,
      );
      if (latest?.id !== offer.id) return conflict('The closest available source has changed. Search again.');
    }
    if (offer.price !== i.unitPriceMinor)
      return conflict('The material price changed. Review the current price.');
    const quote = (
      await db.query('SELECT currency FROM quotes WHERE tenant_id=$1 AND id=$2 FOR UPDATE', [t, q])
    ).rows[0];
    if (quote?.currency !== offer.currency) return bad('The quote currency must match the material.');
    const line = randomUUID(),
      position = Number(
        (
          await db.query(
            'SELECT coalesce(max(position),0)+1 next FROM quote_lines WHERE tenant_id=$1 AND quote_id=$2',
            [t, q],
          )
        ).rows[0]!.next,
      );
    if (position > 100) return bad('A quote can contain up to 100 lines.');
    await db.query(
      'INSERT INTO quote_lines(tenant_id,id,quote_id,position,name,description,quantity,unit_price_minor,unit_cost_minor) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$8)',
      [t, line, q, position, offer.name, offer.sku, amount, offer.price],
    );
    const changed = await saveQuoteDraft(db, c, {
      requestId: id(i.commandId),
      quoteId: q,
      expectedRevision: i.revision,
    });
    await db.query(
      'INSERT INTO supplier_quote_lines(tenant_id,quote_id,line_id,offer_id,sku,unit_price_minor,source_location,source_kind,observed_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)',
      [t, q, line, offer.id, offer.sku, offer.price, offer.store_key, offer.location_kind, offer.observed_at],
    );
    return {
      lineId: line,
      quoteId: q,
      revision: changed.revision,
      unitPriceMinor: offer.price,
      location: offer.store_key,
    };
  });
}
export async function bookedReservation(
  db: PoolClient,
  c: WorkContext,
  x: Installed,
  reservationId: string,
  kind: 'reserve' | 'release' | 'consume' = 'reserve',
  commandId = reservationId,
) {
  const t = c.actor.tenantId,
    r = (
      await db.query(
        `SELECT r.id,r.job_id,r.offer_id,r.quantity::text,r.remote_reservation,r.state,o.supplier_sku,o.store_key FROM material_reservations r JOIN supplier_offers o ON(o.tenant_id,o.id)=(r.tenant_id,r.offer_id) WHERE r.tenant_id=$1 AND r.id=$2 AND o.connection_id=$3 FOR UPDATE OF r`,
        [t, id(reservationId), x.id],
      )
    ).rows[0];
  if (!r) return lost('Reservation unavailable.');
  if (kind === 'reserve' && r.state !== 'pending') return { id: r.id, state: r.state };
  if (kind !== 'reserve' && r.state !== 'reserved')
    return conflict('Only an active reservation can be released or consumed.');
  const move: StockChange = {
    commandId,
    kind,
    sku: r.supplier_sku,
    store: r.store_key,
    offerId: r.offer_id,
    quantity: r.quantity,
    remoteReservation: r.remote_reservation,
    jobId: r.job_id,
  };
  const remote = await (await port(db, t, x)).move(move);
  if (kind !== 'reserve' && !remote.accepted) return conflict('The supplier did not confirm this change.');
  const state =
    kind === 'reserve'
      ? remote.accepted
        ? 'reserved'
        : 'unavailable'
      : kind === 'release'
        ? 'released'
        : 'consumed';
  await db.query(
    'UPDATE material_reservations SET state=$3,remote_reservation=$4 WHERE tenant_id=$1 AND id=$2',
    [t, r.id, state, remote.reference || null],
  );
  return { id: r.id, state, quantity: r.quantity, location: r.store_key };
}
export async function reserveStock(
  db: PoolClient,
  c: QuoteContext,
  i: { commandId: string; jobId: string; offerId: string; quantity: string },
) {
  const x = await access(db, c, 'ply', 'stock:reserve', i),
    t = c.actor.tenantId;
  return once(db, c, 'ply.reserve', i, async () => {
    const found = (
      await db.query(
        "SELECT 1 FROM jobs j CROSS JOIN supplier_offers o WHERE j.tenant_id=$1 AND j.id=$2 AND j.status IN('active','action_required') AND o.tenant_id=j.tenant_id AND o.id=$3 AND o.connection_id=$4 AND o.catalog_active",
        [t, id(i.jobId), id(i.offerId), x.id],
      )
    ).rowCount;
    if (!found) return lost('Choose an active job and current offer.');
    await db.query(
      "INSERT INTO material_reservations(tenant_id,id,offer_id,job_id,quantity,state) VALUES($1,$2,$3,$4,$5,'pending')",
      [t, id(i.commandId), i.offerId, i.jobId, qty(i.quantity)],
    );
    return bookedReservation(db, c, x, i.commandId);
  });
}
export async function closeReservation(
  db: PoolClient,
  c: QuoteContext,
  i: { commandId: string; reservationId: string; jobId: string; action: string },
) {
  const x = await access(db, c, 'ply', 'stock:reserve', i),
    t = c.actor.tenantId;
  if (!['release', 'consume'].includes(i.action)) return bad('Choose release or consume.');
  if (
    !(
      await db.query('SELECT 1 FROM material_reservations WHERE tenant_id=$1 AND id=$2 AND job_id=$3', [
        t,
        id(i.reservationId),
        id(i.jobId),
      ])
    ).rowCount
  )
    return lost('Job reservation unavailable.');
  return once(db, c, 'ply.' + i.action, i, () =>
    bookedReservation(db, c, x, i.reservationId, i.action as 'release' | 'consume', i.commandId),
  );
}
export async function jobMaterials(db: PoolClient, c: QuoteContext, jobId: string) {
  const x = await access(db, c, 'ply', 'stock:reserve', { jobId }),
    t = c.actor.tenantId;
  return (
    await db.query(
      `SELECT r.id,r.state,r.quantity::text,o.name,o.store_key location,o.supplier_sku sku FROM material_reservations r JOIN supplier_offers o ON(o.tenant_id,o.id)=(r.tenant_id,r.offer_id) WHERE r.tenant_id=$1 AND r.job_id=$2 AND o.connection_id=$3 ORDER BY o.name,r.id`,
      [t, id(jobId), x.id],
    )
  ).rows;
}
export async function orderStock(
  db: PoolClient,
  c: QuoteContext,
  i: { commandId: string; jobId?: string; lines: { offerId: string; quantity: string }[] },
) {
  admin(db, c, true);
  const x = await access(db, c, 'ply', 'stock:receive', i),
    t = c.actor.tenantId;
  if (
    !Array.isArray(i.lines) ||
    !i.lines.length ||
    i.lines.length > 100 ||
    new Set(i.lines.map((l) => l.offerId)).size !== i.lines.length
  )
    return bad('Choose one to 100 distinct warehouse or truck items.');
  return once(db, c, 'ply.order', i, async () => {
    const lines = [];
    for (const l of i.lines) {
      const o = (
        await db.query(
          'SELECT id,name,currency,unit_price_minor::text price FROM supplier_offers WHERE tenant_id=$1 AND connection_id=$2 AND id=$3 AND catalog_active',
          [t, x.id, id(l.offerId)],
        )
      ).rows[0];
      if (!o) return lost('Supplier offer unavailable.');
      lines.push({ ...o, quantity: qty(l.quantity), lineId: randomUUID() });
    }
    if (new Set(lines.map((l) => l.currency)).size !== 1)
      return bad('Order items must use the same currency.');
    const number = 'PO-' + i.commandId.toUpperCase();
    await db.query(
      "INSERT INTO purchase_orders(tenant_id,id,number,connection_id,supplier_ref,job_id,currency,status,created_by) VALUES($1,$2,$3,$4,'Ply',$5,$6,'draft',$7)",
      [t, i.commandId, number, x.id, i.jobId ?? null, lines[0]!.currency, c.actor.memberId],
    );
    for (const l of lines)
      await db.query(
        'INSERT INTO purchase_order_lines(tenant_id,id,order_id,offer_id,description,quantity,unit_cost_minor) VALUES($1,$2,$3,$4,$5,$6,$7)',
        [t, l.lineId, i.commandId, l.id, l.name, l.quantity, l.price],
      );
    return {
      id: i.commandId,
      number,
      status: 'draft',
      lines: lines.map((l) => ({ id: l.lineId, quantity: l.quantity, offerId: l.id })),
    };
  });
}
export async function issueOrder(db: PoolClient, c: QuoteContext, i: { commandId: string; orderId: string }) {
  admin(db, c, true);
  const x = await access(db, c, 'ply', 'stock:receive'),
    t = c.actor.tenantId;
  return once(db, c, 'ply.issueOrder', i, async () => {
    const r = (
      await db.query(
        "UPDATE purchase_orders SET status='sent' WHERE tenant_id=$1 AND id=$2 AND connection_id=$3 AND status='draft' RETURNING id,status",
        [t, id(i.orderId), x.id],
      )
    ).rows[0];
    return r ?? conflict('Only draft purchase orders may be issued.');
  });
}
export async function receiveOrder(
  db: PoolClient,
  c: QuoteContext,
  i: { commandId: string; orderId: string; lineId: string; quantity: string },
) {
  admin(db, c, true);
  const x = await access(db, c, 'ply', 'stock:receive'),
    t = c.actor.tenantId,
    received = qty(i.quantity);
  return once(db, c, 'ply.receiveOrder', i, async () => {
    const l = (
      await db.query(
        `SELECT p.status,l.quantity,(l.quantity-coalesce((SELECT sum(sr.quantity) FROM stock_receipts sr WHERE sr.tenant_id=l.tenant_id AND sr.line_id=l.id),0))>=$4::numeric AS sufficient,l.offer_id,o.supplier_sku,o.store_key FROM purchase_orders p JOIN purchase_order_lines l ON(l.tenant_id,l.order_id)=(p.tenant_id,p.id) JOIN supplier_offers o ON(o.tenant_id,o.id)=(l.tenant_id,l.offer_id) WHERE p.tenant_id=$1 AND p.id=$2 AND l.id=$3 AND p.connection_id=$5 FOR UPDATE OF p,l`,
        [t, id(i.orderId), id(i.lineId), received, x.id],
      )
    ).rows[0];
    if (!l) return lost('Purchase order line unavailable.');
    if (!['sent', 'partially_received'].includes(l.status) || !l.sufficient)
      return conflict('This quantity exceeds the outstanding order or the order is closed.');
    const remote = await (
      await port(db, t, x)
    ).move({
      commandId: i.commandId,
      kind: 'receive',
      sku: l.supplier_sku,
      store: l.store_key,
      offerId: l.offer_id,
      quantity: received,
    });
    if (!remote.accepted) return conflict('The supplier rejected this inventory receipt.');
    await db.query(
      'INSERT INTO stock_receipts(tenant_id,id,line_id,received_at,quantity,recorded_by,external_receipt_key) VALUES($1,$2,$3,now(),$4,$5,$6)',
      [t, i.commandId, i.lineId, received, c.actor.memberId, remote.reference],
    );
    const result = (
      await db.query(
        `UPDATE purchase_orders p SET status=CASE WHEN EXISTS(SELECT 1 FROM purchase_order_lines l WHERE(l.tenant_id,l.order_id)=(p.tenant_id,p.id) AND l.quantity>coalesce((SELECT sum(r.quantity) FROM stock_receipts r WHERE(r.tenant_id,r.line_id)=(l.tenant_id,l.id)),0)) THEN 'partially_received' ELSE 'received' END WHERE p.tenant_id=$1 AND p.id=$2 RETURNING id,status`,
        [t, i.orderId],
      )
    ).rows[0];
    return result;
  });
}
export async function materialOrders(db: PoolClient, c: QuoteContext) {
  const x = await access(db, c, 'ply', 'stock:receive');
  return (
    await db.query(
      `SELECT p.id,p.number,p.status,p.job_id "jobId",jsonb_agg(jsonb_build_object('id',l.id,'name',l.description,'quantity',l.quantity::text,'remaining',(l.quantity-coalesce((SELECT sum(sr.quantity) FROM stock_receipts sr WHERE sr.tenant_id=l.tenant_id AND sr.line_id=l.id),0))::text) ORDER BY l.id) lines FROM purchase_orders p JOIN purchase_order_lines l ON(l.tenant_id,l.order_id)=(p.tenant_id,p.id) WHERE p.tenant_id=$1 AND p.connection_id=$2 GROUP BY p.tenant_id,p.id ORDER BY p.number DESC LIMIT 80`,
      [c.actor.tenantId, x.id],
    )
  ).rows;
}
