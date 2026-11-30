import { cameraView, queueCamera } from '../../../packages/domains/src/marketplace-camera.ts';
import { rotateZapKey, runZap } from '../../../packages/domains/src/marketplace-zaps.ts';
import type { PoolClient } from 'pg';
import type { ApiContext } from './staff-context.ts';
import type { WorkContext } from '../../../packages/domains/src/workforce-access.ts';
import { audienceView, syncAudience } from '../../../packages/domains/src/marketplace-audiences.ts';
import {
  recentQuo,
  startQuoCall,
  syncQuo,
  simulatedQuoDial,
} from '../../../packages/domains/src/marketplace-calls.ts';
type Wrap = <T>(
  ctx: ApiContext,
  write: boolean,
  fn: (db: PoolClient, c: WorkContext) => Promise<T>,
) => Promise<T>;
export function continuedMarketplace(staff: Wrap) {
  const op =
    <I, R>(f: (db: PoolClient, c: WorkContext, i: I) => Promise<R>) =>
    (_: unknown, a: { input: I }, ctx: ApiContext) =>
      staff(ctx, true, (db, c) => f(db, c, a.input));
  return {
    Query: {
      companyCamera: (_: unknown, a: { jobId?: string }, ctx: ApiContext) =>
        staff(ctx, false, (db, c) => cameraView(db, c, a.jobId)),
      mailchimpAudiences: (_: unknown, _a: unknown, ctx: ApiContext) => staff(ctx, false, audienceView),
      quoRecentCalls: (_: unknown, _a: unknown, ctx: ApiContext) => staff(ctx, false, recentQuo),
    },
    Mutation: {
      syncCompanyCamPhoto: op(queueCamera),
      rotateZapierKey: (_: unknown, _a: unknown, ctx: ApiContext) => staff(ctx, true, rotateZapKey),
      runZapierAction: op(runZap),
      syncMailchimpAudience: op(syncAudience),
      startQuoCall: op(startQuoCall),
      syncQuoCall: (_: unknown, a: { callId: string }, ctx: ApiContext) =>
        staff(ctx, true, (db, c) => syncQuo(db, c, a.callId)),
      confirmSimulatedQuoCall: (_: unknown, a: Parameters<typeof simulatedQuoDial>[2], ctx: ApiContext) =>
        staff(ctx, true, (db, c) => simulatedQuoDial(db, c, a)),
    },
  };
}
