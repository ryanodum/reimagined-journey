import { requestSource } from './source.ts';
import { WorkError } from '../../../packages/domains/src/workforce-access.ts';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import { CrmError } from '../../../packages/domains/src/crm.ts';
import { HubError, withHubQuote } from '../../../packages/domains/src/client-hub.ts';
import { QuotePricingError } from '../../../packages/domains/src/quote-pricing.ts';
import { readQuoteAsset } from '../../../packages/domains/src/quote-media.ts';
import {
  approvePortalQuote,
  portalQuoteProposal,
  requestPortalQuoteChanges
} from '../../../packages/domains/src/quotes-approval.ts';
import type { ApproveQuoteInput, PortalQuotePrincipal } from '../../../packages/domains/src/quotes-types.ts';

type QuoteParams = { quoteId: string };
type Command = { requestId: string; expectedRevision: number };
const uuid = { type: 'string', format: 'uuid' };
const object = (properties: Record<string, unknown>, required: string[] = Object.keys(properties)) => ({
  type: 'object',
  additionalProperties: false,
  properties,
  required
});
const params = object({ quoteId: uuid });
const expectedRevision = { type: 'integer', minimum: 1, maximum: 2147483647 };
const selectedIds = { type: 'array', items: uuid, maxItems: 100, uniqueItems: true };
const point = object({
  x: { type: 'number', minimum: 0, maximum: 1 },
  y: { type: 'number', minimum: 0, maximum: 1 }
});
const signature = object(
  {
    method: { enum: ['typed', 'drawn'] },
    name: { type: 'string', minLength: 1, maxLength: 160 },
    consent: { const: true },
    strokes: {
      type: 'array',
      minItems: 1,
      maxItems: 200,
      items: { type: 'array', minItems: 2, maxItems: 5000, items: point }
    }
  },
  ['method', 'name', 'consent']
);
const route = '/hub/quotes/:quoteId';
const nullableText = { type: ['string', 'null'] };
const text = { type: 'string' };
const flag = { type: 'boolean' };
const count = { type: 'integer' };
const array = (items: object) => ({ type: 'array', items });
// Serialize only these fields, including for documents issued by older software.
const financing = {anyOf:[{type:'null'},object({eligible:flag,minMinor:text,maxMinor:text,plans:array(object({months:count,aprBps:count,monthlyMinor:text}))})]};
const proposal = object({
  memberDiscountName:nullableText,memberDiscountMinor:nullableText,selectedOptionId:nullableText,financingPreview:financing,
  options:array(object({id:uuid,position:count,name:text,summary:nullableText,isRecommended:flag,totalMinor:nullableText,depositMinor:nullableText,
    subtotalMinor:nullableText,discountMinor:nullableText,taxMinor:nullableText,financingPreview:financing})),
  id: uuid,
  number: text,
  label: text,
  status: text,
  revision: count, expiresOn:{...nullableText,default:null}, actionabilityReason:nullableText,
  currency: text,
  terms: nullableText,
  clientMessage: nullableText,
  signatureRequired: flag,
  canSelectOptions: flag,
  installmentTerms: array(object({label:text,kind:text,amountMinor:nullableText,basisPoints:{type:['integer','null']},dueOn:nullableText},['label','kind'])),
  depositAllowCard: flag, depositAllowAch: flag,
  depositMode: text,
  depositAmountMinor: nullableText,
  depositBps: { type: ['integer', 'null'] },
  globalDiscountFixedMinor:nullableText,discountOrder:text,globalDiscountBps: count,
  showQuantity: flag,
  showUnitPrice: flag,
  showLineTotal: flag,
  showTotal: flag,
  totalMinor: nullableText,
  depositMinor: nullableText,
  lines: array(
    object({
      id: uuid,
      optionId: { ...nullableText, default:null }, sectionId: nullableText,
      name: text,
      description: nullableText,
      quantity: nullableText,
      unitPriceMinor: nullableText,
      totalMinor: nullableText,
      optional: flag,
      preselected: flag,
      selected: flag,
      imageId: nullableText,
      taxBps: count,
      discountFixedMinor:nullableText,discountBps: count
    })
  ),
  sections: array(
    object({
      id: uuid,
      kind: text,
      title: nullableText,
      body: nullableText,
      headerImageId: nullableText,
      assetIds: array(uuid)
    })
  ),
  reviews: array(object({ id: uuid, author: text, rating: count, text, publishedAt: text })),
  brand: object({
    businessName: text,
    publicContact: nullableText,
    logoAssetId: nullableText,
    headerColor: text,
    layout: text,
    footer: nullableText,
    standardTerms: nullableText,
    terminology: text
  })
});
const result = object({
  id: uuid,
  status: text,
  revision: count,
  totalMinor: nullableText,
  depositMinor: nullableText
});

