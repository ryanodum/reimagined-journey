import { computeActiveMemberDiscount } from '../../../packages/domains/src/membership-discounts.ts';
import { mayPrice, requireFeature, denied, invalid, uuid } from '../../../packages/domains/src/quotes-access.ts';
import { estimateFinancingOptions, financingEnabled } from '../../../packages/domains/src/money-services.ts';
import { minor } from '../../../packages/domains/src/quote-pricing.ts';
import { WorkError } from '../../../packages/domains/src/workforce-access.ts';
import { quoteGalleryChoices, reuseGalleryPhoto, quoteSellerChoices } from '../../../packages/domains/src/quote-gallery.ts';
import { GraphQLError } from 'graphql';
import type { PoolClient } from 'pg';
import { quoteNotices, readQuoteNotice } from '../../../packages/domains/src/quotes-notices.ts';
import { CrmError } from '../../../packages/domains/src/crm.ts';
import { MediaError } from '../../../packages/domains/src/quote-media.ts';
import { QuotePricingError } from '../../../packages/domains/src/quote-pricing.ts';
import {
  applyQuoteTemplate,
  archiveQuote,
  captureOnsiteApproval,
  convertQuoteToJob,
  createQuote,
  listQuotes,
  previewDraftQuoteForClient,
  quoteTemplates,
  reopenQuote,
  saveQuoteDraft,
  saveQuoteTemplate,
  sellerConversion,
  sellerConversionAccess,
  staffQuote,
  staffQuoteContext,
} from '../../../packages/domains/src/quotes.ts';
import { quoteReviewChoices } from '../../../packages/domains/src/quotes-edit.ts';
import type { QuoteContext } from '../../../packages/domains/src/quotes-types.ts';
import { requestSource } from './source.ts';
import { withStaffContext, type ApiContext } from './staff-context.ts';

const summary =
  'id:ID!,number:String!,clientName:String!,createdAt:String!,status:String!,revision:Int!,clientId:ID!,propertyId:ID,salespersonId:ID,currency:String!';
const presentation =
  'memberDiscountName:String,memberDiscountMinor:String,options:[ProposalOption!]!,selectedOptionId:ID,financingPreview:FinancingPreview,label:String!,expiresOn:String,terms:String,clientMessage:String,signatureRequired:Boolean!,installmentTerms:[QuoteInstallment!]!,depositAllowCard:Boolean!,depositAllowAch:Boolean!,depositMode:String!,depositAmountMinor:String,depositBps:Int,globalDiscountFixedMinor:String,discountOrder:String,globalDiscountBps:Int!,showQuantity:Boolean!,showUnitPrice:Boolean!,showLineTotal:Boolean!,showTotal:Boolean!,totalMinor:String,depositMinor:String,sections:[QuoteSection!]!,reviews:[QuoteReview!]!,brand:QuoteBrand!';
const publicLine =
  'id:ID!,optionId:ID,sectionId:ID,name:String!,description:String,quantity:String,unitPriceMinor:String,totalMinor:String,optional:Boolean!,preselected:Boolean!,selected:Boolean!,imageId:ID,taxBps:Int!,useDocumentTax:Boolean,discountFixedMinor:String,discountBps:Int!';
const draft =
  'options:[ProposalOptionInput!],expiresOn:String,terms:String,clientMessage:String,signatureRequired:Boolean,installmentTerms:[FinancialStageSpec!],depositAllowCard:Boolean,depositAllowAch:Boolean,depositMode:String,depositAmountMinor:String,depositBps:Int,globalDiscountFixedMinor:String,globalDiscountBps:Int,showQuantity:Boolean,showUnitPrice:Boolean,showLineTotal:Boolean,showTotal:Boolean,salespersonId:ID,lines:[QuoteLineInput!],sections:[QuoteSectionInput!],reviewIds:[ID!]';
