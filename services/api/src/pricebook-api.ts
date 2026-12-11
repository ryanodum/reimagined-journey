import {decodeCsv} from '../../../packages/contracts/src/competitor-csv.ts';
import { WorkError } from '../../../packages/domains/src/workforce-access.ts';
import {financialViewer,financialPermission,financialClientTarget,financialPreview} from '../../../packages/domains/src/financial-staff.ts';
import { storeCatalogPhoto } from '../../../packages/domains/src/quote-media.ts';
import { staffQuoteContext, requireFeature } from '../../../packages/domains/src/quotes-access.ts';
import { crewContext, jobTarget, priceAccess, permit } from '../../../packages/domains/src/jobs-access.ts';
import { streamedUploadLimit } from './upload-limit.ts';
import { GraphQLError } from 'graphql';
import { authorize, authorizeNamed, commercialFacts } from '../../../packages/policy/src/index.ts';
import type { TrustedPolicyContext, PolicyRequest } from '../../../packages/policy/src/types.ts';
import {
  catalogItems, importCatalogCsv,
  archiveCatalogCategory,
  listCatalogCategories,
  saveCatalogCategory,
  pricingAdmin,
  quoteUuid,
  savePricebookItem,
  saveQuoteItemToCatalog,
  type SaveItem
} from '../../../packages/domains/src/pricebook.ts';
import {
  cancelQuoteCsv,
  commitQuoteCsv,
  parseQuoteCsv,
  quoteImportHistory,
  revertQuoteCsv,
  stageQuoteCsv
} from '../../../packages/domains/src/quote-csv.ts';
import { QuotePricingError } from '../../../packages/domains/src/quote-pricing.ts';
import { clientPolicyTarget, CrmError } from '../../../packages/domains/src/crm.ts';
import { withStaffContext, type ApiContext } from './staff-context.ts';
export const pricebookSchema = `
 type CatalogCategory{id:ID!,parentId:ID,name:String!,description:String,position:Int!,archivedAt:String}
 input SaveCatalogCategoryInput{commandId:ID!,id:ID,parentId:ID,name:String!,description:String,position:Int}
 input ArchiveCatalogCategoryInput{commandId:ID!,id:ID!}
 type PricebookComponent{itemId:ID!,name:String!,kind:String!,quantity:String!,unitCostMinor:String!,markupBps:Int!}
 type PricebookItem{id:ID!,revision:Int!,kind:String!,sku:String,name:String!,description:String,categoryId:ID,categoryName:String,taxable:Boolean!,currency:String!,unitPriceMinor:String,unitCostMinor:String,markupBps:Int,imageAssetId:ID,components:[PricebookComponent!]!}
 type QuoteImportResult{transferId:ID!,status:String!,rowCount:Int!,quoteCount:Int!}
 input PricebookComponentInput{itemId:ID!,quantity:String!,markupBps:Int}
 input SavePricebookItemInput{imageAssetId:ID,commandId:ID!,id:ID,expectedRevision:Int,kind:String!,sku:String,name:String!,description:String,categoryId:ID,taxable:Boolean,currency:String!,unitCostMinor:String,unitPriceMinor:String,markupBps:Int,components:[PricebookComponentInput!]}
 input SaveQuoteCatalogInput{commandId:ID!,quoteId:ID!,lineId:ID!,sku:String}
 input StageQuoteCsvInput{commandId:ID!,csv:String!}
 input CatalogImportRow{category:String,kind:String!,name:String!,sku:String,description:String,taxable:Boolean,currency:String,unitPriceMinor:String,unitCostMinor:String,unitPrice:String,unitCost:String}
 input CatalogImportInput{commandId:ID!,rows:[CatalogImportRow!],csv:String,upsert:Boolean}
 type CatalogImportResult{count:Int!,createdCount:Int,updatedCount:Int,skippedCount:Int,errorReportCsv:String}
 input QuoteImportActionInput{transferId:ID!}
 type PricebookCapabilities{currency:String!,catalog:Boolean!,services:Boolean!,assemblies:Boolean!,imports:Boolean!}
 extend type Query{listCatalogCategories(includeArchived:Boolean=false):[CatalogCategory!]!,pricebookCapabilities:PricebookCapabilities!,pricebookCatalog:[PricebookItem!]!,invoiceCatalogChoices(clientId:ID!):[PricebookItem!]!,quoteCatalogChoices(clientId:ID!):[PricebookItem!]!,jobCatalogChoices(jobId:ID!):[PricebookItem!]!,quoteImportHistory:[QuoteImportResult!]!}
 extend type Mutation{
   importCatalogCsv(input:CatalogImportInput!):CatalogImportResult!
   saveCatalogCategory(input:SaveCatalogCategoryInput!):CatalogCategory!
   archiveCatalogCategory(input:ArchiveCatalogCategoryInput!):CatalogCategory!
   savePricebookItem(input:SavePricebookItemInput!):PricebookItem!
   saveQuoteItemToCatalog(input:SaveQuoteCatalogInput!):PricebookItem!
   stageQuoteCsv(input:StageQuoteCsvInput!):QuoteImportResult!
   commitQuoteCsv(input:QuoteImportActionInput!):QuoteImportResult!
   cancelQuoteCsv(input:QuoteImportActionInput!):QuoteImportResult!
   revertQuoteCsv(input:QuoteImportActionInput!):QuoteImportResult!
 }
`;
function ensure(decision: { allowed: boolean }) {
  if (!decision.allowed)
    throw new QuotePricingError('FORBIDDEN', 'This Pricebook or import action is unavailable.');
}
const allowedInputs = {
  'FIN-020': [
    'commandId',
    'id',
    'expectedRevision',
    'kind',
    'imageAssetId',
    'categoryId',
    'taxable',
    'name',
    'description',
    'sku',
    'currency',
    'unitCostMinor',
    'unitPriceMinor',
    'markupBps',
    'quoteId',
    'lineId'
  ],
  'GAP-001': [
    'commandId',
    'id',
    'expectedRevision',
    'kind',
    'imageAssetId',
    'categoryId',
    'taxable',
    'name',
    'description',
    'sku',
    'currency',
    'unitCostMinor',
    'unitPriceMinor',
    'markupBps',
    'components',
    'parentId',
    'position'
  ],
  'FIN-027': ['commandId', 'csv', 'transferId']
};
function req(
  ctx: ApiContext,
  featureId: string,
  write = false,
  inputFields: string[] = [],
  allowed?: string[]
): PolicyRequest {
  return {
    featureId,
    surface: 'api',
    operation: write ? 'write' : 'read',
    target: { tenantId: ctx.actor.tenantId, id: ctx.actor.tenantId, allowedInputs: allowed },
    inputFields
  };
}
async function safe<T>(run: () => Promise<T>) {
  try {
    return await run();
  } catch (e) {
    if (e instanceof WorkError || e instanceof QuotePricingError || e instanceof CrmError)
      throw new GraphQLError(e.message, { extensions: { code: e.code, ...("errorReportCsv" in e ? {errorReportCsv:e.errorReportCsv} : {}) } });
    throw e;
  }
}
function command<T extends object, R>(
  feature: keyof typeof allowedInputs | ((input: T) => keyof typeof allowedInputs),
  fn: (db: import('pg').PoolClient, actor: ApiContext['actor'], input: T) => Promise<R>,
  reviewCostsAtCommit = false
) {
  return (_: unknown, { input }: { input: T }, ctx: ApiContext) =>
    safe(() =>
      withStaffContext(ctx, true, async (db, p) => {
        const f = typeof feature === 'string' ? feature : feature(input);
        ensure(authorize(p, req(ctx, f, true, Object.keys(input), allowedInputs[f])));
        if (f === 'FIN-020' && 'quoteId' in input) {
          const access = await staffQuoteContext(
            db,
            { actor: ctx.actor, policy: p },
            quoteUuid(input.quoteId)
          );
          requireFeature(access, 'FIN-013', 'read');
          requireFeature(access, 'FIN-019', 'read');
        }
        // CSV costs are internal quote financial data, even when the account may import selling prices.
        if (f === 'FIN-027' && 'csv' in input) {
          const {currency} = (await db.query('SELECT currency FROM tenants WHERE id=$1',[ctx.actor.tenantId])).rows[0];
          if (Object.hasOwn(parseQuoteCsv(input.csv,currency)[0],'unitCostMinor')) ensure(authorize(p, req(ctx,'FIN-019')));
        }
        if (reviewCostsAtCommit && 'transferId' in input) {
          const costColumn = await db.query(
            "SELECT FROM data_transfer_rows WHERE tenant_id=$1 AND transfer_id=$2 AND raw_values ? 'unitCostMinor' LIMIT 1",
            [ctx.actor.tenantId, quoteUuid(input.transferId)]
          );
          if (costColumn.rowCount) ensure(authorize(p, req(ctx, 'FIN-019')));
        }
        return fn(db, ctx.actor, input);
      })
    );
}
const canMargin = (policy: TrustedPolicyContext, ctx: ApiContext) =>
  authorize(policy, req(ctx, 'FIN-019')).allowed;
