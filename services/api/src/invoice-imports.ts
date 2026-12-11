import { decodeCsv } from '../../../packages/contracts/src/competitor-csv.ts';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { GraphQLError } from 'graphql';
import { withStaffContext, type ApiContext } from './staff-context.ts';
import {
  importInvoiceFile,
  importHistory,
  revertInvoiceFile
} from '../../../packages/domains/src/invoice-imports.ts';
import { WorkError } from '../../../packages/domains/src/workforce-access.ts';
import { CrmError } from '../../../packages/domains/src/crm.ts';
export const invoiceImportSchema = `
 type InvoiceImportSummary{id:ID!,state:String!,filename:String!,createdAt:String!,rowCount:Int!,documentCount:Int!}
 input InvoiceImportInput{commandId:ID!,filename:String!,csv:String!}
 extend type Query{invoiceImports:[InvoiceImportSummary!]!}
 extend type Mutation{importInvoiceCsv(input:InvoiceImportInput!):InvoiceImportSummary!,revertInvoiceImport(batchId:ID!):InvoiceImportSummary!}
`;
const context = (
  ctx: ApiContext,
  write: boolean,
  action: (
    db: Parameters<typeof importHistory>[0],
    c: Parameters<typeof importHistory>[1]
  ) => Promise<unknown>
) => {
  if (write) ctx.extendCommandTimeout?.();
  return withStaffContext(ctx, write ? 'invoice-batch' : false, (db, policy) =>
    action(db, { actor: ctx.actor, policy })
  );
};
async function graphql(fn: () => Promise<unknown>) {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof WorkError || e instanceof CrmError)
      throw new GraphQLError(e.message, {
        extensions: { code: e.code, ...('errorReportCsv' in e ? { errorReportCsv: e.errorReportCsv } : {}) }
      });
    throw e;
  }
}
export const invoiceImportResolvers = {
  Query: {
    invoiceImports: (_: unknown, _args: unknown, ctx: ApiContext) =>
      graphql(() => context(ctx, false, importHistory))
  },
  Mutation: {
    importInvoiceCsv: (_: unknown, a: { input: Parameters<typeof importInvoiceFile>[2] }, ctx: ApiContext) =>
      graphql(() => context(ctx, true, (db, c) => importInvoiceFile(db, c, a.input))),
    revertInvoiceImport: (_: unknown, a: { batchId: string }, ctx: ApiContext) =>
      graphql(() => context(ctx, true, (db, c) => revertInvoiceFile(db, c, a.batchId)))
  }
};
export function registerInvoiceImports(
  app: FastifyInstance,
  session: (req: FastifyRequest) => Promise<ApiContext>
) {
  app.register(async (scoped) => {
    scoped.addContentTypeParser('text/csv', { parseAs: 'buffer', bodyLimit: 16777216 }, (_req, raw, done) =>
      done(null, raw)
    );
    scoped.post<{ Params: { command: string }; Body: Buffer }>(
      '/v1/invoice-imports/:command/file',
      {
        bodyLimit: 16777216,
        schema: {
          params: {
            type: 'object',
            properties: { command: { type: 'string', format: 'uuid' } },
            required: ['command'],
            additionalProperties: false
          }
        }
      },
      async (req, reply) => {
        const ctx = await session(req);
        req.raw.setTimeout(120000);
        const csv = decodeCsv(req.body);
        let filename: string;
        try {
          filename = decodeURIComponent(String(req.headers['x-invoice-filename'] ?? 'invoices.csv'));
        } catch {
          throw new WorkError('INVALID_INPUT', 'Invalid filename.');
        }
        try {
          return await context(ctx, true, (db, c) =>
            importInvoiceFile(db, c, { commandId: req.params.command, filename, csv })
          );
        } catch (e) {
          if (e instanceof WorkError && 'errorReportCsv' in e)
            return reply
              .code(e.code === 'CONFLICT' ? 409 : 400)
              .send({ error: { code: e.code, message: e.message }, errorReportCsv: e.errorReportCsv });
          throw e;
        }
      }
    );
  });
}
