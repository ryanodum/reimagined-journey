import { admit } from './budget.ts';
import { requestSource } from './source.ts';
import { withRenderedFieldPhotos } from '../../../packages/domains/src/field-records-markup.ts';
import { fieldNoteLimit } from '../../../packages/contracts/src/field-offline.ts';
import { randomBytes, createHash } from 'node:crypto';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import type {
  FieldCommand,
  FieldSnapshot,
  ValidatedFieldDay,
  UnchangedFieldDay,
} from '../../../packages/contracts/src/field-offline.ts';
import {
  fieldDaySnapshot, fieldInvoicePreview, fieldInvoiceLines,
  pendingFieldCaptions,
  replayFieldCommand,
} from '../../../packages/domains/src/field-sync.ts';
import type { Pool } from 'pg';
import { reportTechnicianLocation } from '../../../packages/domains/src/service-notices.ts';
import {
  memberPolicyColumns,
  policyFromMemberRow,
  type LiveRow,
} from '../../../packages/domains/src/member-policy.ts';
import { withStaffContext, type ApiContext } from './staff-context.ts';
const id = { type: 'string', format: 'uuid' },
  integer = { type: 'integer', minimum: 1, maximum: 2147483647 },
  text = { type: 'string', maxLength: 5000 };
function shape(properties: Record<string, unknown>, required = Object.keys(properties)) {
  return { type: 'object', additionalProperties: false, properties, required };
}
const body = {
  oneOf: [
    shape(
      {
        kind: { const: 'add_note' },
        body: { type: 'string', maxLength: fieldNoteLimit },
        assetIds: { type: 'array', maxItems: 25, items: id },
        captions: {
          type: 'array',
          maxItems: 25,
          items: shape({ assetId: id, text: { type: 'string', minLength: 1, maxLength: 250 } }),
        },
      },
      ['kind', 'body', 'assetIds'],
    ),
    shape({
      kind: { const: 'save_checklist' },
      instanceId: id,
      expectedRevision: integer,
      answers: { type: 'array', maxItems: 250, items: shape({ questionId: id, value: {} }) },
    }),
    shape(
      {
        kind: { const: 'timer_event' },
        timerId: id,
        instant: { type: 'string', format: 'date-time' },
        action: { enum: ['start', 'stop'] },
        bootId: id,
        monotonicMs: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
      },
      ['kind', 'timerId', 'instant', 'action'],
    ),
    shape(
      {
        kind: { const: 'deduct_stock' },
        billToJob: { type: 'boolean' },
        locationId: id,
        catalogItemId: id,
        quantity: { type: 'string', pattern: '^[0-9]{1,12}([.][0-9]{1,4})?$' },
      },
      ['kind', 'locationId', 'catalogItemId', 'quantity'],
    ),
    shape({ kind: { const: 'complete_visit' }, acceptWarnings: { type: 'boolean' } }),
  ],
};
async function result(rep: FastifyReply, fn: () => Promise<unknown>) {
  try {
    rep.header('cache-control', 'private, no-store');
    return await fn();
  } catch (e) {
    const err = e as { code?: string; message?: string; extensions?: { code?: string } };
    const code = err.extensions?.code ?? err.code ?? '';
    const map: Record<string, number> = {
      CONFLICT: 409,
      FORBIDDEN: 403,
      NOT_FOUND: 404,
      INVALID_INPUT: 422,
      UNAUTHENTICATED: 401,
      SESSION_EXPIRED: 401,
    };
    if (map[code]) return rep.code(map[code]).send({ error: { code, message: err.message } });
    throw e;
  }
}
interface SnapshotRequest {
  recoveryVisitIds?: string[];
  installKey: string;
  platform: 'web' | 'ios' | 'android';
  locale: string;
}
function snapshotResponse(day: FieldSnapshot, preference?: string): ValidatedFieldDay | UnchangedFieldDay {
  if (!preference) return day;
  // Only the observation time can differ for an unchanged response. The digest covers
  // tenant, member, device, local date, ordered visits, all scoped content and permissions.
  const { asOf, ...content } = day;
  const contentHash = createHash('sha256').update(JSON.stringify(content)).digest('hex');
  if (contentHash === preference) return { unchanged: true, asOf, contentHash };
  return { ...day, contentHash };
}
// A locked phone receives a write-only credential for one existing arrival share.
export function registerArrivalReports(
  app: FastifyInstance,
  pool: Pool,
  session: (req: FastifyRequest) => Promise<ApiContext>,
) {
  app.post<{ Params: { visitId: string } }>(
    '/v1/field/arrival/:visitId/credential',
    { schema: { params: shape({ visitId: id }) } },
    async (req, rep) =>
      result(rep, async () => {
        const ctx = await session(req),
          token = randomBytes(32).toString('hex');
        return withStaffContext(ctx, true, async (db) => {
          const row = (
            await db.query(
              `UPDATE visit_arrival_shares SET report_digest=$4,report_session_id=$5
          WHERE (tenant_id,id)=($1,(SELECT id FROM visit_arrival_shares WHERE tenant_id=$1 AND member_id=$2 AND visit_id=$3
            AND expires_at>now() ORDER BY created_at DESC LIMIT 1)) RETURNING id,expires_at`,
              [
                ctx.actor.tenantId,
                ctx.actor.memberId,
                req.params.visitId,
                createHash('sha256').update(token).digest(),
                ctx.actor.sessionId,
              ],
            )
          ).rows[0];
          if (!row) return rep.code(404).send();
          return {
            tenantId: ctx.actor.tenantId,
            memberId: ctx.actor.memberId,
            shareId: row.id,
            token,
            expiresAt: row.expires_at,
          };
        });
      }),
  );
  app.post<{
    Params: { tenant: string; share: string };
    Body: {
      latitude: number;
      longitude: number;
      accuracyMeters?: number;
      speedMps?: number;
      headingDeg?: number;
      observedAt: string;
    };
  }>(
    '/v1/field/arrival/:tenant/:share/fix',
    {
      schema: {
        params: shape({ tenant: id, share: id }),
        body: shape(
          {
            latitude: { type: 'number', minimum: -90, maximum: 90 },
            longitude: { type: 'number', minimum: -180, maximum: 180 },
            speedMps: { type: 'number', minimum: 0 },
            headingDeg: { type: 'number', minimum: 0, exclusiveMaximum: 360 },
            accuracyMeters: { type: 'number', minimum: 0 },
            observedAt: { type: 'string', format: 'date-time' },
          },
          ['latitude', 'longitude', 'observedAt'],
        ),
      },
    },
    async (req, rep) =>
      result(rep, async () => {
        const sourceBudget = await admit(pool, 'arrival_source', requestSource(req), 1);
        if (!sourceBudget.allowed)
          return rep.header('retry-after', sourceBudget.wait_seconds).code(429).send();
        const key = String(req.headers.authorization ?? '').match(/^Arrival ([a-f0-9]{64})$/)?.[1];
        if (!key) return rep.code(403).send();
        const db = await pool.connect();
        try {
          await db.query('BEGIN');
          await db.query("SELECT set_config('fsm.tenant_id',$1,true)", [req.params.tenant]);
          const [row] = (
            await db.query<LiveRow & { member: string; visit: string }>(
              `
          SELECT statement_timestamp() AS "asOf",a.expires_at AS "expiresAt",a.member_id AS member,a.visit_id AS visit,${memberPolicyColumns}
          FROM visit_arrival_shares a JOIN tenants t ON t.id=a.tenant_id
          JOIN members m ON (m.tenant_id,m.id)=(a.tenant_id,a.member_id)
          JOIN access_sessions s ON (s.tenant_id,s.id)=(a.tenant_id,a.report_session_id)
          WHERE a.tenant_id=$1 AND a.id=$2 AND report_digest=$3 AND a.expires_at>now() AND m.state='active'
          AND s.revoked_at IS NULL AND t.access_state='open' FOR SHARE OF t,m,s`,
              [req.params.tenant, req.params.share, createHash('sha256').update(key).digest()],
            )
          ).rows;
          if (row) {
            const shareBudget = await admit(pool, 'arrival_share', req.params.tenant + '/' + req.params.share, 1);
            if (!shareBudget.allowed) {
              await db.query('ROLLBACK');
              return rep.header('retry-after', shareBudget.wait_seconds).code(429).send();
            }
          }
          const active =
            !!row &&
            (await reportTechnicianLocation(
              db,
              policyFromMemberRow(row, req.params.tenant, row.member, 'authenticated_service', true),
              { ...req.body, visitId: row.visit },
            ));
          await db.query('COMMIT');
          return { active };
        } catch (e) {
          await db.query('ROLLBACK');
          throw e;
        } finally {
          db.release();
        }
      }),
  );
}
export function registerFieldSync(
  app: FastifyInstance,
  session: (req: FastifyRequest) => Promise<ApiContext>,
) {
  app.get<{Params:{job:string};Querystring:{day:string}}>('/v1/field/jobs/:job/invoice-preview',
    {schema:{params:shape({job:id}),querystring:shape({day:{type:'string',format:'date'}})}},
    async(req,rep)=>result(rep,async()=>{
      const ctx=await session(req);
      return withStaffContext(ctx,'read-snapshot',(db,policy)=>fieldInvoicePreview(db,{actor:ctx.actor,policy},req.params.job,req.query.day));
    }));
  app.get<{Params:{invoice:string}}>('/v1/field/invoices/:invoice/signature-review',
    {schema:{params:shape({invoice:id})}},async(req,rep)=>result(rep,async()=>{
      const ctx=await session(req);
      return withStaffContext(ctx,'read-snapshot',(db,policy)=>fieldInvoiceLines(db,{actor:ctx.actor,policy},req.params.invoice));
    }));
  app.get('/v1/field/session-expiry', async (req, rep) =>
    result(rep, async () => {
      const ctx = await session(req);
      return withStaffContext(ctx, false, async (_db, policy) => ({ expiresAt: policy.principal.expiresAt, serverNow: new Date().toISOString() }));
    }),
  );
  app.post<{ Body: SnapshotRequest; Querystring: { contentHash?: string } }>(
    '/v1/field/snapshot',
    {
      schema: {
        body: shape(
          {
            installKey: id,
            platform: { enum: ['web', 'ios', 'android'] },
            locale: { type: 'string', maxLength: 35, minLength: 2 },
            recoveryVisitIds: { type: 'array', maxItems: 200, items: id, uniqueItems: true },
          },
          ['installKey', 'platform', 'locale'],
        ),
        querystring: shape({ contentHash: { type: 'string', pattern: '^(include|[a-f0-9]{64})$' } }, []),
      },
    },
    async (req, rep) =>
      result(rep, async () => {
        const ctx = await session(req);
        const day = await withStaffContext(ctx, 'field-snapshot', (db, policy) =>
          fieldDaySnapshot(db, { actor: ctx.actor, policy }, req.body),
        );
        return snapshotResponse(day, req.query.contentHash);
      }),
  );
  app.post<{ Body: FieldCommand }>(
    '/v1/field/sync',
    {
      schema: {
        body: shape({ operationId: id, deviceId: id, visitId: id, baseVersion: integer, body }),
      },
      bodyLimit: 350000,
    },
    async (req, rep) =>
      result(rep, async () => {
        const ctx = await session(req);
        const transact =
          (write: boolean): Parameters<typeof withRenderedFieldPhotos>[1] =>
          (fn) =>
            withStaffContext(ctx, write, (db, policy) => fn(db, { actor: ctx.actor, policy }));
        const write = transact(true);
        if (req.body.body.kind !== 'add_note' || !req.body.body.captions?.length)
          return write((db, c) => replayFieldCommand(db, c, req.body));
        const captions = await write((db, c) => pendingFieldCaptions(db, c, req.body));
        return withRenderedFieldPhotos(captions, transact(false), write, (files) =>
          write((db, c) => replayFieldCommand(db, c, req.body, files)),
        );
      }),
  );
}
