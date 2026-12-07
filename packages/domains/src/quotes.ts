import { newProgress, type StageSpec } from './financial-progress.ts';
import { jobTarget } from './jobs-access.ts';
import { financialViewer, financialPermission } from './financial-staff.ts';
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { authorize, authorizeNamed, grantedScope } from '../../policy/src/index.ts';
import { crmMutation, clientPolicyTarget } from './crm.ts';
import {
  conflict,
  denied,
  invalid,
  mayPrice,
  missing,
  requireFeature,
  staffQuoteContext,
  str,
  uuid,
} from './quotes-access.ts';
import { staffQuote, quoteRows } from './quotes-read.ts';
import { applyDraft } from './quotes-edit.ts';
import { reuseQuoteAsset } from './quote-media.ts';
import type { AssemblyComponent } from './quote-pricing.ts';
import type {
  CreateQuoteInput,
  QuoteContext,
  QuoteDraftInput,
  QuoteKey,
  SaveQuoteDraftInput,
  QuoteSection,
  QuoteStatus,
} from './quotes-types.ts';
export { captureOnsiteApproval } from './quotes-approval.ts';
export { staffQuoteContext } from './quotes-access.ts';
export { sealQuoteRevision, staffQuote, listQuotes, previewDraftQuoteForClient } from './quotes-read.ts';

