import { withStaffContext, type ApiContext } from './staff-context.ts';
import {
  automationAccess,
  publish,
  rules,
  type Rule,
  type AutoFeature
} from '../../../packages/domains/src/automations.ts';
import { TeamError } from '../../../packages/domains/src/team.ts';
export const automationSchema = `
 input AutomationCondition{field:String!,comparison:String!,operand:String!}
 input AutomationAction{action:String!,tag:String,subject:String,body:String,payload:Answers}
 input AutomationRule{stableKey:ID!,expectedVersion:Int!,name:String!,objectKind:String!,trigger:String!,days:Int!,delayDirection:String,localHour:Int,enabled:Boolean!,conditions:[AutomationCondition!]!,actions:[AutomationAction!]!}
 type AutomationRevision{stableKey:ID!,version:Int!,id:ID!}
 extend type Query{automationWorkspace:Answers! automationAvailable:Boolean!}
 extend type Mutation{publishAutomation(input:AutomationRule!):AutomationRevision!,setAutomationSchedule(stableKey:ID!,expectedVersion:Int!,days:Int!,localHour:Int):AutomationRevision!,setAutomationConditions(stableKey:ID!,expectedVersion:Int!,conditions:[AutomationCondition!]!):AutomationRevision!,setAutomationActions(stableKey:ID!,expectedVersion:Int!,actions:[AutomationAction!]!):AutomationRevision!}
`;
type Revision = Pick<Rule, 'stableKey' | 'expectedVersion'> & Partial<Rule>;
function revise(feature: AutoFeature) {
  return (_: unknown, input: Revision, ctx: ApiContext) =>
    withStaffContext(ctx, true, async (db, p) => {
      automationAccess(p, feature);
      const existing = (await rules(db, p.account.id, input.stableKey))[0];
      if (!existing) throw new TeamError('NOT_FOUND', 'The requested automation was not found.');
      return publish(db, p.account.id, ctx.actor.memberId, { ...existing, ...input });
    });
}
export const automationResolvers = {
  Query: {
    automationAvailable: (_: unknown, __: unknown, ctx: ApiContext) =>
      withStaffContext(ctx, true, async (_db, p) => {
        try {
          automationAccess(p, 'AP-095');
          return true;
        } catch (e) {
          if (e instanceof TeamError && e.code === 'FORBIDDEN') return false;
          throw e;
        }
      }),
    automationWorkspace: (_: unknown, __: unknown, ctx: ApiContext) =>
      withStaffContext(ctx, true, async (db, p) => {
        automationAccess(p, 'AP-095');
        return {
          rules: await rules(db, p.account.id),
          runs: (
            await db.query(
              `SELECT r.stable_key AS "stableKey",r.name,r.version,e.due_at AS "dueAt",e.state,e.outcome,e.action_cursor AS "actionsApplied" FROM automation_executions e JOIN automation_definitions r ON (r.tenant_id,r.id)=(e.tenant_id,e.definition_id) WHERE e.tenant_id=$1 ORDER BY e.due_at DESC,e.id LIMIT 100`,
              [p.account.id]
            )
          ).rows
        };
      })
  },
  Mutation: {
    publishAutomation: (_: unknown, { input }: { input: Rule }, ctx: ApiContext) =>
      withStaffContext(ctx, true, (db, p) => {
        for (const f of ['AP-095', 'AP-096', 'AP-097', 'AP-098'] as const) automationAccess(p, f);
        return publish(db, p.account.id, ctx.actor.memberId, input);
      }),
    setAutomationSchedule: revise('AP-096'),
    setAutomationConditions: revise('AP-097'),
    setAutomationActions: revise('AP-098')
  }
};

