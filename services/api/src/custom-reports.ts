import { GraphQLError } from 'graphql';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { currentPolicy, withStaffContext, type ApiContext } from './staff-context.ts';
import {
  accessibleReportSchema,
  checkCustomCatalog,
} from '../../../packages/domains/src/custom-report-query.ts';
import { generateReportPlan } from '../../../packages/domains/src/custom-report-plan.ts';
import {
  calculateSnapshot,
  deadline,
  getCustomReport,
  getReportRecord,
  listCustomReports,
  publishCustomReport,
  receiptReplay,
  remaining,
  reserveCustomDraft,
  reportRevision,
  setDeadline,
  storeCustomDraft,
  storeCustomRefresh,
  type DraftCustomInput,
  type PublishCustomInput,
  type RefreshCustomInput,
} from '../../../packages/domains/src/custom-reports.ts';
import { bad, conflict, lost, type WorkContext } from '../../../packages/domains/src/workforce-access.ts';
import type { PoolClient } from 'pg';
import type { CustomReportPlan } from '../../../packages/contracts/src/custom-reports.ts';
const rowId = { type: 'string', format: 'uuid' },
  n = { type: 'integer', minimum: 1, maximum: 2147483647 };
function shape(properties: Record<string, unknown>, required = Object.keys(properties)) {
  return { type: 'object', additionalProperties: false, properties, required };
}
async function respond(rep: FastifyReply, fn: () => Promise<unknown>) {
  rep.header('Cache-Control', 'private, no-store');
  try {
    return await fn();
  } catch (e) {
    const err = e as { code: string; message: string; extensions?: { code: string } };
    const raw = err.extensions?.code ?? err.code;
    const code = raw === '57014' ? 'TIMEOUT' : raw;
    const status: Record<string, number> = {
      TIMEOUT: 408,
      FORBIDDEN: 403,
      NOT_FOUND: 404,
      CONFLICT: 409,
      INVALID_INPUT: 422,
      QUOTA_EXCEEDED: 429,
      UNAUTHENTICATED: 401,
    };
    if (status[code])
      return rep.code(status[code]).send({
        error: {
          code,
          message:
            code === 'TIMEOUT' ? 'Report generation exceeded the five-minute deadline.' : err.message,
        },
      });
    throw e;
  }
}
async function staff<T>(
  ctx: ApiContext,
  write: boolean,
  fn: (db: PoolClient, c: WorkContext) => Promise<T>,
) {
  return withStaffContext(ctx, write, (db, policy) =>
    fn(db, { actor: ctx.actor, policy: { ...policy, transaction: db } }),
  );
}
async function checkoutBefore(ctx: ApiContext, until: number) {
  const wait = remaining(until);
  let expired = false,
    timer: ReturnType<typeof setTimeout> | undefined;
  const checkout = ctx.appPool.connect().then((db) => {
    if (expired) {
      db.release();
      remaining(until);
    }
    return db;
  });
  return await Promise.race([
    checkout,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        expired = true;
        reject(Object.assign(new Error('Report generation timed out.'), { code: 'TIMEOUT' }));
      }, wait);
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}
async function beforeDeadline<T>(
  ctx: ApiContext,
  until: number,
  write: boolean,
  fn: (db: PoolClient, c: WorkContext) => Promise<T>,
) {
  const db = await checkoutBefore(ctx, until);
  try {
    await db.query(write ? 'BEGIN' : 'BEGIN READ ONLY');
    await setDeadline(db, until);
    await db.query("SELECT set_config('fsm.tenant_id',$1,true)", [ctx.actor.tenantId]);
    const policy = await currentPolicy(db, ctx, write);
    const output = await fn(db, { actor: ctx.actor, policy: { ...policy, transaction: db } });
    remaining(until);
    await db.query('COMMIT');
    return output;
  } catch (e) {
    await db.query('ROLLBACK');
    throw e;
  } finally {
    db.release();
  }
}
async function runSnapshot(
  ctx: ApiContext,
  plan: CustomReportPlan,
  key: string,
  feature: string,
  until: number,
) {
  const db = await checkoutBefore(ctx, until);
  try {
    await db.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await db.query("SELECT set_config('fsm.tenant_id',$1,true)", [ctx.actor.tenantId]);
    await setDeadline(db, until);
    const p = await currentPolicy(db, ctx, false);
    const answer = await calculateSnapshot(db, p, plan, key, feature, until);
    await db.query('COMMIT');
    return answer;
  } catch (e) {
    await db.query('ROLLBACK');
    throw e;
  } finally {
    db.release();
  }
}
export function registerCustomReports(
  app: FastifyInstance,
  session: (r: FastifyRequest) => Promise<ApiContext>,
) {
  app.get('/v1/reports/custom', (req, rep) =>
    respond(rep, async () => staff(await session(req), false, listCustomReports)),
  );
  app.get<{ Params: { id: string }; Querystring: { view?: 'draft' | 'published'; page?: string } }>(
    '/v1/reports/custom/:id',
    {
      schema: {
        params: shape({ id: rowId }),
        querystring: shape(
          {
            view: { enum: ['published', 'draft'] },
            page: { type: 'string', pattern: '^(?:[1-9]|[1-9][0-9]|100)$' },
          },
          [],
        ),
      },
    },
    (req, rep) =>
      respond(rep, async () =>
        staff(await session(req), false, (db, c) =>
          getCustomReport(db, c, req.params.id, req.query.view ?? 'published', Number(req.query.page ?? 1)),
        ),
      ),
  );
  app.post<{ Body: DraftCustomInput }>(
    '/v1/reports/custom/generate',
    {
      schema: {
        body: shape(
          {
            commandId: rowId,
            id: rowId,
            expectedRevision: n,
            title: { type: 'string', minLength: 1, maxLength: 180 },
            prompt: { type: 'string', minLength: 1, maxLength: 4000 },
          },
          ['commandId', 'title', 'prompt'],
        ),
      },
    },
    (req, rep) => respond(rep, async () => generateCustom(await session(req), req.body)),
  );
  app.post<{ Body: PublishCustomInput }>(
    '/v1/reports/custom/publish',
    {
      schema: {
        body: shape({
          commandId: rowId,
          id: rowId,
          revision: n,
          visibility: { enum: ['private', 'all_admins'] },
        }),
      },
    },
    (req, rep) =>
      respond(rep, async () =>
        staff(await session(req), true, (db, c) => publishCustomReport(db, c, req.body)),
      ),
  );
  app.post<{ Body: RefreshCustomInput }>(
    '/v1/reports/custom/refresh',
    { schema: { body: shape({ commandId: rowId, id: rowId, revision: n }) } },
    (req, rep) => respond(rep, async () => refreshCustom(await session(req), req.body)),
  );
}

