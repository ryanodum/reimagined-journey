import * as commissions from '../../../packages/domains/src/commissions.ts';
import { staffOperation } from './change-orders.ts';
export const commissionsSchema = `
 type CommissionTier {minAmountMinor:String!,maxAmountMinor:String,rateBps:Int!}
 type CommissionRule {id:ID!,name:String!,mode:String!,triggerEvent:String!,appliesToMemberId:ID,appliesToRoleKey:String,appliesToCategoryId:ID,appliesToCatalogItemId:ID,flatAmountMinor:String,rateBps:Int,splitMode:String!,priority:Int!,active:Boolean!,tiers:[CommissionTier!]!}
 type CommissionEntry {id:ID!,ruleId:ID!,ruleName:String!,memberId:ID!,memberName:String!,jobName:String,invoiceNumber:String,jobId:ID,invoiceId:ID,currency:String!,commissionAmountMinor:String!,earnedOn:String!,status:String!,payPeriodId:ID,basisAmountMinor:String,calculationDetail:Answers}
 type CommissionCalculation {created:Int!}
 input CommissionTierInput {minAmountMinor:String!,maxAmountMinor:String,rateBps:Int!}
 input CommissionRuleInput {commandId:ID!,id:ID,name:String!,mode:String!,triggerEvent:String,appliesToMemberId:ID,appliesToRoleKey:String,appliesToCategoryId:ID,appliesToCatalogItemId:ID,flatAmountMinor:String,rateBps:Int,splitMode:String,priority:Int,tiers:[CommissionTierInput!]}
 input CommissionFilter {memberId:ID}
 input CommissionAction {commandId:ID!,id:ID!}
 input JobCommissionInput {commandId:ID!,jobId:ID!}
 input InvoiceCommissionInput {commandId:ID!,invoiceId:ID!}
 extend type Query {commissionRuleChoices:InventoryChoices!,listCommissionRules:[CommissionRule!]!,listCommissionEntries(input:CommissionFilter):[CommissionEntry!]!}
 extend type Mutation {saveCommissionRule(input:CommissionRuleInput!):WaveRecord!,archiveCommissionRule(input:CommissionAction!):WaveRecord!,
 calculateJobCommissions(input:JobCommissionInput!):CommissionCalculation!,calculateInvoiceCommissions(input:InvoiceCommissionInput!):CommissionCalculation!,
 approveCommissionEntry(input:CommissionAction!):WaveRecord!,voidCommissionEntry(input:CommissionAction!):WaveRecord!}`;
export const commissionsResolvers = {
  Query: {
    commissionRuleChoices: staffOperation(false, commissions.commissionRuleChoices),
    listCommissionRules: staffOperation(false, commissions.listCommissionRules),
    listCommissionEntries: staffOperation(false, commissions.listCommissionEntries),
  },
  Mutation: {
    saveCommissionRule: staffOperation(true, commissions.saveCommissionRule),
    archiveCommissionRule: staffOperation(true, commissions.archiveCommissionRule),
    calculateJobCommissions: staffOperation(true, commissions.calculateJobCommissions),
    calculateInvoiceCommissions: staffOperation(true, commissions.calculateInvoiceCommissions),
    approveCommissionEntry: staffOperation(true, commissions.approveCommissionEntry),
    voidCommissionEntry: staffOperation(true, commissions.voidCommissionEntry),
  },
};