function token(req: FastifyRequest) {
  const value = /^Bearer ([A-Za-z0-9_.-]{1,512})$/.exec(req.headers.authorization ?? '')?.[1];
  if (!value) throw new HubError('UNAUTHORIZED', 'Open a current Client Hub sign-in link.');
  return value;
}
async function respond<T>(operation: Promise<T>) {
  try {
    return await operation;
  } catch (error) {
    if (error instanceof CrmError || error instanceof QuotePricingError || error instanceof WorkError)
      throw new HubError(error.code, error.message);
    throw error;
  }
}
function recipient(principal: {
  tenantId: string;
  clientId: string;
  contactId: string;
  email: string | null;
}): PortalQuotePrincipal {
  return {
    tenantId: principal.tenantId,
    clientId: principal.clientId,
    contactId: principal.contactId,
    email: principal.email ?? ''
  };
}
export function registerHubQuotes(app: FastifyInstance, pool: Pool) {
  app.get<{ Params: QuoteParams }>(route, { schema: { params, response: { 200: proposal } } }, (req) =>
    respond(
      withHubQuote(pool, token(req), req.params.quoteId, false, async (db, c, doc, canSelect) => {
        const revision = await db.query<{ structured: boolean }>(
          `SELECT jsonb_typeof(render_input->'lines')='array'
        AND jsonb_typeof(render_input->'brand')='object' AS structured FROM quote_revisions
        WHERE tenant_id=$1 AND quote_id=$2 AND revision=$3`,
          [c.tenantId, doc.id, doc.revision]
        );
        if (!revision.rows[0]?.structured)
          throw new HubError(
            'CONFLICT',
            'This quote was issued in an earlier format. Open its printable copy.'
          );
        return {
          ...(await portalQuoteProposal(db, recipient(c), doc.id)),
          actionabilityReason: doc.actionabilityReason,
          canSelectOptions: await canSelect()
        };
      })
    )
  );
  app.post<{ Params: QuoteParams; Body: { selectedOptionId?:string; selectedIds: string[]; expectedRevision: number } }>(
    route + '/selection',
    {
      schema: { params, body: object({ selectedOptionId:uuid,selectedIds, expectedRevision },['selectedIds','expectedRevision']), response: { 200: proposal } }
    },
    (req) =>
      respond(
        withHubQuote(pool, token(req), req.params.quoteId, false, async (db, c, doc, canSelect) => {
          if (doc.revision !== req.body.expectedRevision)
            throw new HubError(
              'CONFLICT',
              'A revised quote is available. Reopen it to review the new version.'
            );
          const canSelectOptions=await canSelect();
          if(!canSelectOptions) {
            const current=await portalQuoteProposal(db,recipient(c),doc.id);
            const defaults=current.lines.filter(l=>l.optional && l.selected).map(l=>l.id);
            if(!req.body.selectedOptionId || defaults.length!==req.body.selectedIds.length || !defaults.every(id=>req.body.selectedIds.includes(id)))
              throw new HubError('FORBIDDEN','Changing the optional items is unavailable.');
          }
          return {
            ...(await portalQuoteProposal(db, recipient(c), doc.id, req.body.selectedIds,req.body.selectedOptionId)),
            actionabilityReason: doc.actionabilityReason,
            canSelectOptions
          };
        })
      )
  );
  app.post<{ Params: QuoteParams; Body: Omit<ApproveQuoteInput, 'quoteId'> & { consent: true } }>(
    route + '/approve',
    {
      bodyLimit: 650000,
      onRequest: async req=>{await withHubQuote(pool,token(req),req.params.quoteId,false,async()=>undefined);},
      schema: {
        params,
        body: object(
          { requestId: uuid, expectedRevision, selectedOptionId:uuid, selectedIds, consent: { const: true }, signature },
          ['requestId', 'expectedRevision', 'consent']
        ),
        response: { 200: result }
      }
    },
    (req) =>
      respond(
        withHubQuote(pool, token(req), req.params.quoteId, 'FIN-009', async (db, c, doc, canSelect) => {
          if (req.body.selectedIds && !(await canSelect())) {
            const proposal = await portalQuoteProposal(db, recipient(c), doc.id);
            const offered = proposal.lines
              .filter((line) => line.optional && line.selected)
              .map((line) => line.id);
            if (
              offered.length !== req.body.selectedIds.length ||
              !offered.every((id) => req.body.selectedIds!.includes(id))
            )
              throw new HubError('FORBIDDEN', 'Changing the optional items is unavailable.');
          }
          return approvePortalQuote(db, recipient(c), {
            requestId: req.body.requestId,
            quoteId: doc.id,
            expectedRevision: req.body.expectedRevision,
            selectedIds: req.body.selectedIds, ...(req.body.selectedOptionId ? {selectedOptionId:req.body.selectedOptionId}:{}),
            ipAddress: requestSource(req), userAgent: req.headers['user-agent'],
            signature: req.body.signature,
            consent: req.body.consent
          });
        })
      )
  );
  app.post<{ Params: QuoteParams; Body: Command & { details: string } }>(
    route + '/changes',
    {
      schema: {
        params,
        body: object({
          requestId: uuid,
          expectedRevision,
          details: { type: 'string', minLength: 1, maxLength: 5000 }
        }),
        response: { 200: result }
      }
    },
    (req) =>
      respond(
        withHubQuote(pool, token(req), req.params.quoteId, 'FIN-010', (db, c, doc) =>
          requestPortalQuoteChanges(db, recipient(c), { ...req.body, quoteId: doc.id })
        )
      )
  );
  app.get<{ Params: QuoteParams & { assetId: string } }>(
    route + '/media/:assetId',
    {
      schema: { params: object({ quoteId: uuid, assetId: uuid }) }
    },
    async (req, reply) => {
      const file = await respond(
        withHubQuote(pool, token(req), req.params.quoteId, false, async (db, c, doc) => {
          const quote = await portalQuoteProposal(db, recipient(c), doc.id);
          const id = req.params.assetId;
          const attachment = quote.sections.some((s) => s.kind === 'attachments' && s.assetIds.includes(id));
          const visible =
            attachment ||
            quote.lines.some((l) => l.imageId === id) ||
            quote.sections.some(
              (s) => s.headerImageId === id || (s.kind === 'gallery' && s.assetIds.includes(id))
            );
          if (!visible) throw new HubError('NOT_FOUND', 'Quote file unavailable.');
          const asset = await readQuoteAsset(db, c.tenantId, doc.id, id);
          if (!asset?.bytes) throw new HubError('NOT_FOUND', 'Quote file unavailable.');
          return { ...asset, attachment };
        })
      );
      const display = !file.attachment && ['image/png', 'image/jpeg'].includes(file.mimeType);
      const disposition =
        (display ? 'inline' : 'attachment') +
        "; filename*=UTF-8''" +
        encodeURIComponent(file.name).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16));
      reply
        .header('content-disposition', disposition)
        .header('x-content-type-options', 'nosniff')
        .header('content-security-policy', "default-src 'none'; sandbox")
        .header('cache-control', 'private, no-store');
      return reply.type(file.mimeType).send(file.bytes);
    }
  );
}
