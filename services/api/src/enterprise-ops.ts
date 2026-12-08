import type {FastifyInstance,FastifyRequest} from 'fastify';
import {withStaffContext,type ApiContext} from './staff-context.ts';
import * as projects from '../../../packages/domains/src/commercial-projects.ts';
import * as qa from '../../../packages/domains/src/call-qa.ts';
import * as stock from '../../../packages/domains/src/replenishment.ts';
import { staffOperation } from './change-orders.ts';

export function registerProjectDownloads(
  app: FastifyInstance,
  session: (req: FastifyRequest) => Promise<ApiContext>,
) {
  for (const [kind, render] of [
    ['aia', projects.renderAiaG702G703Pdf],
    ['lien', projects.renderLienWaiverPdf],
  ] as const) {
    app.get<{ Params: { id: string } }>('/v1/projects/' + kind + '/:id/pdf', async (req, reply) => {
      const ctx = await session(req);
      const pdf = await withStaffContext(ctx, false, (db, policy) =>
        render(db, { actor: ctx.actor, policy }, req.params.id),
      );
      return reply
        .type('application/pdf')
        .header('cache-control', 'private, no-store')
        .header('content-disposition', 'attachment; filename="' + kind + '.pdf"')
        .send(pdf);
    });
  }
}
export const enterpriseOpsSchema = `
  type CommercialProject {
    id:ID!, projectNumber:String!, businessUnitId:ID, name:String!, description:String, clientId:ID!, propertyId:ID, status:String!,
    currency:String!, contractValueMinor:String!, retainageBps:Int!, startOn:String, targetEndOn:String, phases:[CommercialProjectPhase!]!
  }
  type CommercialProjectPhase {jobId:ID!, phaseName:String!, phasePosition:Int!, budgetMinor:String!}
  type CommercialWip {
    projectId:ID!, currency:String!, revisedContractMinor:String!, estimatedCostMinor:String!, actualCostMinor:String!,
    percentCompleteBps:Int!, earnedRevenueMinor:String!, billedToDateMinor:String!, underbillingMinor:String!, overbillingMinor:String!, retainageHeldMinor:String!
  }
  type CommercialBillingReceipt {id:ID!, number:String!, totalMinor:String!, retainageEntryId:ID}
  type CommercialInvoice {id:ID!, number:String!, totalMinor:String!, isRelease:Boolean!,hasSov:Boolean!}
  type CommercialRetainage {id:ID!, sourceInvoiceId:ID!, number:String!, retainedMinor:String!, releasedMinor:String!, heldMinor:String!, status:String!}
  type LienDelivery {contactId:ID!, name:String!, deliveredAt:String!}
  type CommercialLienWaiver {signedByMemberId:ID, deliveries:[LienDelivery!]!, id:ID!, projectId:ID!, invoiceId:ID, waiverKind:String!, throughDate:String!, amountMinor:String!,
    currency:String!, status:String!, signedByName:String, signedAt:String, signatureData:String}
  input SovLineInput {commandId:ID!,projectId:ID!,id:ID,position:Int!,code:String!,description:String!,scheduled:String!,percentBps:Int!,stored:String!}
  input DeleteSovInput {commandId:ID!,projectId:ID!,id:ID!}
  input SendLienInput {commandId:ID!,waiverId:ID!,contactId:ID!}
  extend type Query {sovWorkspace(input:CommercialProjectKey!):Answers!}
  extend type Mutation {saveSovLine(input:SovLineInput!):WaveRecord!,deleteSovLine(input:DeleteSovInput!):WaveRecord!,sendLienWaiver(input:SendLienInput!):WaveRecord!}
  input CommercialProjectKey {projectId:ID!}
  input CommercialProjectInput {businessUnitId:ID, commandId:ID!, projectNumber:String!, clientId:ID!, propertyId:ID, name:String!, description:String, status:String,
    currency:String!, contractValueMinor:String!, retainageBps:Int, startOn:String, targetEndOn:String}
  input CommercialProjectUpdate {businessUnitId:ID, commandId:ID!, projectId:ID!, name:String, description:String, status:String,
    contractValueMinor:String, retainageBps:Int, startOn:String, targetEndOn:String}
  input CommercialPhaseInput {commandId:ID!, projectId:ID!, jobId:ID!, phaseName:String!, phasePosition:Int, budgetMinor:String}
  input ProjectProgressInput {commandId:ID!, projectId:ID!, useSov:Boolean, amountMinor:String, issuedOn:String!, dueOn:String!}
  input ProjectReleaseInput {commandId:ID!, projectId:ID!, retainageEntryId:ID!, amountMinor:String!, issuedOn:String!, dueOn:String!}
  input ProjectWaiverInput {commandId:ID!, projectId:ID!, invoiceId:ID, waiverKind:String!, throughDate:String!, amountMinor:String!}
  input ProjectWaiverSignature {commandId:ID!, waiverId:ID!, signedByName:String!, signatureData:String!}

  type CallQaScorecard {id:ID!, callId:ID!, hasRecording:Boolean!, agentMemberId:ID, agentName:String, reviewerMemberId:ID, disposition:String!,
    unbookedReason:String, score:Int, criteriaScores:Answers!, coachingNotes:String, bookedJobId:ID}
  type CallQaReason {reason:String!, count:Int!}
  type CallQaAgent {agentMemberId:ID, agentName:String, booked:Int!, unbooked:Int!, followUp:Int!, bookingRate:Float, averageScore:Float, unbookedReasons:[CallQaReason!]!}
  input CallQaRange {fromDay:String, toDay:String, callId:ID}
  input CallQaInput {commandId:ID!, callId:ID!, agentMemberId:ID, disposition:String!, unbookedReason:String, score:Int,
    criteriaScores:Answers, coachingNotes:String, bookedJobId:ID}

  type ReplenishmentRun {id:ID!, runNumber:String!, status:String!, warehouseLocationId:ID!, warehouseName:String!, lines:[ReplenishmentLine!]!}
  type ReplenishmentLine {id:ID!, targetLocationId:ID!, targetName:String!, catalogItemId:ID!, itemName:String!, actionKind:String!,
    onHandSnapshot:String!, reorderPointSnapshot:String!, suggestedQuantity:String!, approvedQuantity:String!, vendorId:ID, purchaseOrderId:ID}
  input GenerateReplenishmentInput {commandId:ID!, warehouseLocationId:ID!, defaultVendorId:ID}
  input ReplenishmentLineApproval {lineId:ID!, approvedQuantity:String!, vendorId:ID}
  input ApproveReplenishmentInput {commandId:ID!, runId:ID!, defaultVendorId:ID, lines:[ReplenishmentLineApproval!]}
  input ReplenishmentRunAction {commandId:ID!, runId:ID!}

  extend type Query {
    listCommercialProjects:[CommercialProject!]!, projectWipReport(input:CommercialProjectKey!):CommercialWip!,
    listProjectInvoices(input:CommercialProjectKey!):[CommercialInvoice!]!,
    listProjectRetainage(input:CommercialProjectKey!):[CommercialRetainage!]!, listProjectLienWaivers(input:CommercialProjectKey!):[CommercialLienWaiver!]!,
    listCallQaScorecards(input:CallQaRange):[CallQaScorecard!]!, callQaLeaderboard(input:CallQaRange!):[CallQaAgent!]!, listReplenishmentRuns:[ReplenishmentRun!]!
  }
  extend type Mutation {
    createCommercialProject(input:CommercialProjectInput!):WaveRecord!, updateCommercialProject(input:CommercialProjectUpdate!):WaveRecord!,
    linkProjectJob(input:CommercialPhaseInput!):WaveRecord!, issueProjectProgressInvoice(input:ProjectProgressInput!):CommercialBillingReceipt!,
    releaseProjectRetainage(input:ProjectReleaseInput!):CommercialBillingReceipt!, createProjectLienWaiver(input:ProjectWaiverInput!):WaveRecord!,
    signProjectLienWaiver(input:ProjectWaiverSignature!):WaveRecord!, saveCallQaScorecard(input:CallQaInput!):WaveRecord!,
    generateReplenishmentRun(input:GenerateReplenishmentInput!):WaveRecord!, approveReplenishmentRun(input:ApproveReplenishmentInput!):WaveRecord!,
    fulfillReplenishmentRun(input:ReplenishmentRunAction!):WaveRecord!, cancelReplenishmentRun(input:ReplenishmentRunAction!):WaveRecord!
  }
`;

