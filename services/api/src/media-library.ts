import { inspectFieldFile } from '../../../packages/domains/src/field-records-media.ts';
import { GraphQLError } from 'graphql';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { PoolClient } from 'pg';
import { Readable } from 'node:stream';
import * as M from '../../../packages/domains/src/media-library.ts';
import { CrmError } from '../../../packages/domains/src/crm.ts';
import {
  fieldDecision,
  fieldParent,
  fail,
  type FieldRecordContext
} from '../../../packages/domains/src/field-records-access.ts';
import type { FieldParent } from '../../../packages/contracts/src/field-records.ts';
import { withStaffContext, type ApiContext } from './staff-context.ts';
import { spoolUpload, uploadHeaders } from './field-upload-spool.ts';
import { streamedUploadLimit } from './upload-limit.ts';
export const mediaLibrarySchema = `
 type ClientMediaItem{id:ID!,originKey:String!,name:String!,mimeType:String!,byteCount:Int!,source:String!,parentKind:String!,parentId:ID!,documentId:ID!,clientId:ID!,propertyId:ID,title:String!,sourceAuthor:ID,sourceAuthorName:String,uploadedBy:ID,uploaderName:String,createdAt:String!,indexState:String!,score:Float}
 type ClientMediaPage{items:[ClientMediaItem!]!,nextCursor:String}
 input ClientMediaFilter{propertyId:ID,source:String,parentKind:String,mime:String,from:String,through:String,authorId:ID}
 input ReuseMediaInput{commandId:ID!,assetId:ID!,originKey:String!,parent:WorkParent!,noteId:ID!}
 input ShareMediaInput{commandId:ID!,assetId:ID!,originKey:String!,contactId:ID!,message:String!}
 extend type Query{clientMedia(clientId:ID!,filter:ClientMediaFilter,limit:Int,after:String):ClientMediaPage!,searchClientMedia(clientId:ID!,query:String!,filter:ClientMediaFilter,limit:Int,after:String):ClientMediaPage!,libraryContacts(assetId:ID!,originKey:String!):[FieldMailRecipient!]!,clientFileDownload(assetId:ID!,originKey:String!):ClientMediaItem!,reusedNoteFiles(parent:WorkParent!,noteId:ID!):[ClientMediaItem!]!,visitClientLibrary(visitId:ID!):WorkRecordId!,clientMediaAvailable(clientId:ID!):Boolean!}
 extend type Mutation{reuseExistingAsset(input:ReuseMediaInput!):WorkRecordId!,shareLibraryFile(input:ShareMediaInput!):WorkRecordId!}
`;
async function tx<R>(
  ctx: ApiContext,
  write: boolean,
  work: (db: PoolClient, c: FieldRecordContext) => Promise<R>
) {
  try {
    return await withStaffContext(ctx, write, (db, p) =>
      work(db, { actor: ctx.actor, policy: { ...p, transaction: db } })
    );
  } catch (e) {
    if (e instanceof CrmError) throw new GraphQLError(e.message, { extensions: { code: e.code } });
    throw e;
  }
}
function command<I, R>(fn: (db: PoolClient, c: FieldRecordContext, i: I) => Promise<R>) {
  return (_: unknown, { input }: { input: I }, ctx: ApiContext) => tx(ctx, true, (db, c) => fn(db, c, input));
}
const browse = (_: unknown, i: M.LibrarySearch, ctx: ApiContext) =>
  tx(ctx, false, (db, c) => M.clientMedia(db, c, i));
