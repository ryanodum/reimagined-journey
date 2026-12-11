import { csvBoolean, csvField, csvIssue, currencyMinor, errorReportCsv, mapHeaders, parseTable, type CsvIssue } from './crm-file-formats.ts';
import { lockBulkImport } from './crm-files.ts';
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
  categoryId: string | null;
  taxable: boolean;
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
  imageAssetId?: string|null;
  expectedRevision?: number;
  categoryId?: string | null;
  taxable?: boolean;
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
const selectItems = `SELECT i.id,i.revision,i.category_id AS "categoryId",k.name AS "categoryName",i.taxable,i.kind,i.sku,i.name,i.description,i.currency,i.unit_price_minor::text AS "unitPriceMinor",
  i.unit_cost_minor::text AS "unitCostMinor",round(10000*i.markup_rate)::integer AS "markupBps",i.image_asset_id AS "imageAssetId",
  coalesce((SELECT jsonb_agg(jsonb_build_object('itemId',p.id,'name',p.name,'kind',p.kind,'quantity',a.quantity::text,
      'unitCostMinor',p.unit_cost_minor::text,'markupBps',round(10000*a.markup_rate)::integer) ORDER BY p.name,p.id)
    FROM assembly_components a JOIN catalog_items p ON (p.tenant_id,p.id)=(a.tenant_id,a.component_id)
    WHERE a.tenant_id=i.tenant_id AND a.assembly_id=i.id),'[]'::jsonb) AS components
 FROM catalog_items i LEFT JOIN catalog_categories k ON(k.tenant_id,k.id)=(i.tenant_id,i.category_id) WHERE i.tenant_id=$1 AND i.archived_at IS NULL`;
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
async function receipt<T = CatalogItem>(db: PoolClient, a: TeamActor, key: string, hash: Buffer) {
  const prev = (
    await db.query('SELECT actor_id,digest,result FROM pricebook_commands WHERE tenant_id=$1 AND id=$2', [
      a.tenantId,
      quoteUuid(key)
    ])
  ).rows[0];
  if (prev && (prev.actor_id !== a.memberId || !prev.digest.equals(hash)))
    throw new QuotePricingError('CONFLICT', 'The command ID was already used.');
  return prev?.result as T | undefined;
}
function short(value: unknown, max: number, label: string, required = false) {
  if (value == null && !required) return null;
  if (typeof value !== 'string' || value.length > max || (required && !value.trim()) || value.includes('\0'))
    bad('Invalid ' + label + '.');
  return value.trim() || null;
}
async function store(db: PoolClient, a: TeamActor, i: SaveItem, hash: Buffer, image?: string | null, matchedSku = false) {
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
  if (i.imageAssetId && old?.imageAssetId!==i.imageAssetId && !(await db.query(`SELECT FROM media_assets m
    JOIN quote_asset_content c USING(tenant_id,id) WHERE m.tenant_id=$1 AND m.id=$2 AND m.scan_state='ready'
    AND m.storage_key LIKE 'catalog/%' AND c.preview IS NOT NULL`,[a.tenantId,quoteUuid(i.imageAssetId)])).rowCount)
    bad('Choose an uploaded pricebook photo.');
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
    sku && !matchedSku &&
    (
      await db.query('SELECT 1 FROM catalog_items WHERE tenant_id=$1 AND (sku=$2 OR (archived_at IS NULL AND lower(sku)=lower($2))) AND id<>$3', [
        a.tenantId,
        sku,
        id
      ])
    ).rowCount
  )
    throw new QuotePricingError('CONFLICT', 'Another item uses this SKU.');
  const categoryId = i.categoryId === undefined ? old?.categoryId ?? null : i.categoryId == null ? null : quoteUuid(i.categoryId);
  if (categoryId && categoryId !== old?.categoryId &&
      !(await db.query('SELECT FROM catalog_categories WHERE tenant_id=$1 AND id=$2 AND archived_at IS NULL', [a.tenantId, categoryId])).rowCount)
    bad('Choose an active catalog category.');
  const params = [
    a.tenantId,
    id,
    name,
    description,
    sku,
    unitCostMinor,
    unitPriceMinor,
    markup,
    i.imageAssetId === undefined ? image ?? old?.imageAssetId ?? null : i.imageAssetId,
    categoryId,
    i.taxable ?? old?.taxable ?? true
  ];
  if (old) {
    const updated = await db.query(
      `UPDATE catalog_items SET name=$3,description=$4,sku=$5,unit_cost_minor=$6,unit_price_minor=$7,
  markup_rate=$8::numeric/10000,image_asset_id=$9,category_id=$10,taxable=$11,revision=revision+1 WHERE tenant_id=$1 AND id=$2 AND revision=$12`,
      [...params, i.expectedRevision]
    );
    if (!updated.rowCount) throw new QuotePricingError('CONFLICT', 'This item has changed. Reload it before saving.');
  } else
    await db.query(
      `INSERT INTO catalog_items(tenant_id,id,name,description,sku,unit_cost_minor,unit_price_minor,markup_rate,image_asset_id,category_id,taxable,currency,kind)
  VALUES($1,$2,$3,$4,$5,$6,$7,$8::numeric/10000,$9,$10,$11,$12,$13)`,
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
type CatalogRecord = Pick<
  SaveItem,
  'kind' | 'name' | 'sku' | 'description' | 'taxable' | 'currency' | 'unitPriceMinor' | 'unitCostMinor'
> & { category?: string };
export type CatalogImportRow = Omit<CatalogRecord, 'kind' | 'currency'> & {
  kind: Kind | 'product';
  currency?: string;
  unitPrice?: string;
  unitCost?: string;
};
type CatalogInput = { commandId: string; rows?: CatalogImportRow[]; csv?: string; upsert?: boolean };
type CatalogResult = {
  count: number;
  createdCount: number;
  updatedCount: number;
  skippedCount: number;
  errorReportCsv: string | null;
};

export async function importCatalogCsv(
  db: PoolClient,
  actor: TeamActor,
  input: CatalogInput,
  authorizeRow?: (row: CatalogRecord) => void
) {
  await lockBulkImport(db, actor.tenantId, 'pricebook_import');
  await pricingAdmin(db, actor, false);
  const hash = digest({ operation: 'importCatalogCsv', input });
  const previous = await receipt<CatalogResult>(db, actor, input.commandId, hash);
  if (previous) return previous;
  if ((input.csv != null) === (input.rows != null)) bad('Choose CSV or structured rows.');
  const parsed = input.csv != null ? parseTable(input.csv.replace(/^\uFEFF/, ''), ',') : [];
  const [headers = [], ...data] = parsed;
  const cols = mapHeaders(
    headers,
    [
      'name',
      'kind',
      'sku',
      'description',
      'category',
      'currency',
      'taxable',
      'unitPriceMinor',
      'unitCostMinor'
    ],
    {
      name: [
        'item name',
        'service name',
        'product name',
        'product/service name',
        'product or service',
        'item'
      ],
      kind: ['type', 'item type', 'product/service', 'product or service type'],
      sku: ['item code', 'part number'],
      unitPrice: ['price', 'selling price', 'rate', 'unit rate', 'default price'],
      unitCost: ['cost', 'default cost'],
      category: ['category name', 'industry'],
      taxable: ['is taxable', 'taxable?']
    }
  );
  if (
    input.csv != null &&
    (!cols.includes('name') ||
      !cols.some((k) => ['unitPriceMinor', 'unitPrice'].includes(k)) ||
      new Set(cols.filter(Boolean)).size !== cols.filter(Boolean).length)
  )
    bad('Include unique name and price columns.');
  const total = input.rows?.length ?? data.length;
  if (!total || total > 5000) bad('Import between 1 and 5,000 catalog items.');
  const t = actor.tenantId,
    errors: CsvIssue[] = [];
  const { currency } = (await db.query('SELECT currency FROM tenants WHERE id=$1', [t])).rows[0];
  function csvRow(values: string[]): CatalogRecord {
    if (values.length !== headers.length) bad('Column count differs from header.');
    const r = Object.fromEntries(cols.map((k, i) => [k, values[i].trim()]));
    const kind = (r.kind || 'service').toLowerCase();
    const code = (r.currency || currency).toUpperCase();
    const digits = new Intl.NumberFormat('en', { style: 'currency', currency: code }).resolvedOptions()
      .maximumFractionDigits;
    return {
      kind: kind === 'product' ? 'material' : (kind as Kind),
      name: r.name,
      sku: r.sku || null,
      description: 'description' in r ? r.description || null : undefined,
      category: r.category,
      currency: code,
      taxable: r.taxable ? csvField('taxable', () => csvBoolean(r.taxable)) : undefined,
      unitPriceMinor:
        r.unitPriceMinor || csvField('unitPrice', () => currencyMinor(r.unitPrice || '', digits)),
      unitCostMinor: r.unitCostMinor || (r.unitCost ? csvField('unitCost', () => currencyMinor(r.unitCost, digits)) : undefined)
    };
  }
  // Resolve all upsert selectors in two equality joins. Re-read selectors touched
  // by earlier rows so renames and repeated SKUs retain CSV order.
  const upsert = input.upsert ?? input.csv != null;
  const nameColumn = cols.indexOf('name'), skuColumn = cols.indexOf('sku');
  const selectors = Array.from({ length: total }, (_, i) => {
    const source = input.rows?.[i];
    const name = source ? source.name : data[i][nameColumn];
    const sku = source ? source.sku : data[i][skuColumn];
    return { n: i, name: typeof name === 'string' ? name.trim().replaceAll('\0', '') : '', sku: typeof sku === 'string' ? sku.trim().replaceAll('\0', '') || null : null };
  });
  const normalizedName = "lower(regexp_replace(btrim(name),'[[:space:]]+',' ','g'))";
  const prefetched = upsert ? (await db.query<{
    n: number; name_key: string; sku_key: string | null;
    matches: { id: string; revision: number; sku: string | null; kind: Kind; description: string | null; cost: string }[];
  }>(`WITH selectors AS MATERIALIZED (
        SELECT n, lower(sku) AS sku_key, ${normalizedName} AS name_key
        FROM jsonb_to_recordset($2) r(n int,sku text,name text)
      ), items AS MATERIALIZED (
        SELECT id,revision,sku,kind,description,unit_cost_minor::text cost,
               lower(sku) sku_key,${normalizedName} name_key
        FROM catalog_items WHERE tenant_id=$1 AND archived_at IS NULL
      ), matches AS (
        SELECT 'sku' kind, sku_key key, (array_agg(to_jsonb(i)))[1:2] hits FROM items i
          WHERE sku_key IN (SELECT sku_key FROM selectors) GROUP BY sku_key
        UNION ALL
        SELECT 'name', name_key, (array_agg(to_jsonb(i)))[1:2] FROM items i
          WHERE name_key IN (SELECT name_key FROM selectors WHERE sku_key IS NULL) GROUP BY name_key
      ) SELECT s.*,coalesce(to_jsonb(m.hits),'[]'::jsonb) AS matches FROM selectors s
        LEFT JOIN matches m ON m.kind=CASE WHEN s.sku_key IS NULL THEN 'name' ELSE 'sku' END
          AND m.key=coalesce(s.sku_key,s.name_key) ORDER BY s.n`,
    [t, JSON.stringify(selectors)])).rows : [];
  const changedNames = new Set<string>(), changedSkus = new Set<string>(), changedItems = new Set<string>();
  let createdCount = 0,
    updatedCount = 0;
  for (let i = 0; i < total; i++) {
    await db.query('SAVEPOINT catalog_row');
    try {
      const source = input.rows?.[i];
      let row: CatalogRecord;
      if (!source) row = csvRow(data[i]);
      else {
        const { unitPrice, unitCost, ...rest } = source;
        const code = rest.currency ?? currency;
        const digits = new Intl.NumberFormat('en', { style: 'currency', currency: code }).resolvedOptions()
          .maximumFractionDigits;
        row = {
          ...rest,
          kind: rest.kind === 'product' ? 'material' : rest.kind,
          currency: code,
          unitPriceMinor:
            rest.unitPriceMinor ?? (unitPrice != null ? currencyMinor(unitPrice, digits) : undefined),
          unitCostMinor:
            rest.unitCostMinor ?? (unitCost != null ? currencyMinor(unitCost, digits) : undefined)
        };
      }
      if (!['service', 'material', 'labor'].includes(row.kind)) bad('Unsupported catalog item kind.');
      if (row.sku != null) short(row.sku, 150, 'SKU');
      let existing;
      const selector = prefetched[i];
      if (selector) {
        const stale = (selector.matches.length > 1 && changedItems.size > 0) || (selector.sku_key ? changedSkus.has(selector.sku_key) : changedNames.has(selector.name_key)) ||
          selector.matches.some(item => changedItems.has(item.id));
        const matches = stale ? (await db.query(
          'SELECT id,revision,sku,kind,description,unit_cost_minor::text AS cost FROM catalog_items WHERE tenant_id=$1 AND archived_at IS NULL AND ' +
            (selector.sku_key ? 'lower(sku)=$2' : normalizedName + '=$2') + ' LIMIT 2',
          [t, selector.sku_key ?? selector.name_key]
        )).rows : selector.matches;
        if (matches.length > 1) bad('More than one item matches this SKU or name.');
        existing = matches[0];
        if (existing && !source && !data[i][cols.indexOf('kind')]?.trim()) row.kind = existing.kind;
      }
      authorizeRow?.(row);
      if (row.kind === 'assembly') bad('Assembly prices come from their components.');
      let categoryId: string | null | undefined = row.category === '' ? null : undefined;
      if (row.category?.trim()) {
        const category = short(row.category, 500, 'category', true);
        const found = await db.query(
          'SELECT id,archived_at FROM catalog_categories WHERE tenant_id=$1 AND lower(name)=lower($2)',
          [t, category]
        );
        if (found.rows.length > 1 || found.rows[0]?.archived_at) bad('Category is archived or ambiguous.');
        categoryId =
          found.rows[0]?.id ??
          (
            await db.query('INSERT INTO catalog_categories(tenant_id,name) VALUES($1,$2) RETURNING id', [
              t,
              category
            ])
          ).rows[0].id;
      }
      const saved = await store(
        db,
        actor,
        {
          ...row,
          sku: existing?.sku ?? row.sku?.trim(),
          unitCostMinor: row.unitCostMinor ?? existing?.cost,
          description: row.description === undefined ? existing?.description : row.description,
          categoryId,
          id: existing?.id,
          expectedRevision: existing?.revision,
          commandId: randomUUID()
        },
        digest(row), undefined, !!selector?.sku_key
      );
      if (selector) {
        changedItems.add(saved.id);
        changedNames.add(selector.name_key);
        if (selector.sku_key) changedSkus.add(selector.sku_key);
      }
      if (existing) updatedCount++;
      else createdCount++;
    } catch (error) {
      await db.query('ROLLBACK TO SAVEPOINT catalog_row');
      const code = (error as { code?: string }).code;
      if (
        code === 'FORBIDDEN' ||
        (code && !['CONFLICT', 'INVALID_INPUT', '23505', '23514', '22003'].includes(code))
      )
        throw error;
      if (!input.csv)
        throw new QuotePricingError(
          code === 'CONFLICT' || code === '23505' ? 'CONFLICT' : 'INVALID_INPUT',
          'Row ' + (i + 2) + ': ' + (error as Error).message
        );
      errors.push(
        csvIssue(i + 2, data[i], code?.startsWith('2') ? 'Item violates a catalog constraint.' : error)
      );
    } finally {
      await db.query('RELEASE SAVEPOINT catalog_row');
    }
  }
  const result = {
    count: createdCount + updatedCount,
    createdCount,
    updatedCount,
    skippedCount: errors.length,
    errorReportCsv: errors.length ? errorReportCsv(errors) : null
  };
  await db.query(
    'INSERT INTO pricebook_commands(tenant_id,id,actor_id,digest,result) VALUES($1,$2,$3,$4,$5)',
    [t, input.commandId, actor.memberId, hash, JSON.stringify(result)]
  );
  return result;
}

interface CatalogCategory {
  id: string;
  parentId: string | null;
  name: string;
  description: string | null;
  position: number;
  archivedAt: string | null;
}
interface CategoryInput {
  commandId: string;
  id?: string;
  parentId?: string | null;
  name: string;
  description?: string | null;
  position?: number;
}
const categoryFields =
  'id,parent_id AS "parentId",name,description,position,archived_at::text AS "archivedAt"';
export async function listCatalogCategories(db: PoolClient, actor: TeamActor, includeArchived = false) {
  await pricingAdmin(db, actor, false);
  return (
    await db.query<CatalogCategory>(
      `SELECT ${categoryFields} FROM catalog_categories
    WHERE tenant_id=$1 AND ($2 OR archived_at IS NULL) ORDER BY position,name,id`,
      [actor.tenantId, includeArchived],
    )
  ).rows;
}
async function categoryCommand(
  db: PoolClient,
  actor: TeamActor,
  operation: string,
  input: { commandId: string },
  apply: () => Promise<CatalogCategory>,
) {
  await pricingAdmin(db, actor, true);
  const hash = digest({ kind: operation, input });
  const prior = await receipt<CatalogCategory>(db, actor, input.commandId, hash);
  if (prior) return prior;
  const result = await apply();
  await db.query(
    'INSERT INTO pricebook_commands(tenant_id,id,actor_id,digest,result) VALUES($1,$2,$3,$4,$5)',
    [actor.tenantId, input.commandId, actor.memberId, hash, result],
  );
  return result;
}
export function saveCatalogCategory(db: PoolClient, actor: TeamActor, input: CategoryInput) {
  return categoryCommand(db, actor, 'category.save', input, async () => {
    const tenant = actor.tenantId,
      id = input.id ? quoteUuid(input.id) : randomUUID();
    const existing = input.id
      ? (
          await db.query<CatalogCategory>(
            `SELECT ${categoryFields} FROM catalog_categories
      WHERE tenant_id=$1 AND id=$2 AND archived_at IS NULL`,
            [tenant, id],
          )
        ).rows[0]
      : undefined;
    if (input.id && !existing) throw new QuotePricingError('NOT_FOUND', 'Category unavailable.');
    const parent =
      input.parentId === undefined
        ? (existing?.parentId ?? null)
        : input.parentId == null
          ? null
          : quoteUuid(input.parentId);
    const name = short(input.name, 500, 'category name', true);
    if (parent) {
      const ancestors = await db.query<{ id: string }>(
        `WITH RECURSIVE path AS (
        SELECT id,parent_id FROM catalog_categories WHERE tenant_id=$1 AND id=$2 AND archived_at IS NULL
        UNION SELECT c.id,c.parent_id FROM path JOIN catalog_categories c ON c.tenant_id=$1 AND c.id=path.parent_id)
        SELECT id FROM path`,
        [tenant, parent],
      );
      if (!ancestors.rowCount || ancestors.rows.some((row) => row.id === id))
        bad('Choose an active parent outside this category’s subtree.');
    }
    if (
      (
        await db.query('SELECT FROM catalog_categories WHERE tenant_id=$1 AND name=$2 AND id<>$3', [
          tenant,
          name,
          id,
        ])
      ).rowCount
    )
      throw new QuotePricingError('CONFLICT', 'A category already uses this name.');
    const position = input.position ?? existing?.position ?? 0;
    if (!Number.isSafeInteger(position) || position < 0 || position > 2147483647)
      bad('Invalid category position.');
    const description =
      input.description === undefined
        ? (existing?.description ?? null)
        : short(input.description, 5000, 'description');
    return (
      await db.query<CatalogCategory>(
        `INSERT INTO catalog_categories(tenant_id,id,parent_id,name,description,position)
      VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(tenant_id,id) DO UPDATE SET parent_id=EXCLUDED.parent_id,name=EXCLUDED.name,
      description=EXCLUDED.description,position=EXCLUDED.position,updated_at=now() RETURNING ${categoryFields}`,
        [tenant, id, parent, name, description, position],
      )
    ).rows[0]!;
  });
}
export function archiveCatalogCategory(
  db: PoolClient,
  actor: TeamActor,
  input: { commandId: string; id: string },
) {
  return categoryCommand(db, actor, 'category.archive', input, async () => {
    const params = [actor.tenantId, quoteUuid(input.id)];
    if (
      (
        await db.query(
          'SELECT FROM catalog_categories WHERE tenant_id=$1 AND parent_id=$2 AND archived_at IS NULL',
          params,
        )
      ).rowCount
    )
      throw new QuotePricingError('CONFLICT', 'Move or archive the active child categories first.');
    const row = (
      await db.query<CatalogCategory>(
        `UPDATE catalog_categories SET archived_at=now(),updated_at=now()
      WHERE tenant_id=$1 AND id=$2 AND archived_at IS NULL RETURNING ${categoryFields}`,
        params,
      )
    ).rows[0];
    if (!row) throw new QuotePricingError('NOT_FOUND', 'Category unavailable.');
    return row;
  });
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
      `SELECT l.name,l.description,l.unit_cost_minor AS cost,l.unit_price_minor AS price,round(10000*l.markup_rate)::int AS markup,l.image_asset_id,(l.uses_document_tax OR l.tax_bps>0) AS taxable,q.currency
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
      taxable: line.taxable,
      unitCostMinor: line.cost,
      unitPriceMinor: line.price,
      markupBps: line.markup
    },
    hash,
    line.image_asset_id
  );
}
