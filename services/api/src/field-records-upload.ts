import type { FastifyInstance, FastifyRequest } from 'fastify';
import {uploadHeaders,spoolUpload} from './field-upload-spool.ts';
import { fieldImagePreview } from '../../../packages/domains/src/field-records-markup.ts';
import { Readable } from 'node:stream';
import {
  stageFieldFile,
  getFieldAsset,
  getFieldChunk,
  mediaLimit
} from '../../../packages/domains/src/field-records-media.ts';
import {
  fieldParent,
  fieldDecision,
  kinds,
  fail,
  uuid,
  label
} from '../../../packages/domains/src/field-records-access.ts';
import type { FieldParent } from '../../../packages/contracts/src/field-records.ts';
import { withStaffContext, type ApiContext } from './staff-context.ts';
import { streamedUploadLimit } from './upload-limit.ts';
type Session = (req: FastifyRequest) => Promise<ApiContext>;
export function registerFieldAssets(app: FastifyInstance, session: Session) {
  app.register(async (api) => {
    api.addContentTypeParser('application/octet-stream', (_req, stream, done) => done(null, stream));
    api.post<{ Params: FieldParent; Querystring: { purpose?: 'checklist' | 'note' }; Body: Readable }>(
      '/v1/field-records/:kind/:id/assets',
      {
        bodyLimit: 500000000,
        preParsing: streamedUploadLimit(8000000, 2)
      },
      async (req, reply) => {
        const purpose = req.query.purpose ?? 'note',
          parent = req.params,
          ctx = await session(req);
        if (!['note', 'checklist'].includes(purpose) || !kinds.includes(parent.kind))
          fail('INVALID_INPUT', 'Invalid attachment destination.');
        const {commandId,name,mimeType}=uploadHeaders(req);
        const max = mediaLimit(purpose);
        if (Number(req.headers['content-length'] ?? 0) > max)
          return reply.code(413).send({ message: 'Attachment exceeds its size limit.' });
        await withStaffContext(ctx, true, async (db, p) => {
          const b = await fieldParent(db, { actor: ctx.actor, policy: p }, parent);
          fieldDecision(b, purpose === 'checklist' ? 'OPS073' : 'OPS068');
        });
        return spoolUpload(reply,req.body,max,(path,digest)=>withStaffContext(ctx,true,(db,p)=>
          stageFieldFile(db,{actor:ctx.actor,policy:p},{parent,purpose,commandId,name,mimeType},path,digest)
        ));
      }
    );
    api.get<{ Params: FieldParent & { assetId: string }; Querystring:{size?:string} }>(
      '/v1/field-records/:kind/:id/assets/:assetId/preview',
      async (req, reply) => {
        const ctx = await session(req),
          { assetId, ...parent } = req.params;
        const bytes = await withStaffContext(ctx, false, async (db, p) => {
          const asset = await getFieldAsset(db, { actor: ctx.actor, policy: p }, parent, assetId);
          if (!['image/jpeg', 'image/png', 'image/heic', 'image/heif'].includes(asset.mimeType))
            fail('INVALID_INPUT', 'Only photos have previews.');
          return fieldImagePreview(db, ctx.actor.tenantId, asset, req.query.size==='offline');
        });
        if(req.query.size==='offline') return reply.header('Cache-Control','private, no-store').send({uri:'data:image/jpeg;base64,'+bytes.toString('base64')});
        return reply
          .type('image/png')
          .header('X-Content-Type-Options', 'nosniff')
          .header('Cache-Control', 'private, no-store')
          .send(bytes);
      }
    );
    api.get<{ Params: FieldParent & { assetId: string } }>(
      '/v1/field-records/:kind/:id/assets/:assetId',
      async (req, reply) => {
        const ctx = await session(req),
          { assetId, ...parent } = req.params,
          meta = await withStaffContext(ctx, false, (db, p) =>
            getFieldAsset(db, { actor: ctx.actor, policy: p }, parent, assetId)
          );
        async function* chunks() {
          let size = 0;
          for (let i = 0; size < meta.byteCount; i++) {
            const data = await withStaffContext(ctx, false, async (db, p) => {
              await getFieldAsset(db, { actor: ctx.actor, policy: p }, parent, assetId);
              return getFieldChunk(db, ctx.actor.tenantId, assetId, i);
            });
            if (!data) throw new Error('Stored attachment is incomplete.');
            size += data.length;
            yield data;
          }
        }
        const inline = ['image/png', 'image/jpeg'].includes(meta.mimeType);
        return reply
          .type(inline ? meta.mimeType : 'application/octet-stream')
          .header('X-Content-Type-Options', 'nosniff')
          .header('Cache-Control', 'private, no-store')
          .header('Content-Length', meta.byteCount)
          .header(
            'Content-Disposition',
            (inline ? 'inline' : 'attachment') +
              "; filename*=UTF-8''" +
              encodeURIComponent(meta.name).replace(/'/g, '%27')
          )
          .send(Readable.from(chunks()));
      }
    );
  });
}
