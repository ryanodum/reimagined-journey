import type { Pool, PoolClient } from 'pg';
import type { FastifyInstance } from 'fastify';
import type { ApiContext } from './staff-context.ts';
import { WorkError, type WorkContext } from '../../../packages/domains/src/workforce-access.ts';
import { ProviderError } from '../../../packages/connectors/src/partner-rails.ts';
import {
  roofWorkspace,
  roofReportFile,
  estimateRoofReport,
  orderEagleviewReport,
  reconcileEagleviewOrder,
} from '../../../packages/domains/src/roof-orders.ts';
import {
  receiveResponsibid,
  rotateResponsibidFeed,
  simulateResponsibid,
  importResponsiBidProposal,
  responsibilityWorkspace,
  syncResponsibidContact,
} from '../../../packages/domains/src/responsibid.ts';
export const propertyBidSchema = `
 input RoofEstimateInput{commandId:ID!,propertyId:ID!,revision:Int!,product:Int!,delivery:Int!}
 input RoofOrderInput{commandId:ID!,estimateId:ID!,maxChargeMinor:String!,acceptCharge:Boolean!}
 input RoofReconcileInput{commandId:ID!,id:ID!,report:String!}
 input TransferBidInput{commandId:ID!,bidId:ID!,revision:Int!,propertyId:ID!,contactId:ID!,memberId:ID,acceptContactSync:Boolean!}
 input BidContactInput{commandId:ID!,bidId:ID!,version:Int!,direction:String!}
 extend type Query{eagleviewProperty(propertyId:ID!):Answers!,eagleviewReportFile(orderId:ID!):Answers!,responsibidWorkspace:Answers!}
 extend type Mutation{estimateRoofReport(input:RoofEstimateInput!):Answers!,orderEagleviewReport(input:RoofOrderInput!):Answers!,reconcileEagleviewOrder(input:RoofReconcileInput!):Answers!,rotateResponsibidFeed:Answers!,simulateResponsibidBid(proposal:Answers!):Answers!,importResponsiBidProposal(input:TransferBidInput!):Answers!,syncResponsibidContact(input:BidContactInput!):Answers!}
`;
type Staff = <T>(
  ctx: ApiContext,
  write: boolean,
  fn: (db: PoolClient, c: WorkContext) => Promise<T>
) => Promise<T>;
export function propertyBidResolvers(staff: Staff) {
  function command<I, T>(f: (db: PoolClient, c: WorkContext, i: I) => Promise<T>) {
    return (_: unknown, a: { input: I }, c: ApiContext) => staff(c, true, (db, v) => f(db, v, a.input));
  }
  return {
    Query: {
      eagleviewReportFile: (_: unknown, a: { orderId: string }, c: ApiContext) =>
        staff(c, false, (db, v) => roofReportFile(db, v, a.orderId)),
      eagleviewProperty: (_: unknown, a: { propertyId: string }, c: ApiContext) =>
        staff(c, false, (db, v) => roofWorkspace(db, v, a.propertyId)),
      responsibidWorkspace: (_: unknown, _a: unknown, c: ApiContext) =>
        staff(c, false, responsibilityWorkspace),
    },
    Mutation: {
      estimateRoofReport: command(estimateRoofReport),
      orderEagleviewReport: command(orderEagleviewReport),
      reconcileEagleviewOrder: command(reconcileEagleviewOrder),
      rotateResponsibidFeed: (_: unknown, _a: unknown, c: ApiContext) => staff(c, true, rotateResponsibidFeed),
      simulateResponsibidBid: (_: unknown, a: { proposal: unknown }, c: ApiContext) =>
        staff(c, true, (db, v) => simulateResponsibid(db, v, a.proposal)),
      importResponsiBidProposal: command(importResponsiBidProposal),
      syncResponsibidContact: command(syncResponsibidContact),
    },
  };
}
export function registerResponsibid(app: FastifyInstance, pool: Pool) {
  app.post<{ Params: { tenant: string; connection: string; token: string } }>(
    '/v1/responsibid/bids/:tenant/:connection/:token',
    { bodyLimit: 250000, logLevel: 'silent' },
    async (req, reply) => {
      try {
        return await receiveResponsibid(
          pool,
          req.params.tenant,
          req.params.connection,
          req.params.token,
          req.body
        );
      } catch (e) {
        if (e instanceof WorkError || e instanceof ProviderError)
          return reply
            .code(
              e instanceof WorkError && e.code === 'FORBIDDEN'
                ? 403
                : e instanceof WorkError && e.code === 'CONFLICT'
                  ? 409
                  : 400
            )
            .send({ error: e.message });
        throw e;
      }
    }
  );
}