export const pricebookResolvers = {
  // Command receipts from before catalog tax settings were always taxable.
  PricebookItem: {taxable: (item: {taxable?:boolean}) => item.taxable ?? true},
  Query: {
    listCatalogCategories: (_: unknown, args:{includeArchived?:boolean}, ctx:ApiContext) =>
      safe(() => withStaffContext(ctx,false,async (db,p) => {
        ensure(authorizeNamed(p,'pricebookCatalog',req(ctx,'GAP-001')));
        return listCatalogCategories(db,ctx.actor,args.includeArchived);
      })),
    pricebookCapabilities: (_: unknown, __: unknown, ctx: ApiContext) =>
      withStaffContext(ctx, false, async (db, p) => ({
        currency: (await db.query('SELECT currency FROM tenants WHERE id=$1', [ctx.actor.tenantId])).rows[0]
          .currency as string,
        catalog: authorizeNamed(p, 'pricebookCatalog', req(ctx, 'GAP-001')).allowed,
        services: authorizeNamed(p, 'pricebookServiceEditAccess', req(ctx, 'FIN-020')).allowed,
        assemblies: authorizeNamed(p, 'pricebookAssemblyEditAccess', req(ctx, 'GAP-001')).allowed,
        imports: authorizeNamed(p, 'quoteImportHistory', req(ctx, 'FIN-027')).allowed
      })),
    pricebookCatalog: (_: unknown, __: unknown, ctx: ApiContext) =>
      safe(() =>
        withStaffContext(ctx, false, async (db, p) => {
          ensure(authorizeNamed(p, 'pricebookCatalog', req(ctx, 'GAP-001')));
          await pricingAdmin(db, ctx.actor, false);
          const rows = await catalogItems(db, ctx.actor.tenantId),
            margin = canMargin(p, ctx);
          return rows.map((i) =>
            i.kind === 'service' && !margin ? { ...i, unitCostMinor: null, markupBps: null } : i
          );
        })
      ),
    invoiceCatalogChoices: (_:unknown,{clientId}:{clientId:string},ctx:ApiContext)=>safe(()=>withStaffContext(ctx,false,async(db,policy)=>{
      const viewer=await financialViewer(db,{actor:ctx.actor,policy});
      financialPermission(financialPreview(viewer),'FIN-028',await financialClientTarget(db,viewer,quoteUuid(clientId)),true);
      return (await catalogItems(db,ctx.actor.tenantId)).map(item=>({...item,unitCostMinor:null,markupBps:null,components:[]}));
    })),
    jobCatalogChoices: (_:unknown,{jobId}:{jobId:string},ctx:ApiContext)=>safe(()=>withStaffContext(ctx,false,async(db,policy)=>{
      const c=await crewContext(db,{actor:ctx.actor,policy}), target=await jobTarget(db,ctx.actor.tenantId,quoteUuid(jobId));
      permit(c,target,'OPS059','read');
      const access=priceAccess(c,target);
      if (!access.price) throw new GraphQLError('Pricing unavailable.');
      return (await catalogItems(db,ctx.actor.tenantId)).map(i=>({...i,
        unitCostMinor:access.cost?i.unitCostMinor:null,markupBps:access.cost?i.markupBps:null,components:access.cost?i.components:[]}));
    })),
    quoteCatalogChoices: (_: unknown, { clientId }: { clientId: string }, ctx: ApiContext) =>
      safe(() =>
        withStaffContext(ctx, false, async (db, p) => {
          const scope = await clientPolicyTarget(db, ctx.actor, quoteUuid(clientId)),
            r = req(ctx, 'FIN-001');
          r.target = { id: clientId, tenantId: ctx.actor.tenantId, ...scope };
          ensure(authorizeNamed(p, 'quoteCatalogChoices', r));
          const showPrice = commercialFacts(p, r).has('actor.pricing'),
            margin = canMargin(p, ctx);
          return (await catalogItems(db, ctx.actor.tenantId)).map((i) => ({
            ...i,
            unitPriceMinor: showPrice ? i.unitPriceMinor : null,
            unitCostMinor: margin ? i.unitCostMinor : null,
            markupBps: margin ? i.markupBps : null,
            components: margin ? i.components : []
          }));
        })
      ),
    quoteImportHistory: (_: unknown, __: unknown, ctx: ApiContext) =>
      safe(() =>
        withStaffContext(ctx, false, async (db, p) => {
          ensure(authorizeNamed(p, 'quoteImportHistory', req(ctx, 'FIN-027')));
          return quoteImportHistory(db, ctx.actor);
        })
      )
  },
  Mutation: {
    importCatalogCsv: (_:unknown, {input}:{input:Parameters<typeof importCatalogCsv>[2]}, ctx:ApiContext) =>
      safe(() => { ctx.extendCommandTimeout?.(); return withStaffContext(ctx,'pricebook_import',async(db,policy) => {
        return importCatalogCsv(db,ctx.actor,input,row => {
          const feature = row.kind === 'service' ? 'FIN-020' : 'GAP-001';
          ensure(authorize(policy,req(ctx,feature,true,Object.keys(row).filter(k => k !== 'category'),allowedInputs[feature])));
          if (row.category) ensure(authorize(policy,req(ctx,'GAP-001',true,['name'],allowedInputs['GAP-001'])));
        });
      }); }),
    saveCatalogCategory: command('GAP-001',saveCatalogCategory),
    archiveCatalogCategory: command('GAP-001',archiveCatalogCategory),
    savePricebookItem: command(
      (i: SaveItem) => (i.kind === 'service' ? 'FIN-020' : 'GAP-001'),
      savePricebookItem
    ),
    saveQuoteItemToCatalog: command('FIN-020', saveQuoteItemToCatalog),
    stageQuoteCsv: command('FIN-027', stageQuoteCsv),
    commitQuoteCsv: command('FIN-027', commitQuoteCsv, true),
    cancelQuoteCsv: command('FIN-027', cancelQuoteCsv),
    revertQuoteCsv: command('FIN-027', revertQuoteCsv)
  }
};

