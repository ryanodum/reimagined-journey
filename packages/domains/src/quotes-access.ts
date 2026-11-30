import type { PoolClient } from 'pg';
import {
  authorize,
  type PolicyRequest,
  type Target,
  type TrustedPolicyContext,
} from '../../policy/src/index.ts';
import { CrmError } from './crm.ts';
import type { QuoteContext } from './quotes-types.ts';

export function invalid(message: string): never {
  throw new CrmError('INVALID_INPUT', message);
}
export function missing(): never {
  throw new CrmError('NOT_FOUND', 'Quote or related record unavailable.');
}
export function denied(): never {
  throw new CrmError('FORBIDDEN', 'Your account or role does not permit this quote action.');
}
export function conflict(message: string): never {
  throw new CrmError('CONFLICT', message);
}
export function uuid(s: string) {
  if (typeof s !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(s))
    invalid('Expected a UUID.');
  return s.toLowerCase();
}
export function str(v: unknown, n = 255) {
  if (typeof v !== 'string' || !v.trim() || v.length > n || v.includes('\0')) invalid('Invalid text.');
  return v.trim();
}
export function optionalText(v: unknown, n: number) {
  return v == null || v === '' ? null : str(v, n);
}
export interface QuoteAuth {
  target: Target;
  policy: TrustedPolicyContext;
}
export async function staffQuoteContext(
  db: PoolClient,
  ctx: { actor: Pick<QuoteContext['actor'], 'tenantId' | 'memberId'>; policy: TrustedPolicyContext },
  id: string,
  write = false,
): Promise<QuoteAuth> {
  const t = ctx.actor.tenantId;
  const row =
    (
      await db.query<{ clientId: string; ownerId: string | null; memberIds: string[]; crewIds: string[] }>(
        `SELECT q.client_id AS "clientId",coalesce(q.salesperson_id,q.created_by, c.created_by) AS "ownerId",
   ARRAY(SELECT DISTINCT s.member_id FROM jobs j JOIN visits v ON(v.tenant_id,v.job_id)=(j.tenant_id,j.id) JOIN schedule_assignments s ON(s.tenant_id,s.schedule_item_id)=(v.tenant_id,v.schedule_item_id)
     WHERE j.tenant_id=q.tenant_id AND j.quote_id=q.id) AS "memberIds",
   ARRAY(SELECT DISTINCT s.crew_id FROM jobs j JOIN visits v ON(v.tenant_id,v.job_id)=(j.tenant_id,j.id) JOIN schedule_crews s ON(s.tenant_id,s.schedule_item_id)=(v.tenant_id,v.schedule_item_id)
     WHERE j.tenant_id=q.tenant_id AND j.quote_id=q.id) AS "crewIds"
   FROM quotes q JOIN clients c ON(c.tenant_id,c.id)=(q.tenant_id,q.client_id) WHERE q.tenant_id=$1 AND q.id=$2 AND q.reverted_at IS NULL ${write ? 'FOR UPDATE OF q' : ''}`,
        [t, uuid(id)],
      )
    ).rows[0] ?? missing();
  const crews = (
    await db.query<{ id: string }>(
      'SELECT crew_id id FROM fsm.current_crew_memberships WHERE tenant_id=$1 AND member_id=$2',
      [t, ctx.actor.memberId],
    )
  ).rows;
  return {
    target: {
      id,
      tenantId: t,
      customerId: row.clientId,
      ownerId: row.ownerId ?? undefined,
      memberIds: row.memberIds,
      crewIds: row.crewIds,
    },
    policy: {
      ...ctx.policy,
      transaction: ctx.policy.transaction ?? {},
      principal: { ...ctx.policy.principal, crewIds: crews.map((r) => r.id) },
    },
  };
}
export function decision(a: QuoteAuth, featureId: string, operation: PolicyRequest['operation'] = 'write') {
  return authorize(a.policy, { featureId, operation, surface: 'api', target: a.target });
}
export function requireFeature(
  a: QuoteAuth,
  featureId: string,
  operation: PolicyRequest['operation'] = 'write',
) {
  if (!decision(a, featureId, operation).allowed) denied();
}
export function mayPrice(a: QuoteAuth) {
  const requested = authorize(a.policy, {
    featureId: 'FIN-013',
    surface: 'api',
    operation: 'read',
    target: { ...a.target, fields: { price: 'price' } },
    requestedFields: ['price'],
  });
  return requested.allowed && requested.fields.includes('price');
}
export function mediaDecision(a: QuoteAuth, featureId: 'FIN-018' | 'FIN-023') {
  const parent = decision(a, 'FIN-013', 'read');
  return decision(
    {
      ...a,
      policy: {
        ...a.policy,
        evidence: {
          ...a.policy.evidence,
          requiredChecks: [{ kind: 'parent_media', featureId: 'FIN-013', targetId: a.target.id }],
          nestedChecks: [{ kind: 'parent_media', decision: parent }],
        },
      },
    },
    featureId,
  );
}
export function protectMedia(a: QuoteAuth, featureId: 'FIN-018' | 'FIN-023') {
  if (!mediaDecision(a, featureId).allowed) denied();
}
export async function reviewAuth(db: PoolClient, a: QuoteAuth) {
  const active =
    ((
      await db.query(
        `SELECT FROM business_profiles b JOIN social_accounts s ON(s.tenant_id,s.id)=(b.tenant_id,b.social_account_id)
    WHERE b.tenant_id=$1 AND b.verification_state='verified' AND s.channel='google_business' AND s.verified_at IS NOT NULL AND s.revoked_at IS NULL LIMIT 1`,
        [a.target.tenantId],
      )
    ).rowCount ?? 0) > 0;
  return {
    ...a,
    policy: {
      ...a.policy,
      account: {
        ...a.policy.account,
        connections: [
          ...(a.policy.account.connections ?? []),
          {
            provider: 'google_business_profile',
            state: active ? ('authorized' as const) : ('revoked' as const),
            authorizerActive: active,
          },
        ],
      },
    },
  };
}
