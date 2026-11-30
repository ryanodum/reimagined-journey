import type { PoolClient } from 'pg';
import type { Product, Agreement } from '../../connectors/src/money-services.ts';
import { authorize, authorizeNamed, type Target } from '../../policy/src/index.ts';
import { financialViewer } from './financial-staff.ts';
import { deny, type WorkContext, conflict, lost, id } from './workforce-access.ts';
import { financeTenant } from './financial-ledger.ts';
export async function activeAgreement(
  db: PoolClient,
  t: string,
  product: Product,
  settlement = false
): Promise<Agreement> {
  const r = (
    await db.query<Agreement>(
      `SELECT tenant_id AS tenant,id,product,mode,partner,external_account AS external,credential_ref AS credential FROM financial_service_agreements
 WHERE tenant_id=$1 AND product=$2 AND effective_at<=now() AND ($3 OR expires_at IS NULL OR expires_at>now())`,
      [t, product, settlement]
    )
  ).rows[0];
  return r ?? lost('Active financial service enrollment unavailable.');
}
export async function moneyPermit(
  db: PoolClient,
  c: WorkContext,
  a: Agreement,
  feature: string,
  target: Target,
  write: boolean,
  stepUp = false
) {
  const viewer = await financialViewer(db, c);
  const approval = (
    {
      wisetack: 'wisetack',
      fundbox: 'fundbox',
      treasury: 'treasury',
      capital: feature === 'FIN-078' ? 'capital_terms' : 'capital_offer',
    } as const
  )[a.product as Exclude<Product, 'alternative'>];
  const policy = {
    ...viewer.policy,
    evidence: {
      ...viewer.policy.evidence,
      providerApprovals: approval ? [approval] : [],
      ...(a.product === 'alternative'
        ? { processor: { active: true, capabilities: ['alternate_approved' as const] } }
        : {}),
      payment: { transitionAllowed: true, postedImmutable: true },
      transition: { expected: 'current', current: 'current', permitted: true },
      ...(stepUp
        ? {
            challenge: {
              principalId: viewer.policy.principal.id,
              targetId: target.id,
              expiresAt: new Date(Date.now() + 60000).toISOString(),
              consumed: false,
              attemptsRemaining: 1,
              purpose: 'payment_owner' as const,
            },
          }
        : {}),
    },
  };
  const request = {
    featureId: feature,
    target,
    operation: write ? ('write' as const) : ('read' as const),
    surface: 'api' as const,
  };
  const ok =
    feature === 'FIN-075' && !write
      ? authorizeNamed(policy, 'readConsumerFinancing', request)
      : authorize(policy, request);
  if (!ok.allowed) return deny();
}
export function tenantTarget(t: string) {
  return { tenantId: t, id: t };
}
export async function treasuryAvailable(db: PoolClient, t: string, account: string) {
  const r = (
    await db.query(
      `SELECT t.*, (t.statement_balance_minor-
 COALESCE((SELECT sum(a.amount_minor) FROM spend_authorizations a JOIN spend_cards c ON(c.tenant_id,c.id)=(a.tenant_id,a.card_id) WHERE a.tenant_id=t.tenant_id AND c.treasury_id=t.id AND a.decision='approved'),0)-
 COALESCE((SELECT sum(x.amount_minor+x.fee_minor) FROM treasury_transfers x WHERE x.tenant_id=t.tenant_id AND x.treasury_id=t.id AND x.state='pending'),0))::text available
 FROM treasury_accounts t WHERE tenant_id=$1 AND id=$2 FOR UPDATE OF t`,
      [t, id(account)]
    )
  ).rows[0];
  return r ?? lost('Enrolled treasury account unavailable.');
}
export async function validateCapitalAge(db: PoolClient, t: string) {
  const r = (
    await db.query(
      "SELECT created_at+interval '3 months'<=now() AND EXISTS(SELECT FROM financial_service_agreements WHERE tenant_id=$1 AND product='capital' AND processor_active_since+interval '3 months'<=now()) AND EXISTS(SELECT FROM payment_gateways WHERE tenant_id=$1 AND provider='stripe_connect' AND enabled) AS eligible FROM tenants WHERE id=$1",
      [t]
    )
  ).rows[0];
  if (!r?.eligible)
    return conflict('Capital requires three months of account history and an active payment service.');
}
export const lockMoney = financeTenant;
