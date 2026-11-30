import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import { buildSchema, execute, GraphQLError, Kind, parse, validate } from 'graphql';
import { withStaffContext, type ApiContext } from './staff-context.ts';
import { authenticate, resetPassword } from '../../../packages/domains/src/identity.ts';
import { DeveloperError, inTenant, uuid } from '../../../packages/domains/src/developer-oauth.ts';
import { admit } from './budget.ts';
import { requestSource } from './source.ts';
import * as sec from '../../../packages/domains/src/account-security.ts';
export const securitySchema = `
 input OwnerVerificationInput {handle:String!,code:String!,schedule:String}
 extend type Query {securityStatus:Answers!}
 extend type Mutation {issuePayoutVerification(schedule:String!):Answers!,verifyOwnerChallenge(input:OwnerVerificationInput!):Answers!}
`;
export const securityResolvers = {
  Query: {
    securityStatus: (_: unknown, _v: unknown, c: ApiContext) =>
      withStaffContext(c, false, (db, p) => sec.status(db, p, c.actor)),
  },
  Mutation: {
    issuePayoutVerification: (
      _: unknown,
      { schedule }: { schedule: 'daily' | 'weekly' | 'monthly' },
      c: ApiContext,
    ) => withStaffContext(c, true, (db, p) => sec.issuePayoutCode(db, p, c.actor, schedule)),
    verifyOwnerChallenge: async (
      _: unknown,
      { input }: { input: Parameters<typeof sec.confirmOwner>[3] },
      c: ApiContext,
    ) => {
      const r = await withStaffContext(c, true, (db, p) => sec.confirmOwner(db, p, c.actor, input));
      if ('denied' in r)
        throw new GraphQLError('Expired or invalid verification code.', {
          extensions: { code: 'FORBIDDEN' },
        });
      return r;
    },
  },
};
const token = (req: FastifyRequest) => /^Bearer ([\w.-]+)$/.exec(req.headers.authorization ?? '')?.[1] ?? '';
export function registerAccountSecurity(app: FastifyInstance, pool: Pool, identity: Pool) {
  app.post<{ Body: { phone: string; password: string } }>('/v1/security/enroll', async (req, r) => {
    try {
      const actor = await authenticate(identity, token(req));
      return await withStaffContext(
        { actor, appPool: pool, transport: 'authenticated_service' },
        true,
        (db, p) => sec.enroll(db, p, actor, identity, req.body),
      );
    } catch (e) {
      return r
        .code(403)
        .send({ error: { message: e instanceof DeveloperError ? e.message : 'Enrollment denied.' } });
    }
  });
  app.post<{ Body: { handle: string; code: string; remember?: boolean } }>(
    '/v1/security/confirm-login',
    async (req, r) => {
      try {
        const result = await sec.confirmLogin(pool, req.body);
        if ('denied' in result)
          return r.code(403).send({ error: { message: 'Expired or invalid verification code.' } });
        return r.header('cache-control', 'no-store').send(result);
      } catch {
        return r.code(403).send({ error: { message: 'Expired or invalid verification code.' } });
      }
    },
  );
  app.post<{ Body: { tenantId: string; email: string } }>('/v1/credential/recover', async (req, r) => {
    const b = req.body ?? {},
      email = String(b.email ?? '')
        .trim()
        .toLowerCase();
    if (!email || email.length > 254) return r.code(400).send({ error: { message: 'Enter a valid email.' } });
    const rate = await admit(pool, 'login_source', 'recovery/' + requestSource(req), 1);
    if (!rate.allowed)
      return r
        .header('retry-after', rate.wait_seconds)
        .code(429)
        .send({ error: { message: 'Try again later.' } });
    let t: string;
    try {
      t = uuid(b.tenantId);
    } catch {
      return r.code(202).send({ accepted: true });
    }
    await inTenant(pool, t, async (db) => {
      await db.query(
        'INSERT INTO security_recovery_requests(tenant_id,email) SELECT id,$2 FROM tenants WHERE id=$1',
        [t, email],
      );
    });
    return r.code(202).send({ accepted: true });
  });
  const recoverySchema = buildSchema(
    'type Query { apiVersion:String! } type Mutation { resetPassword(token:String!,password:String!):Boolean! }',
  );
  app.post<{ Body: { query: string; variables?: Record<string, unknown> } }>(
    '/api/identity/graphql/2026-11-01',
    { bodyLimit: 16384 },
    async (req, r) => {
      const rate = await admit(pool, 'login_source', 'recovery-reset/' + requestSource(req), 1);
      if (!rate.allowed)
        return r
          .code(429)
          .header('retry-after', rate.wait_seconds)
          .send({ errors: [{ message: 'Try again later.' }] });
      try {
        const doc = parse(req.body.query, { maxTokens: 160 }),
          op = doc.definitions[0];
        if (
          doc.definitions.length !== 1 ||
          op.kind !== Kind.OPERATION_DEFINITION ||
          op.selectionSet.selections.length !== 1
        )
          throw new Error('Choose one operation.');
        const errors = validate(recoverySchema, doc);
        if (errors.length) return r.code(400).send({ errors });
        return r.header('cache-control', 'no-store').send(
          await execute({
            schema: recoverySchema,
            document: doc,
            variableValues: req.body.variables,
            rootValue: {
              apiVersion: '2026-11-01',
              async resetPassword({ token, password }: { token: string; password: string }) {
                try {
                  await resetPassword(identity, token, password);
                  return true;
                } catch {
                  throw new GraphQLError('Check the link and use a password of at least 15 characters.');
                }
              },
            },
          }),
        );
      } catch {
        return r.code(400).send({ errors: [{ message: 'Invalid identity operation.' }] });
      }
    },
  );
  app.post<{ Body: { token: string; password: string } }>('/v1/credential/reset', async (req, r) => {
    const rate = await admit(pool, 'login_source', 'recovery-reset/' + requestSource(req), 1);
    if (!rate.allowed)
      return r
        .code(429)
        .header('retry-after', rate.wait_seconds)
        .send({ error: { message: 'Try again later.' } });
    try {
      await resetPassword(identity, req.body.token, req.body.password);
      return r.code(200).send({ reset: true });
    } catch {
      return r
        .code(400)
        .send({ error: { message: 'Check the link and use a password of at least 15 characters.' } });
    }
  });
}
