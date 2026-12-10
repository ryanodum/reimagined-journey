import { commitRequestDraft, selectDraft } from '../../../packages/domains/src/request-ai-draft.ts';
import { GraphQLError } from 'graphql';
import type { PoolClient } from 'pg';
import { withStaffContext, type ApiContext } from './staff-context.ts';
import { type FieldRecordContext } from '../../../packages/domains/src/field-records-access.ts';
import {
  requestAiAvailable,
  recentRequestAiWork,
  draftOneOff, prepareOneOff,
  draftRequestStatus,
  requestAiSetup,
  quoteAiMembers,
  setRequestAi,
  readQuoteValueAlerts,
  acknowledgeQuoteValueAlert,
  type RequestAiSettings
} from '../../../packages/domains/src/request-ai.ts';
export const requestAiSchema = `
 type RequestAiExecution{operation:String!,kind:String!,id:ID!,outcome:String!,detail:String,at:String!}
 type RequestAiOrigin{kind:String!,id:ID!,version:Int}
 type RequestAiDraft{id:ID!,quoteId:ID!,model:String!,sources:[RequestAiOrigin!]!,status:String!}
 type RequestAiConfiguration{id:ID!,revision:Int!,autoDraft:Boolean!,thresholdMinor:String,currency:String!,requestDays:Int,quoteDays:Int,notifyMembers:[ID!]!,sentOneOff:Int!,suggestActivation:Boolean!}
 type QuoteAiRecipient{id:ID!,name:String!}
 type QuoteValueNotice{id:ID!,read:Boolean!,quoteId:ID!,requestId:ID!,number:String!,threshold:String!,amount:String!,currency:String!}
 type RequestAiChange{id:ID!,revision:Int}
 input RequestAiDraftInput{commandId:ID!,requestId:ID!,templateId:ID}
 input RequestAiSettingsInput{commandId:ID!,expectedRevision:Int!,autoDraft:Boolean!,thresholdMinor:String,notifyMembers:[ID!]!,requestDays:Int,quoteDays:Int,approveChanges:Boolean!}
 extend type Query{requestAiDraftAccess:Boolean!,requestAiWork:[RequestAiExecution!]!,requestAiSetup:RequestAiConfiguration!,quoteAiRecipients:[QuoteAiRecipient!]!,myQuoteValueAlerts:[QuoteValueNotice!]!,requestAiDraftStatus(requestId:ID!):RequestAiDraft}
 extend type Mutation{draftQuoteFromRequest(input:RequestAiDraftInput!):RequestAiDraft!,configureRequestAi(input:RequestAiSettingsInput!):RequestAiChange!,markQuoteValueAlertRead(id:ID!):RequestAiChange!}
`;
async function tx<T>(
  c: ApiContext,
  write: boolean,
  work: (db: PoolClient, p: FieldRecordContext) => Promise<T>
) {
  try {
    return await withStaffContext(c, write, (db, p) =>
      work(db, { actor: c.actor, policy: { ...p, transaction: db } })
    );
  } catch (e) {
    const code = (e as { code?: string }).code;
    if (code && ['FORBIDDEN', 'CONFLICT', 'INVALID_INPUT', 'NOT_FOUND', 'QUOTA_EXCEEDED'].includes(code))
      throw new GraphQLError((e as Error).message, { extensions: { code } });
    throw e;
  }
}
export const requestAiResolvers = {
  Query: {
    requestAiDraftAccess: (_: unknown, _i: unknown, c: ApiContext) =>
      tx(c, false, (_db, p) => Promise.resolve(requestAiAvailable(p))),
    requestAiWork: (_: unknown, _i: unknown, c: ApiContext) => tx(c, false, recentRequestAiWork),
    requestAiSetup: (_: unknown, _i: unknown, c: ApiContext) => tx(c, false, requestAiSetup),
    quoteAiRecipients: (_: unknown, _i: unknown, c: ApiContext) => tx(c, false, quoteAiMembers),
    myQuoteValueAlerts: (_: unknown, _i: unknown, c: ApiContext) => tx(c, false, readQuoteValueAlerts),
    requestAiDraftStatus: (_: unknown, i: { requestId: string }, c: ApiContext) =>
      tx(c, false, (db, p) => draftRequestStatus(db, p, i.requestId))
  },
  Mutation: {
    draftQuoteFromRequest: async (_: unknown, { input }: { input: Parameters<typeof draftOneOff>[2] }, c: ApiContext) => {
      const prepared = await tx(c, true, (db, p) => prepareOneOff(db, p, input));
      if (!prepared.facts) return prepared.result;
      c.extendCommandTimeout?.();
      const outcome = await selectDraft(prepared.facts);
      return tx(c, true, (db, p) => draftOneOff(db, p, input, () =>
        commitRequestDraft(db, p, prepared.facts, outcome, 'one_off', input.commandId)));
    },
    configureRequestAi: (_: unknown, i: { input: RequestAiSettings }, c: ApiContext) =>
      tx(c, true, (db, p) => setRequestAi(db, p, i.input)),
    markQuoteValueAlertRead: (_: unknown, i: { id: string }, c: ApiContext) =>
      tx(c, true, (db, p) => acknowledgeQuoteValueAlert(db, p, i.id))
  }
};
