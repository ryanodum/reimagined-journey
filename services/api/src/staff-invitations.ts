import {GraphQLError} from 'graphql';
import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import type { Pool } from 'pg';
import {
  issueStaffInvitation,
  invitationRoster,
  previewStaffInvitation,
  acceptStaffInvitation,
  type InviteInput,
} from '../../../packages/domains/src/staff-invitations.ts';
import { TeamError } from '../../../packages/domains/src/team.ts';
import { withStaffContext, type ApiContext } from './staff-context.ts';
import { admit } from './budget.ts';
import { requestSource } from './source.ts';

const id = { type: 'string', format: 'uuid' },
  token = { type: 'string', pattern: '^[A-Za-z0-9_-]{43}$' };
const object = (properties: Record<string, unknown>) => ({
  type: 'object',
  additionalProperties: false,
  properties,
  required: Object.keys(properties),
});
function failure(reply: FastifyReply, error: unknown) {
  const code=error instanceof TeamError?error.code:error instanceof GraphQLError?String(error.extensions.code):null;
  const statuses:Record<string,number>={INVALID_INPUT:400,NOT_FOUND:404,FORBIDDEN:403,CONFLICT:409};
  if(!(error instanceof Error)||!code||!Object.hasOwn(statuses,code))throw error;
  return reply.code(statuses[code]).send({error:{code,message:error.message}});
}
export function registerStaffInvitations(
  app: FastifyInstance,
  appPool: Pool,
  identityPool: Pool,
  session: (request: FastifyRequest) => Promise<ApiContext>
) {
  app.post<{ Body: InviteInput }>(
    '/v1/team/invitations',
    {
      schema: {
        body: object({
          commandId: id,
          name: { type: 'string', maxLength: 160 },
          email: { type: 'string', maxLength: 254 },
          role: { enum: ['admin', 'manager', 'crew_lead', 'senior_field_crew', 'field_crew'] },
          locale: { enum: ['en', 'es'] },
        }),
      },
    },
    async (req, rep) => {
      const ctx = await session(req);
      try {
        return await withStaffContext(ctx, true, (db) =>
          issueStaffInvitation(db, ctx.actor, req.body)
        );
      } catch (e) {
        return failure(rep, e);
      }
    }
  );
  app.post('/v1/team/invitations/list',{schema:{body:object({})}},async(req,rep)=>{
    const ctx=await session(req);
    try{return await withStaffContext(ctx,false,db=>invitationRoster(db,ctx.actor));}catch(e){return failure(rep,e);}
  });
  app.get('/v1/session/invited-language', async (req) => {
    const ctx = await session(req);
    return withStaffContext(ctx, false, async (db) => {
      const row = (
        await db.query<{ locale: string }>(
          'SELECT locale FROM staff_invitations WHERE tenant_id=$1 AND member_id=$2 AND accepted_at IS NOT NULL ORDER BY accepted_at DESC LIMIT 1',
          [ctx.actor.tenantId, ctx.actor.memberId]
        )
      ).rows[0];
      return { locale: row?.locale ?? null };
    });
  });
  async function limited(req: FastifyRequest, reply: FastifyReply, account: string, key: string) {
    const source = await admit(appPool, 'login_source', requestSource(req), 1);
    const bucket = source.allowed
      ? await admit(
          appPool,
          'login_account',
          account + '|invite|' + createHash('sha256').update(key).digest('hex'),
          1
        )
      : source;
    if (!bucket.allowed) {
      await reply
        .header('retry-after', bucket.wait_seconds)
        .code(429)
        .send({ error: { code: 'RATE_LIMIT', message: 'Too many attempts.' } });
      return false;
    }
    return true;
  }
  app.post<{ Body: { tenantId: string; token: string } }>(
    '/v1/team/invitations/preview',
    { schema: { body: object({ tenantId: id, token }) } },
    async (req, rep) => {
      if (!(await limited(req, rep, req.body.tenantId, req.body.token))) return;
      try {
        return await previewStaffInvitation(identityPool, req.body.tenantId, req.body.token);
      } catch (e) {
        return failure(rep, e);
      }
    }
  );
  app.post<{ Body: { tenantId: string; token: string; password: string } }>(
    '/v1/team/invitations/accept',
    {
      schema: {
        body: object({
          tenantId: id,
          token,
          password: { type: 'string', minLength: 1, maxLength: 1024 },
        }),
      },
    },
    async (req, rep) => {
      if (!(await limited(req, rep, req.body.tenantId, req.body.token))) return;
      try {
        return await acceptStaffInvitation(
          identityPool,
          req.body.tenantId,
          req.body.token,
          req.body.password
        );
      } catch (e) {
        return failure(rep, e);
      }
    }
  );
}
