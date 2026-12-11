import { expectedWorkspaceHeader, workspaceActorKey } from '../../../packages/contracts/src/workspace-actor.ts';
import {registerOfficeOperations} from './office-operations.ts';
import {workspaceHomeSchema,workspaceHomeResolvers} from './workspace-home.ts';
import {webLanguageSchema,webLanguageResolvers} from './web-language.ts';
import {invoiceContentSchema,invoiceContentResolvers,registerInvoiceContentRoutes} from './invoice-content.ts';
import {teamActivitySchema,teamActivityResolvers} from './team-activity.ts';
import {requestAiSchema,requestAiResolvers} from './request-ai.ts';
import {serviceNoticeSchema,serviceNoticeResolvers,registerServiceNoticeRoutes} from './service-notices.ts';
import {partnerSchema,partnerResolvers,registerPartnerMarketplace} from './partner-marketplace.ts';
import {moneyServicesSchema,moneyServicesResolvers,registerMoneyServicesRoutes} from './money-services.ts';
import {securitySchema,securityResolvers,registerAccountSecurity,ownerFailure} from './account-security.ts';
import {protectOwnerLogin} from '../../../packages/domains/src/account-security.ts';
import {supportSchema,supportResolvers,registerSupport} from './support.ts';
import {websiteSchema,websiteResolvers,registerWebsites} from './websites.ts';
import {marketingSchema,marketingResolvers,registerMarketingRoutes} from './marketing.ts';
import {bookSchema,bookResolvers,registerBookkeeperRoutes} from './bookkeeping.ts';
import {registerCustomReports,customReportSchema,customReportResolvers} from './custom-reports.ts';
import {centralSchema,centralResolvers,registerCentralRoutes} from './central.ts';
import {scheduleSchema,scheduleResolvers} from './report-schedules.ts';
import {reportingSchema,reportingResolvers,registerReportDownloads} from './reporting.ts';
import {retentionSchema,retentionResolvers,registerRetentionRoutes} from './retention.ts';
import {aiSchema,aiResolvers} from './ai.ts';
import {developerSchema,developerResolvers,registerDeveloper} from './developer.ts';
import {automationSchema,automationResolvers,registerAutomationCallbacks} from './automations.ts';
import {registerReceptionist,receptionistSchema,receptionistResolvers} from './receptionist.ts';
import {registerExpenseIntake} from './expense-intake.ts';
import {terminalEnrollmentSchema,terminalEnrollmentResolvers} from './terminal-enrollment.ts';
import {accountingSchema,accountingResolvers,registerAccounting} from './accounting.ts';
import {registerStaffInvitations} from './staff-invitations.ts';
import {recurringBillingSchema,recurringBillingResolvers,registerRecurringHubRoutes} from './recurring-billing.ts';
import {mediaLibrarySchema,mediaLibraryResolvers,registerMediaLibraryRoutes} from './media-library.ts';
import {invoiceImportSchema,invoiceImportResolvers,registerInvoiceImports} from './invoice-imports.ts';
import {financialSchema,financialResolvers} from './financial.ts';
import { registerHealth } from './health.ts';
import { registerCommsProvisioning } from './comms-provisioning.ts';
import {registerInvoiceCheckout,InvoiceRailError} from './invoice-checkout.ts';
import { CrmError } from '../../../packages/domains/src/crm.ts';
import {WorkError} from '../../../packages/domains/src/workforce-access.ts';
import {registerVehicle} from './vehicle.ts';
import {registerFieldTerminal} from './field-terminal.ts';
import {CollectionError} from '../../../packages/domains/src/field-terminal.ts';
import {fieldRecordsSchema,fieldRecordsResolvers,registerFieldRecordRoutes} from './field-records.ts';
import {dispatchExportsSchema,dispatchExportsResolvers,registerDispatchExports} from './dispatch-exports.ts';
import {workforceSchema,workforceResolvers} from './workforce-api.ts';
import {dispatchSchema,dispatchResolvers} from './dispatch.ts';
import {jobsSchema,jobsResolvers} from './jobs.ts';
import {registerFieldSync} from './field-sync.ts';
import {pricebookSchema,pricebookResolvers,registerQuoteCsvUpload} from './pricebook-api.ts';
import {requestSource, staffLoginAccount} from './source.ts';
import Fastify from 'fastify';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { createSchema, createYoga } from 'graphql-yoga';
import type { Pool } from 'pg';
import { authenticate, IdentityError, login, loginWorkspaces, refreshSession, revokeSession } from '../../../packages/domains/src/identity.ts';
import { admit, DocumentLimit, documentCost, GRAPHQL_PATH } from './budget.ts';
import type { BudgetKind, GraphBody } from './budget.ts';
import { resolvers, typeDefs } from './team-api.ts';
import type { ApiContext } from './team-api.ts';
import { customerSchema } from './customer-schema.ts';
import { customerResolvers,registerStaffAttachmentsAndNotices } from './customer-api.ts';
import { crmTransferSchema,crmTransferResolvers } from './crm-transfer.ts';
import { registerQuoteMedia } from './quote-media.ts';
import { MediaError } from '../../../packages/domains/src/quote-media.ts';
import {registerCustomerBanks} from './customer-bank.ts';
import { registerWalletRoutes } from './wallet-routes.ts';
import { quoteSchema,quoteResolvers } from './quote-api.ts';
import { customFieldSchema,customFieldResolvers } from './custom-fields.ts';
import { registerHubQuotes } from './hub-quotes.ts';
import { registerHubRoutes } from './hub-routes.ts';
import { UploadCapacityError } from './upload-limit.ts';
import { HubError } from '../../../packages/domains/src/client-hub.ts';
import { pipelineSchema,pipelineResolvers } from './pipeline.ts';
import { propertyAddressesSchema,propertyAddressesResolvers } from './property-addresses.ts';
import { enterpriseOpsSchema, enterpriseOpsResolvers } from './enterprise-ops.ts';
import { inventorySchema, inventoryResolvers } from './inventory.ts';
import {registerProjectDownloads} from './enterprise-ops.ts';
import {registerRestApi} from './rest-api.ts';
import {registerRealtime} from './realtime.ts';
import {serviceWaiverSchema,serviceWaiverResolvers} from './service-waivers.ts';
import {voipSchema,voipResolvers,registerVoip} from './voip.ts';
import { businessUnitsSchema, businessUnitsResolvers } from './business-units.ts';
import { commissionsSchema, commissionsResolvers } from './commissions.ts';
import { membershipsSchema, membershipsResolvers } from './memberships.ts';
import { changeOrdersSchema, changeOrdersResolvers } from './change-orders.ts';
import { equipmentSchema,equipmentResolvers } from './equipment.ts';
import { propertySchema,propertyResolvers } from './property-api.ts';
import {registerQuoteWebhooks} from './quote-webhooks.ts';
import { quoteDeliverySchema,quoteDeliveryResolvers,registerStaffQuoteLogo } from './quote-delivery.ts';
import { hubSettingsSchema,hubSettingsResolvers } from './hub-settings.ts';
import { formEditorSchema,formEditorResolvers } from './form-editor.ts';
import { publicError,registerPublicForms } from './public-forms.ts';

