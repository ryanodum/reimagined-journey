import { validateQuoteInstallments } from './financial-progress.ts';
import type { PoolClient } from 'pg';
import { authorize } from '../../policy/src/index.ts';
import { quoteBrandSnapshot,quotePostalRecipient } from './quote-brand.ts';
import { estimateFinancingOptions, financingEnabled } from './money-services.ts';
import type { QuoteOption } from '../../contracts/src/quote-proposal.ts';
import { priceQuote } from './quote-pricing.ts';
import {
  decision,
  denied,
  invalid,
  mayPrice,
  mediaDecision,
  reviewAuth,
  missing,
  requireFeature,
  staffQuoteContext,
  type QuoteAuth,
} from './quotes-access.ts';
import type {
  PublicQuote,
  PublicQuoteSnapshot,
  QuoteContext,
  QuoteSummary,
  QuoteSection,
  QuoteReview,
  StaffLine,
  StaffQuote,
} from './quotes-types.ts';

export const quoteColumns = `q.id,(SELECT display_name FROM clients c_name WHERE c_name.tenant_id=q.tenant_id AND c_name.id=q.client_id) AS "clientName",to_char(q.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "createdAt",q.quote_number AS number,q.status,q.revision,q.client_id AS "clientId",q.property_id AS "propertyId",q.salesperson_id AS "salespersonId",q.currency`;
const contentColumns = `q.member_discount AS "memberDiscount",q.expires_on::text AS "expiresOn",q.terms,q.client_message AS "clientMessage",q.signature_required AS "signatureRequired",q.deposit_mode AS "depositMode",
    q.installment_terms AS "installmentTerms",q.deposit_allow_card AS "depositAllowCard",q.deposit_allow_ach AS "depositAllowAch",q.deposit_amount_minor::text AS "depositAmountMinor",q.deposit_bps AS "depositBps",q.discount_fixed_minor::text AS "globalDiscountFixedMinor",coalesce((SELECT discount_order FROM document_tax_overrides d WHERE d.tenant_id=q.tenant_id AND d.quote_id=q.id),'proportional') AS "discountOrder",q.global_discount_bps AS "globalDiscountBps",
    q.show_quantity AS "showQuantity",q.show_unit_price AS "showUnitPrice",q.show_line_total AS "showLineTotal",q.show_total AS "showTotal"`;
