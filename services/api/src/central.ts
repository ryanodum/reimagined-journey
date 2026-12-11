import {authorizeNamed} from '../../../packages/policy/src/index.ts';
import {requireAdmin,setMemberPermission,TeamError,type PermissionInput} from '../../../packages/domains/src/team.ts';
import {authenticate} from '../../../packages/domains/src/identity.ts';
import {contracts} from '../../../packages/domains/src/central.ts';
import {centralNetworkReport,centralCsvPart,exportCentralNetworkReport,type NetworkScope,type ReportKind} from '../../../packages/domains/src/central-reports.ts';
import { Readable } from 'node:stream';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { GraphQLError } from 'graphql';
import { InactiveStaffSession, withStaffContext, type ApiContext } from './staff-context.ts';
import { WorkError } from '../../../packages/domains/src/workforce-access.ts';
import {protectOwnerLogin} from '../../../packages/domains/src/account-security.ts';
import { switchLocationSession } from '../../../packages/domains/src/identity.ts';
import {
  headOffice,disconnectUnit,
  inviteUnit,
  acceptUnit,
  changeCentralAccess,centralMemberDirectory,
  centralFinancials,
  assignRoyalty,
  royaltyStatement,royaltySource,
  linkedAccounts,
  type CentralContext,
} from '../../../packages/domains/src/central.ts';
import { requestDataExport, readExportPart, csv } from '../../../packages/domains/src/portability.ts';
export const centralSchema = `
 type SharedSeat {originMemberId:ID!,destinationMemberId:ID!,destinationId:ID!,name:String!,role:String!,location:String!}
 type OperatingUnit {id:ID!,locationId:ID!,name:String!,state:String!}
 type HeadOffice {defaultFrom:String!,defaultUntil:String!,tenantId:ID!,canManage:Boolean!,canViewFinances:Boolean!,locations:[OperatingUnit!]!}
 type CentralResult {id:ID!,state:String!}
 type CentralAccount {id:ID!,name:String!,role:String!}
 type SwitchedSession {tenantId:ID!,accessToken:String,expiresAt:String,verificationRequired:Boolean,handle:String,maskedPhone:String}
 type UnitMeasure {currency:String!,basis:String!,pretaxMinor:String!,taxMinor:String!,count:Int!}
 type UnitFinancial {unitId:ID!,name:String!,totals:[UnitMeasure!]!}
 type RoyaltyAmount {id:ID!,businessDate:String!,name:String!,basis:String!,sourceKey:String!,basisMinor:String!,royaltyMinor:String!}
 type RoyaltyStatement {location:String!,from:String!,until:String!,id:ID!,unitId:ID!,currency:String!,royaltyMinor:String!,lines:[RoyaltyAmount!]!}
 type PortableExport {id:ID!,digest:String!,filename:String!}
 type NetworkMetric {id:ID,number:String,client:String,status:String,issued:String,due:String,created:String,approved:String,assigned:String,month:String,source:String,currency:String,count:Int,leads:Int,quoted:Int,booked:Int,closedJobs:Int,issuedMinor:String,jobValueMinor:String,averageJobMinor:String,estimatedMinor:String,revenueMinor:String,valueMinor:String,converted:Int,conversionRateBps:Int,subtotalMinor:String,discountMinor:String,taxMinor:String,totalMinor:String,balanceMinor:String,reviews:Int,rating:Float,responses:Int,responseRateBps:Int,averageResponseSeconds:Int,campaign_id:ID,name:String,sent:Int,delivered:Int,opened:Int,clicked:Int,attributedRevenue:Answers}
 type NetworkUnitReport {unitId:ID!,name:String!,eligible:Boolean!,summary:[NetworkMetric!]!,records:[NetworkMetric!]!}
 type NetworkReport {nextCursor:String,from:String!,until:String!,units:[NetworkUnitReport!]!}
 input NetworkScope {after:String,limit:Int,unitIds:[ID!],from:String,until:String}
 input ExportNetworkReportInput {commandId:ID!,kind:String!,scope:NetworkScope!,email:Boolean}
 type CentralCsv {exportId:ID,filename:String!,contentBase64:String!}
 input InviteUnitInput {commandId:ID!,locationId:ID!,email:String!,name:String!}
 input DisconnectUnitInput {commandId:ID!,unitId:ID!}
 input AcceptUnitInput {headId:ID!,unitId:ID!,token:String!}
 input CentralMemberInput {commandId:ID!,memberId:ID!,unitIds:[ID!]!,canManage:Boolean!,canViewFinances:Boolean!,active:Boolean!}
 input FinancialScopeInput {unitIds:[ID!],from:String!,until:String!}
 input RoyaltyRuleInput {commandId:ID!,unitIds:[ID!]!,name:String!,basis:String!,rateBps:Int!,effectiveFrom:String!,effectiveUntil:String}
 input RoyaltyStatementInput {commandId:ID!,unitId:ID!,from:String!,until:String!,currency:String!}
 input DataExportInput {commandId:ID!}
 extend type Query {centralMemberDirectory(search:String="",after:ID,limit:Int=40):Answers!,royaltySource(statementId:ID!,lineId:ID!):Answers!,originalWorkspaceSeats:[SharedSeat!]!,locationPerformance(input:NetworkScope!):NetworkReport!,centralLeadFunnel(input:NetworkScope!):NetworkReport!,centralLeadAttribution(input:NetworkScope!):NetworkReport!,centralSourceTrends(input:NetworkScope!):NetworkReport!,networkQuotes(input:NetworkScope!):NetworkReport!,networkInvoices(input:NetworkScope!):NetworkReport!,networkReviewMetrics(input:NetworkScope!):NetworkReport!,networkCampaignMetrics(input:NetworkScope!):NetworkReport!,headOfficeWorkspace:HeadOffice!,centralFinancialOverview(input:FinancialScopeInput!):[UnitFinancial!]!,linkedBusinessAccounts:[CentralAccount!]!}
 extend type Mutation {disconnectOperatingUnit(input:DisconnectUnitInput!):CentralResult!,exportSourceTrends(input:ExportNetworkReportInput!):CentralCsv!,exportNetworkReport(input:ExportNetworkReportInput!):CentralCsv!,inviteOperatingUnit(input:InviteUnitInput!):CentralResult!,acceptOperatingUnit(input:AcceptUnitInput!):CentralResult!,changeCentralMemberAccess(input:CentralMemberInput!):CentralResult!,assignRoyaltyRule(input:RoyaltyRuleInput!):CentralResult!,calculateRoyaltyStatement(input:RoyaltyStatementInput!):RoyaltyStatement!,switchBusinessAccount(tenantId:ID!):SwitchedSession!,requestDataExport(input:DataExportInput!):PortableExport!,exportLinkedAccounts(input:FinancialScopeInput!):CentralCsv!}
`;
function scope<T>(c: ApiContext, write: boolean, f: (db: PoolClient, c: CentralContext) => Promise<T>) {
  return withStaffContext(c, write, (db, p) =>
    f(db, { actor: c.actor, policy: { ...p, transaction: db } }),
  ).catch((e) => {
    if (e instanceof WorkError) throw new GraphQLError(e.message, { extensions: { code: e.code } });
    throw e;
  });
}
function input<I, O>(fn: (db: PoolClient, c: CentralContext, i: I) => Promise<O>, write = true) {
  return (_: unknown, { input }: { input: I }, c: ApiContext) => scope(c, write, (db, b) => fn(db, b, input));
}
function network(kind:ReportKind){return input((db,c,i:NetworkScope)=>centralNetworkReport(db,c,kind,i),false);}
export function centralResolvers(identityPool: Pool) {
  return {
    Query: {
      centralMemberDirectory:(_:unknown,a:{search:string;after?:string;limit:number},c:ApiContext)=>scope(c,false,(db,b)=>centralMemberDirectory(db,b,a.search,a.after??null,a.limit)),
      royaltySource:(_:unknown,v:{statementId:string;lineId:string},c:ApiContext)=>scope(c,false,(db,b)=>royaltySource(db,b,v.statementId,v.lineId)),
      locationPerformance:network('performance'),
      centralLeadFunnel:network('funnel'),
      centralLeadAttribution:network('sources'),
      centralSourceTrends:network('trends'),
      networkQuotes:network('quotes'),
      networkInvoices:network('invoices'),
      networkReviewMetrics:network('reviews'),
      networkCampaignMetrics:network('campaigns'),
      originalWorkspaceSeats:(_:unknown,_args:unknown,c:ApiContext)=>scope(c,false,async(db,b)=>{await requireAdmin(db,b.actor,'team',false);return (await db.query('SELECT * FROM fsm.shared_managed_seats($1)',[b.actor.sessionId])).rows;}),
      headOfficeWorkspace: (_: unknown, _a: unknown, c: ApiContext) => scope(c, true, headOffice),
      centralFinancialOverview: input(centralFinancials, false),
      linkedBusinessAccounts: (_: unknown, _a: unknown, c: ApiContext) => scope(c, false, linkedAccounts),
    },
    Mutation: {
      exportNetworkReport:input(exportCentralNetworkReport),
      exportSourceTrends:input((db,c,i:Parameters<typeof exportCentralNetworkReport>[2])=>exportCentralNetworkReport(db,c,{...i,kind:'trends'})),
      disconnectOperatingUnit:input(disconnectUnit),
      inviteOperatingUnit: input(inviteUnit),
      acceptOperatingUnit: input(acceptUnit),
      changeCentralMemberAccess: input(changeCentralAccess),
      assignRoyaltyRule: input(assignRoyalty),
      calculateRoyaltyStatement: input(royaltyStatement),
      requestDataExport: input(requestDataExport),
      switchBusinessAccount: async (_: unknown, { tenantId }: { tenantId: string }, c: ApiContext) => {
        const allowed = await scope(c, false, linkedAccounts);
        if (!allowed.some((r) => r.id === tenantId))
          throw new GraphQLError('Location unavailable.', { extensions: { code: 'FORBIDDEN' } });
        const issued=await switchLocationSession(identityPool,c.actor,tenantId);return {tenantId,...await protectOwnerLogin(c.appPool,identityPool,issued,'')};
      },
      exportLinkedAccounts: input(async (db, c, i: Parameters<typeof centralFinancials>[2]) => {
        const data = await centralFinancials(db, c, i, 'FR-03');
        const rows = data.flatMap((u) =>
          u.totals.map((m) => ({ locationId: u.unitId, location: u.name, ...m })),
        );
        return {
          filename: 'location-financials.csv',
          contentBase64: csv(
            ['locationId', 'location', 'basis', 'count', 'currency', 'pretaxMinor', 'taxMinor'],
            rows,
          ).toString('base64'),
        };
      }),
    },
  };
}
export function registerCentralRoutes(
  app: FastifyInstance,
  session: (req: FastifyRequest) => Promise<ApiContext>,
  identityPool:Pool,
) {
  app.post<{Body:{tenantId:string}}>('/v1/session/switch-location',{schema:{body:{type:'object',additionalProperties:false,properties:{tenantId:{type:'string',format:'uuid'}},required:['tenantId']}}},async(req,reply)=>{
    const c=await session(req);
    let accounts;
    try {
      accounts = await scope(c,false,linkedAccounts);
    } catch (error) {
      if (error instanceof InactiveStaffSession || (error instanceof GraphQLError && error.extensions.code === 'SESSION_EXPIRED'))
        return reply.code(401).send({error:{code:'UNAUTHORIZED',message:'Sign in again to switch locations.'}});
      throw error;
    }
    const target=accounts.find(a=>a.id===req.body.tenantId);
    if(!target)return reply.code(403).send({error:{code:'FORBIDDEN',message:'Location unavailable.'}});
    const issued=await switchLocationSession(identityPool,c.actor,target.id);
    const result=await protectOwnerLogin(c.appPool,identityPool,issued,String(req.headers['x-fieldwork-device-trust']??''));
    if('verificationRequired' in result)return reply.code(202).send({...result,tenantId:target.id});
    return {...result,serverNow:new Date().toISOString(),viewer:{tenantId:target.id,memberId:target.member_id,roleKey:target.role}};
  });
  app.post<{Body:{destinationId:string;originMemberId:string;permission:PermissionInput}}>('/v1/franchise/member-permission',{schema:{body:{type:'object',additionalProperties:false,required:['destinationId','originMemberId','permission'],properties:{destinationId:{type:'string',format:'uuid'},originMemberId:{type:'string',format:'uuid'},permission:{type:'object',additionalProperties:false,required:['requestId','memberId','capability','action','effect'],properties:{requestId:{type:'string',format:'uuid'},memberId:{type:'string',format:'uuid'},capability:{type:'string'},action:{type:'string'},effect:{enum:['allow','deny','inherit']},scope:{enum:['own','assigned','crew','all',null]}}}}}}},async(req,reply)=>{
    const original=await session(req),{destinationId,originMemberId,permission}=req.body;
    const destHeader=req.headers['x-fsm-destination-session'];
    if(typeof destHeader!=='string')return reply.code(403).send({error:{code:'FORBIDDEN',message:'Verify the destination workspace first.'}});
    const dest=await authenticate(identityPool,destHeader);
    if(dest.identityId!==original.actor.identityId || dest.tenantId!==destinationId || original.actor.tenantId===destinationId)return reply.code(403).send({error:{code:'FORBIDDEN'}});
    const authorized=await scope(original,false,async(db,b)=>{
       await requireAdmin(db,b.actor,'team',false);
       const available=(await db.query('SELECT FROM fsm.shared_managed_seats($1) WHERE "originMemberId"=$2 AND "destinationMemberId"=$3 AND "destinationId"=$4',[b.actor.sessionId,originMemberId,permission.memberId,destinationId])).rowCount===1;
       if(!available)return false;
       const result=authorizeNamed({...b.policy,account:{...b.policy.account,contracts:await contracts(db,b.actor.tenantId)},evidence:{...b.policy.evidence,transition:{current:'active',expected:'active',permitted:true}}},
         'manageOriginalSharedMember',{featureId:'FR-02',operation:'write',surface:'api',target:{tenantId:b.actor.tenantId,id:originMemberId}});
       return result.allowed;
    });
    if(!authorized)return reply.code(403).send({error:{code:'FORBIDDEN'}});
    try{return await withStaffContext({...original,actor:dest},true,db=>setMemberPermission(db,dest,permission,original.actor.sessionId));}
    catch(e){if(e instanceof TeamError)return reply.code(e.code==='FORBIDDEN'?403:e.code==='NOT_FOUND'?404:e.code==='CONFLICT'?409:400).send({error:{code:e.code,message:e.message}});throw e;}
  });
  app.get<{Params:{id:string}}>('/v1/central/exports/:id',async(req,reply)=>{
    const c=await session(req);
    const load=(part:number)=>scope(c,false,(db,b)=>centralCsvPart(db,b,req.params.id,part));
    let first;
    try { first=await load(0); } catch {return reply.code(404).send({error:'Report unavailable.'});}
    if(!first.content) return reply.code(404).send();
    async function* download(initial:Buffer) {
      yield initial;
      for(let part=1;;part++) {const next=await load(part);if(!next.content) return;yield next.content;}
    }
    return reply.header('cache-control','private,no-store').header('content-disposition','attachment; filename="'+first.filename+'"').type('text/csv;charset=utf-8').send(Readable.from(download(first.content)));
  });
  app.get<{ Params: { id: string } }>('/v1/exports/:id', async (req, reply) => {
    const c = await session(req),
      key = req.params.id;
    const get = (n: number) => scope(c, false, (db, b) => readExportPart(db, b, key, n));
    let first: Buffer | null;
    try {
      first = await get(0);
    } catch (e) {
      const code = (e as GraphQLError).extensions?.code;
      return reply
        .code(code === 'FORBIDDEN' ? 403 : code === 'NOT_FOUND' ? 404 : 400)
        .send({ error: { code: code ?? 'INVALID_INPUT' } });
    }
    if (!first) return reply.code(404).send();
    async function* download() {
      yield first!;
      for (let n = 1; ; n++) {
        const chunk = await get(n);
        if (!chunk) return;
        yield chunk;
      }
    }
    return reply
      .type('application/zip')
      .header('cache-control', 'private, no-store')
      .header('content-disposition', 'attachment; filename="fieldwork-export.zip"')
      .send(Readable.from(download()));
  });
}
