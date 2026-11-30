import type { FastifyInstance, FastifyRequest } from 'fastify';
import { staffQuoteContext, decision } from '../../../packages/domains/src/quotes-access.ts';
import { readBrandLogo } from '../../../packages/domains/src/brand-logo.ts';
import { quoteBrandSnapshot } from '../../../packages/domains/src/quote-brand.ts';
import { GraphQLError } from 'graphql';
import { withStaffContext, type ApiContext } from './staff-context.ts';
import { CrmError } from '../../../packages/domains/src/crm.ts';
import { HubError } from '../../../packages/domains/src/client-hub.ts';
import { IntakeError } from '../../../packages/domains/src/intake-validation.ts';
import { QuotePricingError } from '../../../packages/domains/src/quote-pricing.ts';
import { MediaError } from '../../../packages/domains/src/quote-media.ts';
import { documentBranding, updateDocumentBranding } from '../../../packages/domains/src/quote-brand.ts';
import {
  sendQuote,
  listQuoteDeliveries,
  type SendQuoteInput
} from '../../../packages/domains/src/quote-delivery.ts';
export const quoteDeliverySchema = `
 enum QuoteChannel { email sms }
 type QuoteDelivery { id:ID! quoteId:ID! revision:Int! channel:QuoteChannel! status:String! }
 input SendQuoteInput {
   quoteId:ID! expectedRevision:Int! commandId:ID! contactId:ID! channel:QuoteChannel! includePdf:Boolean!
   attachmentIds:[ID!] reminderDays:[Int!] internalReminderDays:[Int!]
 }
 type DocumentBranding {businessName:String! publicContact:String logoAssetId:ID headerColor:String! layout:String! footer:String standardTerms:String terminology:String! revision:Int! usePortalLogo:Boolean!}
 input DocumentBrandingInput {businessName:String! publicContact:String logoBase64:String removeLogo:Boolean headerColor:String! layout:String! footer:String standardTerms:String terminology:String! expectedRevision:Int! usePortalLogo:Boolean!}
 extend type Query {documentBranding:DocumentBranding! quoteDeliveries(quoteId:ID!):[QuoteDelivery!]!}
 extend type Mutation {sendQuote(input:SendQuoteInput!):QuoteDelivery! updateDocumentBranding(input:DocumentBrandingInput!):DocumentBranding!}`;
async function run<T>(task: Promise<T>) {
  try {
    return await task;
  } catch (e) {
    if (e instanceof MediaError)
      throw new GraphQLError(e.message, {
        extensions: { code: e.status === 404 ? 'NOT_FOUND' : 'INVALID_INPUT' }
      });
    if (
      e instanceof CrmError ||
      e instanceof HubError ||
      e instanceof QuotePricingError ||
      e instanceof IntakeError
    )
      throw new GraphQLError(e.message, { extensions: { code: e.code } });
    throw e;
  }
}
export const quoteDeliveryResolvers = {
  Query: {
    documentBranding: (_p: unknown, _a: unknown, c: ApiContext) =>
      run(withStaffContext(c, false, documentBranding)),
    quoteDeliveries: (_p: unknown, { quoteId }: { quoteId: string }, c: ApiContext) =>
      run(withStaffContext(c, false, (db, ctx) => listQuoteDeliveries(db, ctx, quoteId)))
  },
  Mutation: {
    sendQuote: (_p: unknown, { input }: { input: SendQuoteInput }, c: ApiContext) =>
      run(withStaffContext(c, true, (db, ctx) => sendQuote(db, ctx, input))),
    updateDocumentBranding: (
      _p: unknown,
      { input }: { input: Parameters<typeof updateDocumentBranding>[2] },
      c: ApiContext
    ) => run(withStaffContext(c, true, (db, ctx) => updateDocumentBranding(db, ctx, input)))
  }
};

export function registerStaffQuoteLogo(
  app: FastifyInstance,
  session: (req: FastifyRequest) => Promise<ApiContext>
) {
  app.get<{ Params: { quote: string } }>(
    '/v1/quotes/:quote/document-logo',
    {
      schema: {
        params: {
          type: 'object',
          required: ['quote'],
          properties: { quote: { type: 'string', format: 'uuid' } }
        }
      }
    },
    async (req, reply) => {
      const ctx = await session(req);
      const bytes = await withStaffContext(ctx, false, async (db, p) => {
        const scoped = await staffQuoteContext(db, { actor: ctx.actor, policy: p }, req.params.quote);
        if (!decision(scoped, 'FIN-013', 'read').allowed)
          throw new HubError('FORBIDDEN', 'Quote preview unavailable');
        const b = await quoteBrandSnapshot(db, ctx.actor.tenantId);
        return b.logoAssetId ? readBrandLogo(db, ctx.actor.tenantId, b.logoAssetId) : null;
      });
      if (!bytes) throw new HubError('NOT_FOUND', 'Document logo unavailable');
      return reply.type('image/png').send(bytes);
    }
  );
}