export interface ApiOptions {
  appPool: Pool;
  identityPool: Pool;
  publicPool?: Pool;
  requireTls?: boolean;
  trustLoopbackTlsProxy?: boolean;
  logger?: boolean | object;
}

function failure(reply: FastifyReply, status: number, code: string, message: string) {
  if (status === 401) reply.header('www-authenticate','Bearer realm="fsm"');
  return reply.code(status).send({error:{code,message}});
}
class WorkspaceChanged extends Error {}

export function extendCommandTimeout(request: FastifyRequest): void {
  request.raw.setTimeout?.(120000);
}

function bearer(request: FastifyRequest): string {
  const match = /^Bearer ([A-Za-z0-9._-]{1,160})$/i.exec(request.headers.authorization ?? '');
  if (!match) throw new IdentityError();
  return match[1];
}

async function verifyPool(pool: Pool, role: string, otherRole: string) {
  const { rows } = await pool.query<{valid:boolean}>(`
    SELECT pg_has_role(current_user,$1,'USAGE') AND NOT pg_has_role(current_user,$2,'MEMBER')
    AND NOT EXISTS (SELECT FROM pg_roles r WHERE pg_has_role(session_user,r.oid,'MEMBER')
        AND (r.rolsuper OR r.rolbypassrls OR r.rolcreaterole))
    AND NOT EXISTS (SELECT FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname IN ('fsm','public','fsm_api_guard') AND c.relkind IN ('r','p') AND pg_has_role(session_user,c.relowner,'MEMBER'))
    AS valid`, [role,otherRole]);
  if (!rows[0]?.valid) throw new Error('Database login does not satisfy the required ' + role + ' privilege boundary');
}

