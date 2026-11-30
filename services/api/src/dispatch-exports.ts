import { GraphQLError } from 'graphql';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import type { TrustedPolicyContext } from '../../../packages/policy/src/index.ts';
import * as d from '../../../packages/domains/src/dispatch-exports.ts';
import { DispatchError } from '../../../packages/domains/src/dispatch-read.ts';
import {
  memberPolicyColumns,
  policyFromMemberRow,
  withStaffContext,
  type ApiContext,
  type LiveRow,
} from './staff-context.ts';

export const dispatchExportsSchema = `
 type CalendarColor {key:String!,color:String!}
 type CalendarPreferences {layout:String!,workKinds:[String!]!,visibleMembers:[ID!]!,colors:[CalendarColor!]!,revision:Int!}
 type CalendarSubscription {id:ID!,kinds:[String!]!,provider:String!,audience:String!,createdAt:String!,revokedAt:String}
 type IssuedCalendarFeed {feed:CalendarSubscription!,path:String!}
 type PrintableDaySheet {fileName:String!,mediaType:String!,contentBase64:String!}
 input CalendarColorInput {key:String!,color:String!}
 input CalendarPreferencesInput {layout:String!,workKinds:[String!]!,visibleMembers:[ID!]!,colors:[CalendarColorInput!]!,expectedRevision:Int!}
 input CalendarFeedInput {commandId:ID!,kinds:[String!]!,provider:String!,audience:String!}
 extend type Query {calendarPreferences:CalendarPreferences!,calendarSubscription:[CalendarSubscription!]!,printableDaySheet(day:String!,memberId:ID,crewId:ID):PrintableDaySheet!}
 extend type Mutation {saveCalendarPreferences(input:CalendarPreferencesInput!):CalendarPreferences!,issueCalendarFeed(input:CalendarFeedInput!):IssuedCalendarFeed!,revokeCalendarFeed(id:ID!):CalendarSubscription!}
`;
async function tx<T>(
  ctx: ApiContext,
  write: boolean,
  work: (db: PoolClient, p: TrustedPolicyContext) => Promise<T>,
) {
  try {
    return await withStaffContext(ctx, write, work);
  } catch (e) {
    if (e instanceof DispatchError) throw new GraphQLError(e.message, { extensions: { code: e.code } });
    throw e;
  }
}
const preferenceOutput = (x: d.Preferences) => ({
  ...x,
  colors: Object.entries(x.colorRules).map(([key, color]) => ({ key, color })),
});
const feedOutput = (x: d.Feed) => ({
  ...x,
  createdAt: x.createdAt.toISOString(),
  revokedAt: x.revokedAt?.toISOString() ?? null,
});
export const dispatchExportsResolvers = {
  Query: {
    calendarPreferences: (_: unknown, _a: unknown, ctx: ApiContext) =>
      tx(ctx, false, async (db, p) => preferenceOutput(await d.preferences(db, p))),
    calendarSubscription: (_: unknown, _a: unknown, ctx: ApiContext) =>
      tx(ctx, false, async (db, p) => (await d.feedList(db, p)).map(feedOutput)),
    printableDaySheet: (_: unknown, args: d.SheetInput, ctx: ApiContext) =>
      tx(ctx, false, async (db, p) => ({
        fileName: 'day-sheet-' + args.day + '.pdf',
        mediaType: 'application/pdf',
        contentBase64: (await d.daySheet(db, p, args, ctx.actor)).toString('base64'),
      })),
  },
  Mutation: {
    saveCalendarPreferences: (_: unknown, { input }: { input: d.PreferenceInput }, ctx: ApiContext) =>
      tx(ctx, true, async (db, p) => preferenceOutput(await d.savePreferences(db, p, input))),
    issueCalendarFeed: (
      _: unknown,
      { input }: { input: Parameters<typeof d.issueFeed>[3] },
      ctx: ApiContext,
    ) =>
      tx(ctx, true, async (db, p) => {
        const issued = await d.issueFeed(db, p, ctx.actor, input);
        return { ...issued, feed: feedOutput(issued.feed) };
      }),
    revokeCalendarFeed: (_: unknown, { id }: { id: string }, ctx: ApiContext) =>
      tx(ctx, true, async (db, p) => feedOutput(await d.revokeFeed(db, p, id))),
  },
};
const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
export function registerDispatchExports(
  app: FastifyInstance,
  pool: Pool,
  session: (req: FastifyRequest) => Promise<ApiContext>,
) {
  app.get<{ Querystring: d.SheetInput }>('/v1/schedule/day-sheet.pdf', async (req, reply) => {
    const ctx = await session(req);
    try {
      const pdf = await withStaffContext(ctx, false, (db, p) => d.daySheet(db, p, req.query, ctx.actor));
      return reply
        .header('cache-control', 'private, no-store')
        .header('x-content-type-options', 'nosniff')
        .header('content-disposition', 'inline; filename="day-sheet-' + req.query.day + '.pdf"')
        .type('application/pdf')
        .send(pdf);
    } catch (e) {
      if (e instanceof DispatchError)
        return reply
          .code(
            { INVALID_INPUT: 400, FORBIDDEN: 403, NOT_FOUND: 404, CONFLICT: 409, UNAVAILABLE: 503 }[e.code],
          )
          .send({ error: { code: e.code, message: e.message } });
      throw e;
    }
  });
  app.get<{ Params: { tenantId: string; feedId: string; token: string } }>(
    '/calendar/feed/:tenantId/:feedId/:token',
    async (req, reply) => {
      const { tenantId, feedId, token } = req.params;
      reply
        .header('cache-control', 'private, no-store')
        .header('x-content-type-options', 'nosniff')
        .header('referrer-policy', 'no-referrer');
      const unavailable = () =>
        reply
          .code(404)
          .send({ error: { code: 'NOT_FOUND', message: 'This calendar subscription is unavailable.' } });
      if (!uuid.test(tenantId) || !uuid.test(feedId) || !/^[0-9a-f]{64}\.ics$/.test(token))
        return unavailable();
      const db = await pool.connect();
      let discard = false;
      try {
        await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
        await db.query("SELECT set_config('fsm.tenant_id',$1,true)", [tenantId]);
        const row = (
          await db.query<LiveRow & d.Feed & { day: string }>(
            `SELECT f.id,f.member_id AS "memberId",f.kinds,f.provider,f.audience,f.scope_ceiling AS "scopeCeiling",
    f.created_at AS "createdAt",f.revoked_at AS "revokedAt",statement_timestamp() AS "asOf",statement_timestamp()+interval '1 minute' AS "expiresAt",
    to_char(statement_timestamp() AT TIME ZONE t.timezone,'YYYY-MM-DD') AS day,${memberPolicyColumns}
    FROM calendar_feeds f JOIN members m ON (m.tenant_id,m.id)=(f.tenant_id,f.member_id) JOIN tenants t ON t.id=f.tenant_id
    WHERE f.tenant_id=$1 AND f.id=$2 AND f.token_hash=$3 AND f.revoked_at IS NULL AND m.state='active'`,
            [tenantId, feedId, d.feedDigest(token.slice(0, -4))],
          )
        ).rows[0];
        const body = row
          ? await d.feedContent(
              db,
              policyFromMemberRow(row, tenantId, row.memberId, 'authenticated_service', false),
              row,
              row.day,
            )
          : null;
        await db.query('COMMIT');
        return body === null
          ? unavailable()
          : reply
              .header('content-disposition', 'inline; filename="schedule.ics"')
              .type('text/calendar; charset=utf-8')
              .send(body);
      } catch (err) {
        try {
          await db.query('ROLLBACK');
        } catch {
          discard = true;
        }
        if (err instanceof DispatchError && err.code === 'FORBIDDEN') return unavailable();
        throw err;
      } finally {
        db.release(discard);
      }
    },
  );
}