const command = 'requestId:ID!,quoteId:ID!,expectedRevision:Int!';
export const quoteSchema = `
  type FinancingPlan {months:Int!,aprBps:Int!,monthlyMinor:String!}
  type FinancingPreview {eligible:Boolean!,minMinor:String!,maxMinor:String!,plans:[FinancingPlan!]!}
  type ProposalOption {id:ID!,position:Int!,name:String!,summary:String,isRecommended:Boolean!,subtotalMinor:String,discountMinor:String,taxMinor:String,totalMinor:String,depositMinor:String,costMinor:String,marginMinor:String,marginBps:Int,markupBps:String,financingPreview:FinancingPreview}
  input ProposalOptionInput {id:ID!,position:Int!,name:String!,summary:String,isRecommended:Boolean}
  type QuoteInstallment {label:String!,kind:String!,amountMinor:String,basisPoints:Int,dueOn:String}
  type QuoteChangeRequest {revision:Int!,details:String!,createdAt:String!}
  type QuoteNotice {id:ID!,quoteId:ID!,number:String!,kind:String!,createdAt:String!,readAt:String}
  type QuoteSummary {${summary}}
  type QuoteBrand {businessName:String!,publicContact:String,logoAssetId:ID,headerColor:String!,layout:String!,footer:String,standardTerms:String,terminology:String!}
  type QuoteSection {id:ID!,kind:String!,title:String,body:String,headerImageId:ID,assetIds:[ID!]!}
  type QuoteReview {id:ID!,author:String!,rating:Int!,text:String!,publishedAt:String!}
  type PublicQuoteLine {${publicLine}}
  type StaffQuoteLine {${publicLine},catalogItemId:ID,unitCostMinor:String,markupRate:String}
  type PublicQuote {subtotalMinor:String,taxMinor:String,discountMinor:String,id:ID!,number:String!,currency:String!,status:String!,revision:Int!,${presentation},lines:[PublicQuoteLine!]!}
  type StaffQuote {documentRateUnits:[Int!]!,availableFeatures:[String!]!,changeRequests:[QuoteChangeRequest!]!,${summary},${presentation},lines:[StaffQuoteLine!]!,canEditPrices:Boolean!,canEditCosts:Boolean!,marginMinor:String,marginBps:Int}
  type QuoteTemplate {id:ID!,name:String!,revision:Int!}
  type QuoteActionResult {id:ID!,status:String!,revision:Int!,totalMinor:String,depositMinor:String}
  type QuoteJobResult {id:ID!,jobId:ID!,revision:Int!,status:String!}
  type SellerConversion {sellerId:ID!,name:String!,sent:Int!,converted:Int!,conversionPercent:String!}
  input QuoteLineInput {id:ID,optionId:ID,name:String,description:String,quantity:String,unitPriceMinor:String,unitCostMinor:String,
    markupRate:String,optional:Boolean,preselected:Boolean,imageId:ID,catalogItemId:ID,sectionId:ID,taxBps:Int,useDocumentTax:Boolean,discountFixedMinor:String,discountBps:Int}
  input QuoteSectionInput {id:ID,kind:String!,title:String,body:String,headerImageId:ID,assetIds:[ID!]}
  input CreateQuoteInput {requestId:ID!,clientId:ID!,propertyId:ID,${draft}}
  input SaveQuoteDraftInput {${command},${draft}}
  input QuotePointInput {x:Float!,y:Float!}
  input QuoteSignatureInput {method:String!,name:String!,consent:Boolean!,strokes:[[QuotePointInput!]!]}
  input ApproveQuoteInput {${command},selectedIds:[ID!],selectedOptionId:ID,consent:Boolean,signature:QuoteSignatureInput}
  input ArchiveQuoteInput {${command},reason:String}
  input ReopenQuoteInput {${command}}
  input ConvertQuoteInput {${command},propertyId:ID,title:String}
  input SaveQuoteTemplateInput {${command},name:String!,templateId:ID,expectedTemplateRevision:Int}
  input ApplyQuoteTemplateInput {${command},templateId:ID!}
  type GallerySource { assetId:ID!,originKey:String!,name:String!,source:String!,title:String! }
  type GallerySourcePage { items:[GallerySource!]!,nextCursor:String }
  type QuoteSellerChoice { id:ID!,displayName:String! }
  input ReuseGalleryPhotoInput { quoteId:ID!,assetId:ID!,originKey:String! }
  input QuoteBenefitLine {id:ID!,catalogItemId:ID}
  extend type Query {quoteDraftBenefits(quoteId:ID!,lines:[QuoteBenefitLine!]!):Answers!,
    quoteFinancingEstimate(quoteId:ID!,amountMinor:String!):FinancingPreview,quoteGalleryChoices(quoteId:ID!,after:String):GallerySourcePage!,quoteSellerChoices(quoteId:ID!):[QuoteSellerChoice!]!,quoteNotices(unreadOnly:Boolean=false,limit:Int=30):[QuoteNotice!]!,
    quotes(limit:Int=50,offset:Int=0):[QuoteSummary!]!,quote(id:ID!):StaffQuote!,previewQuote(id:ID!,selectedIds:[ID!],selectedOptionId:ID):PublicQuote!,
    quoteTemplates:[QuoteTemplate!]!,quoteReviewChoices(quoteId:ID!):[QuoteReview!]!,sellerConversionAccess:Boolean!,sellerConversion(sellerId:ID,from:String,to:String):[SellerConversion!]!
  }
  extend type Mutation {reuseGalleryPhoto(input:ReuseGalleryPhotoInput!):ID!,readQuoteNotice(id:ID!):QuoteNotice!,
    createQuote(input:CreateQuoteInput!):StaffQuote!,saveQuoteDraft(input:SaveQuoteDraftInput!):StaffQuote!,
    captureOnsiteApproval(input:ApproveQuoteInput!):QuoteActionResult!,archiveQuote(input:ArchiveQuoteInput!):QuoteActionResult!,
    reopenQuote(input:ReopenQuoteInput!):StaffQuote!,convertQuoteToJob(input:ConvertQuoteInput!):QuoteJobResult!,
    saveQuoteTemplate(input:SaveQuoteTemplateInput!):QuoteTemplate!,applyQuoteTemplate(input:ApplyQuoteTemplateInput!):StaffQuote!
  }
`;
async function tx<T>(
  ctx: ApiContext,
  write: boolean,
  fn: (db: PoolClient, bound: QuoteContext) => Promise<T>,
) {
  try {
    return await withStaffContext(ctx, write, (db, policy) => fn(db, { policy, actor: ctx.actor }));
  } catch (e) {
    if (e instanceof CrmError || e instanceof QuotePricingError || e instanceof WorkError)
      throw new GraphQLError(e.message, { extensions: { code: e.code } });
    if (e instanceof MediaError) throw new GraphQLError(e.message, { extensions: { code: 'INVALID_INPUT' } });
    throw e;
  }
}
function mutation<I, O>(fn: (db: PoolClient, bound: QuoteContext, input: I) => Promise<O>) {
  return (_: unknown, { input }: { input: I }, ctx: ApiContext) =>
    tx(ctx, true, (db, bound) => fn(db, bound, input));
}
async function quotePricingContext(db: PoolClient, c: QuoteContext, quoteId: string) {
  const auth = await staffQuoteContext(db, c, quoteId);
  requireFeature(auth, 'FIN-013', 'read');
  if (!mayPrice(auth)) denied();
  const { rows: [quote] } = await db.query<{currency:string}>(
    'SELECT currency FROM quotes WHERE tenant_id=$1 AND id=$2', [c.actor.tenantId, quoteId]
  );
  return { client: auth.target.customerId!, currency: quote.currency };
}
export const quoteResolvers = {
  Query: {
    quoteDraftBenefits: (
      _: unknown,
      { quoteId, lines }: { quoteId: string; lines: { id: string; catalogItemId?: string }[] },
      ctx: ApiContext
    ) =>
      tx(ctx, false, async (db, c) => {
        const { client, currency } = await quotePricingContext(db, c, quoteId);
        if (lines.length > 100) invalid('A quote supports at most 100 lines.');
        for (const l of lines) {
          uuid(l.id);
          if (l.catalogItemId) uuid(l.catalogItemId);
        }
        return computeActiveMemberDiscount(db, c.actor.tenantId, client, lines, currency);
      }),
    quoteFinancingEstimate: (
      _: unknown,
      { quoteId, amountMinor }: { quoteId: string; amountMinor: string },
      ctx: ApiContext
    ) =>
      tx(ctx, false, async (db, c) => {
        const { client, currency } = await quotePricingContext(db, c, quoteId);
        minor(amountMinor);
        if (currency !== 'USD' || !(await financingEnabled(db, c.actor.tenantId, client)))
          return null;
        return estimateFinancingOptions(amountMinor, currency, true);
      }),
    quoteGalleryChoices: (_:unknown,{quoteId,after}:{quoteId:string;after?:string},ctx:ApiContext)=>tx(ctx,false,(db,c)=>quoteGalleryChoices(db,c,quoteId,after)),
    quoteSellerChoices: (_:unknown,{quoteId}:{quoteId:string},ctx:ApiContext)=>tx(ctx,false,(db,c)=>quoteSellerChoices(db,c,quoteId)),
    quoteNotices: (
      _: unknown,
      { unreadOnly, limit }: { unreadOnly?: boolean; limit?: number },
      ctx: ApiContext,
    ) => tx(ctx, false, (db, bound) => quoteNotices(db, bound, unreadOnly, limit)),
    quotes: (_: unknown, args: { limit?: number; offset?: number }, ctx: ApiContext) =>
      tx(ctx, false, (db, bound) => listQuotes(db, bound, args.limit, args.offset)),
    quote: (_: unknown, { id }: { id: string }, ctx: ApiContext) =>
      tx(ctx, false, (db, bound) => staffQuote(db, bound, id)),
    previewQuote: (
      _: unknown,
      { id, selectedIds,selectedOptionId }: { id: string; selectedIds?: string[];selectedOptionId?:string },
      ctx: ApiContext,
    ) => tx(ctx, false, (db, bound) => previewDraftQuoteForClient(db, bound, id, selectedIds,selectedOptionId)),
    quoteTemplates: (_: unknown, _args: unknown, ctx: ApiContext) => tx(ctx, false, quoteTemplates),
    quoteReviewChoices: (_: unknown, { quoteId }: { quoteId: string }, ctx: ApiContext) =>
      tx(ctx, false, async (db, bound) =>
        quoteReviewChoices(db, await staffQuoteContext(db, bound, quoteId)),
      ),
    sellerConversionAccess: (_:unknown,_args:unknown,ctx:ApiContext)=>tx(ctx,false,async(_db,bound)=>sellerConversionAccess(bound)),
    sellerConversion: (
      _: unknown,
      args: { sellerId?: string; from?: string; to?: string },
      ctx: ApiContext,
    ) => tx(ctx, false, (db, bound) => sellerConversion(db, bound, args)),
  },
  Mutation: {
    reuseGalleryPhoto:mutation(reuseGalleryPhoto),
    readQuoteNotice: (_: unknown, { id }: { id: string }, ctx: ApiContext) =>
      tx(ctx, true, (db, bound) => readQuoteNotice(db, bound, id)),
    createQuote: mutation(createQuote),
    saveQuoteDraft: mutation(saveQuoteDraft),
    captureOnsiteApproval: (_:unknown, {input}:{input:Parameters<typeof captureOnsiteApproval>[2]}, ctx:ApiContext) =>
      tx(ctx,true,(db,bound)=>captureOnsiteApproval(db,bound,{
        ...input, ipAddress:ctx.staffRequest ? requestSource(ctx.staffRequest) : null, userAgent:ctx.staffRequest?.headers['user-agent']
      })),
    archiveQuote: mutation(archiveQuote),
    reopenQuote: mutation(reopenQuote),
    convertQuoteToJob: mutation(convertQuoteToJob),
    saveQuoteTemplate: mutation(saveQuoteTemplate),
    applyQuoteTemplate: mutation(applyQuoteTemplate),
  },
};
