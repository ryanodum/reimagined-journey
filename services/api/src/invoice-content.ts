import {invoiceDeliverySchema,invoiceDeliveryQueries,invoiceDeliveryMutations,invoiceCallback} from './invoice-delivery.ts';
import { Readable } from 'node:stream';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { GraphQLError } from 'graphql';
import type { Pool, PoolClient } from 'pg';
import { financialViewer } from '../../../packages/domains/src/financial-staff.ts';
import { WorkError } from '../../../packages/domains/src/workforce-access.ts';
import { CrmError } from '../../../packages/domains/src/crm.ts';
import { HubError, withHubVisibleInvoice } from '../../../packages/domains/src/client-hub.ts';
import { getFieldChunk } from '../../../packages/domains/src/field-records-media.ts';
import * as C from '../../../packages/domains/src/invoice-content.ts';
import { withStaffContext, type ApiContext } from './staff-context.ts';
import { spoolUpload, uploadHeaders } from './field-upload-spool.ts';
import { streamedUploadLimit } from './upload-limit.ts';
export const invoiceContentSchema = invoiceDeliverySchema+`
 extend type Query{invoiceAttachmentChoices(invoiceId:ID!,search:String,kind:String,after:String):Answers!}
 input InvoiceEditViewInput{invoiceId:ID!,commandId:ID!}
 input InvoicePublishFileInput{invoiceId:ID!,commandId:ID!,assetId:ID!,originKey:String!,caption:String}
 input InvoiceSignaturePoint{x:Float!,y:Float!}
 input InvoiceSignInput{invoiceId:ID!,commandId:ID!,expectedRevision:Int!,signer:String!,consented:Boolean!,strokes:[[InvoiceSignaturePoint!]!]!,language:String}
 extend type Mutation{openInvoiceMediaEditor(input:InvoiceEditViewInput!):Answers!,publishInvoiceAttachment(input:InvoicePublishFileInput!):Answers!,signInvoiceOnDevice(input:InvoiceSignInput!):Answers!}
`;
export function invoiceContentTx<R>(
  ctx: ApiContext,
  write: boolean,
  fn: (db: PoolClient, c: C.InvoiceActor) => Promise<R>
) {
  return withStaffContext(ctx, write, async (db, policy) =>
    fn(db, await financialViewer(db, { actor: ctx.actor, policy }))
  ).catch((e) => {
    if (e instanceof WorkError || e instanceof CrmError)
      throw new GraphQLError(e.message, { extensions: { code: e.code } });
    throw e;
  });
}
export function invoiceContentMutation<I, R>(f: (db: PoolClient, c: C.InvoiceActor, i: I) => Promise<R>) {
  return (_: unknown, a: { input: I }, ctx: ApiContext) =>
    invoiceContentTx(ctx, true, (db, c) => f(db, c, a.input));
}
export const invoiceContentResolvers = {
  Query: {
    ...invoiceDeliveryQueries,
    invoiceAttachmentChoices: (_: unknown, i: Parameters<typeof C.invoiceFileChoices>[2], c: ApiContext) =>
      invoiceContentTx(c, true, (db, ctx) => C.invoiceFileChoices(db, ctx, i)),
  },
  Mutation: {
    ...invoiceDeliveryMutations(),
    openInvoiceMediaEditor: invoiceContentMutation(C.openInvoiceEditor),
    publishInvoiceAttachment: invoiceContentMutation(C.publishLibraryInvoiceFile),
    signInvoiceOnDevice: invoiceContentMutation(C.signInvoiceOnDevice),
  },
};
export function registerInvoiceContentRoutes(
  root: FastifyInstance,
  pool: Pool,
  session: (r: FastifyRequest) => Promise<ApiContext>
) {
  invoiceCallback(root,pool);
  root.register(async (app) => {
    app.setErrorHandler((e, _q, r) => {
      const code =
        e instanceof HubError || e instanceof WorkError
          ? e.code
          : e instanceof GraphQLError
            ? e.extensions.code
            : null;
      if (typeof code === 'string')
        return r
          .code(
            (
              {
                INVALID_INPUT: 400,
                FORBIDDEN: 403,
                NOT_FOUND: 404,
                CONFLICT: 409,
                UNAUTHORIZED: 401,
                UNAUTHENTICATED: 401,
                REVERIFY: 401,
              } as Record<string, number>
            )[code] ?? 403
          )
          .send({ error: { code, message: (e as Error).message } });
      throw e;
    });
    app.addContentTypeParser('application/octet-stream', (_q, stream, done) => done(null, stream));
    app.post<{ Params: { invoice: string }; Querystring: { caption?: string }; Body: Readable }>(
      '/v1/invoices/:invoice/files',
      { bodyLimit: 500000000, preParsing: streamedUploadLimit(8000000, 2) },
      async (q, r) => {
        const ctx = await session(q),
          meta = uploadHeaders(q),
          i = { invoiceId: q.params.invoice, caption: q.query.caption, ...meta };
        await invoiceContentTx(ctx, true, (db, c) => C.contentPermission(db, c, i.invoiceId, 'OPS-SUP10'));
        return spoolUpload(r, q.body, 500000000, (path, digest) =>
          invoiceContentTx(ctx, true, (db, c) => C.publishInvoiceUpload(db, c, i, path, digest))
        );
      }
    );
    app.get<{ Params: { invoice: string } }>('/hub/invoices/:invoice/files', async (q, r) =>
      r
        .header('Cache-Control', 'private, no-store')
        .send(
          await withHubVisibleInvoice(
            pool,
            (q.headers.authorization ?? '').replace(/^Bearer /, ''),
            q.params.invoice,
            (db, t) => C.listInvoicePublications(db, t, q.params.invoice)
          )
        )
    );
    app.get<{ Params: { invoice: string; file: string } }>(
      '/hub/invoices/:invoice/files/:file',
      async (q, r) => {
        const token = (q.headers.authorization ?? '').replace(/^Bearer /, ''),
          inv = q.params.invoice,
          key = q.params.file;
        const file = await withHubVisibleInvoice(pool, token, inv, (db, t) =>
          C.invoicePublicFile(db, t, inv, key)
        );
        async function* bytes() {
          let size = 0;
          for (let n = 0; size < file.size; n++) {
            const part = await withHubVisibleInvoice(pool, token, inv, async (db, t) => {
              const scoped = await C.invoicePublicFile(db, t, inv, key);
              return getFieldChunk(db, t, scoped.asset_id, n);
            });
            if (!part) throw Error('Attachment is incomplete.');
            size += part.length;
            yield part;
          }
        }
        return r
          .header('Content-Disposition', "attachment; filename*=UTF-8''" + encodeURIComponent(file.filename))
          .header('Cache-Control', 'private,no-store')
          .header('Content-Security-Policy', "default-src 'none'; sandbox")
          .header('X-Content-Type-Options', 'nosniff')
          .header('Content-Length', file.size)
          .type(file.mime_type)
          .send(Readable.from(bytes()));
      }
    );
  });
}
