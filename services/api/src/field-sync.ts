import { withRenderedFieldPhotos } from '../../../packages/domains/src/field-records-markup.ts';
import { fieldNoteLimit } from '../../../packages/contracts/src/field-offline.ts';
import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import type { FieldCommand, FieldSnapshot, ValidatedFieldDay, UnchangedFieldDay } from '../../../packages/contracts/src/field-offline.ts';
import { fieldDaySnapshot, pendingFieldCaptions, replayFieldCommand } from '../../../packages/domains/src/field-sync.ts';
import { withStaffContext, type ApiContext } from './staff-context.ts';
const id = { type: 'string', format: 'uuid' },
  integer = { type: 'integer', minimum: 1, maximum: 2147483647 },
  text = { type: 'string', maxLength: 5000 };
function shape(properties: Record<string, unknown>, required = Object.keys(properties)) {
  return { type: 'object', additionalProperties: false, properties, required };
}
const body = {
  oneOf: [
    shape(
      {
        kind: { const: 'add_note' },
        body: { type: 'string', maxLength: fieldNoteLimit },
        assetIds: { type: 'array', maxItems: 25, items: id },
        captions: {
          type: 'array',
          maxItems: 25,
          items: shape({ assetId: id, text: { type: 'string', minLength: 1, maxLength: 250 } }),
        },
      },
      ['kind', 'body', 'assetIds'],
    ),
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
    shape({
      kind: { const: 'deduct_stock' },
      billToJob: { type: 'boolean' },
      locationId: id,
      catalogItemId: id,
      quantity: { type: 'string', pattern: '^[0-9]{1,12}([.][0-9]{1,4})?$' },
    }, ['kind','locationId','catalogItemId','quantity']),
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
interface SnapshotRequest {
  installKey: string;
  platform: 'web' | 'ios' | 'android';
  locale: string;
}
function snapshotResponse(day: FieldSnapshot, preference?: string): ValidatedFieldDay | UnchangedFieldDay {
  if (!preference) return day;
  // Only the observation time can differ for an unchanged response. The digest covers
  // tenant, member, device, local date, ordered visits, all scoped content and permissions.
  const { asOf, ...content } = day;
  const contentHash = createHash('sha256').update(JSON.stringify(content)).digest('hex');
  if (contentHash === preference) return { unchanged: true, asOf, contentHash };
  return { ...day, contentHash };
}
export function registerFieldSync(
  app: FastifyInstance,
  session: (req: FastifyRequest) => Promise<ApiContext>
) {
  app.post<{ Body: SnapshotRequest; Querystring: { contentHash?: string } }>(
    '/v1/field/snapshot',
    {
      schema: {
        body: shape({
          installKey: id,
          platform: { enum: ['web', 'ios', 'android'] },
          locale: { type: 'string', maxLength: 35, minLength: 2 },
        }),
        querystring: shape({ contentHash: { type: 'string', pattern: '^(include|[a-f0-9]{64})$' } }, []),
      },
    },
    async (req, rep) =>
      result(rep, async () => {
        const ctx = await session(req);
        const day = await withStaffContext(ctx, 'field-snapshot', (db, policy) =>
          fieldDaySnapshot(db, { actor: ctx.actor, policy }, req.body)
        );
        return snapshotResponse(day, req.query.contentHash);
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
        const transact =
          (write: boolean): Parameters<typeof withRenderedFieldPhotos>[1] =>
          (fn) =>
            withStaffContext(ctx, write, (db, policy) => fn(db, { actor: ctx.actor, policy }));
        const write = transact(true);
        if (req.body.body.kind !== 'add_note' || !req.body.body.captions?.length)
          return write((db, c) => replayFieldCommand(db, c, req.body));
        const captions = await write((db, c) => pendingFieldCaptions(db, c, req.body));
        return withRenderedFieldPhotos(captions, transact(false), write, (files) =>
          write((db, c) => replayFieldCommand(db, c, req.body, files))
        );
      })
  );
}
