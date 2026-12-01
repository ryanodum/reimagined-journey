import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { TeamActor } from './team.ts';
import { digest } from './intake-validation.ts';
import {
  amount,
  bad,
  bps,
  markedUpPrice,
  minor,
  priceAssembly,
  quantityUnits,
  QuotePricingError,
  type AssemblyComponent
} from './quote-pricing.ts';
export interface CatalogComponent extends AssemblyComponent {
  itemId: string;
}
export type Kind = 'service' | 'material' | 'labor' | 'assembly';
export interface CatalogItem {
  id: string;
  revision: number;
  kind: Kind;
  sku: string | null;
  name: string;
  description: string | null;
  currency: string;
  unitPriceMinor: string;
  unitCostMinor: string;
  markupBps: number | null;
  imageAssetId: string | null;
  components: CatalogComponent[];
}
export interface SaveItem {
  commandId: string;
  id?: string;
  expectedRevision?: number;
  kind: Kind;
  name: string;
  sku?: string | null;
  description?: string | null;
  currency: string;
  unitCostMinor?: string;
  unitPriceMinor?: string;
  markupBps?: number | null;
  components?: { itemId: string; quantity: string; markupBps?: number | null }[];
}
export const quoteUuid = (value: unknown) => {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value))
    bad('A valid record ID is required.');
  return value.toLowerCase();
};
export async function pricingAdmin(db: PoolClient, a: TeamActor, write: boolean) {
  const q = await db.query(
    `SELECT m.id FROM tenants t JOIN members m ON m.tenant_id=t.id JOIN access_sessions s ON(s.tenant_id,s.member_id)=(t.id,m.id)
  WHERE t.id=$1 AND m.id=$2 AND s.id=$3 AND m.state='active' AND m.role_key IN ('owner','admin') AND s.expires_at>clock_timestamp() AND s.revoked_at IS NULL
    AND t.access_state='open' ` + (write ? 'FOR UPDATE OF t' : ''),
    [a.tenantId, a.memberId, a.sessionId]
  );
  if (!q.rowCount) throw new QuotePricingError('FORBIDDEN', 'Active administrator access is required.');
}
const selectItems = `SELECT i.id,i.revision,i.kind,i.sku,i.name,i.description,i.currency,i.unit_price_minor::text AS "unitPriceMinor",
  i.unit_cost_minor::text AS "unitCostMinor",round(10000*i.markup_rate)::integer AS "markupBps",i.image_asset_id AS "imageAssetId",
  coalesce((SELECT jsonb_agg(jsonb_build_object('itemId',p.id,'name',p.name,'kind',p.kind,'quantity',a.quantity::text,
      'unitCostMinor',p.unit_cost_minor::text,'markupBps',round(10000*a.markup_rate)::integer) ORDER BY p.name,p.id)
    FROM assembly_components a JOIN catalog_items p ON (p.tenant_id,p.id)=(a.tenant_id,a.component_id)
    WHERE a.tenant_id=i.tenant_id AND a.assembly_id=i.id),'[]'::jsonb) AS components
 FROM catalog_items i WHERE i.tenant_id=$1 AND i.archived_at IS NULL`;
