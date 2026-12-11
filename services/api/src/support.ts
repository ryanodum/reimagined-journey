import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { GraphQLError } from 'graphql';
import { admit } from './budget.ts';
import { requestSource } from './source.ts';
import { withStaffContext, type ApiContext } from './staff-context.ts';
import { DeveloperError } from '../../../packages/domains/src/developer-oauth.ts';
import type { TrustedPolicyContext } from '../../../packages/policy/src/index.ts';
import * as s from '../../../packages/domains/src/support-desk.ts';
import type { ClientImport } from '../../../packages/domains/src/crm-files.ts';
export const supportSchema = `
 input SupportCaseInput {summary:String!,queue:String!,channel:String!}
 input SupportAccessInput {caseId:ID!,actions:[String!]!,minutes:Int!}
 input SupportTrainingInput {caseId:ID!,startsAt:String!,minutes:Int!}
 input AssistedColumn {header:String!,field:String!}
 input AssistedFile {caseId:ID!,format:String!,contentBase64:String!,mapping:[AssistedColumn!]}
 extend type Query {
   """Workspace support channels, ticket access, and categorized help guides."""
   supportAvailability(locale:String):Answers!
   supportCase(id:ID!):Answers!
 }
 extend type Mutation {openSupportCase(input:SupportCaseInput!):Answers!,openPriorityCase(summary:String!,channel:String!):Answers!,
 messageSupportCase(id:ID!,body:String!):Answers!,approveSupportAccess(input:SupportAccessInput!):Answers!,revokeSupportAccess(caseId:ID!):Boolean!,
 reserveOnboardingAllowance(input:SupportTrainingInput!):Answers!,scheduleDedicatedOnboarding(input:SupportTrainingInput!):Answers!,bookApiSpecialistTour(input:SupportTrainingInput!):Answers!,connectTourSandbox(caseId:ID!,sessionId:ID!):Answers!,
 stageAssistedImport(input:AssistedFile!):Answers!,approveAssistedImport(caseId:ID!,importId:ID!):Answers!,ownerSupportExport(caseId:ID!,requestId:ID!,format:String!):Answers!}
`;
function staff<R>(
  c: ApiContext,
  write: boolean,
  fn: (db: PoolClient, p: TrustedPolicyContext) => Promise<R>,
) {
  return withStaffContext(c, write, fn).catch((e) => {
    if (e instanceof DeveloperError)
      throw new GraphQLError(e.message, { extensions: { code: e.code.toUpperCase() } });
    if (e?.code === '23P01')
      throw new GraphQLError('The specialist is booked at that time.', { extensions: { code: 'CONFLICT' } });
    throw e;
  });
}
const training = (
  _: unknown,
  { input }: { input: Parameters<typeof s.scheduleTraining>[2] },
  c: ApiContext,
) => staff(c, true, (db, p) => s.scheduleTraining(db, p, input));
export const supportResolvers = {
  Query: {
    supportAvailability: (_: unknown, { locale }: { locale?: string | null }, c: ApiContext) =>
      staff(c, false, (db, p) => s.supportHome(db, p, locale)),
    supportCase: (_: unknown, { id }: { id: string }, c: ApiContext) =>
      staff(c, true, (db, p) => s.staffCase(db, p, id)),
  },
  Mutation: {
    openSupportCase: (_: unknown, { input }: { input: Parameters<typeof s.openCase>[2] }, c: ApiContext) =>
      staff(c, true, (db, p) => s.openCase(db, p, input)),
    openPriorityCase: (
      _: unknown,
      { summary, channel }: { summary: string; channel: string },
      c: ApiContext,
    ) => staff(c, true, (db, p) => s.openCase(db, p, { summary, channel, queue: 'priority' })),
    messageSupportCase: (_: unknown, { id, body }: { id: string; body: string }, c: ApiContext) =>
      staff(c, true, (db, p) => s.staffComment(db, p, id, body)),
    approveSupportAccess: (
      _: unknown,
      { input }: { input: Parameters<typeof s.grantPreview>[2] },
      c: ApiContext,
    ) => staff(c, true, (db, p) => s.grantPreview(db, p, input)),
    revokeSupportAccess: (_: unknown, { caseId }: { caseId: string }, c: ApiContext) =>
      staff(c, true, (db, p) => s.revokePreview(db, p, caseId)),
    reserveOnboardingAllowance: training,
    scheduleDedicatedOnboarding: training,
    bookApiSpecialistTour: training,
    connectTourSandbox: (
      _: unknown,
      { caseId, sessionId }: { caseId: string; sessionId: string },
      c: ApiContext,
    ) => staff(c, true, (db, p) => s.tourSandbox(db, p, c.actor, caseId, sessionId)),
    stageAssistedImport: (
      _: unknown,
      {
        input,
      }: {
        input: {
          caseId: string;
          format: ClientImport['format'];
          contentBase64: string;
          mapping: ClientImport['mapping'];
        };
      },
      c: ApiContext,
    ) => staff(c, true, (db, p) => s.stageAssisted(db, p, input)),
    approveAssistedImport: (
      _: unknown,
      { caseId, importId }: { caseId: string; importId: string },
      c: ApiContext,
    ) => staff(c, true, (db, p) => s.applyAssisted(db, p, c.actor, caseId, importId)),
    ownerSupportExport: (_: unknown, i: Parameters<typeof s.ownerExport>[3], c: ApiContext) =>
      staff(c, true, (db, p) => s.ownerExport(db, p, c.actor, i)),
  },
};
const bearer = (req: FastifyRequest) =>
  /^Bearer ([\w-]+)$/i.exec(String(req.headers.authorization ?? ''))?.[1] ?? '';
