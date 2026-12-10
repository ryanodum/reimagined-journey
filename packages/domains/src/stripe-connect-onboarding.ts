import type { PoolClient } from 'pg';
import type { TrustedPolicyContext } from '../../policy/src/types.ts';
import { stripeConnectPlatform, type ConnectAccountStatus } from '../../connectors/src/stripe-connect.ts';
import { HubError } from './client-hub.ts';
export { adoptDashboardRefund } from './processor-settlement.ts';

export type StaffTransaction = <T>(write: boolean, work: (db: PoolClient, policy: TrustedPolicyContext) => Promise<T>) => Promise<T>;

export function connectOwner(p: TrustedPolicyContext) {
  if (p.account.access !== 'open' || p.principal.tenantId !== p.account.id || p.principal.kind !== 'member' ||
      !p.principal.active || p.principal.role !== 'owner') throw new HubError('FORBIDDEN', 'Workspace owner access is required.');
  return p.account.id;
}
interface GatewayStatus {
  gatewayId: string; accountId: string; onboardingState: string;
  chargesEnabled: boolean; payoutsEnabled: boolean; detailsSubmitted: boolean; enabled: boolean;
  platformFeeBps: number; platformFeeFixedMinor: number; achFeeBps: number; achFeeCapMinor: number;
}
const statusFields = `id AS "gatewayId",merchant_ref AS "accountId",onboarding_state AS "onboardingState",
  charges_enabled AS "chargesEnabled",payouts_enabled AS "payoutsEnabled",details_submitted AS "detailsSubmitted",enabled,
  platform_fee_bps AS "platformFeeBps", platform_fee_fixed_minor AS "platformFeeFixedMinor",
  ach_fee_bps AS "achFeeBps", ach_fee_cap_minor AS "achFeeCapMinor"`;
export async function connectStatus(db: PoolClient, p: TrustedPolicyContext, includeInactive = false) {
  const {rows} = await db.query<GatewayStatus>(
    `SELECT ${statusFields} FROM payment_gateways WHERE tenant_id=$1 AND provider='stripe_connect'
     AND ($2 OR enabled OR onboarding_state IN ('pending','restricted'))
     ORDER BY (onboarding_state IN ('pending','restricted')) DESC,enabled DESC,id LIMIT 1`, [connectOwner(p),includeInactive]);
  return rows[0] ?? null;
}
export async function getConnectStatus(run: StaffTransaction, platform = stripeConnectPlatform()) {
  const {gateway, currency} = await run(false, async (db, p) => {
    const gateway = await connectStatus(db, p, true);
    const {rows} = await db.query<{currency:string}>('SELECT currency FROM tenants WHERE id=$1', [p.account.id]);
    return {gateway, currency:rows[0].currency};
  });
  if (!gateway) return {onboardingState:'not_started', enabled:false, currency, activationBlockedReason:null,
    platformFeeBps:40, platformFeeFixedMinor:0, achFeeBps:25, achFeeCapMinor:1500};
  // Previously provisioned active gateways may use separate credentials.
  if (gateway.enabled) return {...gateway, currency, activationBlockedReason:null};
  if (gateway.onboardingState !== 'pending' && gateway.onboardingState !== 'restricted')
    return {...gateway, onboardingState:'disabled', currency, activationBlockedReason:null};
  const status = await platform.retrieveAccount(gateway.accountId);
  const synced = await run(true,(db,p) => syncConnectAccountStatus(db,connectOwner(p),status));
  return {...synced, currency};
}
export async function startConnectOnboarding(run: StaffTransaction, webOrigin: string, refresh = false, platform = stripeConnectPlatform()) {
  const back = new URL('/settings/payments', webOrigin);
  if (back.protocol !== 'https:' && !(process.env.NODE_ENV !== 'production' && ['localhost','127.0.0.1'].includes(back.hostname)))
    throw new HubError('INVALID_INPUT', 'Configure the secure workspace origin.');
  const initial = await run(false, async (db, p) => {
    const existing = await connectStatus(db, p);
    if (refresh && !existing) throw new HubError('NOT_FOUND', 'Start Stripe onboarding first.');
    const tenantId = p.account.id;
    if (!existing && (await db.query('SELECT FROM payment_gateways WHERE tenant_id=$1 AND enabled',[tenantId])).rowCount)
      throw new HubError('CONFLICT','A different payment gateway is already active.');
    const {rows} = await db.query('SELECT display_name,country FROM tenants WHERE id=$1', [tenantId]);
    return {existing, tenantId, businessName: String(rows[0].display_name), country: String(rows[0].country)};
  });
  let gateway = initial.existing;
  if (!gateway) {
    const account = await platform.createExpressAccount(initial);
    gateway = await run(true, async (db, p) => {
      const current = await connectStatus(db, p);
      if (current) return current;
      const other = await db.query('SELECT FROM payment_gateways WHERE tenant_id=$1 AND enabled', [initial.tenantId]);
      if (other.rowCount) throw new HubError('CONFLICT', 'A different payment gateway is already active.');
      return (await db.query<GatewayStatus>(`INSERT INTO payment_gateways
        (tenant_id,provider,country,merchant_ref,credential_ref,onboarding_state,charges_enabled,payouts_enabled,details_submitted,enabled)
        VALUES ($1,'stripe_connect',$2,$3,'env:FSM_STRIPE_SECRET_KEY','pending',false,false,false,false) RETURNING ${statusFields}`,
        [initial.tenantId, initial.country, account])).rows[0];
    });
  }
  const onboardingUrl = await platform.createAccountLink({accountId: gateway.accountId, refreshUrl: back.href, returnUrl: back.href});
  return {gatewayId: gateway.gatewayId, accountId: gateway.accountId, onboardingUrl, onboardingState: gateway.onboardingState};
}

export async function syncConnectAccountStatus(db: PoolClient, tenantId: string, status: ConnectAccountStatus) {
  const active = status.chargesEnabled && status.detailsSubmitted;
  const state = active ? 'active' : status.disabledReason ? 'restricted' : 'pending';
  // Serialize with staff gateway changes and prevent new gateways entering during activation.
  await db.query('SELECT id FROM tenants WHERE id=$1 FOR UPDATE', [tenantId]);
  const {rows:gateways} = await db.query<GatewayStatus & {provider:string}>(
    `SELECT ${statusFields},provider FROM payment_gateways WHERE tenant_id=$1 ORDER BY enabled DESC,id FOR UPDATE`, [tenantId]);
  const target = gateways.find(g => g.provider === 'stripe_connect' && g.accountId === status.accountId &&
    (g.enabled || g.onboardingState === 'pending' || g.onboardingState === 'restricted'));
  if (!target) throw new HubError('NOT_FOUND', 'Connected account is unavailable.');
  const blocked = active && gateways.some(g => g.enabled && g.gatewayId !== target.gatewayId);
  // A blocked pending/restricted row stays eligible for retry once the other gateway is released.
  const {rows} = await db.query<GatewayStatus>(`UPDATE payment_gateways SET charges_enabled=$3,payouts_enabled=$4,
    details_submitted=$5,onboarding_state=CASE WHEN $8 THEN onboarding_state ELSE $6 END,enabled=$7
    WHERE tenant_id=$1 AND id=$2 RETURNING ${statusFields}`,
    [tenantId, target.gatewayId, status.chargesEnabled, status.payoutsEnabled, status.detailsSubmitted, state, active && !blocked, blocked]);
  return {...rows[0], activationBlockedReason:blocked ? 'another_gateway_enabled' : null};
}
