import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import { withStaffContext, type ApiContext } from './staff-context.ts';
import { staffMessages } from '../../../packages/domains/src/communications.ts';
import { authorizeTextImage, inspectTextImage, providerImage, uploadTextImage } from '../../../packages/domains/src/message-images.ts';
import { fail, VoiceError } from '../../../packages/domains/src/receptionist-core.ts';
import { vehicleTransaction } from './vehicle.ts';
const id = { type: 'string', format: 'uuid' };
export function registerTextImages(
  app: FastifyInstance,
  pool: Pool,
  session: (req: FastifyRequest) => Promise<ApiContext>
) {
  app.register(async (api) => {
    for (const type of ['image/jpeg', 'image/png', 'image/webp'])
      api.addContentTypeParser(type, { parseAs: 'buffer', bodyLimit: 5_000_000 }, (_r, b, done) =>
        done(null, b)
      );
    api.setErrorHandler((e, req, rep) => {
      if (e instanceof VoiceError)
        return rep
          .code({ NOT_FOUND: 404, FORBIDDEN: 403, CONFLICT: 409, INVALID_INPUT: 422 }[e.code])
          .send({ error: { code: e.code, message: e.message } });
      const n = (e as { statusCode?: number }).statusCode;
      return rep.code(n && n >= 400 && n <= 499 ? n : 500).send({ error: { code: 'REQUEST_FAILED' } });
    });
    api.post<{ Params: { threadId: string; command: string }; Body: Buffer }>(
      '/v1/messages/:threadId/uploads/:command',
      {
        bodyLimit: 5_000_000,
        schema: {
          params: {
            type: 'object',
            properties: { threadId: id, command: id },
            required: ['threadId', 'command']
          }
        }
      },
      async (req, rep) => {
        const ctx = await session(req);
        if (!Buffer.isBuffer(req.body)) fail('INVALID_INPUT', 'An image is required.');
        await withStaffContext(ctx,true,(db,p)=>authorizeTextImage(db,p,req.params.threadId));
        const image=await inspectTextImage(req.body,String(req.headers['content-type']));
        const assetId = await withStaffContext(ctx, true, (db, p) =>
          uploadTextImage(
            db,
            p,
            req.params.threadId,
            req.params.command,
            image
          )
        );
        return rep.code(201).send({ assetId });
      }
    );
    api.get<{ Params: { threadId: string; assetId: string }; Querystring: { history?: string } }>(
      '/v1/messages/:threadId/media/:assetId',
      {
        schema: {
          params: {
            type: 'object',
            properties: { threadId: id, assetId: id },
            required: ['threadId', 'assetId']
          }
        }
      },
      async (req, rep) => {
        const ctx = await session(req);
        const image = await withStaffContext(ctx, false, async (db, p) => {
          const r = (
            await db.query<{ bytes: Buffer; mime_type: string; message_id: string }>(
              "SELECT b.bytes,a.mime_type,m.message_id FROM comms_image_bytes b JOIN media_assets a ON(a.tenant_id,a.id)=(b.tenant_id,b.id) JOIN message_media m ON(m.tenant_id,m.asset_id)=(b.tenant_id,b.id) WHERE b.tenant_id=$1 AND b.thread_id=$2 AND b.id=$3 AND a.scan_state='ready'",
              [p.account.id, req.params.threadId, req.params.assetId]
            )
          ).rows[0];
          const allowed = r
            ? await staffMessages(db, p, req.params.threadId, req.query.history !== '1', {
                onlyId: r.message_id,
                limit: 1
              })
            : [];
          if (!r || !allowed.some((x) => x.id === r.message_id))
            fail('NOT_FOUND', 'Message image unavailable.');
          return r;
        });
        return rep
          .header('Cache-Control', 'private, no-store')
          .header('X-Content-Type-Options', 'nosniff')
          .type(image.mime_type)
          .send(image.bytes);
      }
    );
    api.get<{
      Params: { tenant: string; messageId: string; assetId: string };
      Querystring: { sig: string; expires: string };
    }>(
      '/provider-media/:tenant/:messageId/:assetId',
      {
        schema: {
          params: {
            type: 'object',
            properties: { tenant: id, messageId: id, assetId: id },
            required: ['tenant', 'messageId', 'assetId']
          },
          querystring: {
            type: 'object',
            additionalProperties: false,
            properties: {
              sig: { type: 'string', maxLength: 64 },
              expires: { type: 'string', maxLength: 10 }
            },
            required: ['sig', 'expires']
          }
        }
      },
      async (req, rep) => {
        const { tenant, messageId, assetId } = req.params;
        const image = await vehicleTransaction(pool, tenant, (db) =>
          providerImage(db, tenant, messageId, assetId, req.query.expires, req.query.sig)
        );
        return rep
          .header('Cache-Control', 'private, no-store')
          .header('X-Content-Type-Options', 'nosniff')
          .type(image.mime_type)
          .send(image.bytes);
      }
    );
  });
}
