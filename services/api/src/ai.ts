import { assistantTextRail } from '../../../packages/connectors/src/assistant-llm.ts';
import { AiQuotaError, recordAiUsageLog } from '../../../packages/domains/src/ai-metering.ts';
import { GraphQLError } from 'graphql';
import type { PoolClient } from 'pg';
import { withStaffContext, type ApiContext } from './staff-context.ts';
import type { TrustedPolicyContext } from '../../../packages/policy/src/index.ts';
import * as a from '../../../packages/domains/src/staff-assistant.ts';
import { VoiceError } from '../../../packages/domains/src/receptionist-core.ts';
import { CrmError } from '../../../packages/domains/src/crm.ts';
import { DeveloperError } from '../../../packages/domains/src/developer-oauth.ts';
export const aiSchema = `
 input AssistantQuestion{prompt:String!,kind:String,search:String,sessionId:ID,visibleIds:[ID!]}
 input SupportSpeechInput{deviceId:ID!,prompt:String!,sessionId:ID}
 input VoiceProposal{deviceId:ID!,operation:String!,arguments:Answers!}
 input VoiceConfirmation{deviceId:ID!,previewId:ID!,confirm:Boolean!}
 extend type Query{contextualBusinessInsights(input:AssistantQuestion!):Answers!,deletedRecords:Answers!}
 extend type Mutation{openSupportVoice(input:SupportSpeechInput!):Answers!,askBusinessAssistant(input:AssistantQuestion!):Answers!,askProductSupport(input:AssistantQuestion!):Answers!,requestBusinessCoaching(input:AssistantQuestion!):Answers!,previewMobileVoiceCommand(input:VoiceProposal!):Answers!,executeMobileVoiceCommand(input:VoiceConfirmation!):Answers!,createDraftNote(body:String!):Answers!,deleteDraftNote(id:ID!):Boolean!}
`;
function run<T>(c: ApiContext, write: boolean, fn: (db: PoolClient, p: TrustedPolicyContext) => Promise<T>) {
  return withStaffContext(c, write, (db, p) => fn(db, { ...p, transaction: db })).catch((e) => {
    if (e instanceof AiQuotaError || e instanceof DeveloperError || e instanceof VoiceError || e instanceof CrmError)
      throw new GraphQLError(e.message, { extensions: { code: e.code.toUpperCase() } });
    throw e;
  });
}
type Question = Parameters<typeof a.prepareAnswer>[3];
type Purpose = Parameters<typeof a.prepareAnswer>[4];
async function answer(c: ApiContext, input: Question, mode: Purpose, deviceId?: string) {
  const prepared = await run(c, true, (db, p) => a.prepareAnswer(db, p, c.actor, input, mode, deviceId));
  c.extendCommandTimeout?.();
  const result = await assistantTextRail(prepared.model).complete(prepared.completionInput);
  recordAiUsageLog({ tenantId: c.actor.tenantId, purpose: mode, model: result.model, ...result.usage });
  return run(c, true, (db, p) => a.commitAnswer(db, p, c.actor, prepared, result));
}
const ask = (mode: Purpose) => (_: unknown, { input }: { input: Question }, c: ApiContext) =>
  answer(c, input, mode);
export const aiResolvers = {
  Query: {
    contextualBusinessInsights: ask('summary'),
    deletedRecords: (_: unknown, _v: unknown, c: ApiContext) => run(c, false, a.deletions),
  },
  Mutation: {
    openSupportVoice: (
      _: unknown,
      { input }: { input: { deviceId: string; prompt: string; sessionId?: string } },
      c: ApiContext,
    ) => answer(c, input, 'support', input.deviceId),
    askBusinessAssistant: ask('business'),
    askProductSupport: ask('support'),
    requestBusinessCoaching: ask('coaching'),
    previewMobileVoiceCommand: (
      _: unknown,
      { input }: { input: Parameters<typeof a.previewCommand>[2] },
      c: ApiContext,
    ) => run(c, true, (db, p) => a.previewCommand(db, p, input)),
    executeMobileVoiceCommand: (
      _: unknown,
      { input }: { input: Parameters<typeof a.confirmCommand>[3] },
      c: ApiContext,
    ) => run(c, true, (db, p) => a.confirmCommand(db, p, c.actor, input)),
    createDraftNote: (_: unknown, { body }: { body: string }, c: ApiContext) =>
      run(c, true, (db, p) => a.draftNote(db, p, { body })),
    deleteDraftNote: (_: unknown, { id }: { id: string }, c: ApiContext) =>
      run(c, true, (db, p) => a.deleteDraftNote(db, p, id)),
  },
};
