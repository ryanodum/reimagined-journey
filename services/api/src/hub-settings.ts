import { GraphQLError } from 'graphql';
import { HubError } from '../../../packages/domains/src/client-hub.ts';
import { IntakeError } from '../../../packages/domains/src/intake-validation.ts';
import {
  readHubSettings,
  saveHubSettings,
  listHubStaffPortraits,
  saveHubStaffPortrait
} from '../../../packages/domains/src/hub-settings.ts';
import { withStaffContext, type ApiContext } from './staff-context.ts';
export const hubSettingsSchema = `
  type HubSettings {
    revision:Int! name:String! contact:String logoId:ID showQuotes:Boolean! showInvoices:Boolean!
    showVisitTimes:Boolean! showAssignedStaff:Boolean! showReferrals:Boolean! referralMessage:String
  }
  input HubSettingsInput {
    expectedRevision:Int! name:String! contact:String logoBase64:String removeLogo:Boolean
    showQuotes:Boolean! showInvoices:Boolean! showVisitTimes:Boolean! showAssignedStaff:Boolean! showReferrals:Boolean! referralMessage:String
  }
  type HubStaffPortrait {memberId:ID! name:String! hasPhoto:Boolean! revision:Int!}
  input HubStaffPortraitInput {memberId:ID! expectedRevision:Int! image:String}
  extend type Query {hubSettings: HubSettings! hubStaffPortraits:[HubStaffPortrait!]!}
  extend type Mutation {saveHubSettings(input:HubSettingsInput!):HubSettings! saveHubStaffPortrait(input:HubStaffPortraitInput!):HubStaffPortrait!}`;
async function execute(ctx: ApiContext, input?: Parameters<typeof saveHubSettings>[2]) {
  try {
    return await withStaffContext(ctx, !!input, (db, policy) =>
      input ? saveHubSettings(db, policy, input) : readHubSettings(db, policy)
    );
  } catch (error) {
    if (error instanceof HubError || error instanceof IntakeError)
      throw new GraphQLError(error.message, { extensions: { code: error.code } });
    throw error;
  }
}
async function portraits(ctx: ApiContext, input?: Parameters<typeof saveHubStaffPortrait>[2]) {
  try {
    return await withStaffContext(ctx, !!input, async (db, policy) =>
      input ? await saveHubStaffPortrait(db, policy, input) : await listHubStaffPortraits(db, policy)
    );
  } catch (error) {
    if (error instanceof HubError || error instanceof IntakeError)
      throw new GraphQLError(error.message, { extensions: { code: error.code } });
    throw error;
  }
}
export const hubSettingsResolvers = {
  Query: {
    hubStaffPortraits: (_p: unknown, _a: unknown, ctx: ApiContext) => portraits(ctx),
    hubSettings: (_parent: unknown, _args: unknown, ctx: ApiContext) => execute(ctx)
  },
  Mutation: {
    saveHubStaffPortrait: (
      _p: unknown,
      { input }: { input: Parameters<typeof saveHubStaffPortrait>[2] },
      ctx: ApiContext
    ) => portraits(ctx, input),
    saveHubSettings: (
      _parent: unknown,
      { input }: { input: Parameters<typeof saveHubSettings>[2] },
      ctx: ApiContext
    ) => execute(ctx, input)
  }
};
