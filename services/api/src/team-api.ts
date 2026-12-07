import type { PoolClient } from 'pg';
import { authorize } from '../../../packages/policy/src/index.ts';
import { withStaffContext } from './staff-context.ts';
import type { ApiContext } from './staff-context.ts';
export type { ApiContext } from './staff-context.ts';
import type { IdentityPrincipal } from '../../../packages/domains/src/identity.ts';
import { updateTechnicianProfile, assignTeamRole, deactivateTeamMember, getRegionalSettings, listTeamMembers, reactivateTeamMember,
  memberPermissionOptions, setMemberPermission, TeamError, updateRegionalSettings } from '../../../packages/domains/src/team.ts';

import { commercialAccount, changeCommercialAccount } from '../../../packages/domains/src/commercial.ts';
export const typeDefs = `
  type TechnicianProfile {id:ID!,technicianBio:String,avatarAssetId:ID}
  input TechnicianProfileInput {avatarBase64:String,requestId:ID!,memberId:ID!,technicianBio:String,avatarAssetId:ID}
  type Viewer { sessionId: ID!, memberId: ID!, identityId: ID!, tenantId: ID!, roleKey: String! }
  type TeamMember { id: ID!, displayName: String!, role: String!, state: String!, preferredLocale: String!,technicianBio:String,avatarAssetId:ID }
  type RegionalSettings { country: String!, currency: String!, timezone: String!, weekStart: Int!, dateFormat: String!, hourCycle: Int! }
  type MemberPermissionOption { capability:String!,action:String!,effect:String!,scope:String,presetScope:String,canAllow:Boolean! }
  type PermissionSelection { memberId: ID!, capability: String!, action: String!, effect: String!, scope: String }
  input CommercialChangeInput {requestId:ID!,expectedVersion:String!,plan:String,includedSeats:Int,extraSeats:Int,commitment:String,addon:String,enabled:Boolean,offerId:ID}
  type CommercialReceipt {version:String!}
  input AssignTeamRoleInput { memberId: ID!, role: String!, requestId: ID! }
  input TeamStateInput { memberId: ID!, requestId: ID! }
  input MemberPermissionInput { memberId: ID!, capability: String!, action: String!, effect: String!, scope: String, requestId: ID! }
  input RegionalBaseline { country: String, currency: String, timezone: String, weekStart: Int, dateFormat: String, hourCycle: Int }
  input RegionalSettingsInput { expected: RegionalBaseline, country: String, currency: String, timezone: String, weekStart: Int, dateFormat: String, hourCycle: Int, requestId: ID! }
  type Query {
    commercialAccount:Answers!
    viewer: Viewer!
    teamMembers(limit: Int, afterId: ID): [TeamMember!]!
    memberPermissionOptions(memberId:ID!):[MemberPermissionOption!]!
    regionalSettings: RegionalSettings!
  }
  type Mutation {
    changeCommercialAccount(input:CommercialChangeInput!):CommercialReceipt!
    assignTeamRole(input: AssignTeamRoleInput!): TeamMember!
    deactivateTeamMember(input: TeamStateInput!): TeamMember!
    reactivateTeamMember(input: TeamStateInput!): TeamMember!
    updateTechnicianProfile(input:TechnicianProfileInput!):TechnicianProfile!
    setMemberPermission(input: MemberPermissionInput!): PermissionSelection!
    updateRegionalSettings(input: RegionalSettingsInput!): RegionalSettings!
  }
`;

type TeamAction<I, O> = (db: PoolClient, actor: IdentityPrincipal, input: I) => Promise<O>;
const teamFields = ['id','displayName','role','state','preferredLocale'];
const regionalFields = ['country','currency','timezone','weekStart','dateFormat','hourCycle'];
const permissionFields = ['memberId','capability','action','effect','scope'];
interface Contract {
  feature: 'OPS122' | 'OPS123' | 'OPS124' | 'GAP-005';
  write: boolean;
  inputs: string[];
  fields: string[];
}
function permitted<I extends object,O>(contract: Contract, action: TeamAction<I,O>) {
  return async (_parent: unknown, args: I | {input: I}, ctx: ApiContext) => {
    const input: I = 'input' in args ? args.input : args;
    return withStaffContext(ctx, contract.write, async (db,policy) => {
      const decision = authorize(policy,{
        featureId:contract.feature,operation:contract.write?'write':'read',surface:'api',
        target:{id:ctx.actor.tenantId,tenantId:ctx.actor.tenantId,allowedInputs:contract.inputs,
          fields:Object.fromEntries(contract.fields.map(field=>[field,'internal']))},
        requestedFields:contract.fields,inputFields:Object.keys(input)
      });
      if (!decision.allowed || decision.scope!=='all' || decision.fields.length!==contract.fields.length) {
        throw new TeamError('FORBIDDEN','This operation requires account administrator access.');
      }
      return action(db,ctx.actor,input);
    });
  };
}

const teamWrite: Contract = {feature:'OPS122',write:true,inputs:['memberId','requestId'],fields:teamFields};
export const resolvers = {
  Query: {
    commercialAccount: (_:unknown,_args:unknown,ctx:ApiContext)=>withStaffContext(ctx,false,db=>commercialAccount(db,ctx.actor)),
    viewer: (_:unknown,_args:unknown,ctx:ApiContext) => ctx.actor,
    teamMembers: permitted({feature:'OPS124',write:false,inputs:['limit','afterId'],fields:[...teamFields,'technicianBio','avatarAssetId']},listTeamMembers),
    memberPermissionOptions: permitted({feature:'OPS124',write:false,inputs:['memberId'],fields:['capability','action','effect','scope','presetScope','canAllow']},memberPermissionOptions),
    regionalSettings: permitted({feature:'OPS124',write:false,inputs:[],fields:regionalFields},getRegionalSettings)
  },
  Mutation: {
    changeCommercialAccount: (_:unknown,{input}:{input:Parameters<typeof changeCommercialAccount>[2]},ctx:ApiContext)=>withStaffContext(ctx,true,db=>changeCommercialAccount(db,ctx.actor,input)),
    updateTechnicianProfile: permitted({...teamWrite,inputs:[...teamWrite.inputs,'technicianBio','avatarAssetId','avatarBase64'],fields:['id','technicianBio','avatarAssetId']},updateTechnicianProfile),
    assignTeamRole: permitted({...teamWrite,inputs:[...teamWrite.inputs,'role']},assignTeamRole),
    deactivateTeamMember: permitted(teamWrite,deactivateTeamMember),
    reactivateTeamMember: permitted(teamWrite,reactivateTeamMember),
    setMemberPermission: permitted({feature:'OPS123',write:true,inputs:[...permissionFields,'requestId'],fields:permissionFields},setMemberPermission),
    updateRegionalSettings: permitted({feature:'GAP-005',write:true,inputs:[...regionalFields,'expected','requestId'],fields:regionalFields},updateRegionalSettings)
  }
};
