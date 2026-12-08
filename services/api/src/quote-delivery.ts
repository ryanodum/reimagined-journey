import type { FastifyInstance, FastifyRequest } from 'fastify';
import { staffQuoteContext, decision } from '../../../packages/domains/src/quotes-access.ts';
import { listQuotes, quoteRows } from '../../../packages/domains/src/quotes-read.ts';
import { mayPrice } from '../../../packages/domains/src/quotes-access.ts';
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
  sendQuote, sendDepositLink,
  listQuoteDeliveries,
  type SendQuoteInput
} from '../../../packages/domains/src/quote-delivery.ts';
export const quoteDeliverySchema = `
 enum QuoteChannel { email sms }
 type QuoteDelivery { id:ID! quoteId:ID! revision:Int! channel:QuoteChannel! status:String! sentAt:String viewedAt:String approvedAt:String }
 input SendQuoteInput {
   quoteId:ID! expectedRevision:Int! commandId:ID! contactId:ID! channel:QuoteChannel! includePdf:Boolean!
   message:String attachmentIds:[ID!] reminderDays:[Int!] internalReminderDays:[Int!]
 }
 type DocumentBranding {businessName:String! publicContact:String logoAssetId:ID headerColor:String! layout:String! footer:String standardTerms:String terminology:String! revision:Int! usePortalLogo:Boolean!}
 input DocumentBrandingInput {businessName:String! publicContact:String logoBase64:String removeLogo:Boolean headerColor:String! layout:String! footer:String standardTerms:String terminology:String! expectedRevision:Int! usePortalLogo:Boolean!}
 extend type Query {officeQuotePage(offset:Int!,status:String):Answers! documentBranding:DocumentBranding! quoteDeliveries(quoteId:ID!):[QuoteDelivery!]!}
 extend type Mutation {sendQuoteDepositLink(quoteId:ID!,commandId:ID!):Boolean! sendQuote(input:SendQuoteInput!):QuoteDelivery! updateDocumentBranding(input:DocumentBrandingInput!):DocumentBranding!}`;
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
    officeQuotePage: (_:unknown,{offset,status}:{offset:number;status?:string},c:ApiContext)=>
      run(withStaffContext(c,'read-snapshot',async(db,policy)=>{
        const bound={actor:c.actor,policy}, result=[];
        const page = await listQuotes(db,bound,26,offset,status);
        for (const q of page.slice(0,25)) {
          const access=await staffQuoteContext(db,bound,q.id);
          const {quote,price}=await quoteRows(db,c.actor.tenantId,q.id);
          result.push({...q,expiresOn:quote.expiresOn,totalMinor:mayPrice(access)?price.totalMinor:null});
        }
        return {items:result,next:page.length>25 ? offset+25 : null};
      })),
    quoteDeliveries: (_p: unknown, { quoteId }: { quoteId: string }, c: ApiContext) =>
      run(withStaffContext(c,false,async(db,ctx)=>{
        const deliveries=await listQuoteDeliveries(db,ctx,quoteId);
        const times=await db.query(`SELECT d.id,d.sent_at::text AS "sentAt",a.accepted_at::text AS "approvedAt",
          (SELECT min(g.redeemed_at)::text FROM quote_message_queue m JOIN portal_grants g ON(g.tenant_id,g.id)=(m.tenant_id,m.id)
            WHERE m.tenant_id=d.tenant_id AND m.delivery_id=d.id) AS "viewedAt"
          FROM quote_deliveries d LEFT JOIN quote_acceptances a ON(a.tenant_id,a.quote_id,a.revision)=(d.tenant_id,d.quote_id,d.revision)
          WHERE d.tenant_id=$1 AND d.id=ANY($2::uuid[])`,[c.actor.tenantId,deliveries.map(d=>d.id)]);
        const byId=new Map(times.rows.map(r=>[r.id,r]));
        return deliveries.map(d=>({...d,...byId.get(d.id)}));
      }))
  },
  Mutation: {
    sendQuoteDepositLink: (_:unknown,{quoteId,commandId}:{quoteId:string;commandId:string},ctx:ApiContext)=>
      run(withStaffContext(ctx,true,(db,policy)=>sendDepositLink(db,policy,quoteId,commandId))),
    sendQuote: (_p: unknown, { input }: { input: SendQuoteInput & {message?:string} }, c: ApiContext) =>
      run(withStaffContext(c,true,async(db,ctx)=>{
        const {message,...command}=input;
        const note=message?.trim() || null;
        if(note && note.length>(input.channel==='sms'?1000:6000)) throw new GraphQLError('Shorten the customer message.');
        const previous=(await db.query('SELECT customer_message FROM quote_deliveries WHERE tenant_id=$1 AND command_id=$2',
          [c.actor.tenantId,input.commandId])).rows[0];
        const result=await sendQuote(db,ctx,command);
        if(previous && previous.customer_message!==note) throw new GraphQLError('This send command already has a different message.');
        if(!previous && note) await db.query('UPDATE quote_deliveries SET customer_message=$3 WHERE tenant_id=$1 AND id=$2',
          [c.actor.tenantId,result.id,note]);
        return result;
      })),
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
