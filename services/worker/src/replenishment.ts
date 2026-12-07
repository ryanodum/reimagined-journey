import type { Pool } from 'pg';
import { recurringTransaction } from '../../../packages/domains/src/recurring-transaction.ts';
import { draftScheduledReplenishment } from '../../../packages/domains/src/replenishment.ts';
const nextCheck = new Map<string, number>();
export async function processReplenishment(pool: Pool, tenant: string) {
  if ((nextCheck.get(tenant) ?? 0) > Date.now()) return;
  await recurringTransaction(pool, tenant, (db) => draftScheduledReplenishment(db, tenant));
  nextCheck.set(tenant, Date.now() + 3600000);
}
