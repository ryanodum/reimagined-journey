import type { FastifyInstance } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { type WorkContext, WorkError, id } from '../../../packages/domains/src/workforce-access.ts';
import { ProviderError, type Wire } from '../../../packages/connectors/src/partner-rails.ts';
import type { ApiContext } from './staff-context.ts';
import {
  customerKey,
  setCustomerPartner,
  customerWorkspace,
  syncHatchContacts,
  queueBroadly,
  receiveHatch,
  receiveReferral,
  receiverContext,
  collectReferralMail,
  matchCustomerPartnerEvent,
} from '../../../packages/domains/src/customer-partners.ts';
import { tenantTransaction } from '../../../packages/domains/src/partner-work.ts';
import {
  admin,
  installation,
  delegated,
  capability,
  forbidden,
} from '../../../packages/domains/src/partner-installs.ts';
export const customerPartnerSchema = `
 extend type Query {customerPartnerWorkspace(provider:String!):Answers!}
 extend type Mutation {matchCustomerPartnerEvent(provider:String!,eventId:ID!,clientId:ID,referrerId:ID):Answers!,setCustomerPartner(provider:String!,enabled:Boolean!,rotate:Boolean):Answers!,syncHatchContacts(commandId:ID!):Answers!,logHatchCommunication(input:Answers!):Answers!,importLoyalAsReferral(input:Answers!,referrerId:ID,referredId:ID,mailId:ID):Answers!,sendBroadlyReviewRequest(visitId:ID!):Answers!,simulateCustomerPartnerEvent(provider:String!,input:Answers!):Answers!}
`;
type Staff = <T>(
  ctx: ApiContext,
  write: boolean,
  fn: (db: PoolClient, c: WorkContext) => Promise<T>,
) => Promise<T>;
const sign = (key: Buffer, payload: Wire) =>
  createHmac('sha256', key).update(JSON.stringify(payload)).digest('hex');
