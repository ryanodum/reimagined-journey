import { createHmac, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import {
  CollectionError,
  collectibleInvoices,
  prepareCollection,
  reconcileCollection,
  connectionToken
} from '../../../packages/domains/src/field-terminal.ts';
import { withStaffContext, type ApiContext } from './staff-context.ts';

const id = { type: 'string', format: 'uuid' },
  object = (properties: Record<string, unknown>) => ({
    type: 'object',
    additionalProperties: false,
    properties,
    required: Object.keys(properties)
  });
const v = object({ visitId: id }),
  c = object({ visitId: id, collectionId: id });
function validDigest(expected: string, provided: string) {
  return (
    /^[a-f0-9]{64}$/i.test(provided) &&
    timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(provided, 'hex'))
  );
}
export function registerFieldTerminal(
  app: FastifyInstance,
  pool: Pool,
  session: (req: FastifyRequest) => Promise<ApiContext>
) {
  app.get<{ Params: { visitId: string }; Querystring: { deviceId: string } }>(
    '/v1/field/visits/:visitId/collectible-invoices',
    { schema: { params: v, querystring: object({ deviceId: id }) } },
    async (req) => {
      const ctx = await session(req);
      return withStaffContext(ctx, false, (db, p) =>
        collectibleInvoices(db, p, req.params.visitId, req.query.deviceId)
      );
    }
  );
  app.post<{ Params: { visitId: string }; Body: { deviceId: string; invoiceId: string; commandId: string } }>(
    '/v1/field/visits/:visitId/card-present',
    { schema: { params: v, body: object({ deviceId: id, invoiceId: id, commandId: id }) } },
    async (req) => {
      const ctx = await session(req),
        visit = req.params.visitId;
      const prepare = () => withStaffContext(ctx, true, (db, p) => prepareCollection(db, p, visit, req.body));
      let reserved = await prepare();
      if (typeof reserved !== 'string') {
        const { expired } = reserved;
        // Commit any recovered settlement before checking the invoice balance again.
        await withStaffContext(ctx, true, (db, p) => reconcileCollection(db, p.account.id, expired));
        reserved = await prepare();
        if (typeof reserved !== 'string')
          throw new CollectionError(
            409,
            'The original terminal collection requires processor reconciliation.',
          );
      }
      const attempt = reserved;
      return withStaffContext(ctx, true, (db, p) =>
        reconcileCollection(db, p.account.id, attempt, { policy: p, visit })
      );
    }
  );
  app.post<{ Params: { visitId: string; collectionId: string }; Body: { deviceId: string } }>(
    '/v1/field/visits/:visitId/card-present/:collectionId/cancel',
    { schema: { params: c, body: object({ deviceId: id }) } },
    async (req) => {
      const ctx = await session(req);
      return withStaffContext(ctx, true, (db, p) =>
        reconcileCollection(db, p.account.id, req.params.collectionId, {
          policy: p,
          visit: req.params.visitId,
          cancelDevice: req.body.deviceId,
        }),
      );
    },
  );
  app.post<{ Params: { visitId: string; collectionId: string } }>(
    '/v1/field/visits/:visitId/card-present/:collectionId/refresh',
    { schema: { params: c } },
    async (req) => {
      const ctx = await session(req);
      return withStaffContext(ctx, true, (db, p) =>
        reconcileCollection(db, p.account.id, req.params.collectionId, {
          policy: p,
          visit: req.params.visitId
        })
      );
    }
  );
  app.post<{ Params: { visitId: string; collectionId: string } }>(
    '/v1/field/visits/:visitId/card-present/:collectionId/token',
    { schema: { params: c } },
    async (req) => {
      const ctx = await session(req);
      return withStaffContext(ctx, false, (db, p) =>
        connectionToken(db, p, req.params.visitId, req.params.collectionId)
      );
    }
  );
  app.register(async (hooks) => {
    hooks.removeContentTypeParser('application/json');
    hooks.addContentTypeParser(
      'application/json',
      { parseAs: 'buffer', bodyLimit: 65536 },
      (_req, buf, done) => done(null, buf)
    );
    hooks.post<{ Params: { tenantId: string }; Body: Buffer }>(
      '/v1/field/terminal/callback/:tenantId',
      { schema: { params: object({ tenantId: id }) } },
      async (req, reply) => {
        const db = await pool.connect(),
          tenant = req.params.tenantId;
        try {
          await db.query('BEGIN');
          await db.query("SELECT set_config('fsm.tenant_id',$1,true)", [tenant]);
          const simulated = typeof req.headers['x-fieldwork-terminal-signature'] === 'string';
          const tokens = String(
            simulated
              ? req.headers['x-fieldwork-terminal-signature']
              : (req.headers['stripe-signature'] ?? '')
          )
            .split(',')
            .map((h) => h.trim());
          const timestamp = tokens.find((h) => h.startsWith('t='))?.slice(2) ?? '',
            sigs = tokens.filter((h) => h.startsWith('v1=')).map((h) => h.slice(3));
          if (!/^\d{10,11}$/.test(timestamp) || Math.abs(Date.now() / 1000 - Number(timestamp)) > 300)
            throw new CollectionError(401, 'Invalid terminal callback.');
          const signed = timestamp + '.' + req.body.toString('utf8');
          let expected: string;
          if (simulated) {
            if (process.env.NODE_ENV === 'production')
              throw new CollectionError(403, 'Live processor signature required.');
            expected = (await db.query<{ mac: string }>('SELECT fsm.terminal_sim_mac($1) AS mac', [signed]))
              .rows[0].mac;
          } else {
            let key: string | undefined;
            try {
              key = JSON.parse(process.env.FSM_STRIPE_TERMINAL_WEBHOOK_SECRETS ?? '{}')[tenant];
            } catch {}
            if (typeof key !== 'string' || !key.startsWith('whsec_'))
              throw new CollectionError(401, 'Terminal callback verification unavailable.');
            expected = createHmac('sha256', key)
              .update(timestamp + '.')
              .update(req.body)
              .digest('hex');
          }
          if (!sigs.some((sig) => validDigest(expected, sig)))
            throw new CollectionError(401, 'Invalid terminal callback.');
          let event: {
            type?: string;
            account?: string;
            data?: { object?: { id?: string; metadata?: { fsm_attempt?: string; fsm_tenant?: string } } };
          };
          try {
            event = JSON.parse(req.body.toString('utf8'));
          } catch {
            throw new CollectionError(400, 'Invalid processor event.');
          }
          const intent = event?.data?.object,
            attempt = intent?.metadata?.fsm_attempt;
          if (
            [
              'payment_intent.succeeded',
              'payment_intent.payment_failed',
              'payment_intent.canceled',
              'payment_intent.processing'
            ].includes(event?.type ?? '') &&
            attempt &&
            intent?.metadata?.fsm_tenant === tenant
          ) {
            if (
              !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(attempt) ||
              !/^pi_[A-Za-z0-9_]+$/.test(intent.id ?? '')
            )
              throw new CollectionError(400, 'Invalid terminal reference.');
            const gateway = (
              await db.query<{ credential_ref: string; merchant_ref: string }>(
                `SELECT g.credential_ref,g.merchant_ref FROM field_terminal_collections c JOIN payment_gateways g ON(g.tenant_id,g.id)=(c.tenant_id,c.gateway_id) WHERE c.tenant_id=$1 AND c.id=$2`,
                [tenant, attempt]
              )
            ).rows[0];
            if (
              !gateway ||
              simulated !== gateway.credential_ref.startsWith('simulator:') ||
              (!simulated && event.account !== gateway.merchant_ref)
            )
              throw new CollectionError(403, 'Terminal account mismatch.');
            await reconcileCollection(db, tenant, attempt, undefined, intent.id);
          }
          await db.query('COMMIT');
          return reply.code(204).send();
        } catch (e) {
          await db.query('ROLLBACK');
          throw e;
        } finally {
          db.release();
        }
      }
    );
  });
}