async function generateCustom(ctx: ApiContext, i: DraftCustomInput) {
  const until = deadline(),
    key = i.id ?? randomUUID();
  if (Boolean(i.id) !== Boolean(i.expectedRevision))
    return bad('An existing report requires its revision.');
  if (!i.prompt.trim() || i.prompt.length > 4000) return bad('Describe the report in 1–4,000 characters.');
  const prep = await beforeDeadline(ctx, until, true, async (db, c) => {
    const catalog = await checkCustomCatalog(db, c.policy),
      replay = await receiptReplay(db, c, 'custom-report.draft', i);
    if (replay) {
      await getReportRecord(db, c, replay.id, true);
      return { catalog, replay };
    }
    let prior: CustomReportPlan | undefined;
    if (i.id) {
      const r = await getReportRecord(db, c, i.id, true);
      if (r.revision !== i.expectedRevision) return conflict('A newer draft exists.');
      prior = (await getCustomReport(db, c, r.id, 'draft', 1)).plan;
    }
    return { catalog, prior, reservation: await reserveCustomDraft(db, c, i.commandId) };
  });
  if (prep.replay) return prep.replay;
  const generated = await generateReportPlan(
    ctx.actor.tenantId,
    i.commandId,
    i.prompt,
    prep.catalog,
    prep.prior,
  );
  remaining(until);
  const calc = await runSnapshot(ctx, generated.plan, key, 'OPS119', until);
  return beforeDeadline(ctx, until, true, async (db, c) => {
    return storeCustomDraft(db, c, i, key, generated.plan, generated.model, calc, prep.reservation);
  });
}
async function refreshCustom(ctx: ApiContext, i: RefreshCustomInput) {
  const until = deadline();
  const r = await beforeDeadline(ctx, until, false, async (db, c) => {
    const record = await getReportRecord(db, c, i.id),
      view = i.revision === record.publishedRevision ? 'published' : 'draft';
    if (view === 'draft' && i.revision !== record.revision) return lost('Revision unavailable.');
    const details = await getCustomReport(db, c, i.id, view, 1);
    return { plan: details.plan, replay: await receiptReplay(db, c, 'custom-report.refresh', i) };
  });
  if (r.replay) return r.replay;
  const calc = await runSnapshot(ctx, r.plan, i.id, 'OPS121', until).catch(async (failure) => {
    const code = (failure as { code?: string }).code;
    if (!['FORBIDDEN', 'NOT_FOUND', 'INVALID_INPUT', 'CONFLICT'].includes(code ?? '')) {
      await staff(ctx, true, async (db, c) => {
        const record = await getReportRecord(db, c, i.id);
        if (
          record.publishedRevision !== i.revision &&
          (record.ownerId !== c.actor.memberId || record.revision !== i.revision)
        )
          return;
        const rev = await reportRevision(db, c.actor.tenantId, i.id, i.revision);
        await db.query(
          'INSERT INTO report_snapshots(tenant_id,revision_id,requested_by,as_of,finished_at,status,error_code) VALUES($1,$2,$3,now(),now(),$4,$5)',
          [
            c.actor.tenantId,
            rev.id,
            c.actor.memberId,
            code === 'TIMEOUT' || code === '57014' ? 'timed_out' : 'failed',
            code === 'TIMEOUT' || code === '57014' ? 'timeout' : 'execution_failed',
          ],
        );
      }).catch(() => {}); // An already revoked session cannot write a failure record.
    }
    throw failure;
  });
  return beforeDeadline(ctx, until, true, async (db, c) => {
    return storeCustomRefresh(db, c, i, calc);
  });
}
export const customReportSchema = `
input CustomReportDraftInput{commandId:ID!,id:ID,expectedRevision:Int,title:String!,prompt:String!}
input CustomReportPublishInput{commandId:ID!,id:ID!,revision:Int!,visibility:String!}
input CustomReportRefreshInput{commandId:ID!,id:ID!,revision:Int!}
type CustomReportChange{id:ID!,revision:Int!,visibility:String}
extend type Query{customReportLibrary:Answers!,customReportResults(id:ID!,view:String,page:Int):Answers!}
extend type Mutation{generateCustomReport(input:CustomReportDraftInput!):CustomReportChange!,publishCustomReport(input:CustomReportPublishInput!):CustomReportChange!,refreshReportSnapshot(input:CustomReportRefreshInput!):CustomReportChange!}
`;
async function gql<T>(task: () => Promise<T>) {
  try {
    return await task();
  } catch (e) {
    const err = e as { code?: string; message: string };
    if (['TIMEOUT', 'FORBIDDEN', 'INVALID_INPUT', 'CONFLICT', 'NOT_FOUND', 'QUOTA_EXCEEDED'].includes(err.code ?? ''))
      throw new GraphQLError(err.message, { extensions: { code: err.code } });
    throw e;
  }
}
export const customReportResolvers = {
  Query: {
    customReportLibrary: (_: unknown, _a: unknown, c: ApiContext) =>
      gql(() => staff(c, false, listCustomReports)),
    customReportResults: (
      _: unknown,
      args: { id: string; view?: 'published' | 'draft'; page?: number },
      c: ApiContext,
    ) =>
      gql(() => {
        if (args.view != null && !['draft', 'published'].includes(args.view))
          return bad('Invalid report view.');
        return staff(c, false, (db, ctx) =>
          getCustomReport(db, ctx, args.id, args.view ?? 'published', args.page ?? 1),
        );
      }),
  },
  Mutation: {
    generateCustomReport: (_: unknown, args: { input: DraftCustomInput }, c: ApiContext) =>
      gql(() => generateCustom(c, args.input)),
    publishCustomReport: (_: unknown, args: { input: PublishCustomInput }, c: ApiContext) =>
      gql(() => {
        if (!['private', 'all_admins'].includes(args.input.visibility)) return bad('Invalid visibility.');
        return staff(c, true, (db, ctx) => publishCustomReport(db, ctx, args.input));
      }),
    refreshReportSnapshot: (_: unknown, args: { input: RefreshCustomInput }, c: ApiContext) =>
      gql(() => refreshCustom(c, args.input)),
  },
};
