import type { Pool } from 'pg';
import {
  reportMeteredSmsOverage, SmsOverageReconciliationRequired, StripeBillingRejection,
} from '../../../packages/connectors/src/saas-billing.ts';
import { recurringTransaction } from '../../../packages/domains/src/recurring-transaction.ts';

interface Claim {
  event_id: string;
  generation: string;
  delivery_id: string;
  payload: { deliveryId?: string; segments?: number; priceId?: string } | null;
  stripe_customer_id: string | null;
  stripe_subscription_id: string | null;
  recorded_at: Date;
}

export async function drainSmsOverage(pool: Pool, tenantId: string, transport: typeof fetch = fetch) {
  for (let processed = 0; processed < 20; processed++) {
    const claim = await recurringTransaction(pool, tenantId, async db =>
      (await db.query<Claim>('SELECT * FROM fsm.claim_sms_overage()')).rows[0]);
    if (!claim || !await settleSmsOverage(pool, tenantId, claim, transport)) return processed > 0;
  }
  return true;
}

async function settleSmsOverage(pool: Pool, tenantId: string, claim: Claim, transport: typeof fetch) {
  let outcome = 'reported';
  try {
    const payload = claim.payload;
    if (payload?.deliveryId !== claim.delivery_id || typeof payload.segments !== 'number' ||
        typeof payload.priceId !== 'string')
      throw new StripeBillingRejection('Invalid SMS overage payload.');
    await reportMeteredSmsOverage({
      tenantId, eventId: claim.event_id, deliveryId: claim.delivery_id,
      segments: payload.segments, priceId: payload.priceId,
      stripeCustomerId: claim.stripe_customer_id, stripeSubscriptionId: claim.stripe_subscription_id,
      recordedAt: claim.recorded_at,
    }, transport, hash => recurringTransaction(pool, tenantId, async db =>
      (await db.query<{ until: Date | null }>('SELECT fsm.bind_sms_overage_request($1,$2,$3) AS until',
        [claim.event_id, claim.generation, hash])).rows[0].until));
  } catch (error) {
    if (error instanceof StripeBillingRejection) outcome = 'stripe_rejected';
    else if (error instanceof SmsOverageReconciliationRequired) outcome = 'reconciliation_required';
    else outcome = 'stripe_unavailable';
  }
  const settled = await recurringTransaction(pool, tenantId, async db =>
    (await db.query<{ applied: boolean }>('SELECT fsm.finish_sms_overage($1,$2,$3) AS applied',
      [claim.event_id, claim.generation, outcome])).rows[0].applied);
  // The event has its own durable retry schedule. Slow this tenant's billing poll during an outage too.
  if (settled && outcome === 'stripe_unavailable') throw new Error('Stripe SMS overage reporting unavailable.');
  return settled;
}
