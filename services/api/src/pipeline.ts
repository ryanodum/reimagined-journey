import { GraphQLError } from 'graphql';
import type { PoolClient } from 'pg';
import * as pipeline from '../../../packages/domains/src/pipeline.ts';
import { withStaffContext } from './staff-context.ts';
import type { ApiContext } from './staff-context.ts';
import { pipelineWorkflow } from './pipeline-workflow.ts';
const card =
  'id:ID! clientId:ID! clientName:String! requestId:ID quoteId:ID quoteRevision:Int title:String! stageId:ID! workflowStage:String! ownerId:ID valueMinor:String currency:String outcome:String lossReason:String revision:Int! ageDays:Int! lastActivityAt:String! createdAt:String! closedAt:String';
export const pipelineSchema = `
 input PipelineFilter {search:String ownerId:ID unassigned:Boolean from:String until:String stageId:ID sort:String offset:Int limit:Int}
 type PipelineMember {id:ID! name:String!}
 type PipelineStage {id:ID! label:String! systemKey:String position:Int! count:Int!}
 type PipelineCard {${card}}
 type PipelinePage {items:[PipelineCard!]! nextOffset:Int}
 type PipelineBoard {canConfigure:Boolean! configurationRevision:Int! stages:[PipelineStage!]! members:[PipelineMember!]! items:[PipelineCard!]! nextOffset:Int}
 type PipelineTask {id:ID! ownerId:ID title:String! dueAt:String completed:Boolean!}
 type PipelineHistory {id:ID! stage:String! source:String! occurredAt:String!}
 type OpportunityBrief {${card} canMove:Boolean! canAssign:Boolean! canManageTasks:Boolean! tasks:[PipelineTask!]! events:[PipelineHistory!]! recipients:[PipelineMember!]!}
 type PipelineMoney {currency:String wonMinor:String! lostMinor:String!}
 type PipelineLoss {reason:String! count:Int!}
 type PipelineOutcomes {won:Int! lost:Int! winRateBps:Int totals:[PipelineMoney!]! losses:[PipelineLoss!]!}
 type PipelineChange {id:ID! revision:Int!}
 input PipelineStageInput {id:ID label:String!}
 input ConfigurePipelineStagesInput {commandId:ID! expectedRevision:Int! stages:[PipelineStageInput!]!}
 input AssignOpportunityOwnerInput {commandId:ID! opportunityId:ID! expectedRevision:Int! ownerId:ID}
 input MoveOpportunityInput {commandId:ID! opportunityId:ID! expectedRevision:Int! stageId:ID! quoteRevision:Int contactId:ID channel:String lossReason:String customerApprovalConfirmed:Boolean}
 input UpdateOpportunityTaskInput {commandId:ID! opportunityId:ID! expectedRevision:Int! taskId:ID ownerId:ID title:String! dueAt:String completed:Boolean! remove:Boolean}
 extend type Query {pipelineAccess:Boolean! pipelineBoard(filter:PipelineFilter):PipelineBoard! filterOpportunities(filter:PipelineFilter!):PipelinePage! opportunityBrief(id:ID!):OpportunityBrief! pipelineOutcomes(filter:PipelineFilter):PipelineOutcomes!}
 extend type Mutation {configurePipelineStages(input:ConfigurePipelineStagesInput!):PipelineChange! moveOpportunity(input:MoveOpportunityInput!):PipelineChange! assignOpportunityOwner(input:AssignOpportunityOwnerInput!):PipelineChange! updateOpportunityTask(input:UpdateOpportunityTaskInput!):PipelineChange!}
`;
async function run<T>(
  ctx: ApiContext,
  write: boolean,
  fn: (db: PoolClient, p: pipeline.PipelineContext) => Promise<T>,
) {
  try {
    return await withStaffContext(ctx, write, (db, policy) => fn(db, { policy, actor: ctx.actor }));
  } catch (e) {
    if (
      e instanceof Error &&
      'code' in e &&
      ['INVALID_INPUT', 'FORBIDDEN', 'CONFLICT', 'NOT_FOUND'].includes(String(e.code))
    )
      throw new GraphQLError(e.message, { extensions: { code: e.code } });
    throw e;
  }
}
function mutate<I>(operation: (db: PoolClient, p: pipeline.PipelineContext, input: I) => Promise<unknown>) {
  return (_: unknown, args: { input: I }, ctx: ApiContext) =>
    run(ctx, true, (db, p) => operation(db, p, args.input));
}
function read<T>(operation: (db: PoolClient, p: pipeline.PipelineContext, f: pipeline.Filter) => Promise<T>) {
  return (_: unknown, args: { filter?: pipeline.Filter | null }, ctx: ApiContext) =>
    run(ctx, false, (db, p) => operation(db, p, args.filter ?? {}));
}
const iso = (value: Date | string | null) => (value == null ? null : new Date(value).toISOString());
const dates = {
  lastActivityAt: (row: { lastActivityAt: Date }) => iso(row.lastActivityAt),
  createdAt: (row: { createdAt: Date }) => iso(row.createdAt),
  closedAt: (row: { closedAt: Date | null }) => iso(row.closedAt),
};
export const pipelineResolvers = {
  Query: {
    pipelineAccess: (_: unknown, _args: unknown, ctx: ApiContext) =>
      run(ctx, false, (_db, p) => Promise.resolve(pipeline.pipelineAccess(p))),
    pipelineBoard: read(pipeline.board),
    filterOpportunities: read(pipeline.cards),
    pipelineOutcomes: read(pipeline.outcomes),
    opportunityBrief: (_: unknown, { id }: { id: string }, ctx: ApiContext) =>
      run(ctx, false, (db, p) => pipeline.brief(db, p, id)),
  },
  Mutation: {
    configurePipelineStages: mutate(pipeline.configure),
    assignOpportunityOwner: mutate(pipeline.assign),
    moveOpportunity: mutate((db, p, input: pipeline.MoveInput) =>
      pipeline.move(db, p, input, pipelineWorkflow),
    ),
    updateOpportunityTask: mutate(pipeline.task),
  },
  PipelineCard: dates,
  OpportunityBrief: dates,
  PipelineTask: { dueAt: (r: { dueAt: Date | null }) => iso(r.dueAt) },
  PipelineHistory: { occurredAt: (r: { occurredAt: Date }) => iso(r.occurredAt) },
};
