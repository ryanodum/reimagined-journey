import { date } from './jobs-access.ts';
import { randomUUID } from 'node:crypto';
import { computeActiveMemberDiscount } from './membership-discounts.ts';
import type { PoolClient } from 'pg';
import { snapshotCatalogItem, persistAssemblySnapshot } from './pricebook.ts';
import { assertQuoteAsset, reuseCatalogQuoteAsset } from './quote-media.ts';
import { markedUpPrice, minor, signedMinor, quantityUnits } from './quote-pricing.ts';
import type { AssemblyComponent } from './quote-pricing.ts';
import {
  decision,
  denied,
  invalid,
  mayPrice,
  optionalText,
  protectMedia,
  requireFeature,
  reviewAuth,
  str,
  uuid,
  type QuoteAuth,
} from './quotes-access.ts';
import { quoteRows } from './quotes-read.ts';
import type { QuoteDraftInput, QuoteLineInput, QuoteSection, StaffLine } from './quotes-types.ts';

const kinds = ['intro', 'text', 'items', 'gallery', 'reviews', 'attachments'];
export async function quoteReviewChoices(db: PoolClient, a: QuoteAuth) {
  const auth = await reviewAuth(db, a);
  // This lookup evaluates the same commercial and scoped decision as embedding.
  const p = {
    ...auth.policy,
    evidence: {
      ...auth.policy.evidence,
      transition: { expected: 'available', current: 'available', permitted: true },
    },
  };
  requireFeature({ ...auth, policy: p }, 'FIN-024');
  return (
    await db.query(
      `SELECT r.id,r.author_display AS author,r.rating,r.body AS text,r.reviewed_at AS "publishedAt"
    FROM google_reviews r JOIN business_profiles b ON(b.tenant_id,b.id)=(r.tenant_id,r.profile_id)
      JOIN social_accounts s ON(s.tenant_id,s.id)=(b.tenant_id,b.social_account_id) WHERE r.tenant_id=$1 AND b.verification_state='verified' AND s.channel='google_business' AND s.verified_at IS NOT NULL AND s.revoked_at IS NULL
    ORDER BY r.reviewed_at DESC,r.id`,
      [a.target.tenantId],
    )
  ).rows.map((r) => ({ ...r, publishedAt: new Date(r.publishedAt).toISOString() })) as {
    id: string;
    author: string;
    rating: number;
    text: string;
    publishedAt: string;
  }[];
}
function bps(value: number) {
  if (!Number.isInteger(value) || value < 0 || value > 10000) invalid('Invalid basis-point percentage.');
  return value;
}
async function replaceReviews(db: PoolClient, a: QuoteAuth, ids: string[]) {
  if (ids.length > 3 || new Set(ids).size !== ids.length) invalid('Select up to three different reviews.');
  const choices = await quoteReviewChoices(db, a),
    t = a.target.tenantId,
    q = a.target.id;
  const selected = ids.map(
    (id) =>
      choices.find((r) => r.id === uuid(id)) ?? invalid('Select a review from a connected Google location.'),
  );
  await db.query('DELETE FROM quote_review_snapshots WHERE tenant_id=$1 AND quote_id=$2', [t, q]);
  for (const [i, r] of selected.entries())
    await db.query(
      `INSERT INTO quote_review_snapshots(tenant_id,quote_id,source_review_id,slot,provider_review_key,author,rating,review_text,published_at)
    SELECT $1,$2,id,$4,provider_review_id,$5,$6,$7,$8 FROM google_reviews WHERE tenant_id=$1 AND id=$3`,
      [t, q, r.id, i + 1, r.author, r.rating, r.text, r.publishedAt],
    );
}
async function persistSections(db: PoolClient, a: QuoteAuth, rows: NonNullable<QuoteDraftInput['sections']>) {
  const t = a.target.tenantId,
    q = a.target.id;
  if (rows.length > 200) invalid('Too many quote sections.');
  const ids = new Set<string>();
  let gallery = 0,
    attachment = 0;
  for (const [pos, s] of rows.entries()) {
    const id = s.id ? uuid(s.id) : randomUUID();
    if (ids.has(id) || !kinds.includes(s.kind)) invalid('Invalid or repeated section.');
    ids.add(id);
    if (s.kind === 'intro' || s.headerImageId) requireFeature(a, 'FIN-022');
    if (s.kind === 'text') requireFeature(a, 'FIN-021');
    if (s.kind === 'gallery' || s.kind === 'attachments') protectMedia(a, 'FIN-023');
    if (s.headerImageId) {
      if (s.kind !== 'intro') invalid('Only introductions have a header image.');
      await assertQuoteAsset(db, t, q, uuid(s.headerImageId), 'intro');
    }
    const assets = s.assetIds ?? [];
    if (assets.length && !['gallery', 'attachments'].includes(s.kind))
      invalid('Choose a gallery or attachment section for files.');
    if (new Set(assets).size !== assets.length) invalid('A section cannot repeat a file.');
    await db.query(
      `INSERT INTO quote_sections(tenant_id,id,quote_id,position,kind,title,body,header_asset_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
      [
        t,
        id,
        q,
        pos,
        s.kind,
        optionalText(s.title, 255),
        optionalText(s.body, 30000),
        s.headerImageId ?? null,
      ],
    );
    for (const asset of assets) {
      const category = s.kind === 'gallery' ? 'gallery' : 'attachment';
      const number = category === 'gallery' ? ++gallery : ++attachment;
      if (gallery > 10) invalid('A gallery may have up to ten images.');
      const media = await assertQuoteAsset(db, t, q, uuid(asset), category);
      await db.query(
        'INSERT INTO quote_media(tenant_id,quote_id,section_id,asset_id,kind,slot,byte_count) VALUES($1,$2,$3,$4,$5,$6,$7)',
        [t, q, id, media.assetId, category, number, media.byteCount],
      );
    }
  }
  return ids;
}
async function saveLines(
  db: PoolClient,
  a: QuoteAuth,
  rows: QuoteLineInput[],
  old: StaffLine[],
  validSections: Set<string>,
  currency: string,
  assembly: Map<string, AssemblyComponent[]>,
  member: string,
  template?: Map<string, AssemblyComponent[]>,
) {
  const t = a.target.tenantId,
    q = a.target.id;
  if (rows.length > 100) invalid('A quote may contain up to 100 lines.');
  const defaultOption = (await db.query<{ id: string }>(
    'SELECT id FROM quote_options WHERE tenant_id=$1 AND quote_id=$2 ORDER BY is_recommended DESC,position LIMIT 1',
    [t, q],
  )).rows[0]?.id;
  const seen = new Set<string>(),
    canPrice = mayPrice(a);
  for (const [idx, line] of rows.entries()) {
    const id = line.id ? uuid(line.id) : randomUUID(),
      was = old.find((l) => l.id === id);
    if (seen.has(id)) invalid('Repeated line ID.');
    seen.add(id);
    const sku = line.catalogItemId === undefined ? (was?.catalogItemId ?? null) : line.catalogItemId;
    const catalog =
      sku && !template && (!was || sku !== was.catalogItemId)
        ? await snapshotCatalogItem(db, t, uuid(sku), currency)
        : null;
    const name = str(line.name ?? catalog?.name ?? was?.name, 255);
    const quantity = line.quantity ?? was?.quantity ?? '1';
    quantityUnits(quantity);
    let price = line.unitPriceMinor ?? catalog?.unitPriceMinor ?? was?.unitPriceMinor ?? '0';
    if (
      !template &&
      !canPrice &&
      ((!was && !catalog) || line.unitPriceMinor != null || line.taxBps != null || line.useDocumentTax != null || line.discountBps != null || line.discountFixedMinor != null)
    )
      denied();
    let cost = line.unitCostMinor ?? catalog?.unitCostMinor ?? was?.unitCostMinor ?? '0';
    const markup =
      line.markupRate !== undefined
        ? line.markupRate
        : catalog
          ? (catalog.kind === 'assembly' || catalog.markupBps == null ? null : String(catalog.markupBps / 10000))
          : (was?.markupRate ?? null);
    if (!template && (line.unitCostMinor != null || line.markupRate !== undefined)) {
      requireFeature(a, 'FIN-019', 'read');
      requireFeature(a, 'FIN-020');
      if (!['owner', 'admin'].includes(String(a.policy.principal.role))) denied();
      // A pre-existing assembly may have stored a default markup next to a different
      // component-derived price. A non-pricing edit must retain that commercial snapshot.
      const samePricing = was && !catalog && price === was.unitPriceMinor && cost === was.unitCostMinor
        && markup === was.markupRate;
      if (markup != null && !samePricing) {
        if (!/^\d{1,4}(\.\d{1,4})?$/.test(markup))
          invalid('Markup is a decimal multiplier with up to four fractional digits.');
        price = markedUpPrice(cost, Math.round(Number(markup) * 10000));
      }
    }
    signedMinor(price);
    minor(cost);
    const optionId = line.optionId === undefined ? was?.optionId : line.optionId;
    const optional = line.optional ?? was?.optional ?? false,
      preselected = line.preselected ?? was?.preselected ?? false;
    if (optionId && (optional || preselected)) invalid('Add optional items as shared lines.');
    if (optional || preselected) {
      requireFeature(a, 'FIN-016');
      requireFeature(a, 'FIN-017');
      if (!optional && preselected) invalid('Only optional items may be preselected.');
    }
    let image = line.imageId === undefined ? (catalog?.imageAssetId ?? was?.imageId ?? null) : line.imageId;
    let bytes: number | null = null;
    if (image) {
      protectMedia(a, 'FIN-018');
      const media =
        catalog?.imageAssetId === image
          ? await reuseCatalogQuoteAsset(db, t, q, catalog.id, member)
          : await assertQuoteAsset(db, t, q, uuid(image), 'line');
      if (!media) invalid('The quote line image is unavailable.');
      image = media.assetId;
      bytes = media.byteCount;
    }
    const section = line.sectionId === undefined ? (was?.sectionId ?? null) : line.sectionId;
    if (section && !validSections.has(section)) invalid('Unknown line section.');
    const description = optionalText(
      line.description === undefined ? (catalog?.description ?? was?.description) : line.description,
      10000,
    );
    const taxBps = line.taxBps ?? (catalog ? 0 : was?.taxBps) ?? 0;
    const priorTaxChoice = !catalog && was && (line.taxBps == null || line.taxBps === was.taxBps)
      ? was.useDocumentTax : undefined;
    const useDocumentTax = line.useDocumentTax ?? priorTaxChoice ?? (taxBps === 0 && (catalog?.taxable ?? true));
    const lineDiscountRate = bps(line.discountBps ?? was?.discountBps ?? 0);
    const lineDiscountAmount = minor(line.discountFixedMinor ?? was?.discountFixedMinor ?? '0');
    if (lineDiscountRate > 0 && lineDiscountAmount > 0n) invalid('Choose a percentage or fixed line discount.');
    await db.query(
      `INSERT INTO quote_lines(tenant_id,quote_id,id,section_id,catalog_item_id,position,name,description,quantity,unit_price_minor,unit_cost_minor,markup_rate,is_optional,is_preselected,is_selected,image_asset_id,image_bytes,tax_bps,discount_bps,uses_document_tax,discount_fixed_minor,option_id)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22)`,
      [
        t,
        q,
        id,
        section,
        sku,
        idx + 1,
        name,
        description,
        quantity,
        price,
        cost,
        markup,
        optional,
        preselected,
        optionId ? optionId === defaultOption : !optional || preselected,
        image,
        bytes,
        bps(taxBps),
        lineDiscountRate,
        useDocumentTax,
        lineDiscountAmount.toString(), optionId ?? null,
      ],
    );
    const components = template
      ? (template.get(id) ?? [])
      : catalog
        ? catalog.components
        : sku === was?.catalogItemId
          ? (assembly.get(id) ?? [])
          : [];
    if (components.length) await persistAssemblySnapshot(db, t, id, components);
  }
}
export async function applyDraft(
  db: PoolClient,
  a: QuoteAuth,
  input: QuoteDraftInput,
  member: string,
  template?: Map<string, AssemblyComponent[]>,
) {
  requireFeature(a, 'FIN-002');
  const t = a.target.tenantId,
    q = a.target.id;
  const { quote, lines, sections } = await quoteRows(db, t, q);
  if (!['draft', 'changes_requested'].includes(quote.status))
    invalid('Only drafts and requested revisions are editable.');
  if (input.reviewIds !== undefined && !Array.isArray(input.reviewIds)) invalid('Invalid review list.');
  if (input.reviewIds !== undefined) await replaceReviews(db, a, input.reviewIds);
  if (input.lines !== undefined || input.sections !== undefined || input.options !== undefined) {
    if (
      (input.lines !== undefined && !Array.isArray(input.lines)) ||
      (input.sections !== undefined && !Array.isArray(input.sections))
    )
      invalid('Invalid lines or sections.');
    const cached = (
      await db.query<AssemblyComponent & { lineId: string }>(
        `SELECT c.quote_line_id AS "lineId",c.component_name AS name,c.kind,c.quantity::text,c.unit_cost_minor::text AS "unitCostMinor",round(c.markup_rate*10000)::int AS "markupBps"
      FROM quote_assembly_costs c JOIN quote_lines l ON(l.tenant_id,l.id)=(c.tenant_id,c.quote_line_id) WHERE l.tenant_id=$1 AND l.quote_id=$2 ORDER BY c.id`,
        [t, q],
      )
    ).rows;
    const assembly = new Map<string, AssemblyComponent[]>();
    for (const c of cached) {
      const list = assembly.get(c.lineId) ?? [];
      list.push(c);
      assembly.set(c.lineId, list);
    }
    await db.query(
      'DELETE FROM quote_assembly_costs c USING quote_lines l WHERE (l.tenant_id,l.id)=(c.tenant_id,c.quote_line_id) AND l.tenant_id=$1 AND l.quote_id=$2',
      [t, q],
    );
    await db.query('DELETE FROM quote_lines WHERE tenant_id=$1 AND quote_id=$2', [t, q]);
    if (input.options !== undefined) {
      if (!Array.isArray(input.options) || input.options.length > 10 ||
          new Set(input.options.map(o => o.id)).size !== input.options.length)
        invalid('Supply up to ten distinct proposal options.');
      await db.query('DELETE FROM quote_options WHERE tenant_id=$1 AND quote_id=$2 AND NOT(id=ANY($3::uuid[]))',
        [t,q,input.options.map(o=>uuid(o.id))]);
      for (const o of input.options) {
        const updated = await db.query(`INSERT INTO quote_options(tenant_id,quote_id,id,name,summary,position,is_recommended)
          VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(tenant_id,id) DO UPDATE SET name=excluded.name,
          summary=excluded.summary,position=excluded.position,is_recommended=excluded.is_recommended,updated_at=now()
          WHERE quote_options.quote_id=excluded.quote_id`,[t,q,o.id,str(o.name,100),optionalText(o.summary,1000),o.position,o.isRecommended ?? false]);
        if (!updated.rowCount) invalid('Unknown proposal option.');
      }
    }
    let sectionIds = new Set(sections.map((s) => s.id));
    if (input.sections !== undefined) {
      await db.query('DELETE FROM quote_media WHERE tenant_id=$1 AND quote_id=$2', [t, q]);
      await db.query('DELETE FROM quote_sections WHERE tenant_id=$1 AND quote_id=$2', [t, q]);
      sectionIds = await persistSections(db, a, input.sections);
    }
    await saveLines(
      db,
      a,
      input.lines ??
        lines.map((l) => ({
          id: l.id,
          sectionId: l.sectionId && sectionIds.has(l.sectionId) ? l.sectionId : null,
        })),
      lines,
      sectionIds,
      quote.currency,
      assembly,
      member,
      template,
    );
  }
  if (input.salespersonId !== undefined) {
    requireFeature(a, 'FIN-025');
    if (
      input.salespersonId &&
      !(
        await db.query("SELECT FROM members WHERE tenant_id=$1 AND id=$2 AND state='active'", [
          t,
          uuid(input.salespersonId),
        ])
      ).rowCount
    )
      invalid('Choose an active salesperson.');
  }
  if (input.terms !== undefined) requireFeature(a, 'FIN-007');
  if (
    [input.showQuantity, input.showUnitPrice, input.showLineTotal, input.showTotal].some(
      (v) => v !== undefined,
    )
  )
    requireFeature(a, 'FIN-005');
  if (
    [input.depositMode, input.depositAmountMinor, input.depositBps, input.globalDiscountBps,input.globalDiscountFixedMinor,input.installmentTerms,input.depositAllowCard,input.depositAllowAch].some(
      (v) => v !== undefined,
    ) &&
    !template &&
    !mayPrice(a)
  )
    denied();
  if (input.installmentTerms !== undefined && (!Array.isArray(input.installmentTerms) || input.installmentTerms.length>100))
    invalid('Use at most 100 quote installments.');
  const savedLines=(await db.query<{id:string;catalogItemId:string|null}>('SELECT id,catalog_item_id AS "catalogItemId" FROM quote_lines WHERE tenant_id=$1 AND quote_id=$2',[t,q])).rows;
  const rules=await computeActiveMemberDiscount(db,t,quote.clientId,savedLines,quote.currency);
  const depositMode = input.depositMode ?? quote.depositMode,
    amount = input.depositAmountMinor === undefined ? quote.depositAmountMinor : input.depositAmountMinor,
    rate = input.depositBps === undefined ? quote.depositBps : input.depositBps;
  if (!['fixed', 'percent', 'none'].includes(depositMode)) invalid('Invalid deposit mode.');
  if (depositMode === 'fixed') minor(amount);
  if (depositMode === 'percent') bps(rate ?? -1);
  const globalDiscountRate = bps(input.globalDiscountBps ?? quote.globalDiscountBps);
  const globalDiscountAmount = minor(input.globalDiscountFixedMinor ?? quote.globalDiscountFixedMinor ?? '0');
  if (globalDiscountRate > 0 && globalDiscountAmount > 0n) invalid('Choose a percentage or fixed quote discount.');
  await db.query(
    `UPDATE quotes SET terms=$3,client_message=$4,signature_required=$5,deposit_mode=$6,deposit_amount_minor=$7,deposit_bps=$8,show_quantity=$9,show_unit_price=$10,show_line_total=$11,show_total=$12,salesperson_id=$13,global_discount_bps=$14,installment_terms=$15::jsonb,deposit_allow_card=$16,deposit_allow_ach=$17,discount_fixed_minor=$18,member_discount=$19,expires_on=$20 WHERE tenant_id=$1 AND id=$2`,
    [
      t,
      q,
      input.terms === undefined ? quote.terms : optionalText(input.terms, 30000),
      input.clientMessage === undefined ? quote.clientMessage : optionalText(input.clientMessage, 30000),
      input.signatureRequired ?? quote.signatureRequired,
      depositMode,
      depositMode === 'fixed' ? amount : null,
      depositMode === 'percent' ? rate : null,
      input.showQuantity ?? quote.showQuantity,
      input.showUnitPrice ?? quote.showUnitPrice,
      input.showLineTotal ?? quote.showLineTotal,
      input.showTotal ?? quote.showTotal,
      input.salespersonId === undefined ? quote.salespersonId : input.salespersonId,
      globalDiscountRate,
      JSON.stringify(input.installmentTerms ?? quote.installmentTerms ?? []),
      input.depositAllowCard ?? quote.depositAllowCard ?? true, input.depositAllowAch ?? quote.depositAllowAch ?? false,
      globalDiscountAmount.toString(), JSON.stringify(rules),
      input.expiresOn === undefined ? quote.expiresOn : input.expiresOn === null ? null : date(input.expiresOn),
    ],
  );
}
