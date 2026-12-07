import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import {
  VehicleError,
  enrollVehicle,
  revokeVehicle,
  vehicleAction,
  vehicleItinerary,
  parseVehicleCredential,
  verifiedVehicle
} from '../../../packages/domains/src/vehicle.ts';
import { DispatchError, uuid } from '../../../packages/domains/src/dispatch-read.ts';
import { verifyVehicleSms, smsMode } from '../../../packages/connectors/src/vehicle-sms.ts';
import { currentPolicy, withStaffContext, type ApiContext } from './staff-context.ts';
const id = { type: 'string', format: 'uuid' },
  shape = (fields: Record<string, unknown>, required = Object.keys(fields)) => ({
    type: 'object',
    additionalProperties: false,
    properties: fields,
    required
  });
async function result(rep: FastifyReply, fn: () => Promise<unknown>) {
  rep.header('cache-control', 'private, no-store');
  try {
    return await fn();
  } catch (e) {
    if (e instanceof VehicleError || e instanceof DispatchError) {
      const status: Record<string, number> = {
        INVALID_INPUT: 422,
        CONFLICT: 409,
        FORBIDDEN: 403,
        UNAUTHENTICATED: 401,
        NOT_FOUND: 404
      };
      return rep.code(status[e.code] ?? 422).send({ error: { code: e.code, message: e.message } });
    }
    throw e;
  }
}
export async function vehicleTransaction<T>(pool: Pool, tenant: string, fn: (db: PoolClient) => Promise<T>) {
  const db = await pool.connect();
  let discard = false;
  try {
    await db.query('BEGIN');
    await db.query("SELECT set_config('fsm.tenant_id',$1,true)", [tenant]);
    const value = await fn(db);
    await db.query('COMMIT');
    return value;
  } catch (e) {
    try {
      await db.query('ROLLBACK');
    } catch {
      discard = true;
    }
    throw e;
  } finally {
    db.release(discard);
  }
}
export function registerVehicle(
  app: FastifyInstance,
  pool: Pool,
  session: (req: FastifyRequest) => Promise<ApiContext>,
  publicPool = pool
) {
  app.post<{ Body: { deviceId: string; consent: boolean } }>(
    '/v1/field/vehicle/enable',
    { schema: { body: shape({ deviceId: id, consent: { const: true } }) } },
    (req, rep) =>
      result(rep, async () => {
        const ctx = await session(req);
        return withStaffContext(ctx, true, (db, p) =>
          enrollVehicle(db, ctx.actor, p, req.body.deviceId, req.body.consent)
        );
      })
  );
  app.post<{ Body: { deviceId: string } }>(
    '/v1/field/vehicle/disable',
    { schema: { body: shape({ deviceId: id }) } },
    (req, rep) =>
      result(rep, async () => {
        const ctx = await session(req);
        return withStaffContext(ctx, true, (db) => revokeVehicle(db, ctx.actor, req.body.deviceId));
      })
  );
  async function bound<T>(
    req: FastifyRequest,
    write: boolean,
    work: (...args: Parameters<typeof vehicleItinerary>) => Promise<T>
  ) {
    const credential = parseVehicleCredential(req.headers.authorization?.replace(/^Bearer /, ''));
    return vehicleTransaction(pool, credential.tenantId, async (db) => {
      if (write) await db.query('SELECT id FROM tenants WHERE id=$1 FOR UPDATE', [credential.tenantId]);
      const binding = await verifiedVehicle(db, credential.tenantId, credential.id, credential.hash);
      const policy = await currentPolicy(
        db,
        { appPool: pool, actor: binding, transport: 'authenticated_service' },
        false
      );
      return work(db, binding, policy);
    });
  }
  app.get('/v1/vehicle/itinerary', (req, rep) => result(rep, () => bound(req, false, vehicleItinerary)));
  app.post<{ Body: Parameters<typeof vehicleAction>[3] }>(
    '/v1/vehicle/action',
    {
      schema: {
        body: shape(
          {
            visitId: id,
            commandId: id,
            action: { enum: ['call', 'notify'] },
            etaMinutes: { type: 'integer', minimum: 1, maximum: 120 }
          },
          ['visitId', 'commandId', 'action']
        )
      }
    },
    (req, rep) => result(rep, () => bound(req, true, (db, b, p) => vehicleAction(db, b, p, req.body)))
  );
  app.register(async (api) => {
    api.addContentTypeParser(
      'application/x-www-form-urlencoded',
      { parseAs: 'string', bodyLimit: 8192 },
      (_r, b, done) => done(null, b)
    );
    api.post<{ Params: { tenant: string; id: string }; Body: string }>(
      '/webhooks/vehicle/:tenant/:id',
      { schema: { params: shape({ tenant: id, id }) } },
      async (req, rep) => {
        const t = uuid(req.params.tenant),
          msg = uuid(req.params.id),
          params = new URLSearchParams(req.body);
        const sig =
          req.headers[smsMode() === 'simulator' ? 'x-fieldwork-sim-signature' : 'x-twilio-signature'];
        if (typeof sig !== 'string') return rep.code(403).send();
        const ref = params.get('MessageSid'),
          status = params.get('MessageStatus');
        if (!/^SM[0-9a-f]{32}$/i.test(ref ?? '') || !status) return rep.code(400).send();
        const accepted = await vehicleTransaction(publicPool, t, async (db) => {
          const m = (
            await db.query(
              'SELECT callback_nonce,provider_ref,state FROM vehicle_arrival_messages WHERE tenant_id=$1 AND id=$2 FOR NO KEY UPDATE',
              [t, msg]
            )
          ).rows[0];
          if (
            !m ||
            !verifyVehicleSms(t, msg, params, sig, m.callback_nonce) ||
            (m.provider_ref && m.provider_ref !== ref) ||
            ['queued', 'suppressed'].includes(m.state)
          )
            return false;
          const state = ['delivered', 'read'].includes(status)
            ? 'delivered'
            : ['failed', 'undelivered'].includes(status)
              ? 'failed'
              : 'accepted';
          await db.query(
            "UPDATE vehicle_arrival_messages SET provider_ref=$3,state=CASE WHEN state IN('delivered','failed') THEN state ELSE $4 END WHERE tenant_id=$1 AND id=$2",
            [t, msg, ref, state]
          );
          return true;
        });
        return rep.code(accepted ? 204 : 403).send();
      }
    );
  });
}
