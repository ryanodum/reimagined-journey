import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import type { FieldCommand } from '../../../packages/contracts/src/field-offline.ts';
import { fieldDaySnapshot, replayFieldCommand } from '../../../packages/domains/src/field-sync.ts';
import { withStaffContext, type ApiContext } from './staff-context.ts';
const id = { type: 'string', format: 'uuid' },
  integer = { type: 'integer', minimum: 1, maximum: 2147483647 },
  text = { type: 'string', maxLength: 5000 };
function shape(properties: Record<string, unknown>, required = Object.keys(properties)) {
  return { type: 'object', additionalProperties: false, properties, required };
}
const body = {
  oneOf: [
    shape({
      kind: { const: 'add_note' },
      body: { type: 'string', maxLength: 20000 },
      assetIds: { type: 'array', maxItems: 25, items: id },
    }),
    shape({
      kind: { const: 'save_checklist' },
      instanceId: id,
      expectedRevision: integer,
      answers: { type: 'array', maxItems: 250, items: shape({ questionId: id, value: {} }) },
    }),
    shape({
      kind: { const: 'timer_event' },
      timerId: id,
      instant: { type: 'string', format: 'date-time' },
      action: { enum: ['start', 'stop'] },
    }),
    shape({ kind: { const: 'complete_visit' }, acceptWarnings: { type: 'boolean' } }),
  ],
};
async function result(rep: FastifyReply, fn: () => Promise<unknown>) {
  try {
    rep.header('cache-control', 'private, no-store');
    return await fn();
  } catch (e) {
    const err = e as { code?: string; message?: string; extensions?: { code?: string } };
    const code = err.extensions?.code ?? err.code ?? '';
    const map: Record<string, number> = {
      CONFLICT: 409,
      FORBIDDEN: 403,
      NOT_FOUND: 404,
      INVALID_INPUT: 422,
      UNAUTHENTICATED: 401,
    };
    if (map[code]) return rep.code(map[code]).send({ error: { code, message: err.message } });
    throw e;
  }
}
export function registerFieldSync(
  app: FastifyInstance,
  session: (req: FastifyRequest) => Promise<ApiContext>
) {
  app.post<{ Body: { installKey: string; platform: 'web' | 'ios' | 'android'; locale: string } }>(
    '/v1/field/snapshot',
    {
      schema: {
        body: shape({
          installKey: id,
          platform: { enum: ['web', 'ios', 'android'] },
          locale: { type: 'string', maxLength: 35, minLength: 2 },
        }),
      },
    },
    async (req, rep) =>
      result(rep, async () => {
        const ctx = await session(req);
        return withStaffContext(ctx, true, (db, policy) =>
          fieldDaySnapshot(db, { actor: ctx.actor, policy }, req.body)
        );
      })
  );
  app.post<{ Body: FieldCommand }>(
    '/v1/field/sync',
    {
      schema: {
        body: shape({ operationId: id, deviceId: id, visitId: id, baseVersion: integer, body }),
      },
      bodyLimit: 350000,
    },
    async (req, rep) =>
      result(rep, async () => {
        const ctx = await session(req);
        return withStaffContext(ctx, true, (db, policy) =>
          replayFieldCommand(db, { actor: ctx.actor, policy }, req.body)
        );
      })
  );
}