export const mediaLibraryResolvers = {
  Query: {
    clientMedia: browse,
    searchClientMedia: browse,
    libraryContacts: (_: unknown, i: { assetId: string; originKey: string }, ctx: ApiContext) =>
      tx(ctx, false, (db, c) => M.libraryContacts(db, c, i)),
    clientFileDownload: (_: unknown, i: { assetId: string; originKey: string }, ctx: ApiContext) =>
      tx(ctx, false, (db, c) => M.clientFileDetails(db, c, i)),
    reusedNoteFiles: (_: unknown, i: { parent: FieldParent; noteId: string }, ctx: ApiContext) =>
      tx(ctx, false, (db, c) => M.reusedNoteFiles(db, c, i.parent, i.noteId)),
    visitClientLibrary: (_: unknown, i: { visitId: string }, ctx: ApiContext) =>
      tx(ctx, false, (db, c) => M.clientForVisitLibrary(db, c, i.visitId)),
    clientMediaAvailable: (_: unknown, i: { clientId: string }, ctx: ApiContext) =>
      tx(ctx, false, async (db, c) => {
        try {
          fieldDecision(await fieldParent(db, c, { kind: 'client', id: i.clientId }), 'AP-106', 'read');
          return true;
        } catch (e) {
          if (e instanceof CrmError && ['NOT_FOUND', 'FORBIDDEN'].includes(e.code)) return false;
          throw e;
        }
      })
  },
  Mutation: {
    reuseExistingAsset: command(M.reuseExistingAsset),
    shareLibraryFile: command(M.shareLibraryFile)
  }
};
export function registerMediaLibraryRoutes(
  root: FastifyInstance,
  session: (r: FastifyRequest) => Promise<ApiContext>
) {
  root.register(async (app) => {
    app.setErrorHandler((e, _, reply) => {
      const code = e instanceof CrmError ? e.code : e instanceof GraphQLError ? e.extensions.code : undefined;
      if (typeof code === 'string' && ['INVALID_INPUT', 'FORBIDDEN', 'NOT_FOUND', 'CONFLICT'].includes(code))
        return reply
          .code(code === 'FORBIDDEN' ? 403 : code === 'NOT_FOUND' ? 404 : code === 'CONFLICT' ? 409 : 400)
          .send({ error: { code, message: (e as Error).message } });
      throw e;
    });
    app.addContentTypeParser('application/octet-stream', (_req, stream, done) => done(null, stream));
    app.post<{ Params: { clientId: string }; Querystring: { propertyId?: string }; Body: Readable }>(
      '/v1/media-library/clients/:clientId/assets',
      { bodyLimit: 500000000, preParsing: streamedUploadLimit(8000000, 2) },
      async (req, reply) => {
        const ctx = await session(req),
          clientId = req.params.clientId,
          meta = { clientId, propertyId: req.query.propertyId, ...uploadHeaders(req) };
        if (Number(req.headers['content-length'] ?? 0) > 500000000)
          return reply.code(413).send({ message: 'Attachment exceeds its size limit.' });
        await tx(ctx, true, async (db, c) => {
          fieldDecision(
            await fieldParent(db, c, { kind: 'client', id: clientId }),
            'AP-108',
            'write',
            'uploadLibraryAsset'
          );
        });
        return spoolUpload(reply, req.body, 500000000, async (path, digest) => {
          const file=await inspectFieldFile({mimeType:meta.mimeType,purpose:'library'},path);
          return tx(ctx, true, (db, c) => M.uploadLibraryFile(db, c, meta, file, digest));
        });
      }
    );
    app.get<{ Params: { assetId: string }; Querystring: { origin: string; view?: string } }>(
      '/v1/media-library/:assetId',
      async (req, reply) => {
        const ctx = await session(req),
          i = { assetId: req.params.assetId, originKey: req.query.origin },
          view = req.query.view ?? 'original';
        reply.header('Cache-Control', 'private, no-store').header('X-Content-Type-Options', 'nosniff');
        if (view === 'preview') {
          const image = await tx(ctx, false, async (db, c) =>
            M.libraryPhotoPreview(db, c.actor.tenantId, await M.clientFileDetails(db, c, i))
          );
          return reply.type('image/jpeg').send(image);
        }
        if (view !== 'original') fail('INVALID_INPUT', 'Choose a file view.');
        const meta = await tx(ctx, false, (db, c) => M.clientFileDetails(db, c, i));
        async function* stream() {
          let size = 0;
          for (let n = 0; size < meta.byteCount; n++) {
            const part = await tx(ctx, false, async (db, c) =>
              M.libraryChunk(db, c.actor.tenantId, await M.clientFileDetails(db, c, i), n)
            );
            if (!part) throw new Error('Stored file is incomplete.');
            size += part.length;
            yield part;
          }
        }
        return reply
          .type('application/octet-stream')
          .header('Content-Length', meta.byteCount)
          .header(
            'Content-Disposition',
            "attachment; filename*=UTF-8''" + encodeURIComponent(meta.name).replace(/'/g, '%27')
          )
          .send(Readable.from(stream()));
      }
    );
  });
}