export const enterpriseOpsResolvers = {
  Query: {
    sovWorkspace: staffOperation(false, projects.sovWorkspace),
    listCommercialProjects: staffOperation(false, projects.listCommercialProjects),
    listProjectInvoices: staffOperation(false, projects.listProjectInvoices),
    projectWipReport: staffOperation(false, projects.projectWipReport),
    listProjectRetainage: staffOperation(false, projects.listProjectRetainage),
    listProjectLienWaivers: staffOperation(false, projects.listProjectLienWaivers),
    listCallQaScorecards: staffOperation(false, qa.listCallQaScorecards),
    callQaLeaderboard: staffOperation(false, qa.callQaLeaderboard),
    listReplenishmentRuns: staffOperation(false, stock.listReplenishmentRuns),
  },
  Mutation: {
    saveSovLine: staffOperation(true, projects.saveSovLine),
    deleteSovLine: staffOperation(true, projects.deleteSovLine),
    sendLienWaiver: staffOperation(true, projects.sendLienWaiver),
    createCommercialProject: staffOperation(true, projects.createCommercialProject),
    updateCommercialProject: staffOperation(true, projects.updateCommercialProject),
    linkProjectJob: staffOperation(true, projects.linkProjectJob),
    issueProjectProgressInvoice: staffOperation(true, projects.issueProjectProgressInvoice),
    releaseProjectRetainage: staffOperation(true, projects.releaseProjectRetainage),
    createProjectLienWaiver: staffOperation(true, projects.createProjectLienWaiver),
    signProjectLienWaiver: staffOperation(true, projects.signProjectLienWaiver),
    saveCallQaScorecard: staffOperation(true, qa.saveCallQaScorecard),
    generateReplenishmentRun: staffOperation(true, stock.generateReplenishmentRun),
    approveReplenishmentRun: staffOperation(true, stock.approveReplenishmentRun),
    fulfillReplenishmentRun: staffOperation(true, stock.fulfillReplenishmentRun),
    cancelReplenishmentRun: staffOperation(true, stock.cancelReplenishmentRun),
  },
};