export async function catalogItems(db: PoolClient, t: string) {
  return (await db.query<CatalogItem>(selectItems + ' ORDER BY i.name,i.id', [t])).rows;
}
export async function snapshotCatalogItem(db: PoolClient, t: string, itemId: string, currency: string) {
  const item = (await db.query<CatalogItem>(selectItems + ' AND i.id=$2', [t, quoteUuid(itemId)])).rows[0];
  if (!item) throw new QuotePricingError('NOT_FOUND', 'Pricebook item unavailable.');
  if (item.currency !== currency) bad('Choose an item in the quote currency.');
  return item.kind === 'assembly' ? { ...item, ...priceAssembly(item.components) } : item;
}
export async function persistAssemblySnapshot(
  db: PoolClient,
  t: string,
  quoteLineId: string,
  components: AssemblyComponent[]
) {
  if (!components.length) return;
  await db.query(
    `INSERT INTO quote_assembly_costs(tenant_id,quote_line_id,component_name,kind,quantity,unit_cost_minor,markup_rate)
  SELECT $1,$2,c.name,c.kind,c.quantity::numeric,c."unitCostMinor"::bigint,c."markupBps"/10000::numeric
  FROM jsonb_to_recordset($3::jsonb) c(name text,kind text,quantity text,"unitCostMinor" text,"markupBps" integer)`,
    [t, quoteUuid(quoteLineId), JSON.stringify(components)]
  );
}
async function receipt(db: PoolClient, a: TeamActor, key: string, hash: Buffer) {
  const prev = (
    await db.query('SELECT actor_id,digest,result FROM pricebook_commands WHERE tenant_id=$1 AND id=$2', [
      a.tenantId,
      quoteUuid(key)
    ])
  ).rows[0];
  if (prev && (prev.actor_id !== a.memberId || !prev.digest.equals(hash)))
    throw new QuotePricingError('CONFLICT', 'The command ID was already used.');
  return prev?.result as CatalogItem | undefined;
}
function short(value: unknown, max: number, label: string, required = false) {
  if (value == null && !required) return null;
  if (typeof value !== 'string' || value.length > max || (required && !value.trim()) || value.includes('\0'))
    bad('Invalid ' + label + '.');
  return value.trim() || null;
}
async function store(db: PoolClient, a: TeamActor, i: SaveItem, hash: Buffer, image?: string | null) {
  const key = quoteUuid(i.commandId),
    name = short(i.name, 500, 'item name', true),
    description = short(i.description, 5000, 'description'),
    sku = short(i.sku, 150, 'SKU');
  if (!['service', 'material', 'labor', 'assembly'].includes(i.kind) || !/^([A-Z]{3})$/.test(i.currency))
    bad('Choose a supported item category and currency.');
  const old = i.id ? await snapshotCatalogItem(db, a.tenantId, i.id, i.currency) : null;
  if (old && (old.revision !== i.expectedRevision || old.kind !== i.kind))
    throw new QuotePricingError('CONFLICT', 'This item has changed. Reload it before saving.');
  if (!old && i.expectedRevision !== undefined) bad('A new item has no expected revision.');
  const id = old?.id ?? randomUUID(),
    markup = i.markupBps == null ? null : Number(bps(i.markupBps, 10000000));
  let unitCostMinor: string,
    unitPriceMinor: string,
    components: CatalogComponent[] = [];
  if (i.kind === 'assembly') {
    if (i.unitCostMinor !== undefined || i.unitPriceMinor !== undefined)
      bad('Assembly prices come from their components.');
    if (!Array.isArray(i.components) || !i.components.length || i.components.length > 100)
      bad('Choose 1–100 material or labor components.');
    const ids = i.components.map((x) => quoteUuid(x.itemId));
    if (new Set(ids).size !== ids.length) bad('Combine duplicated components using quantity.');
    const details = (
      await db.query<CatalogItem>(selectItems + ' AND i.id=ANY($2::uuid[])', [a.tenantId, ids])
    ).rows;
    components = i.components.map((x) => {
      const part = details.find((p) => p.id === x.itemId.toLowerCase());
      if (!part || part.currency !== i.currency || (part.kind !== 'material' && part.kind !== 'labor'))
        bad('Choose an available material or labor component in this currency.');
      quantityUnits(x.quantity);
      return {
        itemId: part.id,
        kind: part.kind,
        name: part.name,
        unitCostMinor: part.unitCostMinor,
        quantity: x.quantity,
        markupBps: Number(bps(x.markupBps ?? markup ?? 0, 10000000))
      };
    });
    ({ unitCostMinor, unitPriceMinor } = priceAssembly(components));
  } else {
    if (i.components !== undefined) bad('Only assemblies can contain components.');
    unitCostMinor = amount(minor(i.unitCostMinor ?? '0'));
    unitPriceMinor =
      i.unitPriceMinor === undefined
        ? markedUpPrice(unitCostMinor, markup ?? 0)
        : amount(minor(i.unitPriceMinor));
    if (markup !== null && unitPriceMinor !== markedUpPrice(unitCostMinor, markup))
      bad('The selling price and percentage markup disagree.');
  }
  if (
    sku &&
    (
      await db.query('SELECT 1 FROM catalog_items WHERE tenant_id=$1 AND sku=$2 AND id<>$3', [
        a.tenantId,
        sku,
        id
      ])
    ).rowCount
  )
    throw new QuotePricingError('CONFLICT', 'Another item uses this SKU.');
  const params = [
    a.tenantId,
    id,
    name,
    description,
    sku,
    unitCostMinor,
    unitPriceMinor,
    markup,
    image ?? old?.imageAssetId ?? null
  ];
  if (old) {
    const updated = await db.query(
      `UPDATE catalog_items SET name=$3,description=$4,sku=$5,unit_cost_minor=$6,unit_price_minor=$7,
  markup_rate=$8::numeric/10000,image_asset_id=$9,revision=revision+1 WHERE tenant_id=$1 AND id=$2 AND revision=$10`,
      [...params, i.expectedRevision]
    );
    if (!updated.rowCount) throw new QuotePricingError('CONFLICT', 'This item has changed. Reload it before saving.');
  } else
    await db.query(
      `INSERT INTO catalog_items(tenant_id,id,name,description,sku,unit_cost_minor,unit_price_minor,markup_rate,image_asset_id,currency,kind)
  VALUES($1,$2,$3,$4,$5,$6,$7,$8::numeric/10000,$9,$10,$11)`,
      [...params, i.currency, i.kind]
    );
  if (i.kind === 'assembly') {
    await db.query('DELETE FROM assembly_components WHERE tenant_id=$1 AND assembly_id=$2', [a.tenantId, id]);
    await db.query(
      `INSERT INTO assembly_components(tenant_id,assembly_id,component_id,quantity,markup_rate)
    SELECT $1,$2,c."itemId",c.quantity,c."markupBps"/10000::numeric FROM jsonb_to_recordset($3) c("itemId" uuid,quantity numeric,"markupBps" integer)`,
      [a.tenantId, id, JSON.stringify(components)]
    );
  } else if (old && unitCostMinor !== old.unitCostMinor) {
    const parents = (
      await db.query<{ assembly_id: string }>(
        'SELECT assembly_id FROM assembly_components WHERE tenant_id=$1 AND component_id=$2 ORDER BY assembly_id',
        [a.tenantId, id]
      )
    ).rows;
    for (const parent of parents) {
      const priced = await snapshotCatalogItem(db, a.tenantId, parent.assembly_id, i.currency);
      await db.query(
        'UPDATE catalog_items SET unit_cost_minor=$3,unit_price_minor=$4,revision=revision+1 WHERE tenant_id=$1 AND id=$2',
        [a.tenantId, priced.id, priced.unitCostMinor, priced.unitPriceMinor]
      );
    }
  }
  const result = await snapshotCatalogItem(db, a.tenantId, id, i.currency);
  await db.query(
    'INSERT INTO pricebook_commands(tenant_id,id,actor_id,digest,result) VALUES($1,$2,$3,$4,$5)',
    [a.tenantId, key, a.memberId, hash, JSON.stringify(result)]
  );
  return result;
}
export async function savePricebookItem(db: PoolClient, a: TeamActor, i: SaveItem) {
  await pricingAdmin(db, a, true);
  const hash = digest({ kind: 'catalog', input: i });
  return (await receipt(db, a, i.commandId, hash)) ?? (await store(db, a, i, hash));
}
export async function saveQuoteItemToCatalog(
  db: PoolClient,
  a: TeamActor,
  i: { commandId: string; quoteId: string; lineId: string; sku?: string }
) {
  await pricingAdmin(db, a, true);
  const hash = digest({ kind: 'quote_line', input: i }),
    prior = await receipt(db, a, i.commandId, hash);
  if (prior) return prior;
  const line = (
    await db.query(
      `SELECT l.name,l.description,l.unit_cost_minor AS cost,l.unit_price_minor AS price,round(10000*l.markup_rate)::int AS markup,l.image_asset_id,q.currency
  FROM quote_lines l JOIN quotes q ON(q.tenant_id,q.id)=(l.tenant_id,l.quote_id) WHERE q.tenant_id=$1 AND q.id=$2 AND l.id=$3 AND q.reverted_at IS NULL`,
      [a.tenantId, quoteUuid(i.quoteId), quoteUuid(i.lineId)]
    )
  ).rows[0];
  if (!line) throw new QuotePricingError('NOT_FOUND', 'Quote line unavailable.');
  return store(
    db,
    a,
    {
      commandId: i.commandId,
      kind: 'service',
      name: line.name,
      description: line.description,
      sku: i.sku,
      currency: line.currency,
      unitCostMinor: line.cost,
      unitPriceMinor: line.price,
      markupBps: line.markup
    },
    hash,
    line.image_asset_id
  );
}
