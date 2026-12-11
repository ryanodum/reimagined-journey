import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { withStaffContext, type ApiContext } from './staff-context.ts';
import {
  CommsError,
  provisionTwilio,
  readComms,
  smsUsage,
  submitRegistration,
  syncRegistration,
  updateComms,
} from '../../../packages/domains/src/comms-provisioning.ts';
import { withTwilioWebhookAccount } from '../../../packages/connectors/src/quote-messenger.ts';
import { recurringTransaction } from '../../../packages/domains/src/recurring-transaction.ts';

export function registerCommsProvisioning(
  app: FastifyInstance,
  session: (req: FastifyRequest) => Promise<ApiContext>,
  pool: Pool,
) {
  // The existing webhook validators are synchronous. Scope their credentials to this one request.
  const twilioRoutes = new Set([
    '/webhooks/service-notices/inbound/:tenant',
    '/webhooks/invoice-notices/twilio/:tenant/:delivery',
    ...['quotes', 'automations', 'service-notices', 'recurring', 'retention', 'books'].map(
      (kind) => '/webhooks/' + kind + '/twilio/:tenant/:id',
    ),
  ]);
  app.addHook('onRequest', (req, _reply, done) => {
    if (
      req.method !== 'POST' ||
      !twilioRoutes.has(req.routeOptions.url ?? '') ||
      !req.headers['x-twilio-signature'] ||
      process.env.FSM_QUOTE_MESSAGES_MODE !== 'production'
    )
      return done();
    const { tenant } = req.params as { tenant: string };
    if (!/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(tenant)) return done();
    recurringTransaction(pool, tenant, (db) => withTwilioWebhookAccount(db, tenant)).then(
      (run) => run(done),
      done,
    );
  });
  async function admin(req: FastifyRequest) {
    const context = await session(req);
    const transaction = <T>(work: (db: PoolClient) => Promise<T>, write = true) =>
      withStaffContext(context, write, (db, p) => {
        if (!['owner', 'admin'].includes(p.principal.role ?? '') || p.account.access !== 'open')
          throw new CommsError('FORBIDDEN', 'Workspace administrator access is required.', 403);
        return work(db);
      });
    return { transaction, t: context.actor.tenantId };
  }
  const requireAdmin = async (req: FastifyRequest) => {
    const { transaction } = await admin(req);
    await transaction(async () => {});
  };
  app.register(async (api) => {
    api.setErrorHandler((e, _req, reply) => {
      if (e instanceof CommsError)
        return reply.code(e.statusCode).send({ error: { code: e.code, message: e.message } });
      throw e;
    });
    const path = '/v1/settings/comms';
    api.get(path, async (req, reply) => {
      const { transaction, t } = await admin(req);
      reply.header('cache-control', 'private, no-store');
      return transaction((db) => readComms(db, t), false);
    });
    api.get(path + '/sms-usage', async (req, reply) => {
      const { transaction, t } = await admin(req);
      reply.header('cache-control', 'private, no-store');
      return transaction((db) => smsUsage(db, t), false);
    });
    api.put<{ Body: Record<string, unknown> }>(
      path,
      { schema: { body: { type: 'object' } } },
      async (req) => {
        const { transaction, t } = await admin(req);
        return transaction((db) => updateComms(db, t, req.body));
      },
    );
    api.post<{ Body: { registrationType?: string } }>(
      path + '/twilio/provision',
      { onRequest: requireAdmin },
      async (req) => {
        const { transaction, t } = await admin(req);
        return provisionTwilio(transaction, t, req.body?.registrationType);
      },
    );
    api.post<{ Body: Record<string, unknown> }>(
      path + '/10dlc/submit',
      { onRequest: requireAdmin, schema: { body: { type: 'object' } } },
      async (req) => {
        const { transaction, t } = await admin(req);
        return submitRegistration(transaction, t, req.body);
      },
    );
    api.post(path + '/10dlc/status', async (req) => {
      const { transaction, t } = await admin(req);
      return syncRegistration(transaction, t);
    });
  });
}