const failure = (r: FastifyReply, e: unknown) => {
  const known = e instanceof DeveloperError;
  return r
    .code(
      known
        ? e.code === 'not_found'
          ? 404
          : e.code === 'forbidden'
            ? 403
            : e.code === 'invalid_token'
              ? 401
              : e.code === 'conflict'
                ? 409
                : 400
        : 400,
    )
    .send({ error: { message: known ? e.message : 'Support request unavailable.' } });
};
export function registerSupport(app: FastifyInstance, pool: Pool, identity: Pool, publicPool = pool) {
  app.post<{ Body: { email: string; password: string } }>('/v1/support/login', async (r, p) => {
    try {
      const account = String(r.body?.email ?? '')
        .trim()
        .toLowerCase()
        .slice(0, 255);
      const limits = await Promise.all([
        admit(publicPool, 'login_source', 'specialist/' + requestSource(r), 1),
        admit(publicPool, 'login_account', 'specialist/' + account, 1),
      ]);
      const denied = limits.find((x) => !x.allowed);
      if (denied)
        return p
          .code(429)
          .header('retry-after', denied.wait_seconds)
          .send({ error: { message: 'Try again later.' } });
      return await s.loginOperator(identity, r.body);
    } catch (e) {
      return failure(p, e);
    }
  });
  app.post('/v1/support/logout', async (r, p) => {
    try {
      await identity.query(
        'UPDATE fsm.support_sessions SET revoked_at=clock_timestamp() WHERE token_digest=$1',
        [s.operatorDigest(bearer(r))],
      );
      return p.code(204).send();
    } catch (e) {
      return failure(p, e);
    }
  });
  app.get<{ Querystring: { limit?: string; before?: string; beforeId?: string } }>('/v1/support/cases', async (r, p) => {
    try {
      return await s.operatorCases(identity, bearer(r), r.query);
    } catch (e) {
      return failure(p, e);
    }
  });
  app.post('/v1/support/claim', async (r, p) => {
    try {
      await s.requireOperatorSession(identity, bearer(r));
      return (await identity.query('SELECT fsm.claim_support_case($1) AS id', [s.operatorDigest(bearer(r))]))
        .rows[0];
    } catch (e) {
      return failure(p, e);
    }
  });
  app.get<{ Params: { id: string } }>('/v1/support/cases/:id', async (r, p) => {
    try {
      return await s.withOperator(pool, bearer(r), r.params.id, (db, c) =>
        s.caseDetail(db, c.tenant_id, c.id),
      );
    } catch (e) {
      return failure(p, e);
    }
  });
  app.post<{ Params: { id: string; '*': string }; Body: Parameters<typeof s.operatorAction>[3] }>(
    '/v1/support/cases/:id/*',
    async (r, p) => {
      try {
        const v = await s.withOperator(pool, bearer(r), r.params.id, (db, c) =>
          s.operatorAction(db, c, r.params['*'], r.body ?? {}),
        );
        if (v && 'denied' in v)
          return p.code(403).send({ error: { message: 'Current case consent does not allow this action.' } });
        return v;
      } catch (e) {
        return failure(p, e);
      }
    },
  );
}