// pg-pool reports queue expiry and new TCP connection expiry with different messages.
const poolTimeoutCategory = new Map([
  ['timeout exceeded when trying to connect', 'pool_checkout_timeout'],
  ['Connection terminated due to connection timeout', 'pool_connect_timeout'],
]);

const loginSchema = {
  type:'object',additionalProperties:false,required:['email','password'],
  properties:{
    tenantId:{type:'string',pattern:'^[a-fA-F0-9]{8}(-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}$'},
    email:{type:'string',minLength:1,maxLength:320},password:{type:'string',minLength:1,maxLength:1024},
    deviceRef:{type:'string',minLength:1,maxLength:256}
  }
} as const;
const graphSchema = {
  type:'object',additionalProperties:false,required:['query'],
  properties:{query:{type:'string',minLength:1,maxLength:32768},operationName:{type:'string',maxLength:255},variables:{type:'object'}}
} as const;

function isLoopback(address: string|undefined) {
  return address === '::1' || address === '127.0.0.1' || address === '::ffff:127.0.0.1';
}

class ApiLogController extends Fastify.LogController {
  override routeNotFound(request: FastifyRequest) {
    // Fastify's default message includes the complete unmatched URL.
    request.log.info('Route not found');
  }
}

const sensitiveLogKey = /^(password|passcode|token|access_?token|refresh_?token|secret|api_?key|authorization|cookie|set-cookie|x-fsm-source-proof)$/i;

function redactLogFields(record: Record<string, unknown>, depth: number): void {
  for (const key of Object.keys(record)) {
    const value = record[key];
    if (sensitiveLogKey.test(key)) record[key] = '[Redacted]';
    else if (value !== null && typeof value === 'object') {
      if (depth >= 64) record[key] = '[Truncated]';
      else redactLogFields(value as Record<string, unknown>, depth + 1);
    }
  }
}

function sanitizeLogLine(line: string): string {
  // Pino has already handled circular references, request/error serializers and child bindings.
  const record = JSON.parse(line);
  redactLogFields(record, 0);
  return JSON.stringify(record) + '\n';
}

