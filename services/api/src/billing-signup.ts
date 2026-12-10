import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import { GraphQLError } from 'graphql';
import { authenticate, IdentityError } from '../../../packages/domains/src/identity.ts';
import { TeamError } from '../../../packages/domains/src/team.ts';
import { inTenant } from '../../../packages/domains/src/developer-oauth.ts';
import {
  signupWorkspace,
  startSelfServeBillingCheckout,
  startSelfServeBillingPortal,
  billingEventTarget,
  applyStripeBillingEvent,
  IgnoredBillingEvent,
  type SignupInput,
  type StripeBillingEvent,
} from '../../../packages/domains/src/commercial.ts';
import {
  verifyBillingWebhook,
  type BillingSelection,
} from '../../../packages/connectors/src/saas-billing.ts';
import { admit } from './budget.ts';
import { requestSource } from './source.ts';
import { withStaffContext } from './staff-context.ts';
import {
  expectedWorkspaceHeader,
  workspaceActorKey,
} from '../../../packages/contracts/src/workspace-actor.ts';

const plan = { enum: ['Solo', 'Crew'] };
const name = { type: 'string', minLength: 1, maxLength: 160, pattern: '\\S' };
function failure(r: FastifyReply, status: number, code: string, message: string) {
  return r.header('cache-control', 'no-store').code(status).send({ error: { code, message } });
}
function billingFailure(r: FastifyReply, e: unknown) {
  if (e instanceof IdentityError) return failure(r, 401, 'UNAUTHENTICATED', 'Sign in to continue.');
  if (e instanceof GraphQLError) {
    const code = String(e.extensions.code);
    if (['FORBIDDEN', 'CONFLICT', 'INVALID_INPUT', 'SESSION_EXPIRED'].includes(code))
      return failure(
        r,
        code === 'CONFLICT' ? 409 : code === 'INVALID_INPUT' ? 400 : code === 'SESSION_EXPIRED' ? 401 : 403,
        code,
        e.message
      );
  }
  if (e instanceof TeamError)
    return failure(r, e.code === 'FORBIDDEN' ? 403 : e.code === 'CONFLICT' ? 409 : 400, e.code, e.message);
  throw e;
}
export function registerBillingAndSignup(app: FastifyInstance, pool: Pool, identity: Pool, publicPool: Pool) {
  const actorFor = async (req: FastifyRequest) => {
    const actor = await authenticate(
      identity,
      /^Bearer ([\w.-]+)$/.exec(req.headers.authorization ?? '')?.[1] ?? ''
    );
    const expected = req.headers[expectedWorkspaceHeader];
    if (expected !== undefined && expected !== workspaceActorKey(actor))
      throw new TeamError('CONFLICT', 'Your active workspace changed. Reload before continuing.');
    return actor;
  };
  app.post<{ Body: SignupInput }>(
    '/v1/session/signup',
    {
      bodyLimit: 8192,
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['businessName', 'ownerName', 'email', 'password', 'plan'],
          properties: {
            businessName: name,
            ownerName: name,
            email: { type: 'string', format: 'email', maxLength: 254 },
            password: { type: 'string', minLength: 15, maxLength: 1024 },
            plan,
            country: { enum: ['US', 'CA'] },
            timezone: { type: 'string', minLength: 1, maxLength: 128 },
          },
        },
      },
    },
    async (req, r) => {
      r.header('cache-control', 'no-store');
      const rate = await admit(publicPool, 'login_source', 'signup/' + requestSource(req), 20);
      if (!rate.allowed) {
        r.header('retry-after', rate.wait_seconds);
        return failure(r, 429, 'RATE_LIMITED', 'Try again later.');
      }
      try {
        const result = await signupWorkspace(identity, req.body);
        return r.code(201).send(result);
      } catch (e) {
        const err = e as { code?: string; constraint?: string };
        if (err.code === '23505' && err.constraint === 'identities_email_key')
          return failure(r, 409, 'CONFLICT', 'An account already uses this email.');
        if (err.code === '22023' || err.code === '23514' || e instanceof RangeError)
          return failure(r, 400, 'INVALID_INPUT', 'Check your workspace details and password.');
        throw e;
      }
    }
  );
  app.post<{ Body: BillingSelection }>(
    '/v1/billing/checkout',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['plan', 'commitment', 'extraSeats'],
          properties: {
            plan,
            commitment: { enum: ['month_to_month', 'annual_prepaid'] },
            extraSeats: { type: 'integer', minimum: 0, maximum: 10 },
          },
        },
      },
    },
    async (req, r) => {
      r.header('cache-control', 'no-store');
      try {
        const actor = await actorFor(req);
        const { rows } = await identity.query('SELECT email FROM identities WHERE id=$1', [actor.identityId]);
        return await withStaffContext(
          { appPool: pool, actor, transport: 'authenticated_service' },
          true,
          (db) => startSelfServeBillingCheckout(db, actor, rows[0].email, req.body)
        );
      } catch (e) {
        return billingFailure(r, e);
      }
    }
  );
  app.post(
    '/v1/billing/portal',
    { schema: { body: { type: 'object', additionalProperties: false } } },
    async (req, r) => {
      r.header('cache-control', 'no-store');
      try {
        const actor = await actorFor(req);
        return await withStaffContext(
          { appPool: pool, actor, transport: 'authenticated_service' },
          true,
          (db) => startSelfServeBillingPortal(db, actor)
        );
      } catch (e) {
        return billingFailure(r, e);
      }
    }
  );
  app.register(async (hooks) => {
    hooks.removeContentTypeParser('application/json');
    hooks.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_req, b, done) => done(null, b));
    hooks.post<{ Body: Buffer }>('/webhooks/stripe/billing', { bodyLimit: 1024 * 1024 }, async (req, r) => {
      const signature = req.headers['stripe-signature'];
      const secret = process.env.FSM_STRIPE_BILLING_WEBHOOK_SECRET;
      if (!secret) return failure(r, 503, 'UNAVAILABLE', 'Billing webhook is unavailable.');
      if (typeof signature !== 'string' || !verifyBillingWebhook(req.body, signature, secret))
        return failure(r, 403, 'FORBIDDEN', 'Invalid billing signature.');
      let event: StripeBillingEvent;
      try {
        event = JSON.parse(req.body.toString('utf8'));
      } catch {
        return failure(r, 400, 'INVALID_INPUT', 'Invalid billing event.');
      }
      if (!event || typeof event.type !== 'string' || !event.data?.object)
        return failure(r, 400, 'INVALID_INPUT', 'Invalid billing event.');
      try {
        const target = billingEventTarget(event);
        if (target) {
          const linked = (await pool.query('SELECT fsm.find_tenant_by_stripe_subscription($1,$2) AS tenant', [
            target.subscription, target.customer,
          ])).rows[0]?.tenant;
          if (linked && target.tenant && linked !== target.tenant)
            throw new IgnoredBillingEvent('workspace_mismatch');
          const tenant = linked ?? target.tenant;
          if (tenant) await inTenant(pool, tenant, (db) => applyStripeBillingEvent(db, event));
        }
      } catch (e) {
        if (!(e instanceof IgnoredBillingEvent)) throw e;
        req.log.warn({ eventId: event.id, eventType: event.type, reason: e.message }, 'Ignored Stripe billing webhook');
        return { received: true, ignored: true };
      }
      return { received: true };
    });
  });
}
