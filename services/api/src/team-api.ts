import type { PoolClient } from 'pg';
import { authorize } from '../../../packages/policy/src/index.ts';
import { withStaffContext } from './staff-context.ts';
import type { ApiContext } from './staff-context.ts';
export type { ApiContext } from './staff-context.ts';
import type { IdentityPrincipal } from '../../../packages/domains/src/identity.ts';
import { assignTeamRole, deactivateTeamMember, getRegionalSettings, listTeamMembers, reactivateTeamMember,
  setMemberPermission, TeamError, updateRegionalSettings } from '../../../packages/domains/src/team.ts';

export const typeDefs = `
  type Viewer { sessionId: ID!, memberId: ID!, identityId: ID!, tenantId: ID!, roleKey: String! }
  type TeamMember { id: ID!, displayName: String!, role: String!, state: String!, preferredLocale: String! }
  type RegionalSettings { country: String!, currency: String!, timezone: String!, weekStart: Int!, dateFormat: String!, hourCycle: Int! }
  type PermissionSelection { memberId: ID!, capability: String!, action: String!, effect: String!, scope: String }
  input AssignTeamRoleInput { memberId: ID!, role: String!, requestId: ID! }
  input TeamStateInput { memberId: ID!, requestId: ID! }
  input MemberPermissionInput { memberId: ID!, capability: String!, action: String!, effect: String!, scope: String, requestId: ID! }
  input RegionalSettingsInput { country: String, currency: String, timezone: String, weekStart: Int, dateFormat: String, hourCycle: Int, requestId: ID! }
  type Query {
    viewer: Viewer!
    teamMembers(limit: Int, afterId: ID): [TeamMember!]!
    regionalSettings: RegionalSettings!
  }
  type Mutation {
    assignTeamRole(input: AssignTeamRoleInput!): TeamMember!
    deactivateTeamMember(input: TeamStateInput!): TeamMember!
    reactivateTeamMember(input: TeamStateInput!): TeamMember!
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
    viewer: (_:unknown,_args:unknown,ctx:ApiContext) => ctx.actor,
    teamMembers: permitted({feature:'OPS124',write:false,inputs:['limit','afterId'],fields:teamFields},listTeamMembers),
    regionalSettings: permitted({feature:'OPS124',write:false,inputs:[],fields:regionalFields},getRegionalSettings)
  },
  Mutation: {
    assignTeamRole: permitted({...teamWrite,inputs:[...teamWrite.inputs,'role']},assignTeamRole),
    deactivateTeamMember: permitted(teamWrite,deactivateTeamMember),
    reactivateTeamMember: permitted(teamWrite,reactivateTeamMember),
    setMemberPermission: permitted({feature:'OPS123',write:true,inputs:[...permissionFields,'requestId'],fields:permissionFields},setMemberPermission),
    updateRegionalSettings: permitted({feature:'GAP-005',write:true,inputs:[...regionalFields,'requestId'],fields:regionalFields},updateRegionalSettings)
  }
};
