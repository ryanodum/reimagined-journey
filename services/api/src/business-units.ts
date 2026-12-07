import * as units from '../../../packages/domains/src/business-units.ts';
import * as dispatch from '../../../packages/domains/src/dispatch-pro.ts';
import { staffOperation } from './change-orders.ts';

export const businessUnitsSchema = `
  type BusinessUnit {id:ID!,code:String!,name:String!,divisionKind:String!,glClassCode:String,phoneNumberId:ID,defaultWarehouseId:ID,
    monthlyRevenueGoalMinor:String!,currency:String!,active:Boolean!}
  input BusinessUnitInput {commandId:ID!,id:ID,code:String!,name:String!,divisionKind:String,glClassCode:String,phoneNumberId:ID,
    defaultWarehouseId:ID,monthlyRevenueGoalMinor:String,currency:String,active:Boolean}
  input DivisionRecordAction {commandId:ID!,id:ID!}
  input AssignBusinessUnitInput {commandId:ID!,recordKind:String!,recordId:ID!,businessUnitId:ID,zoneLabel:String}
  input DivisionalPnlFilter {startDate:String!,endDate:String!,businessUnitId:ID}
  type DivisionalPnlRow {businessUnitId:ID!,name:String!,currency:String!,invoicedRevenueMinor:String!,collectedRevenueMinor:String!,
    materialCostMinor:String,laborCostMinor:String,expensesMinor:String,grossProfitMinor:String,grossMarginPct:Float,quoteConversionPct:Float,
    averageTicketMinor:String,monthlyRevenueGoalMinor:String,goalAttainmentPct:Float}
  type MemberSkill {id:ID!,memberId:ID!,memberName:String!,skillKey:String!,label:String!,proficiency:Int!,certificationNumber:String,expiresOn:String,verifiedBy:ID}
  input MemberSkillFilter {memberId:ID,expiresBy:String}
  input MemberSkillInput {commandId:ID!,memberId:ID!,skillKey:String!,label:String!,proficiency:Int,certificationNumber:String,expiresOn:String}
  type JobRequiredSkill {skillKey:String!,minProficiency:Int!,requireValidCertification:Boolean!}
  input RequiredSkillInput {skillKey:String!,minProficiency:Int,requireValidCertification:Boolean}
  input JobSkillsInput {commandId:ID!,jobId:ID!,skills:[RequiredSkillInput!]!}
  input JobSkillsFilter {jobId:ID!}
  type CapacityBucket {id:ID!,businessUnitId:ID!,zoneLabel:String!,dayOfWeek:Int!,windowStart:String!,windowEnd:String!,maxJobs:Int!,maxMinutes:Int!,active:Boolean!}
  input CapacityBucketInput {commandId:ID!,id:ID,businessUnitId:ID!,zoneLabel:String,dayOfWeek:Int!,windowStart:String!,windowEnd:String!,maxJobs:Int!,maxMinutes:Int!,active:Boolean}
  input CapacityBucketFilter {businessUnitId:ID}
  input CapacityAvailabilityInput {businessUnitId:ID!,date:String!,zoneLabel:String,durationMinutes:Int!,jobId:ID}
  type CapacityAvailability {bucketId:ID!,windowStart:String!,windowEnd:String!,bookedJobs:Int!,bookedMinutes:Int!,
    availableJobs:Int!,availableMinutes:Int!,utilizationPct:Float!,bookable:Boolean!}
  input DispatchAssignmentInput {jobId:ID!,visitId:ID,targetDay:String!,windowStart:String,windowEnd:String}
  type DispatchScore {businessUnit:Float!,closingRate:Float!,averageTicket:Float!,proximity:Float!,workload:Float!}
  type DispatchCandidate {memberId:ID!,memberName:String!,eligible:Boolean!,reasons:[String!]!,score:Float,breakdown:DispatchScore!,driveMinutes:Int,
    closingRatePct:Float,averageTicketMinor:String,remainingMinutes:Int!}
  input BusinessUnitRecordFilter {kind:String!,recordId:ID,search:String}
  type BusinessUnitRecordChoice {id:ID!,name:String!,businessUnitId:ID}
  type DispatchChoice {id:ID!,name:String!}
  type DispatchVisitChoice {id:ID!,jobId:ID!,itemId:ID!,version:Int!,day:String,title:String!,directMemberIds:[ID!]!}
  type DispatchProChoices {visits:[DispatchVisitChoice!]!,members:[DispatchChoice!]!,jobs:[DispatchChoice!]!}
  extend type Query {
    businessUnitRecords(input:BusinessUnitRecordFilter!):[BusinessUnitRecordChoice!]!
    listBusinessUnits:[BusinessUnit!]!
    divisionalPnlReport(input:DivisionalPnlFilter!):[DivisionalPnlRow!]!
    dispatchProChoices:DispatchProChoices!
    listMemberSkills(input:MemberSkillFilter):[MemberSkill!]!
    listJobRequiredSkills(input:JobSkillsFilter!):[JobRequiredSkill!]!
    listCapacityBuckets(input:CapacityBucketFilter):[CapacityBucket!]!
    evaluateCapacityAvailability(input:CapacityAvailabilityInput!):[CapacityAvailability!]!
    recommendDispatchAssignments(input:DispatchAssignmentInput!):[DispatchCandidate!]!
  }
  extend type Mutation {
    saveBusinessUnit(input:BusinessUnitInput!):WaveRecord!
    archiveBusinessUnit(input:DivisionRecordAction!):WaveRecord!
    assignRecordBusinessUnit(input:AssignBusinessUnitInput!):WaveRecord!
    upsertMemberSkill(input:MemberSkillInput!):WaveRecord!
    removeMemberSkill(input:DivisionRecordAction!):WaveRecord!
    setJobRequiredSkills(input:JobSkillsInput!):WaveRecord!
    saveCapacityBucket(input:CapacityBucketInput!):WaveRecord!
  }`;
export const businessUnitsResolvers = {
  Query: {
    businessUnitRecords: staffOperation(false, units.businessUnitRecords),
    listBusinessUnits: staffOperation(false, units.listBusinessUnits),
    divisionalPnlReport: staffOperation(false, units.divisionalPnlReport),
    dispatchProChoices: staffOperation(false, dispatch.dispatchProChoices),
    listMemberSkills: staffOperation(false, dispatch.listMemberSkills),
    listJobRequiredSkills: staffOperation(false, dispatch.listJobRequiredSkills),
    listCapacityBuckets: staffOperation(false, dispatch.listCapacityBuckets),
    evaluateCapacityAvailability: staffOperation(false, dispatch.evaluateCapacityAvailability),
    recommendDispatchAssignments: staffOperation(false, dispatch.recommendDispatchAssignments),
  },
  Mutation: {
    saveBusinessUnit: staffOperation(true, units.saveBusinessUnit),
    archiveBusinessUnit: staffOperation(true, units.archiveBusinessUnit),
    assignRecordBusinessUnit: staffOperation(true, units.assignRecordBusinessUnit),
    upsertMemberSkill: staffOperation(true, dispatch.upsertMemberSkill),
    removeMemberSkill: staffOperation(true, dispatch.removeMemberSkill),
    setJobRequiredSkills: staffOperation(true, dispatch.setJobRequiredSkills),
    saveCapacityBucket: staffOperation(true, dispatch.saveCapacityBucket),
  },
};