export async function quoteRows(db: PoolClient, t: string, id: string) {
  const quote =
    (
      await db.query<
        QuoteSummary & { memberDiscount: import("./membership-discounts.ts").DiscountRule[]; documentRateUnits: number[] } &
          Pick<
            PublicQuote,
            | 'expiresOn' | 'terms'
            | 'clientMessage'
            | 'signatureRequired'
            | 'installmentTerms' | 'depositAllowCard' | 'depositAllowAch'
            | 'depositMode'
            | 'depositAmountMinor'
            | 'depositBps'
            | 'globalDiscountBps' | 'globalDiscountFixedMinor' | 'discountOrder'
            | 'showQuantity'
            | 'showUnitPrice'
            | 'showLineTotal'
            | 'showTotal'
          >
      >(
        `SELECT ${quoteColumns},${contentColumns},ARRAY(SELECT ((part->>'rate')::numeric*10000000)::int
       FROM document_tax_overrides d CROSS JOIN LATERAL jsonb_array_elements(d.effective_rates) part
       WHERE d.tenant_id=q.tenant_id AND d.quote_id=q.id) AS "documentRateUnits" FROM quotes q WHERE q.tenant_id=$1 AND q.id=$2 AND q.reverted_at IS NULL`,
        [t, id],
      )
    ).rows[0] ?? missing();
  const lines = (
    await db.query<StaffLine & { unitPriceMinor: string; unitCostMinor: string }>(
      `SELECT id,option_id AS "optionId",section_id AS "sectionId",name,description,quantity::text,unit_price_minor::text AS "unitPriceMinor",unit_cost_minor::text AS "unitCostMinor",
    markup_rate::text AS "markupRate",is_optional AS optional,is_preselected AS preselected,is_selected AS selected,image_asset_id AS "imageId",catalog_item_id AS "catalogItemId",tax_bps AS "taxBps",uses_document_tax AS "useDocumentTax",
    CASE WHEN uses_document_tax THEN ARRAY(SELECT ((part->>'rate')::numeric * 10000000)::int
      FROM document_tax_overrides d CROSS JOIN LATERAL jsonb_array_elements(d.effective_rates) part
      WHERE d.tenant_id=$1 AND d.quote_id=$2) END AS "componentRateUnits",discount_bps AS "discountBps",discount_fixed_minor::text AS "discountFixedMinor"
    FROM quote_lines WHERE tenant_id=$1 AND quote_id=$2 ORDER BY position`,
      [t, id],
    )
  ).rows;
  const sections = (
    await db.query<QuoteSection>(
      `SELECT s.id,s.kind,s.title,s.body,s.header_asset_id AS "headerImageId",
    ARRAY(SELECT m.asset_id FROM quote_media m WHERE (m.tenant_id,m.section_id)=(s.tenant_id,s.id) ORDER BY m.slot) AS "assetIds"
    FROM quote_sections s WHERE s.tenant_id=$1 AND s.quote_id=$2 ORDER BY s.position`,
      [t, id],
    )
  ).rows;
  const reviews = (
    await db.query<QuoteReview>(
      `SELECT coalesce(source_review_id,id) id,author,rating,review_text AS text,published_at AS "publishedAt" FROM quote_review_snapshots WHERE tenant_id=$1 AND quote_id=$2 ORDER BY slot`,
      [t, id],
    )
  ).rows.map((r) => ({ ...r, publishedAt: new Date(r.publishedAt).toISOString() }));
  const options = (await db.query<QuoteOption>(`SELECT id,position,name,summary,is_recommended AS "isRecommended"
    FROM quote_options WHERE tenant_id=$1 AND quote_id=$2 ORDER BY position`,[t,id])).rows;
  const acceptance = options.length && ['approved','converted'].includes(quote.status) ?
    (await db.query<{optionId:string; optionalIds:string[]}>(`SELECT selected_option_id AS "optionId",selected_optional_ids AS "optionalIds"
      FROM quote_acceptances WHERE tenant_id=$1 AND quote_id=$2 AND revision=$3`,[t,id,quote.revision])).rows[0] : undefined;
  const selectedOptionId = acceptance?.optionId ?? options.find(o=>o.isRecommended)?.id ?? options[0]?.id ?? null;
  const enabled = await financingEnabled(db,t,quote.clientId);
  const pricingLines = lines.map((l) => ({
      ...l,
      isOptional: l.optional,
      isPreselected: l.preselected,
      isSelected: acceptance && l.optional ? acceptance.optionalIds.includes(l.id) : l.selected,
    }));
  const price = priceQuote(pricingLines,{...quote,selectedOptionId});
  const tiers = options.map(o=>({option:o,price:priceQuote(pricingLines,{...quote,selectedOptionId:o.id})}));
  return { quote, lines, sections, reviews, price, tiers, selectedOptionId, enabled };
}
function projectTier(option: QuoteOption, price: ReturnType<typeof priceQuote>, currency: string, enabled: boolean,
  visible: boolean, costs = false) {
  return { ...option, subtotalMinor: visible ? price.subtotalMinor : null, discountMinor: visible ? price.discountMinor : null,
    taxMinor:visible ? price.taxMinor : null,totalMinor:visible ? price.totalMinor : null,depositMinor:visible ? price.depositMinor : null,
    financingPreview:visible ? estimateFinancingOptions(price.totalMinor,currency,enabled) : null,
    ...(costs ? {costMinor:price.costMinor,marginMinor:price.profitMinor,marginBps:price.marginBps,
      markupBps: BigInt(price.costMinor) ? (BigInt(price.profitMinor)*10000n/BigInt(price.costMinor)).toString() : null} : {}) };
}
export async function draftSnapshot(db: PoolClient, t: string, id: string): Promise<PublicQuoteSnapshot> {
  const { quote, lines, sections, reviews, price, tiers, selectedOptionId, enabled } = await quoteRows(db, t, id);
  const brand = await quoteBrandSnapshot(db, t);
  const postalRecipient=await quotePostalRecipient(db,t,id);
  const {
    documentRateUnits: _taxRates,
    clientId: _,
    salespersonId: _seller,
    propertyId: _prop,
    clientName: _clientName,
    createdAt: _createdAt,
    ...publicData
  } = quote;
  return {
    ...publicData, selectedOptionId, financingEnabled:enabled,
    options: tiers.map(x=>projectTier(x.option,x.price,quote.currency,enabled,true)),
    postalRecipient,
    terms: quote.terms ?? brand.standardTerms,
    brand,
    label: brand.terminology,
    sections,
    reviews,
    totalMinor: price.totalMinor,
    depositMinor: price.depositMinor,
    lines: lines.map(({ catalogItemId: _sku, unitCostMinor: _cost, markupRate: _markup, ...line }, i) => ({
      ...line,
      selected:price.lines[i].selected,totalMinor: price.lines[i].totalMinor,
    })),
  };
}
export async function sealQuoteRevision(db: PoolClient, t: string, id: string): Promise<PublicQuoteSnapshot> {
  const q =
    (
      await db.query<{ revision: number }>(
        'SELECT revision FROM quotes WHERE tenant_id=$1 AND id=$2 FOR UPDATE',
        [t, id],
      )
    ).rows[0] ?? missing();
  const previous = (
    await db.query<{ render_input: PublicQuoteSnapshot }>(
      'SELECT render_input FROM quote_revisions WHERE tenant_id=$1 AND quote_id=$2 AND revision=$3',
      [t, id, q.revision],
    )
  ).rows[0];
  if (previous) {
    if (!Array.isArray(previous.render_input.lines) || !previous.render_input.brand)
      invalid('Reissue this legacy quote as a new revision before approval.');
    return previous.render_input;
  }
  const snapshot = await draftSnapshot(db, t, id);
  for(const o of snapshot.options ?? []) {
    if(!snapshot.lines.some(l=>l.optionId===o.id)) invalid('Add a line to each proposal option before issuing.');
    validateQuoteInstallments(o.totalMinor!,o.depositMinor!,snapshot.installmentTerms ?? []);
  }
  validateQuoteInstallments(snapshot.totalMinor, snapshot.depositMinor, snapshot.installmentTerms ?? []);
  if (!snapshot.lines.length) invalid('Add at least one line before issuing a quote.');
  await db.query(
    'INSERT INTO quote_revisions(tenant_id,quote_id,revision,render_input,grand_total_minor,currency) VALUES($1,$2,$3,$4,$5,$6)',
    [t, id, q.revision, JSON.stringify(snapshot), snapshot.totalMinor, snapshot.currency],
  );
  return snapshot;
}
export function presentSnapshot(
  snapshot: PublicQuoteSnapshot,
  selectedIds?: string[],
  staffCanSeePrice = true,
  optionId?: string,
): PublicQuote {
  const selectedOptionId = optionId ?? snapshot.selectedOptionId ?? null;
  if (selectedOptionId && !snapshot.options?.some(o=>o.id===selectedOptionId)) invalid('Unknown proposal option.');
  const options = { ...snapshot, selectedOptionId, selectedOptionalIds: selectedIds };
  const price = priceQuote(
    snapshot.lines.map((l) => ({ ...l, isOptional: l.optional, isSelected: l.selected })),
    options,
  );
  const {postalRecipient:_postal,memberDiscount:_rules,financingEnabled:enabled=false,...publicData}=snapshot;
  const showTotal = staffCanSeePrice && snapshot.showTotal;
  return {
    ...publicData, selectedOptionId, memberDiscountName:showTotal ? price.memberName : null, memberDiscountMinor:showTotal ? price.memberDiscountMinor : null,
    options:(snapshot.options ?? []).map(o=>projectTier(o,priceQuote(snapshot.lines.map(l=>({...l,isOptional:l.optional,isSelected:l.selected})),{...options,selectedOptionId:o.id}),snapshot.currency,enabled,showTotal)),
    financingPreview:showTotal ? estimateFinancingOptions(price.totalMinor,snapshot.currency,enabled) : null,
    installmentTerms: showTotal ? snapshot.installmentTerms ?? [] : [],
    discountOrder: snapshot.discountOrder ?? 'proportional',
    depositAllowCard: snapshot.depositAllowCard ?? true, depositAllowAch: snapshot.depositAllowAch ?? false,
    depositAmountMinor: showTotal ? snapshot.depositAmountMinor : null,
    depositBps: showTotal ? snapshot.depositBps : null,
    globalDiscountFixedMinor: showTotal ? snapshot.globalDiscountFixedMinor ?? '0' : null,
    globalDiscountBps: showTotal ? snapshot.globalDiscountBps : 0,
    subtotalMinor: showTotal ? price.subtotalMinor : null,
    taxMinor: showTotal ? price.taxMinor : null,
    discountMinor: showTotal ? price.discountMinor : null,
    totalMinor: showTotal ? price.totalMinor : null,
    depositMinor: showTotal ? price.depositMinor : null,
    lines: snapshot.lines.map((l, i) => ({
      ...l,
      discountFixedMinor: staffCanSeePrice && snapshot.showLineTotal ? l.discountFixedMinor ?? '0' : null,
      selected: price.lines[i].selected,
      quantity: snapshot.showQuantity ? l.quantity : null,
      unitPriceMinor: staffCanSeePrice && snapshot.showUnitPrice ? l.unitPriceMinor : null,
      totalMinor: staffCanSeePrice && snapshot.showLineTotal ? price.lines[i].totalMinor : null,
    })),
  };
}
export async function previewDraftQuoteForClient(
  db: PoolClient,
  ctx: QuoteContext,
  id: string,
  selectedIds?: string[],
  selectedOptionId?:string,
) {
  const a = await staffQuoteContext(db, ctx, id);
  requireFeature(a, 'FIN-013', 'read');
  return presentSnapshot(await draftSnapshot(db, ctx.actor.tenantId, id), selectedIds, mayPrice(a),selectedOptionId);
}
export async function staffQuote(
  db: PoolClient,
  ctx: QuoteContext,
  id: string,
  access?: QuoteAuth,
): Promise<StaffQuote> {
  const a = access ?? (await staffQuoteContext(db, ctx, id));
  requireFeature(a, 'FIN-013', 'read');
  const { quote, lines, sections, reviews, price, tiers, selectedOptionId, enabled } = await quoteRows(db, ctx.actor.tenantId, id);
  const editable = ['draft', 'changes_requested'].includes(quote.status);
  const writeAuth = {
    ...a,
    policy: {
      ...a.policy,
      evidence: {
        ...a.policy.evidence,
        transition: {
          expected: String(quote.revision),
          current: String(quote.revision),
          permitted: editable,
        },
      },
    },
  };
  const brand = await quoteBrandSnapshot(db, ctx.actor.tenantId),
    withPrice = mayPrice(a),
    withCost = withPrice && decision(a, 'FIN-019', 'read').allowed;
  const availableFeatures = ['FIN-013'];
  if (['draft','awaiting_response'].includes(quote.status) && decision({...a,policy:{...a.policy,evidence:{
    ...a.policy.evidence,transition:{expected:String(quote.revision),current:String(quote.revision),permitted:true},
    customerConsent:{signed:true,customerId:a.target.customerId!,targetId:a.target.id}}}},'FIN-011').allowed) availableFeatures.push('FIN-011');
  if (withCost) availableFeatures.push('FIN-019');
  if (editable && decision(writeAuth, 'FIN-002').allowed) {
    for (const feature of [
      'FIN-002',
      'FIN-003',
      'FIN-005',
      'FIN-007',
      'FIN-016',
      'FIN-017',
      'FIN-021',
      'FIN-022',
      'FIN-025',
    ]) {
      if (decision(writeAuth, feature).allowed) availableFeatures.push(feature);
    }
    for (const feature of ['FIN-018', 'FIN-023'] as const)
      if (mediaDecision(writeAuth, feature).allowed) availableFeatures.push(feature);
    if (decision(await reviewAuth(db, writeAuth), 'FIN-024').allowed) availableFeatures.push('FIN-024');
    if (withCost && decision(writeAuth, 'FIN-020').allowed) availableFeatures.push('FIN-020');
  }
  const changeRequests = (
    await db.query<{ revision: number; details: string; createdAt: Date }>(
      'SELECT revision,details,requested_at AS "createdAt" FROM quote_change_requests WHERE tenant_id=$1 AND quote_id=$2 ORDER BY requested_at DESC,id',
      [ctx.actor.tenantId, id],
    )
  ).rows.map((row) => ({ ...row, createdAt: row.createdAt.toISOString() }));
  return {
    ...quote, memberDiscountName:withPrice ? price.memberName : null,memberDiscountMinor:withPrice ? price.memberDiscountMinor : null, selectedOptionId, financingPreview:withPrice ? estimateFinancingOptions(price.totalMinor,quote.currency,enabled) : null,
    options:tiers.map(x=>projectTier(x.option,x.price,quote.currency,enabled,withPrice,withCost && ['owner','admin'].includes(String(a.policy.principal.role)))),
    installmentTerms: withPrice ? quote.installmentTerms : [], globalDiscountFixedMinor: withPrice ? quote.globalDiscountFixedMinor : null,
    changeRequests,
    documentRateUnits: withPrice ? quote.documentRateUnits : [],
    availableFeatures,
    brand,
    label: brand.terminology,
    sections,
    reviews,
    canEditPrices: withPrice && decision(writeAuth, 'FIN-002').allowed,
    canEditCosts:
      withCost &&
      decision(writeAuth, 'FIN-002').allowed &&
      decision(writeAuth, 'FIN-020').allowed &&
      ['owner', 'admin'].includes(String(a.policy.principal.role)),
    totalMinor: withPrice ? price.totalMinor : null,
    depositMinor: withPrice ? price.depositMinor : null,
    depositAmountMinor: withPrice ? quote.depositAmountMinor : null,
    marginMinor: withCost ? price.profitMinor : null,
    marginBps: withCost ? price.marginBps : null,
    lines: lines.map((l, i) => ({
      ...l,
      selected:price.lines[i].selected,totalMinor: withPrice ? price.lines[i].totalMinor : null,
      discountFixedMinor: withPrice ? l.discountFixedMinor : null,
      unitPriceMinor: withPrice ? l.unitPriceMinor : null,
      unitCostMinor: withCost ? l.unitCostMinor : null,
      markupRate: withCost ? l.markupRate : null,
    })),
  };
}
export async function listQuotes(db: PoolClient, ctx: QuoteContext, limit = 50, offset = 0, status?: string) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || !Number.isSafeInteger(offset) || offset < 0)
    invalid('Invalid quote pagination.');
  const t = ctx.actor.tenantId;
  const d = authorize(ctx.policy, {
    featureId: 'FIN-013',
    surface: 'api',
    operation: 'read',
    target: { id: t, tenantId: t, collection: true },
  });
  if (!d.allowed) denied();
  return (
    await db.query<QuoteSummary>(
      `SELECT ${quoteColumns} FROM quotes q JOIN clients c ON(c.tenant_id,c.id)=(q.tenant_id,q.client_id) WHERE q.tenant_id=$1 AND q.reverted_at IS NULL AND
   ($2='all' OR coalesce(q.salesperson_id,q.created_by,c.created_by)=$3 OR EXISTS(SELECT FROM jobs j JOIN visits v ON(v.tenant_id,v.job_id)=(j.tenant_id,j.id)
     WHERE j.tenant_id=q.tenant_id AND j.quote_id=q.id AND (($2 IN('assigned','crew') AND EXISTS(SELECT FROM schedule_assignments a WHERE a.tenant_id=v.tenant_id AND a.schedule_item_id=v.schedule_item_id AND a.member_id=$3))
     OR ($2='crew' AND EXISTS(SELECT FROM schedule_crews a JOIN fsm.current_crew_memberships cm ON(cm.tenant_id,cm.crew_id)=(a.tenant_id,a.crew_id) WHERE a.tenant_id=v.tenant_id AND a.schedule_item_id=v.schedule_item_id AND cm.member_id=$3)))))
   AND ($6::text IS NULL OR q.status=$6)
   ORDER BY q.created_at DESC,q.id LIMIT $4 OFFSET $5`,
      [t, d.scope, ctx.actor.memberId, limit, offset,status || null],
    )
  ).rows;
}
