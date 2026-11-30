import type { FastifyInstance, FastifyRequest } from 'fastify';
import { GraphQLError } from 'graphql';
import type { Pool, PoolClient } from 'pg';
import { HubError } from '../../../packages/domains/src/client-hub.ts';
import { CrmError } from '../../../packages/domains/src/crm.ts';
import { WorkError } from '../../../packages/domains/src/workforce-access.ts';
import { getJob } from '../../../packages/domains/src/jobs.ts';
import { configureBillingSchedule } from '../../../packages/domains/src/jobs-schedules.ts';
import { crewContext, type JobContext } from '../../../packages/domains/src/jobs-access.ts';
import {
  changeHubMandate,
  listHubMandates,
  recurringBillingStatus,
  requestRecurringMandate,
  retryRecurringCharge,
} from '../../../packages/domains/src/recurring-billing.ts';
import { withStaffContext, type ApiContext } from './staff-context.ts';
export const recurringBillingSchema = `
 type RecurringResult {id:ID!,state:String!}
 type RecurringBillingContact {id:ID!,name:String!}
 type RecurringChargeAttempt {id:ID!,state:String!,lastFour:String,error:String}
 type RecurringInvoiceCycle {id:ID!,invoiceId:ID!,cycleOn:String!,number:String!,currency:String!,totalMinor:String!,outstandingMinor:String!,needsRecovery:Boolean!,recoveryReason:String,attempts:[RecurringChargeAttempt!]!}
 type RecurringBillingStatus {mandateState:String,error:String,contacts:[RecurringBillingContact!]!,cycles:[RecurringInvoiceCycle!]!}
 input RecurringMandateRequestInput {commandId:ID!,jobId:ID!,contactId:ID!}
 input RetryRecurringChargeInput {commandId:ID!,cycleId:ID!}
 extend type Query {recurringBillingStatus(jobId:ID!):RecurringBillingStatus!}
 extend type Mutation {enableRecurringCollection(input:ConfigureBillingScheduleInput!):ServiceJob!,requestPaymentMandate(input:RecurringMandateRequestInput!):RecurringResult!,requestRecurringMandate(input:RecurringMandateRequestInput!):RecurringResult!,retryRecurringCharge(input:RetryRecurringChargeInput!):RecurringResult!}`;
async function staff<T>(c: ApiContext, write: boolean, work: (db: PoolClient, b: JobContext) => Promise<T>) {
  try {
    return await withStaffContext(c, write, async (db, policy) =>
      work(db, await crewContext(db, { actor: c.actor, policy })),
    );
  } catch (e) {
    if (e instanceof CrmError || e instanceof WorkError || e instanceof HubError)
      throw new GraphQLError(e.message, { extensions: { code: e.code } });
    throw e;
  }
}
export const recurringBillingResolvers = {
  Query: {
    recurringBillingStatus: (_: unknown, { jobId }: { jobId: string }, c: ApiContext) =>
      staff(c, false, (db, b) => recurringBillingStatus(db, b, jobId)),
  },
  Mutation: {
    enableRecurringCollection: (
      _: unknown,
      { input }: { input: Parameters<typeof configureBillingSchedule>[2] },
      c: ApiContext,
    ) =>
      staff(c, true, async (db, b) => {
        const row = await configureBillingSchedule(db, b, {
          ...input,
          billing: { ...input.billing, autocollect: true },
        });
        return getJob(db, b, row.id);
      }),
    requestPaymentMandate: (
      _: unknown,
      { input }: { input: Parameters<typeof requestRecurringMandate>[2] },
      c: ApiContext,
    ) => staff(c, true, (db, b) => requestRecurringMandate(db, b, input)),
    requestRecurringMandate: (
      _: unknown,
      { input }: { input: Parameters<typeof requestRecurringMandate>[2] },
      c: ApiContext,
    ) => staff(c, true, (db, b) => requestRecurringMandate(db, b, input)),
    retryRecurringCharge: (
      _: unknown,
      { input }: { input: Parameters<typeof retryRecurringCharge>[2] },
      c: ApiContext,
    ) => staff(c, true, (db, b) => retryRecurringCharge(db, b, input)),
  },
};
function bearer(req: FastifyRequest) {
  const token = /^Bearer (hs1\.[A-Za-z0-9_.-]{1,256})$/.exec(req.headers.authorization ?? '')?.[1];
  if (!token) throw new HubError('UNAUTHORIZED', 'Verify your Client Hub link.');
  return token;
}
export function registerRecurringHubRoutes(app: FastifyInstance, pool: Pool) {
  app.get('/hub/recurring-payments', (req) => listHubMandates(pool, bearer(req)));
  app.post<{ Body: Parameters<typeof changeHubMandate>[2] }>(
    '/hub/recurring-payments/consent',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          properties: {
            requestId: { type: 'string', format: 'uuid' },
            action: { enum: ['authorize', 'withdraw'] },
            methodId: { type: 'string', format: 'uuid' },
            consent: { type: 'boolean' },
          },
          required: ['requestId', 'action'],
        },
      },
    },
    (req) => changeHubMandate(pool, bearer(req), req.body),
  );
}
