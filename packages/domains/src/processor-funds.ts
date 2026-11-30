import type { PoolClient } from 'pg';
import type { Merchant } from '../../connectors/src/wallet.ts';

/** Pending local debits sharing the same connected currency balance. */
export async function pendingProcessorDebits(
  db: PoolClient,
  merchant: Merchant,
  currency: string,
  ignoreRefund?: string
) {
  const { rows } = await db.query<{ refunds: string; outbound: string }>(
    `SELECT (SELECT coalesce(sum(r.principal_minor+r.tip_minor),0)::text
      FROM refunds r JOIN payments p ON (p.tenant_id,p.id)=(r.tenant_id,r.payment_id)
      LEFT JOIN payment_attempts a ON (a.tenant_id,a.id)=(p.tenant_id,p.attempt_id)
      LEFT JOIN processor_deposit_orders d ON (d.tenant_id,d.payment_id)=(p.tenant_id,p.id)
      WHERE r.tenant_id=$1 AND coalesce(a.gateway_id,d.gateway_id)=$2 AND p.currency=$3
        AND r.id IS DISTINCT FROM $4 AND r.state IN('queued','submitted')) AS refunds,
     (SELECT coalesce(sum(o.net_minor+o.quoted_fee_minor),0)::text
      FROM instant_payout_orders o WHERE o.tenant_id=$1 AND o.gateway_id=$2 AND o.currency=$3
        AND (o.state IN ('queued','needs_review') OR ($5 AND o.state='pending'))) AS outbound`,
    [
      merchant.tenantId,
      merchant.id,
      currency,
      ignoreRefund ?? null,
      merchant.credentialRef.startsWith('simulator:'),
    ]
  );
  return { refunds: BigInt(rows[0].refunds), outbound: BigInt(rows[0].outbound) };
}
