import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { buildSchema, graphql, GraphQLError, introspectionFromSchema } from 'graphql';
import type { Pool, PoolClient } from 'pg';
import {
  exchange,
  revokeToken,
  withDelegation,
  createDeveloperApp,
  createSandbox,
  openSandbox,
  marketplace,publishedMarketplace,
  consentDetails,
  grantConsent,
  checkMember,
  stop,
  uuid,
  DeveloperError,
  type ConsentInput,
  type TokenInput,
  type Delegation,
} from '../../../packages/domains/src/developer-oauth.ts';
import {
  callMcpTool,
  discoverTools,
  isLookup,
  searchRecords,
  readDeveloperSnapshot,
} from '../../../packages/domains/src/assistant-tools.ts';
import { withStaffContext, type ApiContext } from './staff-context.ts';
import { analyzeDocument, DocumentLimit, type GraphBody } from './budget.ts';
import {
  subscribe,
  hooks,
  manageHook,
  receiveSimHook,
  type HookInput,
} from '../../../packages/domains/src/developer-events.ts';
import { randomUUID } from 'node:crypto';
export const developerSchema = `
 input DeveloperHookInput{grantId:ID!,topic:String!,mode:String!,endpoint:String,failures:Int}
 input DeveloperAppInput{name:String!,slug:String!,redirectUris:[String!]!,scopes:[String!]!,confidential:Boolean!}
 input AppConsentInput{clientId:ID!,redirectUri:String!,scopes:[String!]!,state:String!,codeChallenge:String!}
 extend type Query{publishedMarketplace(search:String="",after:ID,limit:Int=40):Answers!,pendingMarketplaceReviews:Answers!,developerHooks:Answers!,apiUsage(appId:ID!):Answers!,marketplaceListings:Answers!,authorizationDetails(input:AppConsentInput!):Answers!,connectedApplications:Answers!}
 extend type Mutation{invitePrivateApp(appId:ID!,workspaceId:ID!):Boolean!,reviewMarketplaceApp(appId:ID!,publish:Boolean!,note:String!):Boolean!,createDeveloperSandbox:Answers!,openDeveloperSandbox(id:ID!):Answers!,subscribeWebhook(input:DeveloperHookInput!):Answers!,disableWebhook(id:ID!):Boolean!,retryWebhook(id:ID!):Boolean!,submitMarketplaceListing(appId:ID!):Boolean!,registerDeveloperApp(input:DeveloperAppInput!):Answers!,authorizePartner(input:AppConsentInput!):Answers!,authorizeAssistantConnection(input:AppConsentInput!):Answers!,revokePartner(grantId:ID!):Boolean!}
`;
function staff<R>(ctx: ApiContext, write: boolean, fn: Parameters<typeof withStaffContext<R>>[2]) {
  return withStaffContext(ctx, write, fn).catch((e) => {
    if (e instanceof DeveloperError)
      throw new GraphQLError(e.message, { extensions: { code: e.code.toUpperCase() } });
    throw e;
  });
}
const approve = (_: unknown, { input }: { input: ConsentInput }, ctx: ApiContext) =>
  staff(ctx, true, (db, p) => grantConsent(db, p, ctx.actor, input));
