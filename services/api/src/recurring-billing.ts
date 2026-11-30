import { verifyTwilioDelivery } from '../../../packages/connectors/src/quote-messenger.ts';
import { recordMandateSms } from '../../../packages/domains/src/recurring-sms.ts';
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
 type RecurringBillingStatus {mandateState:String,deliveryState:String,error:String,contacts:[RecurringBillingContact!]!,cycles:[RecurringInvoiceCycle!]!}
 input RecurringMandateRequestInput {commandId:ID!,jobId:ID!,contactId:ID!,channel:String}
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
  const id = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
  app.register(async (api) => {
    api.addContentTypeParser(
      'application/x-www-form-urlencoded',
      { parseAs: 'string', bodyLimit: 65536 },
      (_r, v, cb) => cb(null, v),
    );
    api.post<{ Params: { tenant: string; id: string }; Body: string }>(
      '/webhooks/recurring/twilio/:tenant/:id',
      async (req, reply) => {
        const p = req.params,
          values = new URLSearchParams(req.body);
        if (
          !id.test(p.tenant) ||
          !id.test(p.id) ||
          !verifyTwilioDelivery(
            p.tenant,
            p.id,
            values,
            String(req.headers['x-twilio-signature'] ?? ''),
            'recurring',
          )
        )
          return reply.code(403).send();
        const status = values.get('MessageStatus'),
          reference = values.get('MessageSid');
        if (!reference || !/^SM[a-f0-9]{32}$/i.test(reference)) return reply.code(400).send();
        const state =
          status === 'delivered'
            ? 'delivered'
            : status === 'failed' || status === 'undelivered'
              ? 'failed'
              : null;
        if (!state) return reply.code(204).send();
        return reply
          .code((await recordMandateSms(pool, p.tenant, p.id, { reference, state })) ? 204 : 404)
          .send();
      },
    );
    api.post<{
      Params: { tenant: string; id: string };
      Body: { reference: string; state: 'delivered' | 'failed' };
    }>(
      '/webhooks/recurring/simulator/:tenant/:id',
      {
        schema: {
          body: {
            type: 'object',
            additionalProperties: false,
            properties: {
              reference: { type: 'string', maxLength: 100 },
              state: { enum: ['delivered', 'failed'] },
            },
            required: ['reference', 'state'],
          },
        },
      },
      async (req, reply) => {
        if (!id.test(req.params.tenant) || !id.test(req.params.id)) return reply.code(400).send();
        const ok = await recordMandateSms(pool, req.params.tenant, req.params.id, req.body, {
          stamp: String(req.headers['x-fsm-mandate-timestamp'] ?? ''),
          mac: String(req.headers['x-fsm-mandate-signature'] ?? ''),
        });
        return reply.code(ok ? 204 : 403).send();
      },
    );
  });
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
