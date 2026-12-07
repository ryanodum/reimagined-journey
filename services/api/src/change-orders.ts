import * as orders from '../../../packages/domains/src/change-orders.ts';
import { withStaffContext, type ApiContext } from './staff-context.ts';
import type { PoolClient } from 'pg';
import type { JobContext } from '../../../packages/domains/src/jobs-access.ts';
import { GraphQLError } from 'graphql';
import { WorkError } from '../../../packages/domains/src/workforce-access.ts';
import { CrmError } from '../../../packages/domains/src/crm.ts';
export function staffOperation<I, R>(
  write: boolean,
  fn: (db: PoolClient, c: JobContext, i: I) => Promise<R>,
) {
  return async (_: unknown, { input }: { input: I }, ctx: ApiContext) => {
    try {
      return await withStaffContext(ctx, write, (db, policy) => fn(db, { actor: ctx.actor, policy }, input));
    } catch (e) {
      if (e instanceof CrmError || e instanceof WorkError)
        throw new GraphQLError(e.message, { extensions: { code: e.code } });
      throw e;
    }
  };
}
export const changeOrdersSchema = `
  type WaveRecord {id:ID!,state:String,status:String,notificationSent:Boolean,deliveryStatus:String,warning:String}
  type ChangeOrderLine {action:String!,targetJobLineId:ID,catalogItemId:ID,description:String!,quantity:String!,unitPriceMinor:String!,taxCode:String!}
  type JobChangeOrder {id:ID!,jobId:ID!,number:String!,version:Int!,title:String!,scopeSummary:String!,status:String!,currency:String!,
    subtotalDeltaMinor:String!,taxDeltaMinor:String!,totalDeltaMinor:String!,approvedByName:String,approvalChannel:String,lines:[ChangeOrderLine!]!}
  input ChangeOrderLineInput {action:String!,targetJobLineId:ID,catalogItemId:ID,description:String!,quantity:String!,unitPriceMinor:String!,unitCostMinor:String,taxCode:String}
  input CreateJobChangeOrderInput {requestId:ID!,jobId:ID!,title:String!,scopeSummary:String!,lines:[ChangeOrderLineInput!]!}
  input ChangeOrderActionInput {requestId:ID!,jobId:ID!,changeOrderId:ID!,name:String,signature:String,consent:Boolean,reason:String}
  extend type Query {listJobChangeOrders(jobId:ID!):[JobChangeOrder!]!}
  extend type Mutation {createJobChangeOrder(input:CreateJobChangeOrderInput!):WaveRecord!,
    sendJobChangeOrder(input:ChangeOrderActionInput!):WaveRecord!,approveJobChangeOrder(input:ChangeOrderActionInput!):WaveRecord!,
    declineJobChangeOrder(input:ChangeOrderActionInput!):WaveRecord!,voidJobChangeOrder(input:ChangeOrderActionInput!):WaveRecord!}
`;
export const changeOrdersResolvers = {
  Query: {
    listJobChangeOrders: (_: unknown, { jobId }: { jobId: string }, ctx: ApiContext) =>
      staffOperation(false, orders.listJobChangeOrders)(_, { input: jobId }, ctx),
  },
  Mutation: {
    createJobChangeOrder: staffOperation(true, orders.createJobChangeOrder),
    sendJobChangeOrder: staffOperation(true, orders.sendJobChangeOrder),
    approveJobChangeOrder: staffOperation(true, orders.approveJobChangeOrder),
    declineJobChangeOrder: staffOperation(true, orders.declineJobChangeOrder),
    voidJobChangeOrder: staffOperation(true, orders.voidJobChangeOrder),
  },
};