export const developerResolvers = {
  Query: {
    pendingMarketplaceReviews: (_: unknown, _a: unknown, c: ApiContext) =>
      staff(c, false, async (db, p) => {
        checkMember(p, 'AP-140', true);
        return (
          await db.query('SELECT * FROM fsm.pending_apps($1,$2,$3)', [
            c.actor.tenantId,
            c.actor.memberId,
            c.actor.sessionId,
          ])
        ).rows;
      }),
    developerHooks: (_: unknown, _a: unknown, c: ApiContext) => staff(c, false, hooks),
    apiUsage: (_: unknown, { appId }: { appId: string }, c: ApiContext) =>
      staff(c, false, async (db, p) => {
        checkMember(p, 'AP-141');
        return (
          (
            await db.query(
              "SELECT count(e.id)::integer AS requests,coalesce(sum(e.cost),0)::integer AS cost,2500 AS requestLimit,50000 AS costLimit FROM oauth_apps a LEFT JOIN api_usage_events e ON e.app_id=a.id AND e.tenant_id=$2 AND e.occurred_at>clock_timestamp()-interval '5 minutes' WHERE a.id=$1 AND(a.registered_tenant=$2 OR EXISTS(SELECT FROM oauth_grants g WHERE g.app_id=a.id AND g.tenant_id=$2 AND g.revoked_at IS NULL)) GROUP BY a.id",
              [uuid(appId), p.account.id],
            )
          ).rows[0] ?? stop('not_found', 'Application unavailable.')
        );
      }),
    publishedMarketplace: (_:unknown,a:{search:string;after?:string;limit:number},c:ApiContext)=>staff(c,false,(db,p)=>publishedMarketplace(db,p,a.search,a.after??null,a.limit)),
    marketplaceListings: (_: unknown, _a: unknown, c: ApiContext) => staff(c, false, marketplace),
    authorizationDetails: (_: unknown, { input }: { input: ConsentInput }, c: ApiContext) =>
      staff(c, false, (db, p) => consentDetails(db, p, input)),
    connectedApplications: (_: unknown, _a: unknown, c: ApiContext) =>
      staff(c, false, async (db, p) => {
        checkMember(p, 'AP-110');
        return (
          await db.query(
            'SELECT g.id,a.display_name AS name,g.member_id AS "memberId",g.scopes,g.issued_at AS "issuedAt",g.revoked_at AS "revokedAt" FROM oauth_grants g JOIN oauth_apps a ON a.id=g.app_id WHERE g.tenant_id=$1 AND ($2 IN(\'owner\',\'admin\') OR g.member_id=$3) ORDER BY g.issued_at DESC LIMIT 100',
            [p.account.id, p.principal.role, p.principal.memberId],
          )
        ).rows;
      }),
  },
  Mutation: {
    invitePrivateApp: (
      _: unknown,
      { appId, workspaceId }: { appId: string; workspaceId: string },
      c: ApiContext,
    ) =>
      staff(c, true, async (db, p) => {
        checkMember(p, 'AP-140', true);
        const target = uuid(workspaceId);
        return !!(
          await db.query(
            "UPDATE oauth_apps SET invited_tenants=CASE WHEN $3=ANY(invited_tenants) THEN invited_tenants ELSE array_append(invited_tenants,$3) END WHERE id=$1 AND registered_tenant=$2 AND visibility IN('private','pending') AND cardinality(invited_tenants)<300",
            [uuid(appId), p.account.id, target],
          )
        ).rowCount;
      }),
    reviewMarketplaceApp: (
      _: unknown,
      { appId, publish, note }: { appId: string; publish: boolean; note: string },
      c: ApiContext,
    ) =>
      staff(c, true, async (db, p) => {
        checkMember(p, 'AP-140', true);
        return (
          await db.query('SELECT fsm.review_marketplace($1,$2,$3,$4,$5,$6) AS accepted', [
            c.actor.tenantId,
            c.actor.memberId,
            c.actor.sessionId,
            uuid(appId),
            publish,
            note,
          ])
        ).rows[0].accepted;
      }),
    createDeveloperSandbox: (_: unknown, _a: unknown, c: ApiContext) =>
      staff(c, true, (db, p) => createSandbox(db, p, c.actor)),
    openDeveloperSandbox: (_: unknown, { id }: { id: string }, c: ApiContext) =>
      staff(c, true, (db, p) => openSandbox(db, p, c.actor, id)),
    subscribeWebhook: (_: unknown, { input }: { input: HookInput }, c: ApiContext) =>
      staff(c, true, (db, p) => subscribe(db, p, input)),
    disableWebhook: (_: unknown, { id }: { id: string }, c: ApiContext) =>
      staff(c, true, (db, p) => manageHook(db, p, id, false)),
    retryWebhook: (_: unknown, { id }: { id: string }, c: ApiContext) =>
      staff(c, true, (db, p) => manageHook(db, p, id, true)),
    submitMarketplaceListing: (_: unknown, { appId }: { appId: string }, c: ApiContext) =>
      staff(c, true, async (db, p) => {
        checkMember(p, 'AP-140', true);
        return !!(
          await db.query(
            "UPDATE oauth_apps SET visibility='pending',submitted_at=now() WHERE id=$1 AND registered_tenant=$2 AND visibility='private'",
            [uuid(appId), p.account.id],
          )
        ).rowCount;
      }),
    registerDeveloperApp: (
      _: unknown,
      { input }: { input: Parameters<typeof createDeveloperApp>[3] },
      c: ApiContext,
    ) => staff(c, true, (db, p) => createDeveloperApp(db, p, c.actor, input)),
    authorizePartner: approve,
    authorizeAssistantConnection: approve,
    revokePartner: (_: unknown, { grantId }: { grantId: string }, c: ApiContext) =>
      staff(c, true, async (db, p) => {
        checkMember(p, 'AP-111', true);
        return !!(
          await db.query(
            "UPDATE oauth_grants SET revoked_at=now(),revocation_reason='admin_revocation' WHERE tenant_id=$1 AND id=$2 AND revoked_at IS NULL",
            [p.account.id, uuid(grantId)],
          )
        ).rowCount;
      }),
  },
};
const apiSchema = buildSchema(`
 type Record {id:ID!,label:String!,state:String!,totalMinor:String,currency:String}
 type Export {id:ID!,status:String!,records:[Record!],nextCursor:String,requiresNewPricingExport:Boolean!}
 type WrittenRecord {id:ID!,totalMinor:String,depositMinor:String}
 input PartnerClientInput {requestId:ID!,clientId:ID,expectedRevision:Int,displayName:String!,kind:String!}
 input PartnerPropertyInput {requestId:ID!,clientId:ID!,propertyId:ID,expectedRevision:Int,addressLine:String!,city:String!,region:String,postalCode:String,countryCode:String!,latitude:Float,longitude:Float}
 input PartnerRequestInput {requestId:ID!,clientId:ID!,propertyId:ID,summary:String!}
 input PartnerQuoteLine {name:String!,description:String,quantity:String!,unitPriceMinor:String!}
 input PartnerQuoteInput {requestId:ID!,clientId:ID!,propertyId:ID,lines:[PartnerQuoteLine!]!,terms:String,depositMode:String,depositAmountMinor:String,depositBps:Int,globalDiscountBps:Int}
 type Query {search(kind:String!,query:String,id:ID,limit:Int):[Record!]!,exportResult(id:ID!,after:String,limit:Int):Export!}
 type Mutation {upsertClient(input:PartnerClientInput!):WrittenRecord!,upsertProperty(input:PartnerPropertyInput!):WrittenRecord!,createRequest(input:PartnerRequestInput!):WrittenRecord!,createQuote(input:PartnerQuoteInput!):WrittenRecord!,queueExport(kind:String!):Export!}
`);
// Throw across the transaction boundary to roll back earlier writes in a multi-field mutation.
class GraphOperationFailure extends Error {
  messages: string[];
  constructor(messages: string[]) {
    super('Invalid GraphQL operation.');
    this.messages = messages;
  }
}
const origin = (kind: 'api' | 'web') => {
  const o =
    process.env[kind === 'api' ? 'FSM_PUBLIC_API_ORIGIN' : 'FSM_PUBLIC_WEB_ORIGIN'] ??
    (kind === 'api' ? process.env.FSM_API_ORIGIN : process.env.FSM_WEB_ORIGIN) ??
    'http://127.0.0.1:' +
      (kind === 'api' ? (process.env.FSM_PORT ?? 4000) : (process.env.FSM_WEB_PORT ?? 3000));
  const u = new URL(o);
  if (process.env.NODE_ENV === 'production' && u.protocol !== 'https:')
    throw new DeveloperError('server_error', 'Configure HTTPS public API and web origins.');
  return u.origin;
};
export const token = (req: FastifyRequest) => {
  const s = /^Bearer ([^ ]+)$/i.exec(req.headers.authorization ?? '');
  if (!s) return stop('invalid_token', 'A bearer token is required.');
  return s[1];
};
export async function budget(db: PoolClient, d: Delegation, cost: number, reply: FastifyReply) {
  if (!Number.isSafeInteger(cost) || cost < 1 || cost > 5000)
    stop('invalid_request', 'Query is too complex.');
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [d.actor.tenantId + '/' + d.app]);
  await db.query(
    "DELETE FROM api_usage_events WHERE tenant_id=$1 AND app_id=$2 AND occurred_at<=clock_timestamp()-interval '5 minutes'",
    [d.actor.tenantId, d.app],
  );
  const r = (
      await db.query(
        "SELECT count(*)::integer AS requests,coalesce(sum(cost),0)::integer AS cost,coalesce(ceil(extract(epoch from min(occurred_at)+interval '5 minutes'-clock_timestamp())),300)::int AS wait FROM api_usage_events WHERE tenant_id=$1 AND app_id=$2",
        [d.actor.tenantId, d.app],
      )
    ).rows[0],
    blocked = r.requests >= 2500 || r.cost + cost > 50000;
  reply
    .header('X-RateLimit-Limit', 2500)
    .header('X-RateLimit-Remaining', Math.max(0, 2499 - r.requests))
    .header('X-Query-Cost', cost)
    .header('X-Cost-Limit', 50000)
    .header('X-Cost-Remaining', Math.max(0, 50000 - r.cost - cost))
    .header('X-RateLimit-Reset', Math.max(1, r.wait));
  if (blocked) {
    reply.header('Retry-After', Math.max(1, r.wait));
    stop('rate_limited', 'Application rate or cost budget exhausted.');
  }
  await db.query('INSERT INTO api_usage_events(tenant_id,app_id,cost) VALUES($1,$2,$3)', [
    d.actor.tenantId,
    d.app,
    cost,
  ]);
}
function decodeOAuthClient(value: string) {
  try {
    return decodeURIComponent(value);
  } catch {
    return stop('invalid_client', 'Invalid client authorization.');
  }
}
export function denied(reply: FastifyReply, e: unknown) {
  const known = e instanceof DeveloperError,
    code = known ? e.code : e instanceof DocumentLimit ? 'invalid_request' : 'server_error',
    status =
      code === 'server_error' ? 500 : code === 'unavailable' ? 503 :
      code === 'invalid_token' || code === 'invalid_client'
        ? 401
        : code === 'forbidden'
          ? 403
          : code === 'not_found'
            ? 404
            : code === 'conflict'
              ? 409
              : code === 'rate_limited'
                ? 429
                : 400;
  if (status === 401)
    reply.header(
      'WWW-Authenticate',
      'Bearer resource_metadata="' + origin('api') + '/.well-known/oauth-protected-resource"',
    );
  return reply
    .code(status)
    .send({
      error: code,
      error_description: status >= 500 ? 'The service could not complete the request.'
        : known || e instanceof DocumentLimit ? e.message : 'Invalid request.',
    });
}
export function registerDeveloper(app: FastifyInstance, appPool: Pool, _identityPool?: Pool) {
  app.register(async (r) => {
    r.removeContentTypeParser('application/json');
    r.addContentTypeParser('application/json', { parseAs: 'string', bodyLimit: 32768 }, (_req, b, done) =>
      done(null, b),
    );
    r.post<{ Params: { t: string; id: string }; Body: string }>(
      '/v1/developer-simulator/hooks/:t/:id',
      async (req, reply) => {
        try {
          return reply
            .code(
              await receiveSimHook(
                appPool,
                req.params.t,
                req.params.id,
                req.body,
                String(req.headers['x-fieldwork-signature'] ?? ''),
              ),
            )
            .send();
        } catch {
          return reply.code(400).send();
        }
      },
    );
  });
  app.get('/.well-known/oauth-authorization-server', async () => ({
    issuer: origin('api'),
    authorization_endpoint: origin('api') + '/oauth/authorize',
    token_endpoint: origin('api') + '/oauth/token',
    revocation_endpoint: origin('api') + '/oauth/revoke',
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    token_endpoint_auth_methods_supported: ['none', 'client_secret_basic', 'client_secret_post'],
    code_challenge_methods_supported: ['S256'],
  }));
  app.get('/.well-known/oauth-protected-resource', async () => ({
    resource: origin('api') + '/mcp',
    authorization_servers: [origin('api')],
    bearer_methods_supported: ['header'],
  }));
  app.get<{ Querystring: Record<string, string> }>('/oauth/authorize', async (req, reply) => {
    const q = req.query;
    if (q.response_type !== 'code' || q.code_challenge_method !== 'S256')
      return reply.code(400).send({ error: 'unsupported_request' });
    const url = new URL('/developers/consent', origin('web'));
    for (const k of ['client_id', 'redirect_uri', 'scope', 'state', 'code_challenge']) {
      if (typeof q[k] !== 'string' || q[k].length > 1024)
        return reply.code(400).send({ error: 'invalid_request' });
      url.searchParams.set(k, q[k]);
    }
    return reply.redirect(url.toString(), 302);
  });
  app.register(async (router) => {
    router.addContentTypeParser(
      'application/x-www-form-urlencoded',
      { parseAs: 'string', bodyLimit: 8192 },
      (_r, b, cb) => cb(null, Object.fromEntries(new URLSearchParams(String(b)))),
    );
    router.post<{ Body: { token: string; client_id: string; client_secret?: string } }>(
      '/oauth/revoke',
      async (req, reply) => {
        try {
          const i = { ...req.body };
          if (req.headers.authorization) {
            const b = /^Basic ([A-Za-z0-9+/=]+)$/.exec(req.headers.authorization);
            if (!b || i.client_secret) stop('invalid_client', 'Invalid client authorization.');
            const encoded = Buffer.from(b[1], 'base64').toString(),
              at = encoded.indexOf(':');
            if (at < 1) stop('invalid_client', 'Invalid client authorization.');
            i.client_id = decodeURIComponent(encoded.slice(0, at));
            i.client_secret = decodeURIComponent(encoded.slice(at + 1));
          }
          await revokeToken(appPool, i);
          return reply.header('Cache-Control', 'no-store').code(200).send();
        } catch (e) {
          return denied(reply, e);
        }
      },
    );
    router.post<{ Body: TokenInput }>('/oauth/token', async (req, reply) => {
      try {
        let i = req.body;
        if (!i || typeof i !== 'object') stop('invalid_request', 'Invalid token request.');
        if (req.headers.authorization) {
          const basic = /^Basic ([A-Za-z0-9+/=]+)$/.exec(req.headers.authorization);
          if (!basic) stop('invalid_client', 'Invalid client authorization.');
          const s = Buffer.from(basic[1], 'base64').toString(),
            at = s.indexOf(':');
          if (at < 1 || i.client_secret) stop('invalid_client', 'Invalid client authorization.');
          i = {
            ...i,
            client_id: decodeOAuthClient(s.slice(0, at)),
            client_secret: decodeOAuthClient(s.slice(at + 1)),
          };
        }
        return reply
          .header('Cache-Control', 'no-store')
          .header('Pragma', 'no-cache')
          .send(await exchange(appPool, i));
      } catch (e) {
        return denied(reply, e);
      }
    });
  });
  app.get('/api/developer/schema/2026-11-01', async (req, reply) => {
    try {
      return await withDelegation(appPool, token(req), false, async (db, d) => {
        if (!d.scope.includes('api:read')) stop('forbidden', 'API access is outside this grant.');
          checkMember(d.policy,'AP-137');
        await budget(db, d, 150, reply);
        return introspectionFromSchema(apiSchema);
      });
    } catch (e) {
      return denied(reply, e);
    }
  });
  app.post<{ Body: GraphBody }>('/api/developer/graphql/2026-11-01', async (req, reply) => {
    try {
      const credential = token(req);
      const analysis = analyzeDocument(req.body, 'developer');
      await withDelegation(appPool, credential, false, (db, d) => budget(db, d, analysis.cost, reply));
      return await withDelegation(appPool, credential, analysis.operation === 'mutation', async (db, d) => {
        if (!d.scope.includes('api:read')) stop('forbidden', 'API access is outside this grant.');
          checkMember(d.policy,'AP-137');
        const write =
          (name: string) =>
          ({ input }: { input: Record<string, unknown> }) =>
            callMcpTool(db, d, name, input);
        const root = {
          upsertClient: write('upsert_client'),
          upsertProperty: write('upsert_property'),
          createRequest: write('create_request'),
          createQuote: write('create_quote'),
          search: async (a: { kind: string; query?: string; id?: string; limit?: number }) => {
            const kind = 'search_' + a.kind;
            if (!isLookup(kind) || !d.tools.includes(kind) || !d.scope.includes(kind))
              stop('forbidden', 'Unregistered search scope.');
            return (await searchRecords(db, d.policy, kind, a)).rows;
          },
          queueExport: async ({ kind }: { kind: string }) => {
            const tool = 'search_' + kind;
            if (
              !d.scope.includes('sync:export') ||
              !isLookup(tool) ||
              !d.scope.includes(tool) ||
              !d.tools.includes(tool)
            )
              stop('forbidden', 'Outbound selection is outside the app scopes.');
            await searchRecords(db, d.policy, tool, { limit: 1 });
            const id = randomUUID();
            await db.query(
              "INSERT INTO connector_jobs(tenant_id,id,connection_id,operation,idempotency_key,payload_ref,run_at,status) SELECT $1,$2,id,'developer.export',($2::uuid)::text,$3,now(),'ready' FROM connector_connections WHERE tenant_id=$1 AND grant_id=$4 AND status='connected'",
              [d.actor.tenantId, id, tool, d.grant],
            );
            await db.query('INSERT INTO developer_snapshots(tenant_id,job_id,selection) VALUES($1,$2,$3)', [
              d.actor.tenantId,
              id,
              tool,
            ]);
            return { id, status: 'ready', records: null, requiresNewPricingExport: false };
          },
          exportResult: async ({ id, after, limit }: { id: string; after?: string; limit?: number }) => {
            const row = (
              await db.query(
                'SELECT j.id,j.status,s.selection,s.completed_at,s.pricing_projection_verified FROM connector_jobs j JOIN developer_snapshots s ON(s.tenant_id,s.job_id)=(j.tenant_id,j.id) JOIN connector_connections c ON(c.tenant_id,c.id)=(j.tenant_id,j.connection_id) WHERE j.tenant_id=$1 AND j.id=$2 AND c.grant_id=$3',
                [d.actor.tenantId, uuid(id), d.grant],
              )
            ).rows[0];
            if (
              !row ||
              !d.scope.includes('sync:export') ||
              !isLookup(row.selection) ||
              !d.tools.includes(row.selection) ||
              !d.scope.includes(row.selection)
            )
              stop('not_found', 'Export unavailable.');
            const page = await readDeveloperSnapshot(
              db,
              d.policy,
              row.selection,
              row.id,
              !!row.completed_at,
              row.pricing_projection_verified,
              after,
              limit,
            );
            return {
              id: row.id,
              status: row.status,
              ...page,
              requiresNewPricingExport:
                row.selection === 'search_invoices' && !!row.completed_at && !row.pricing_projection_verified,
            };
          },
        };
        const result = await graphql({
          schema: apiSchema,
          source: req.body.query,
          variableValues: req.body.variables,
          operationName: req.body.operationName,
          rootValue: root,
        });
        if (result.errors) {
          // Validation/coercion and expected business rejections retain GraphQL's
          // error envelope. An unexpected resolver failure rolls back and returns 5xx.
          for (const { originalError } of result.errors) {
            if (!originalError || originalError instanceof GraphQLError) continue;
            if (originalError instanceof DeveloperError) {
              if (['unavailable', 'server_error'].includes(originalError.code)) throw originalError;
              continue;
            }
            if ('code' in originalError &&
                ['FORBIDDEN','NOT_FOUND','INVALID_INPUT','CONFLICT','OUTSIDE_AREA'].includes(String(originalError.code))) continue;
            throw originalError;
          }
          throw new GraphOperationFailure(
            result.errors.map((e) =>
              e.originalError instanceof DeveloperError
                ? e.originalError.message
                : 'Invalid GraphQL operation.',
            ),
          );
        }
        return result;
      });
    } catch (e) {
      if (e instanceof GraphOperationFailure) return { errors: e.messages.map((message) => ({ message })) };
      return denied(reply, e);
    }
  });
  app.post<{ Body: { jsonrpc: string; id?: string | number; method: string; params?: Record<string, any> } }>(
    '/mcp',
    async (req, reply) => {
      try {
        const b = req.body;
        if (!b || b.jsonrpc !== '2.0' || typeof b.method !== 'string')
          stop('invalid_request', 'Expected a JSON-RPC 2.0 request.');
        const credential = token(req);
        await withDelegation(appPool, credential, false, async (db, d) => {
          if (req.headers.origin) {
            const permitted = (await db.query('SELECT redirect_uris FROM oauth_apps WHERE id=$1', [d.app]))
              .rows[0]?.redirect_uris as string[] | undefined;
            if (
              req.headers.origin !== origin('web') &&
              !permitted?.some((u) => new URL(u).origin === req.headers.origin)
            )
              stop('forbidden', 'Unregistered request origin.');
          }
          await budget(db, d, b.method === 'tools/call' ? 10 : 1, reply);
        });
        return await withDelegation(appPool, credential, b.method === 'tools/call', async (db, d) => {
          if (!d.assistant) stop('forbidden', 'This grant does not authorize MCP tools.');
          if (b.method === 'notifications/initialized' && b.id === undefined) return reply.code(202).send();
          const base = { jsonrpc: '2.0' as const, id: b.id ?? null };
          if (b.method === 'initialize')
            return {
              ...base,
              result: {
                protocolVersion: '2025-03-26',
                capabilities: { tools: {} },
                serverInfo: { name: 'fieldwork-mcp', version: '2026-11-01' },
              },
            };
          if (b.method === 'ping') return { ...base, result: {} };
          if (b.method === 'tools/list') return { ...base, result: { tools: discoverTools(d) } };
          if (b.method === 'tools/call') {
            const value = await callMcpTool(db, d, String(b.params?.name ?? ''), b.params?.arguments ?? {});
            return { ...base, result: { content: [{ type: 'text', text: JSON.stringify(value) }] } };
          }
          return { ...base, error: { code: -32601, message: 'Method unavailable.' } };
        });
      } catch (e) {
        return denied(reply, e);
      }
    },
  );
}