export async function createQuote(db: PoolClient, ctx: QuoteContext, input: CreateQuoteInput) {
  const t = ctx.actor.tenantId,
    c = uuid(input.clientId),
    target = { id: c, tenantId: t, ...(await clientPolicyTarget(db, ctx.actor, c)) };
  const crews = (
    await db.query<{ id: string }>(
      'SELECT crew_id id FROM fsm.current_crew_memberships WHERE tenant_id=$1 AND member_id=$2',
      [t, ctx.actor.memberId],
    )
  ).rows;
  requireFeature(
    {
      target,
      policy: { ...ctx.policy, principal: { ...ctx.policy.principal, crewIds: crews.map((r) => r.id) } },
    },
    'FIN-001',
  );
  const result = await crmMutation(db, ctx.actor, 'quote.created', input, 'quote', null, async () => {
    if (
      input.propertyId &&
      !(
        await db.query(
          'SELECT FROM properties WHERE tenant_id=$1 AND client_id=$2 AND id=$3 AND merged_into IS NULL AND archived_at IS NULL',
          [t, c, uuid(input.propertyId)],
        )
      ).rowCount
    )
      missing();
    // The tenant lock serializes staff and CSV numbering. Imports may have arbitrary
    // number strings, so choose a free numeric number using the existing unique index.
    const number = (
      await db.query<{ number: string }>(
        `WITH existing AS
      (SELECT count(*) n FROM quotes WHERE tenant_id=$1)
      SELECT 'Q-'||candidate::text AS number FROM existing,LATERAL generate_series(n+1,2*n+1) candidate
      WHERE NOT EXISTS(SELECT FROM quotes q WHERE q.tenant_id=$1 AND q.quote_number='Q-'||candidate::text) LIMIT 1`,
        [t],
      )
    ).rows[0].number;
    const q = randomUUID();
    await db.query(
      `INSERT INTO quotes(tenant_id,id,client_id,property_id,created_by,quote_number,currency,status)
      SELECT id,$2,$3,$4,$5,$6,currency,'draft' FROM tenants WHERE id=$1`,
      [t, q, c, input.propertyId ?? null, ctx.actor.memberId, number],
    );
    if (Object.keys(input).some((k) => !['clientId', 'requestId', 'propertyId'].includes(k)))
      await applyDraft(db, await staffQuoteContext(db, ctx, q, true), input, ctx.actor.memberId);
    return { id: q };
  });
  return staffQuote(db, ctx, result.id);
}
async function version(db: PoolClient, t: string, input: QuoteKey, status?: QuoteStatus[]) {
  if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1)
    invalid('A positive expected revision is required.');
  const row =
    (
      await db.query<{ revision: number; status: QuoteStatus }>(
        'SELECT revision,status FROM quotes WHERE tenant_id=$1 AND id=$2 FOR UPDATE',
        [t, uuid(input.quoteId)],
      )
    ).rows[0] ?? missing();
  if (status && !status.includes(row.status)) conflict('This quote no longer supports this action.');
  if (row.revision !== input.expectedRevision) conflict('A newer revision of this quote is available.');
}
export async function saveQuoteDraft(db: PoolClient, ctx: QuoteContext, input: SaveQuoteDraftInput) {
  const a = await staffQuoteContext(db, ctx, input.quoteId, true),
    t = ctx.actor.tenantId;
  requireFeature(a, 'FIN-002');
  await crmMutation(db, ctx.actor, 'quote.draft.updated', input, 'quote', input.quoteId, async () => {
    await version(db, t, input, ['draft', 'changes_requested']);
    await applyDraft(db, a, input, ctx.actor.memberId);
    await db.query('UPDATE quotes SET revision=revision+1 WHERE tenant_id=$1 AND id=$2', [t, input.quoteId]);
    return { id: input.quoteId };
  });
  return staffQuote(db, ctx, input.quoteId, a);
}
export async function archiveQuote(
  db: PoolClient,
  ctx: QuoteContext,
  input: QuoteKey & { reason?: string | null },
) {
  const a = await staffQuoteContext(db, ctx, input.quoteId, true),
    t = ctx.actor.tenantId;
  requireFeature(a, 'FIN-012');
  const response = await crmMutation(
    db,
    ctx.actor,
    'quote.archived',
    input,
    'quote',
    input.quoteId,
    async () => {
      await version(db, t, input, ['draft', 'changes_requested', 'awaiting_response', 'approved']);
      const reason = input.reason == null ? null : str(input.reason, 255);
      await db.query("UPDATE quotes SET status='archived',loss_reason=$3 WHERE tenant_id=$1 AND id=$2", [
        t,
        input.quoteId,
        reason,
      ]);
      return { id: input.quoteId, revision: input.expectedRevision, status: 'archived' as const };
    },
  );
  return { ...response, totalMinor: null, depositMinor: null };
}
export async function reopenQuote(db: PoolClient, ctx: QuoteContext, input: QuoteKey) {
  const a = await staffQuoteContext(db, ctx, input.quoteId, true),
    t = ctx.actor.tenantId;
  requireFeature(a, 'FIN-012');
  await crmMutation(db, ctx.actor, 'quote.reopened', input, 'quote', input.quoteId, async () => {
    await version(db, t, input, ['archived','awaiting_response']);
    await db.query(
      "UPDATE quotes SET status=CASE WHEN status='awaiting_response' THEN 'changes_requested' ELSE 'draft' END,loss_reason=NULL,revision=revision+1,approved_at=NULL WHERE tenant_id=$1 AND id=$2",
      [t, input.quoteId],
    );
    return { id: input.quoteId };
  });
  return staffQuote(db, ctx, input.quoteId, a);
}
export async function convertQuoteToJob(
  db: PoolClient,
  ctx: QuoteContext,
  input: QuoteKey & { propertyId?: string | null; title?: string | null },
) {
  const t = ctx.actor.tenantId,
    q = input.quoteId,
    a = await staffQuoteContext(db, ctx, q, true);
  requireFeature(a, 'FIN-001');
  const jobCreate = authorizeNamed(a.policy, 'convertQuoteToJob', {
    featureId: 'FIN-001',
    operation: 'write',
    surface: 'api',
    target: a.target,
  });
  if (!jobCreate.allowed) denied();
  return crmMutation(db, ctx.actor, 'quote.converted', input, 'quote', q, async () => {
    await version(db, t, input, ['approved']);
    if ((await db.query(
      `SELECT FROM quotes q JOIN jobs j ON (j.tenant_id,j.request_id)=(q.tenant_id,q.request_id)
       WHERE q.tenant_id=$1 AND q.id=$2`,
      [t, q],
    )).rowCount) conflict('The source request already produced a job.');
    const { quote, sections, lines, price, tiers } = await quoteRows(db, t, q);
    const prop = input.propertyId ?? quote.propertyId;
    if (
      !prop ||
      !(
        await db.query(
          'SELECT FROM properties WHERE tenant_id=$1 AND id=$2 AND client_id=$3 AND merged_into IS NULL AND archived_at IS NULL',
          [t, uuid(prop), quote.clientId],
        )
      ).rowCount
    )
      invalid('Choose a property belonging to the quote customer.');
    if (quote.propertyId && prop !== quote.propertyId) invalid('Use the approved service property.');
    // Public booking uses this same lock when allocating a customer-visible job number.
    await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [t + '/job-number']);
    const job = randomUUID();
    await db.query(
      `INSERT INTO jobs(tenant_id,id,client_id,property_id,quote_id,job_number,kind,title,status,currency,salesperson_id,quote_discount_bps,discount_fixed_minor,request_id)
      SELECT $1,$2,client_id,$4,id,(SELECT coalesce(max(job_number),0)+1 FROM jobs WHERE tenant_id=$1),'one_off',$5,'active',currency,salesperson_id,global_discount_bps,discount_fixed_minor,request_id FROM quotes WHERE tenant_id=$1 AND id=$3`,
      [t, job, q, prop, input.title ? str(input.title) : quote.number],
    );
    const selected = new Set(price.lines.filter(l=>l.selected).map(l=>l.id));
    let pos = 0;
    async function addLines(sectionId: string | null) {
      for (const l of lines.filter((l) => l.sectionId === sectionId && (tiers.length ? selected.has(l.id) : l.selected)))
        await db.query(
          `INSERT INTO job_lines(tenant_id,job_id,position,description,quantity,unit_price_minor,unit_cost_minor,source_quote_line_id,quote_line_tax_bps,quote_line_discount_bps,tax_code,discount_fixed_minor,catalog_item_id)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
          [
            t,
            job,
            pos++,
            [l.name, l.description].filter(Boolean).join('\n'),
            l.quantity,
            l.unitPriceMinor,
            l.unitCostMinor,
            l.id,
            l.useDocumentTax ? null : l.taxBps,
            l.discountBps,
            l.useDocumentTax ? 'taxable' : null,
            (BigInt(l.discountFixedMinor ?? '0') + BigInt(price.lines.find(x=>x.id===l.id)!.memberDiscountMinor)).toString(), l.catalogItemId,
          ],
        );
    }
    await addLines(null);
    for (const s of sections) {
      if (s.kind === 'text')
        await db.query(
          'INSERT INTO job_lines(tenant_id,job_id,position,description,quantity,unit_price_minor,unit_cost_minor) VALUES($1,$2,$3,$4,1,0,0)',
          [t, job, pos++, [s.title, s.body].filter(Boolean).join('\n')],
        );
      await addLines(s.id);
    }
    const signed = (await db.query<{ total: string; deposit: string; date: string; stages: StageSpec[] }>(
      `SELECT a.total_minor::text total, a.deposit_minor::text deposit, (now() AT TIME ZONE n.timezone)::date::text date,
        coalesce(r.render_input->'installmentTerms','[]'::jsonb) stages
       FROM quote_acceptances a JOIN tenants n ON n.id=a.tenant_id
       JOIN quote_revisions r ON (r.tenant_id,r.quote_id,r.revision)=(a.tenant_id,a.quote_id,a.revision)
       WHERE a.tenant_id=$1 AND a.quote_id=$2 AND a.revision=$3`,
      [t, q, quote.revision]
    )).rows[0];
    if (!signed && quote.installmentTerms?.length) conflict('Accepted installment agreement unavailable.');
    if (signed?.stages.length) {
      const viewer = await financialViewer(db, ctx);
      const target = await jobTarget(db, t, job);
      financialPermission(viewer, 'FIN-041', target, true);
      financialPermission(viewer, 'FIN-028', target, true);
      const stages = [...signed.stages];
      // The upfront stage can receive a quote credit settled before or after conversion.
      if (BigInt(signed.deposit) > 0n)
        stages.unshift({ label: 'Upfront deposit', kind: 'fixed', amountMinor: signed.deposit });
      await newProgress(db, t, ctx.actor.memberId, {
        jobId: job, issuedOn: signed.date, expectedTotalMinor: signed.total, stages
      });
    }
    await db.query("UPDATE quotes SET status='converted',converted_at=now() WHERE tenant_id=$1 AND id=$2", [
      t,
      q,
    ]);
    return { id: q, jobId: job, revision: quote.revision, status: 'converted' as const };
  });
}
interface Template {
  id: string;
  name: string;
  revision: number;
}
interface TemplateBody {
  sourceQuoteId: string;
  draft: QuoteDraftInput;
  assembly: { lineId: string; components: AssemblyComponent[] }[];
}
export async function quoteTemplates(db: PoolClient, ctx: QuoteContext) {
  const decision = authorize(ctx.policy, {
    featureId: 'FIN-013',
    operation: 'read',
    surface: 'api',
    target: { tenantId: ctx.actor.tenantId, id: ctx.actor.tenantId, collection: true },
  });
  if (!decision.allowed || !grantedScope(ctx.policy.grants, 'quotes', 'apply_template')) denied();
  return (
    await db.query<Template>(
      'SELECT id,name,version AS revision FROM quote_templates WHERE tenant_id=$1 ORDER BY name,id',
      [ctx.actor.tenantId],
    )
  ).rows;
}
export async function saveQuoteTemplate(
  db: PoolClient,
  ctx: QuoteContext,
  input: QuoteKey & { name: string; templateId?: string | null; expectedTemplateRevision?: number | null },
) {
  const a = await staffQuoteContext(db, ctx, input.quoteId),
    t = ctx.actor.tenantId;
  requireFeature(a, 'FIN-003');
  if (
    !['owner', 'admin'].includes(String(ctx.policy.principal.role)) ||
    grantedScope(ctx.policy.grants, 'settings', 'configure') !== 'all'
  )
    denied();
  return crmMutation(
    db,
    ctx.actor,
    'quote_template.saved',
    input,
    'quote_template',
    input.templateId ?? null,
    async () => {
      await version(db, t, input);
      const { quote, lines, sections, reviews, tiers } = await quoteRows(db, t, input.quoteId);
      const assembly = (
        await db.query<{ lineId: string; components: AssemblyComponent[] }>(
          `SELECT c.quote_line_id AS "lineId",jsonb_agg(jsonb_build_object('name',c.component_name,'kind',c.kind,'quantity',c.quantity::text,'unitCostMinor',c.unit_cost_minor::text,'markupBps',round(c.markup_rate*10000)::int) ORDER BY c.id) components
      FROM quote_assembly_costs c JOIN quote_lines l ON(l.tenant_id,l.id)=(c.tenant_id,c.quote_line_id) WHERE l.tenant_id=$1 AND l.quote_id=$2 GROUP BY c.quote_line_id`,
          [t, input.quoteId],
        )
      ).rows;
      const {
        terms,
        clientMessage,
        signatureRequired,
        depositMode,
        depositAmountMinor,
        depositBps,
        globalDiscountBps,
        showQuantity,
        showUnitPrice,
        showLineTotal,
        showTotal,
      } = quote;
      const definition: TemplateBody = {
        sourceQuoteId: quote.id,
        draft: {
          terms,
          clientMessage,
          signatureRequired,
          globalDiscountFixedMinor:quote.globalDiscountFixedMinor, installmentTerms: quote.installmentTerms, depositAllowCard: quote.depositAllowCard, depositAllowAch: quote.depositAllowAch,
          depositMode,
          depositAmountMinor,
          depositBps,
          globalDiscountBps,
          showQuantity,
          showUnitPrice,
          showLineTotal,
          showTotal,
          lines,
          sections,
          options:tiers.map(t=>t.option),
          reviewIds: reviews.map((r) => r.id),
        },
        assembly,
      };
      const name = str(input.name);
      if (input.templateId) {
        const updated = await db.query<Template>(
          'UPDATE quote_templates SET version=version+1,definition=$5,name=$4 WHERE tenant_id=$1 AND id=$2 AND version=$3 RETURNING id,name,version AS revision',
          [t, uuid(input.templateId), input.expectedTemplateRevision ?? 0, name, JSON.stringify(definition)],
        );
        return updated.rows[0] ?? conflict('Template changed. Reload it before saving.');
      }
      const added = await db.query<Template>(
        `INSERT INTO quote_templates(tenant_id,slot,name,created_by,definition)
      SELECT $1,slot,$2,$3,$4 FROM generate_series(1,30) slot WHERE NOT EXISTS(SELECT FROM quote_templates x WHERE x.tenant_id=$1 AND x.slot=slot.slot) ORDER BY slot LIMIT 1 RETURNING id,name,version AS revision`,
        [t, name, ctx.actor.memberId, JSON.stringify(definition)],
      );
      return added.rows[0] ?? conflict('This account already has 30 quote templates.');
    },
  );
}
export async function applyQuoteTemplate(
  db: PoolClient,
  ctx: QuoteContext,
  input: QuoteKey & { templateId: string },
) {
  const a = await staffQuoteContext(db, ctx, input.quoteId, true),
    t = ctx.actor.tenantId;
  requireFeature(a, 'FIN-003');
  await crmMutation(db, ctx.actor, 'quote_template.applied', input, 'quote', input.quoteId, async () => {
    await version(db, t, input, ['draft', 'changes_requested']);
    const template =
      (
        await db.query<{ definition: TemplateBody }>(
          'SELECT definition FROM quote_templates WHERE tenant_id=$1 AND id=$2',
          [t, uuid(input.templateId)],
        )
      ).rows[0] ?? missing();
    const { sourceQuoteId, assembly } = template.definition,
      draft = structuredClone(template.definition.draft);
    if (!sourceQuoteId || !draft) invalid('This historical template requires a new saved version.');
    const sections = new Map<string, string>(),
      assembled = new Map<string, AssemblyComponent[]>();
    for (const s of draft.sections ?? []) {
      const newId = randomUUID();
      if (s.id) sections.set(s.id, newId);
      s.id = newId;
      if (s.headerImageId)
        await reuseQuoteAsset(db, t, sourceQuoteId, input.quoteId, s.headerImageId, 'intro');
      for (const asset of s.assetIds ?? [])
        await reuseQuoteAsset(
          db,
          t,
          sourceQuoteId,
          input.quoteId,
          asset,
          s.kind === 'gallery' ? 'gallery' : 'attachment',
        );
    }
    const options = new Map((draft.options ?? []).map(o=>{ const old=o.id; o.id=randomUUID(); return [old,o.id]; }));
    for (const l of draft.lines ?? []) {
      l.optionId=options.get(l.optionId ?? '') ?? null;
      const old = l.id,
        newId = randomUUID();
      l.id = newId;
      l.sectionId = sections.get(l.sectionId ?? '') ?? null;
      if (l.imageId) await reuseQuoteAsset(db, t, sourceQuoteId, input.quoteId, l.imageId, 'line');
      const snapshot = assembly.find((s) => s.lineId === old);
      if (snapshot) assembled.set(newId, snapshot.components);
    }
    if (!draft.reviewIds?.length) delete draft.reviewIds;
    await applyDraft(db, a, draft, ctx.actor.memberId, assembled);
    await db.query('UPDATE quotes SET template_id=$3,revision=revision+1 WHERE tenant_id=$1 AND id=$2', [
      t,
      input.quoteId,
      input.templateId,
    ]);
    return { id: input.quoteId };
  });
  return staffQuote(db, ctx, input.quoteId, a);
}
export function sellerConversionAccess(ctx: QuoteContext): boolean {
  const tenantId = ctx.actor.tenantId;
  const decision = authorize(ctx.policy, {featureId:'FIN-026',operation:'read',surface:'api',
    target:{id:tenantId,tenantId,collection:true}});
  return decision.allowed && decision.scope === 'all';
}

export async function sellerConversion(
  db: PoolClient,
  ctx: QuoteContext,
  input: { sellerId?: string | null; from?: string | null; to?: string | null },
) {
  const t=ctx.actor.tenantId;
  if(!sellerConversionAccess(ctx)) denied();
  for(const day of [input.from,input.to]){
    if(day==null)continue;
    if(day.startsWith('0000-')||!/^\d{4}-\d{2}-\d{2}$/.test(day))invalid('Use an ISO calendar date.');
    const time=Date.parse(day+'T00:00:00Z');
    if(!Number.isFinite(time)||new Date(time).toISOString().slice(0,10)!==day)invalid('Use a valid calendar date.');
  }
  if (input.from && input.to && input.from > input.to) invalid('Invalid reporting interval.');
  return (
    await db.query(
      `WITH sent AS (SELECT q.salesperson_id,q.id,q.converted_at FROM quotes q WHERE q.tenant_id=$1 AND q.reverted_at IS NULL AND q.salesperson_id IS NOT NULL AND
   ($2::uuid IS NULL OR q.salesperson_id=$2) AND EXISTS(SELECT FROM quote_deliveries d WHERE (d.tenant_id,d.quote_id)=(q.tenant_id,q.id) AND d.sent_at IS NOT NULL
     AND ($3::date IS NULL OR d.sent_at >= ($3::date::timestamp AT TIME ZONE (SELECT timezone FROM tenants WHERE id=$1)))
     AND ($4::date IS NULL OR d.sent_at < (($4::date + 1)::timestamp AT TIME ZONE (SELECT timezone FROM tenants WHERE id=$1)))))
   SELECT m.id AS "sellerId",m.display_name AS name,count(*)::int AS sent,count(s.converted_at)::int AS converted,
    round(100.0*count(s.converted_at)/count(*),2)::text AS "conversionPercent" FROM sent s JOIN members m ON m.tenant_id=$1 AND m.id=s.salesperson_id GROUP BY m.id,m.display_name ORDER BY m.display_name,m.id`,
      [t, input.sellerId ? uuid(input.sellerId) : null, input.from ?? null, input.to ?? null],
    )
  ).rows;
}