export async function buildServer(options: ApiOptions): Promise<FastifyInstance> {
  const { appPool, identityPool, publicPool = appPool } = options;
  if (publicPool !== appPool) await verifyPool(publicPool,'fsm_app_runtime','fsm_identity_runtime');
  await Promise.all([verifyPool(appPool,'fsm_app_runtime','fsm_identity_runtime'),verifyPool(identityPool,'fsm_identity_runtime','fsm_app_runtime')]);
  const loggingEnabled = process.env.NODE_ENV !== 'test' &&
    (process.env.NODE_ENV === 'production' || process.env.FSM_LOG_LEVEL !== undefined);
  const logger = (options.logger ?? loggingEnabled) && {
    level: process.env.FSM_LOG_LEVEL ?? 'info',
    // Hub and callback URLs carry customer credentials in both paths and queries.
    serializers: { req: (req: FastifyRequest) => ({ method: req.method, route: req.routeOptions?.url }) },
    ...(typeof options.logger === 'object' && options.logger),
    hooks: { streamWrite: sanitizeLogLine },
  };
  const app = Fastify({bodyLimit:65536,requestTimeout:15000,connectionTimeout:15000,
    logController: new ApiLogController(),
    ajv:{customOptions:{removeAdditional:false,coerceTypes:false}}, logger});
  const schema = createSchema<ApiContext>({
      typeDefs: [
        typeDefs,
        workspaceHomeSchema,
        webLanguageSchema,
        invoiceContentSchema,
        teamActivitySchema,
        serviceNoticeSchema,
        partnerSchema,
        moneyServicesSchema,
        securitySchema,
        supportSchema,
        websiteSchema,
        customReportSchema,
        marketingSchema,
        requestAiSchema,
        bookSchema,
        centralSchema,
        scheduleSchema,
        reportingSchema,
        retentionSchema,
        aiSchema,
        developerSchema,
        automationSchema,
        receptionistSchema,
        mediaLibrarySchema,
        invoiceImportSchema,
        accountingSchema,
        recurringBillingSchema,
        financialSchema,
        terminalEnrollmentSchema,
        fieldRecordsSchema,
        workforceSchema,
        dispatchExportsSchema,
        dispatchSchema,
        jobsSchema,
        quoteSchema,
        quoteDeliverySchema,
        pricebookSchema,
        hubSettingsSchema,
        customerSchema,
        formEditorSchema,
        crmTransferSchema,
        customFieldSchema,
        pipelineSchema,
        propertyAddressesSchema,
        propertySchema,
        equipmentSchema,
        membershipsSchema,
        changeOrdersSchema,
        enterpriseOpsSchema,
        inventorySchema,
        commissionsSchema,
        businessUnitsSchema,
        serviceWaiverSchema,
        voipSchema,
      ],
      resolvers: [
        resolvers,
        workspaceHomeResolvers,
        webLanguageResolvers,
        invoiceContentResolvers,
        teamActivityResolvers,
        serviceNoticeResolvers,
        partnerResolvers,
        moneyServicesResolvers(identityPool),
        securityResolvers,
        supportResolvers,
        websiteResolvers,
        customReportResolvers,
        marketingResolvers,
        requestAiResolvers,
        bookResolvers,
        centralResolvers(identityPool),
        scheduleResolvers,
        reportingResolvers,
        retentionResolvers,
        aiResolvers,
        developerResolvers,
        automationResolvers,
        receptionistResolvers,
        mediaLibraryResolvers,
        invoiceImportResolvers,
        accountingResolvers,
        recurringBillingResolvers,
        financialResolvers,
        terminalEnrollmentResolvers,
        fieldRecordsResolvers,
        workforceResolvers,
        dispatchExportsResolvers,
        dispatchResolvers,
        jobsResolvers,
        quoteResolvers,
        quoteDeliveryResolvers,
        pricebookResolvers,
        hubSettingsResolvers,
        customerResolvers,
        formEditorResolvers,
        crmTransferResolvers,
        customFieldResolvers,
        pipelineResolvers,
        propertyAddressesResolvers,
        propertyResolvers,
        equipmentResolvers,
        membershipsResolvers,
        changeOrdersResolvers,
        enterpriseOpsResolvers,
        inventoryResolvers,
        commissionsResolvers,
        businessUnitsResolvers,
        serviceWaiverResolvers,
        voipResolvers,
      ],
    });
  const yoga = createYoga<ApiContext>({
    schema,
    graphqlEndpoint: GRAPHQL_PATH,
    graphiql: false,
    logging: false,
    cors: false,
    maskedErrors: true,
    landingPage: false,
    batching: false,
  });
  const secureProxy = (request: FastifyRequest) => options.trustLoopbackTlsProxy === true &&
    isLoopback(request.raw.socket.remoteAddress) && request.headers['x-forwarded-proto'] === 'https';
  const tls = (request: FastifyRequest) => ('encrypted' in request.raw.socket && request.raw.socket.encrypted === true) || secureProxy(request);
  app.addHook('onRequest', async (request, reply) => {
    reply.header('cache-control','no-store').header('x-content-type-options','nosniff');
    const probe = ['GET','HEAD'].includes(request.method) && ['/health','/ready'].includes(request.routeOptions.url ?? '');
    if (!probe && (options.requireTls ?? process.env.NODE_ENV==='production') && !tls(request)) {
      return failure(reply,403,'tls_required','Secure transport is required.');
    }
  });
  const failedAdmission = new WeakMap<FastifyRequest, BudgetKind>();
  async function admitRequest(request: FastifyRequest, stage: BudgetKind, subject: string, cost: number) {
    try {
      return await admit(stage.startsWith('staff_') ? appPool : publicPool, stage, subject, cost);
    } catch (error) {
      failedAdmission.set(request, stage);
      throw error;
    }
  }
  app.setErrorHandler((err, request, reply) => {
    if ((err as {extensions?:{code?:string}}).extensions?.code === 'SESSION_EXPIRED')
      return failure(reply,401,'SESSION_EXPIRED','Your session has expired. Sign in again.');
    if ((err as {code?:string}).code === 'QU001') return failure(reply,413,'STORAGE_QUOTA_EXCEEDED','Storage quota exceeded.');
    if (err instanceof WorkspaceChanged) return failure(reply,409,'WORKSPACE_CHANGED',err.message);
    if(err instanceof WorkError || err instanceof CrmError)return failure(reply,{INVALID_INPUT:400,NOT_FOUND:404,FORBIDDEN:403,CONFLICT:409}[err.code],err.code,err.message);
    if(err instanceof InvoiceRailError)return failure(reply,503,'PROCESSOR_UNAVAILABLE',err.message);
    if(err instanceof CollectionError)return failure(reply,err.status,'TERMINAL_COLLECTION',err.message);
    if(err instanceof MediaError)return failure(reply,err.status,'QUOTE_MEDIA',err.message);
    if(err instanceof UploadCapacityError) {
      reply.header('retry-after','2');
      return failure(reply,429,'UPLOAD_CAPACITY',err.message);
    }
    if(err instanceof HubError) {
      const status={UNAUTHORIZED:401,REVERIFY:401,FORBIDDEN:403,NOT_FOUND:404,CONFLICT:409,INVALID_INPUT:400}[err.code];
      return failure(reply,status,err.code,err.message);
    }
    const problem=publicError(err);
    if(problem) {
      if(problem.retryAfter) reply.header('retry-after',problem.retryAfter);
      return failure(reply,problem.status,problem.code,problem.message);
    }
    if (err instanceof IdentityError) return failure(reply,401,err.code,err.message);
    if (err instanceof DocumentLimit) return failure(reply,400,'invalid_query',err.message);
    const error = err as {statusCode?:number};
    if (error.statusCode && [400,413,415].includes(error.statusCode)) {
      return failure(reply,error.statusCode,'invalid_request','The request does not match the accepted format.');
    }
    // Report operational categories without recording request bodies, credentials or DB error text.
    const cause = err as { code?: string; message?: string };
    const recognized = ['40001', '40P01', '53300', '55P03', '57014', '57P01', 'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT'];
    const category = poolTimeoutCategory.get(cause.message ?? '') ??
      (recognized.includes(cause.code ?? '') ? cause.code : 'unexpected');
    const admissionStage = failedAdmission.get(request);
    console.warn('api.unexpected_error', {
      route: request.routeOptions.url, method: request.method, category, ...(admissionStage && { admissionStage }),
      applicationPoolWaiting: appPool.waitingCount, identityPoolWaiting: identityPool.waitingCount,
    });
    return failure(reply,500,'internal_error','The request could not be completed.');
  });
  registerPublicForms(app,publicPool);
  registerQuoteWebhooks(app,publicPool);
  registerHubRoutes(app,publicPool);
  registerHubQuotes(app,publicPool);
  registerWalletRoutes(app,publicPool);
  registerCustomerBanks(app,publicPool);
  registerHealth(app, appPool);
  registerRecurringHubRoutes(app,publicPool);
  async function staffActor(request: FastifyRequest) {
    const actor = await authenticate(identityPool, bearer(request));
    const expected = request.headers[expectedWorkspaceHeader];
    if (expected !== undefined && expected !== workspaceActorKey(actor)) {
      throw new WorkspaceChanged('Your active workspace or team member changed. Reload this page before continuing.');
    }
    return actor;
  }
  const staffSession=async(request:FastifyRequest):Promise<ApiContext>=>({actor:await staffActor(request),appPool,transport:tls(request)?'tls':'authenticated_service'});
  registerCommsProvisioning(app,staffSession,appPool);
  registerInvoiceCheckout(app,publicPool,staffSession);
  registerQuoteMedia(app,staffSession);
  registerFieldSync(app,staffSession);
  registerStaffInvitations(app,publicPool,identityPool,staffSession);
  await registerReceptionist(app,publicPool,staffSession);
  registerAutomationCallbacks(app,publicPool);
  registerRestApi(app,publicPool,schema);
  registerDeveloper(app,publicPool,identityPool);
  registerRetentionRoutes(app,publicPool);
  registerCentralRoutes(app,staffSession,identityPool);
  registerCustomReports(app,staffSession);
  registerReportDownloads(app,staffSession);
  registerInvoiceContentRoutes(app,publicPool,staffSession);
  registerBookkeeperRoutes(app,appPool,identityPool,publicPool);
  registerMarketingRoutes(app,publicPool);
  registerWebsites(app,publicPool,staffSession);
  registerSupport(app,appPool,identityPool,publicPool);
  registerPartnerMarketplace(app,publicPool,staffSession);
  registerServiceNoticeRoutes(app,publicPool);
  registerMoneyServicesRoutes(app,publicPool,identityPool);
  registerAccountSecurity(app,appPool,identityPool,publicPool);
  registerAccounting(app,publicPool);
  registerProjectDownloads(app,staffSession);
  registerRealtime(app,appPool,staffSession);
  registerVoip(app,publicPool,staffSession);
  registerExpenseIntake(app,publicPool,staffSession);
  registerVehicle(app,appPool,staffSession,publicPool);
  registerFieldTerminal(app,publicPool,staffSession);
  registerFieldRecordRoutes(app,staffSession);
  registerDispatchExports(app,publicPool,staffSession);
  registerStaffQuoteLogo(app,staffSession);
  registerQuoteCsvUpload(app,staffSession);
  registerInvoiceImports(app,staffSession);
  registerOfficeOperations(app,appPool,identityPool,staffSession);
  registerMediaLibraryRoutes(app,staffSession);
  registerStaffAttachmentsAndNotices(app,staffSession);
  type LoginInput = Parameters<typeof login>[1];
  for (const path of ['/v1/session/login','/v1/session/workspaces']) {
    app.post<{Body:LoginInput}>(path,{schema:{body:loginSchema}},async (request,reply) => {
      reply.header('cache-control','no-store');
      const {email,tenantId} = request.body;
      // Reject at the source limit before allocating additional buckets for guessed addresses.
      const source = await admitRequest(request,'login_source',requestSource(request),1);
      if (!source.allowed) {
        reply.header('retry-after',source.wait_seconds);
        return failure(reply,429,'rate_limited','Too many login attempts.');
      }
      const workspace = path === '/v1/session/workspaces' ? '' : tenantId ?? '';
      const account = await admitRequest(request,'login_account',staffLoginAccount(workspace,email,requestSource(request)),1);
      if (!account.allowed) {
        reply.header('retry-after',account.wait_seconds);
        return failure(reply,429,'rate_limited','Too many login attempts.');
      }
      let issued;
      try {
        if (path.endsWith('/workspaces')) return { workspaces: await loginWorkspaces(identityPool, request.body) };
        issued = await login(identityPool,request.body);
        if ('requiresWorkspaceSelection' in issued) return reply.code(202).send(issued);
      }
      catch(e){if(e instanceof IdentityError)throw e;return ownerFailure(reply,e);}
      let session;
      try {session=await protectOwnerLogin(publicPool, identityPool, issued, String(request.headers['x-fieldwork-device-trust'] ?? ''));}
      catch(e){await revokeSession(identityPool,issued.accessToken).catch(()=>{});return ownerFailure(reply,e);}
      if ('verificationRequired' in session) reply.code(202);
      return 'verificationRequired' in session ? session : {...session, serverNow: new Date().toISOString()};
    });
  }
  app.post<{Body:{refreshToken?:string}}>('/v1/session/refresh', {bodyLimit: 2048}, async (request, reply) => {
    reply.header('cache-control', 'no-store');
    const source = await admitRequest(request, 'login_source', requestSource(request), 1);
    if (!source.allowed) {
      reply.header('retry-after', source.wait_seconds);
      return failure(reply, 429, 'rate_limited', 'Too many session refresh attempts.');
    }
    return refreshSession(identityPool, request.body?.refreshToken ?? '');
  });
  app.get('/v1/me',async request => authenticate(identityPool,bearer(request)));
  app.post('/v1/session/logout',async (request,reply) => {
    if (request.body != null && (typeof request.body!=='object' || Object.keys(request.body).length!==0 || Array.isArray(request.body))) {
      return failure(reply,400,'invalid_request','Logout takes no parameters.');
    }
    await revokeSession(identityPool,bearer(request));
    return reply.code(204).send();
  });
  const graphActors = new WeakMap<FastifyRequest, ApiContext['actor']>();
  app.post<{Body:GraphBody}>(GRAPHQL_PATH,{
    schema:{body:graphSchema},bodyLimit:18_000_000,
    errorHandler(error, request, reply) {
      if ((error as { statusCode?: number }).statusCode === 413) {
        // Drain without buffering so a client still writing its body can read the 413.
        reply.removeHeader('connection');
        request.raw.resume();
        return failure(reply,413,'PAYLOAD_TOO_LARGE','Upload exceeds the maximum allowed file size.');
      }
      throw error;
    },
    onRequest:async request=>{graphActors.set(request,await staffActor(request));}
  },async (request,reply) => {
    const actor = graphActors.get(request)!;
    let cost=1;
    let documentError: unknown;
    try { cost=documentCost(request.body); } catch (err) { documentError=err; }
    const member=await admitRequest(request,'staff_member',actor.tenantId+'/'+actor.memberId,cost);
    if (!member.allowed) {
      reply.header('retry-after',member.wait_seconds);
      return failure(reply,429,'rate_limited','Your staff API budget is exhausted.');
    }
    const budget=await admitRequest(request,'staff_graphql',actor.tenantId,cost);
    reply.header('x-ratelimit-limit',2500).header('x-ratelimit-remaining',budget.remaining)
      .header('x-ratelimit-window',300).header('x-query-cost',cost)
      .header('x-query-cost-limit',10000).header('x-query-cost-remaining',budget.cost_remaining);
    if (!budget.allowed) {
      reply.header('retry-after',budget.wait_seconds);
      return failure(reply,429,'rate_limited','The current API budget is exhausted.');
    }
    if (documentError) throw documentError;
    const result=await yoga.fetch('http://api.local'+GRAPHQL_PATH,{
      method:'POST',headers:{'content-type':'application/json',accept:'application/json'},body:JSON.stringify(request.body)
    },{staffRequest:request,actor,appPool,transport:tls(request)?'tls':'authenticated_service',
        extendCommandTimeout:()=>extendCommandTimeout(request)});
    const retryAfter=result.headers.get('retry-after');
    if (retryAfter) reply.header('retry-after',retryAfter);
    return reply.code(result.status).type('application/json').send(await result.text());
  });
  return app;
}