import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import {
  verifyTwilioDelivery,
  verifyResendDelivery
} from '../../../packages/connectors/src/quote-messenger.ts';
import { recurringTransaction } from '../../../packages/domains/src/recurring-transaction.ts';
const uuid = /^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/i;
export function registerAutomationCallbacks(app: FastifyInstance, pool: Pool) {
  app.register(async (emailApi) => {
    emailApi.addContentTypeParser(
      'application/json',
      { parseAs: 'string', bodyLimit: 65536 },
      (_r, value, done) => done(null, value)
    );
    emailApi.post<{ Params: { tenant: string }; Body: string }>(
      '/webhooks/automations/resend/:tenant',
      async (req, reply) => {
        const t = req.params.tenant;
        if (
          !uuid.test(t) ||
          !verifyResendDelivery(
            t,
            String(req.headers['svix-id'] ?? ''),
            String(req.headers['svix-timestamp'] ?? ''),
            req.body,
            String(req.headers['svix-signature'] ?? '')
          )
        )
          return reply.code(403).send();
        let evt: { type: string; data?: { email_id?: string } };
        try {
          evt = JSON.parse(req.body);
        } catch {
          return reply.code(400).send();
        }
        const state =
          evt.type === 'email.delivered'
            ? 'delivered'
            : ['email.bounced', 'email.failed'].includes(evt.type)
              ? 'failed'
              : null;
        if (!state) return reply.code(204).send();
        const n = await recurringTransaction(pool, t, (db) =>
          db.query(
            "UPDATE automation_notices SET state=$3 WHERE tenant_id=$1 AND provider_ref=$2 AND channel='email' AND state IN ('sent',$3)",
            [t, evt.data?.email_id, state]
          )
        );
        return reply.code(n.rowCount ? 204 : 404).send();
      }
    );
  });
  app.register(async (api) => {
    api.addContentTypeParser(
      'application/x-www-form-urlencoded',
      { parseAs: 'string', bodyLimit: 65536 },
      (_r, v, done) => done(null, v)
    );
    api.post<{ Params: { tenant: string; id: string }; Body: string }>(
      '/webhooks/automations/twilio/:tenant/:id',
      async (req, reply) => {
        const { tenant, id } = req.params,
          values = new URLSearchParams(req.body);
        if (
          !uuid.test(tenant) ||
          !uuid.test(id) ||
          !verifyTwilioDelivery(
            tenant,
            id,
            values,
            String(req.headers['x-twilio-signature'] ?? ''),
            'automations'
          )
        )
          return reply.code(403).send();
        const status = values.get('MessageStatus');
        if (!['delivered', 'failed', 'undelivered'].includes(status ?? '')) return reply.code(204).send();
        const n = await recurringTransaction(pool, tenant, (db) =>
          db.query(
            "UPDATE automation_notices SET state=$4 WHERE tenant_id=$1 AND id=$2 AND provider_ref=$3 AND state IN ('sent',$4)",
            [tenant, id, values.get('MessageSid'), status === 'delivered' ? 'delivered' : 'failed']
          )
        );
        return reply.code(n.rowCount ? 204 : 404).send();
      }
    );
    api.post<{ Params: { tenant: string; id: string }; Body: { token: string } }>(
      '/webhooks/automations/simulator/:tenant/:id',
      async (req, reply) => {
        const { tenant, id } = req.params;
        if (
          process.env.NODE_ENV === 'production' ||
          (process.env.FSM_QUOTE_MESSAGES_MODE ?? 'simulator') !== 'simulator' ||
          !uuid.test(tenant) ||
          !uuid.test(id) ||
          !uuid.test(req.body?.token ?? '')
        )
          return reply.code(403).send();
        const n = await recurringTransaction(pool, tenant, (db) =>
          db.query(
            "UPDATE automation_notices SET state='delivered' WHERE tenant_id=$1 AND id=$2 AND callback_token=$3 AND provider_ref='sim-automation-'||id AND state IN ('sent','delivered')",
            [tenant, id, req.body.token]
          )
        );
        return reply.code(n.rowCount ? 204 : 403).send();
      }
    );
  });
}
