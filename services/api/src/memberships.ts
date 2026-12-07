import {authorizeNamed} from '../../../packages/policy/src/index.ts';
import * as m from '../../../packages/domains/src/memberships.ts';
import { staffOperation } from './change-orders.ts';
import type { ApiContext } from './staff-context.ts';
const terms =
  'code:String!,name:String!,description:String,renewalPeriod:String!,benefitPeriod:String,currency:String!,feeMinor:String!,discountMode:String,discountBps:Int,discountFixedMinor:String,discountCategoryId:ID,priorityBooking:Boolean';
export const membershipsSchema = `
  type MembershipChoice {id:ID!,name:String!}
  type MembershipChoices {currency:String!,services:[MembershipChoice!]!,categories:[MembershipChoice!]!,equipment:[MembershipChoice!]!,methods:[MembershipChoice!]!}
  type MembershipBenefit {id:ID!,serviceId:ID!,serviceName:String,includedQuantity:String!,remainingQuantity:String,discountBps:Int!}
  type MembershipOffer {id:ID!,revision:Int!,active:Boolean!,${terms},benefits:[MembershipBenefit!]!}
  type MembershipCycle {id:ID!,cycleDate:String!,status:String!,amountMinor:String!}
  type MembershipReminder {id:ID!,benefitId:ID!,dueOn:String!,status:String!}
  type ClientMembership {currency:String!,discountCategoryName:String,id:ID!,offerId:ID!,name:String!,description:String,state:String!,startsOn:String!,renewsOn:String!,autoCharge:Boolean!,
    autoRenew:Boolean!,priorityBooking:Boolean!,discountMode:String!,discountBps:Int!,discountFixedMinor:String!,discountCategoryId:ID,
    equipmentIds:[ID!]!,benefits:[MembershipBenefit!]!,billingCycles:[MembershipCycle!]!,reminders:[MembershipReminder!]!}
  input MembershipOfferInput {requestId:ID!,${terms}}
  input UpdateMembershipOfferInput {requestId:ID!,offerId:ID!,${terms}}
  input MembershipBenefitInput {offerId:ID!,serviceId:ID!,includedQuantity:String!,discountBps:Int}
  input EnrollMembershipInput {requestId:ID!,clientId:ID!,offerId:ID!,startsOn:String!,billInitialTerm:Boolean,autoCharge:Boolean,autoRenew:Boolean,paymentMethodId:ID,equipmentIds:[ID!]}
  input MembershipEquipmentInput {membershipId:ID!,equipmentId:ID!}
  input MembershipStateInput {requestId:ID!,membershipId:ID!,reason:String}
  input ArchiveMembershipInput {requestId:ID!,offerId:ID!}
  input RecoverMembershipInput {membershipId:ID!,paymentMethodId:ID!}
  input RedeemMembershipBenefitInput {visitId:ID!,benefitId:ID!}
  input BillMembershipInput {membershipId:ID!,cycleDate:String!}
  type MembershipEnrollment {id:ID!,clientId:ID!,clientName:String!,name:String!,state:String!,autoRenew:Boolean!,renewsOn:String!,pastDueSince:String}
  type MembershipWorkspace {offers:[MembershipOffer!]!,enrollments:[MembershipEnrollment!]!,pastDue:[MembershipEnrollment!]!,currency:String!,mrrMinor:String!,arrMinor:String!}
  extend type Query {canEnrollMembership:Boolean!,membershipWorkspaceOverview(state:String):MembershipWorkspace!,membershipChoices(clientId:ID):MembershipChoices!,listMembershipOffers:[MembershipOffer!]!,listClientMemberships(clientId:ID!):[ClientMembership!]!}
  extend type Mutation {createMembershipOffer(input:MembershipOfferInput!):WaveRecord!,updateMembershipOffer(input:UpdateMembershipOfferInput!):WaveRecord!,
    archiveMembershipOffer(input:ArchiveMembershipInput!):WaveRecord!,upsertMembershipBenefit(input:MembershipBenefitInput!):WaveRecord!,
    enrollClientMembership(input:EnrollMembershipInput!):WaveRecord!,linkMembershipEquipment(input:MembershipEquipmentInput!):WaveRecord!,
    unlinkMembershipEquipment(input:MembershipEquipmentInput!):WaveRecord!,pauseMembership(input:MembershipStateInput!):WaveRecord!,
    resumeMembership(input:MembershipStateInput!):WaveRecord!,cancelMembership(input:MembershipStateInput!):WaveRecord!,
    recoverPastDueMembership(input:RecoverMembershipInput!):WaveRecord!,redeemMembershipBenefit(input:RedeemMembershipBenefitInput!):WaveRecord!,billMembershipCycle(input:BillMembershipInput!):WaveRecord!}
`;
export const membershipsResolvers = {
  Query: {
    canEnrollMembership:staffOperation(false,async(_db,c)=>authorizeNamed({
      ...c.policy,evidence:{...c.policy.evidence,transition:{current:'available',expected:'available',permitted:true}}
    },'editMemberships',{featureId:'OPS001',operation:'write',surface:'api',target:{id:c.actor.tenantId,tenantId:c.actor.tenantId}}).allowed),
    membershipWorkspaceOverview: (_:unknown,args:{state?:string},ctx:ApiContext) =>
      staffOperation(false,m.membershipWorkspaceOverview)(_,{input:args},ctx),
    listMembershipOffers: staffOperation(false, m.listMembershipOffers),
    membershipChoices: (_: unknown, { clientId }: { clientId: string }, ctx: ApiContext) =>
      staffOperation(false, m.membershipChoices)(_, { input: clientId }, ctx),
    listClientMemberships: (_: unknown, { clientId }: { clientId: string }, ctx: ApiContext) =>
      staffOperation(false, m.listClientMemberships)(_, { input: clientId }, ctx),
  },
  Mutation: {
    createMembershipOffer: staffOperation(true, m.createMembershipOffer),
    updateMembershipOffer: staffOperation(true, m.updateMembershipOffer),
    archiveMembershipOffer: staffOperation(true, m.archiveMembershipOffer),
    upsertMembershipBenefit: staffOperation(true, m.upsertMembershipBenefit),
    enrollClientMembership: staffOperation(true, m.enrollClientMembership),
    linkMembershipEquipment: staffOperation(true, m.linkMembershipEquipment),
    unlinkMembershipEquipment: staffOperation(true, m.unlinkMembershipEquipment),
    pauseMembership: staffOperation(true, m.pauseMembership),
    resumeMembership: staffOperation(true, m.resumeMembership),
    cancelMembership: staffOperation(true, m.cancelMembership),
    redeemMembershipBenefit: staffOperation(
      true,
      async (db, c, i: { visitId: string; benefitId: string }) => {
        m.membershipAccess(c, 'edit');
        return m.redeemMembershipBenefit(db, c.actor.tenantId, i.visitId, i.benefitId);
      },
    ),
    recoverPastDueMembership: staffOperation(true, m.recoverPastDueMembership),
    billMembershipCycle: async (
      _: unknown,
      args: { input: { membershipId: string; cycleDate: string } },
      ctx: ApiContext,
    ) => {
      const cycle = await staffOperation(true, async (db, c, i: typeof args.input) => {
        m.membershipAccess(c, 'edit');
        return m.billMembershipCycle(db, c.actor.tenantId, i.membershipId, i.cycleDate);
      })(_, args, ctx);
      return staffOperation(true, async (db, c, id: string) => {
        m.membershipAccess(c, 'edit');
        return m.collectMembershipCycle(db, c.actor.tenantId, id);
      })(_, { input: cycle.id }, ctx);
    },
  },
};
