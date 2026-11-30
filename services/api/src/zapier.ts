import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import {
  authenticateZap,
  dropZapHook,
  pollZap,
  runZap,
  subscribeZap,
} from '../../../packages/domains/src/marketplace-zaps.ts';
import { tenantTransaction } from '../../../packages/domains/src/partner-work.ts';
import { row, str } from '../../../packages/connectors/src/partner-rails.ts';
import type { WorkContext } from '../../../packages/domains/src/workforce-access.ts';
import type { Installed } from '../../../packages/domains/src/partner-installs.ts';
export function registerZapier(app: FastifyInstance, pool: Pool) {
  type F = (db: PoolClient, c: WorkContext, x: Installed, r: FastifyRequest) => Promise<unknown>;
  const bind = (f: F) => async (r: FastifyRequest, reply: import('fastify').FastifyReply) => {
    const bearer = r.headers.authorization?.match(
      /^Bearer (zap1\.([\da-f-]{36})\.[\da-f-]{36}\.[\w-]{54})$/i,
    );
    if (!bearer) return reply.code(401).send({ error: 'Invalid installation token.' });
    reply.header('Cache-Control', 'no-store');
    try {
      return await tenantTransaction(pool, bearer[2]!, async (db) => {
        const { c, x } = await authenticateZap(db, bearer[1]!);
        return f(db, c, x, r);
      });
    } catch (e) {
      const error = e as { code?: string; message?: string };
      const status =
        error.code === 'FORBIDDEN'
          ? 403
          : error.code === 'NOT_FOUND'
            ? 404
            : error.code === 'CONFLICT'
              ? 409
              : error.code === 'INVALID_INPUT'
                ? 422
                : 500;
      return reply.code(status).send({ error: status === 500 ? 'Zapier operation failed.' : error.message });
    }
  };
  app.get(
    '/v1/partners/zapier/me',
    bind(async (_db, c) => ({ tenantId: c.actor.tenantId })),
  );
  app.get(
    '/v1/partners/zapier/events/:topic',
    bind((db, c, x, r) => pollZap(db, c, x, str(row(r.params).topic))),
  );
  app.post(
    '/v1/partners/zapier/hooks',
    bind((db, c, x, r) => subscribeZap(db, c, x, str(row(r.body).topic), str(row(r.body).targetUrl))),
  );
  app.delete(
    '/v1/partners/zapier/hooks/:id',
    bind((db, c, x, r) => dropZapHook(db, c, x, str(row(r.params).id))),
  );
  app.post(
    '/v1/partners/zapier/actions/:action',
    bind((db, c, _x, r) =>
      runZap(db, c, {
        action: str(row(r.params).action),
        commandId: str(row(r.body).commandId),
        inputs: row(row(r.body).inputs),
      }),
    ),
  );
}