export function customerPartnerResolvers(staff: Staff) {
  return {
    Query: {
      customerPartnerWorkspace: (_: unknown, a: { provider: string }, c: ApiContext) =>
        staff(c, false, (db, s) => customerWorkspace(db, s, customerKey(a.provider))),
    },
    Mutation: {
      matchCustomerPartnerEvent: (
        _: unknown,
        a: { provider: string; eventId: string; clientId?: string; referrerId?: string },
        c: ApiContext,
      ) =>
        staff(c, true, (db, s) => {
          const k = customerKey(a.provider);
          if (k === 'broadly') return forbidden('This provider has no inbound events.');
          return matchCustomerPartnerEvent(db, s, k, a.eventId, a.clientId, a.referrerId);
        }),
      setCustomerPartner: (
        _: unknown,
        a: { provider: string; enabled: boolean; rotate?: boolean },
        c: ApiContext,
      ) => staff(c, true, (db, s) => setCustomerPartner(db, s, customerKey(a.provider), a.enabled, a.rotate)),
      syncHatchContacts: (_: unknown, a: { commandId: string }, c: ApiContext) =>
        staff(c, true, (db, s) => syncHatchContacts(db, s, a.commandId)),
      sendBroadlyReviewRequest: (_: unknown, a: { visitId: string }, c: ApiContext) =>
        staff(c, true, (db, s) => queueBroadly(db, s, a.visitId)),
      logHatchCommunication: (_: unknown, a: { input: Wire }, c: ApiContext) =>
        staff(c, true, (db, s) => receiveHatch(db, s, a.input)),
      importLoyalAsReferral: (
        _: unknown,
        a: { input: Wire; referrerId?: string; referredId?: string; mailId?: string },
        c: ApiContext,
      ) => staff(c, true, (db, s) => receiveReferral(db, s, a.input, a)),
      simulateCustomerPartnerEvent: async (_: unknown, a: { provider: string; input: Wire }, c: ApiContext) => {
        const descriptor = await staff(c, true, async (db, s) => {
          admin(db, s, true);
          const k = customerKey(a.provider),
            x = await installation(db, s.actor.tenantId, k);
          if (k === 'broadly' || x.mode !== 'simulator' || !x.sim_hook_key)
            return forbidden('Use an inbound simulator connection.');
          capability(db, s, x, k === 'hatch' ? 'history:write' : 'lead:ingest', {
            resource: 'clients',
            action: 'read',
            id: x.id,
          });
          return {
            path: '/v1/customer-partners/' + s.actor.tenantId + '/' + x.id + '/' + k + '/events',
            signature: sign(x.sim_hook_key, a.input),
          };
        });
        const u = new URL(process.env.FSM_PARTNER_SIM_ORIGIN ?? 'http://127.0.0.1:4000');
        if (
          u.protocol !== 'http:' ||
          !['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname) ||
          u.username ||
          u.password
        )
          return forbidden('Configure a loopback simulator origin.');
        const response = await fetch(u.origin + descriptor.path, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-customer-sim': descriptor.signature },
          body: JSON.stringify(a.input),
          redirect: 'error',
          signal: AbortSignal.timeout(10000),
        });
        if (!response.ok)
          throw new WorkError('INVALID_INPUT', 'The simulator callback returned ' + response.status + '.');
        return response.json();
      },
    },
  };
}
export function registerCustomerPartners(app: FastifyInstance, pool: Pool) {
  type Route = { Params: { tenant: string; connection: string; provider: string; kind: string }; Body: Wire };
  app.post<Route>(
    '/v1/customer-partners/:tenant/:connection/:provider/:kind',
    { bodyLimit: 65536 },
    async (req, reply) => {
      try {
        const k = customerKey(req.params.provider),
          t = id(req.params.tenant),
          con = id(req.params.connection),
          mode = req.params.kind === 'mail' ? 'postmark' : 'bridge';
        if (
          k === 'broadly' ||
          !['events', 'mail'].includes(req.params.kind) ||
          (mode === 'postmark' && k !== 'loyalas')
        )
          return reply.code(404).send();
        const body = req.body ?? {};
        let secret = '';
        const auth = req.headers.authorization ?? '';
        if (mode === 'bridge' && auth.startsWith('Bearer ')) secret = auth.slice(7);
        if (mode === 'postmark' && auth.startsWith('Basic ')) {
          const full = Buffer.from(auth.slice(6), 'base64').toString();
          if (full.startsWith('fieldwork:')) secret = full.slice(10);
        }
        const sim = String(req.headers['x-customer-sim'] ?? '');
        if (!secret && !sim) return reply.code(403).send();
        const result = await tenantTransaction(pool, t, async (db) => {
          if (sim && mode === 'bridge') {
            const x = await installation(db, t, k, con);
            if (
              x.mode !== 'simulator' ||
              !x.sim_hook_key ||
              !/^\w{64}$/.test(sim) ||
              !timingSafeEqual(Buffer.from(sign(x.sim_hook_key, body)), Buffer.from(sim))
            )
              return forbidden('Invalid simulator signature.');
            const s = await delegated(db, t, x.member_id, x.grant_id);
            return k === 'hatch'
              ? receiveHatch(db, s, body, con)
              : receiveReferral(db, s, body, { connectionId: con });
          }
          const { c, x, s } = await receiverContext(db, t, k, con, secret, mode);
          if (mode === 'postmark') return collectReferralMail(db, c, x, s.mailbox, body);
          return k === 'hatch'
            ? receiveHatch(db, c, body, con)
            : receiveReferral(db, c, body, { connectionId: con });
        });
        return reply.code(200).send({ accepted: true, status: result.status, reference: result.reference });
      } catch (e) {
        if (e instanceof WorkError || e instanceof ProviderError) {
          const code = (e as WorkError).code;
          return reply
            .code(code === 'FORBIDDEN' ? 403 : code === 'NOT_FOUND' ? 404 : code === 'CONFLICT' ? 409 : 422)
            .send({ error: 'The partner event was not accepted.' });
        }
        throw e;
      }
    },
  );
}