/** Raw UTF-8 transport for files larger than a GraphQL command. Authentication and entitlement
 * are checked before accepting the body, then re-evaluated when the staged batch is committed. */
export function registerQuoteCsvUpload(
  app: import('fastify').FastifyInstance,
  session: (req: import('fastify').FastifyRequest) => Promise<ApiContext>
) {
  const contexts = new WeakMap<object, ApiContext>();
  app.register(async (child) => {
    child.addContentTypeParser(['image/png','image/jpeg','image/webp'],{parseAs:'buffer',bodyLimit:8000000},(_req,b,done)=>done(null,b));
    child.post<{Body:Buffer}>('/v1/pricebook/photos/upload',{bodyLimit:8000000,preParsing:streamedUploadLimit(8000000,2)},async(request,reply)=>{
      const ctx=await session(request);
      const result=await withStaffContext(ctx,true,async(db,p)=>{
        ensure({allowed:authorizeNamed(p,'pricebookServiceEditAccess',req(ctx,'FIN-020')).allowed ||
          authorizeNamed(p,'pricebookAssemblyEditAccess',req(ctx,'GAP-001')).allowed});
        await pricingAdmin(db,ctx.actor,true);
        return storeCatalogPhoto(db,ctx.actor.tenantId,ctx.actor.memberId,request.body);
      });
      return reply.code(201).send(result);
    });
    child.get<{Params:{id:string};Querystring:{client?:string}}>('/v1/pricebook/photos/:id',async(request,reply)=>{
      const ctx=await session(request);
      const photo=await withStaffContext(ctx,false,async(db,p)=>{
        const client=request.query.client;
        if (client) {
          const r=req(ctx,'FIN-001');
          r.target={tenantId:ctx.actor.tenantId,id:quoteUuid(client),...await clientPolicyTarget(db,ctx.actor,client)};
          ensure(authorizeNamed(p,'quoteCatalogChoices',r));
        } else await pricingAdmin(db,ctx.actor,false);
        return (await db.query(`SELECT c.preview,c.preview_mime FROM quote_asset_content c JOIN media_assets m USING(tenant_id,id)
          WHERE c.tenant_id=$1 AND c.id=$2 AND m.scan_state='ready' AND (EXISTS(SELECT FROM catalog_items i
            WHERE i.tenant_id=c.tenant_id AND i.image_asset_id=c.id AND i.archived_at IS NULL)
            OR ($3 AND m.storage_key LIKE 'catalog/%' AND m.created_by=$4))`,
          [ctx.actor.tenantId,quoteUuid(request.params.id),!client,ctx.actor.memberId])).rows[0];
      });
      if (!photo?.preview) return reply.code(404).send();
      return reply.type(photo.preview_mime).header('cache-control','private, no-store').send(photo.preview);
    });
    child.addContentTypeParser(
      'text/csv',
      { parseAs: 'buffer', bodyLimit: 160 * 1024 * 1024 },
      (_req, body, done) => done(null, body)
    );
    child.post<{ Params: { commandId: string }; Body: Buffer }>(
      '/v1/quote-imports/:commandId/file',
      {
        schema: {
          params: {
            type: 'object',
            properties: { commandId: { type: 'string', format: 'uuid' } },
            required: ['commandId']
          }
        },
        bodyLimit: 160 * 1024 * 1024,
        preParsing: streamedUploadLimit(),
        onRequest: async (request, reply) => {
          const ctx = await session(request);
          const ok = await withStaffContext(
            ctx,
            false,
            async (_db, p) => authorizeNamed(p, 'quoteImportHistory', req(ctx, 'FIN-027')).allowed
          );
          if (!ok)
            return reply
              .code(403)
              .send({ error: { message: 'Quote import requires administrator access.' } });
          contexts.set(request, ctx);
        }
      },
      async (request, reply) => {
        if (!Buffer.isBuffer(request.body))
          return reply.code(415).send({ error: { message: 'Upload a UTF-8 CSV.' } });
        const csv = decodeCsv(request.body);
        try {
          return await pricebookResolvers.Mutation.stageQuoteCsv(
            null,
            { input: { commandId: request.params.commandId, csv } },
            contexts.get(request)!
          );
        } catch (e) {
          if (!(e instanceof GraphQLError)) throw e;
          const code = String(e.extensions.code),
            status = code === 'FORBIDDEN' ? 403 : code === 'CONFLICT' ? 409 : 400;
          return reply.code(status).send({ error: { code, message: e.message }, errorReportCsv:e.extensions.errorReportCsv });
        }
      }
    );
  });
}
