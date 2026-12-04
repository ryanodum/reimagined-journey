import type { Pool, PoolClient } from 'pg';
import { GraphQLError } from 'graphql';
import type { ApiContext } from './staff-context.ts';

// Protect the application pool that executes this request, including when more
// than one API instance owns a pool. There are no blocked waiters or expiring
// leases. A failed/read-only transaction releases both permits in finally.
type Occupancy = { tenants: Map<string, number>; large: number };
const pools = new WeakMap<Pool, Occupancy>();
function busy(): never {
  throw new GraphQLError('Billing workspace is busy. Retry after one second or request an invoice page.', {
    extensions: {
      code: 'BILLING_BUSY',
      retryAfterSeconds: 1,
      http: { status: 429, headers: { 'retry-after': '1' } },
    },
  });
}
export async function admitLegacyBilling<T>(
  ctx: ApiContext,
  work: (reserveLarge: (db: PoolClient) => Promise<void>) => Promise<T>,
) {
  let used = pools.get(ctx.appPool);
  if (!used) {
    used = { tenants: new Map(), large: 0 };
    pools.set(ctx.appPool, used);
  }
  const t = ctx.actor.tenantId,
    capacity = Math.max(1, Math.floor((ctx.appPool.options.max ?? 10) / 3)),
    current = used.tenants.get(t) ?? 0;
  if (current >= Math.min(2, capacity)) return busy();
  let large = false;
  try {
    return await work(async (db) => {
      // This indexed threshold probe is capped even for multi-million-row
      // locations. A short full read can proceed when other locations occupy
      // the heavy-work slots. All paginated reads bypass legacy admission.
      const { rows } = await db.query<{ heavy: boolean }>(
        `SELECT
        EXISTS(SELECT FROM invoices WHERE tenant_id=$1 OFFSET 250 LIMIT 1) OR
        EXISTS(SELECT FROM clients WHERE tenant_id=$1 OFFSET 250 LIMIT 1) OR
        EXISTS(SELECT FROM jobs WHERE tenant_id=$1 OFFSET 250 LIMIT 1) OR
        EXISTS(SELECT FROM client_credits WHERE tenant_id=$1 OFFSET 250 LIMIT 1) OR
        EXISTS(SELECT FROM billing_reminders WHERE tenant_id=$1 OFFSET 250 LIMIT 1) AS heavy`,
        [t],
      );
      if (rows[0]?.heavy && !large) {
        const activeForTenant = used.tenants.get(t) ?? 0;
        if (used.large >= capacity || activeForTenant >= Math.min(2, capacity)) return busy();
        used.tenants.set(t, activeForTenant + 1);
        used.large++;
        large = true;
      }
    });
  } finally {
    if (large) {
      used.large--;
      const remaining = used.tenants.get(t)! - 1;
      if (remaining) used.tenants.set(t, remaining);
      else used.tenants.delete(t);
    }
  }
}
