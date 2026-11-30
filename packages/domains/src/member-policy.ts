import type { AccountState, Grant, Role, TrustedPolicyContext } from '../../policy/src/types.ts';
export interface LiveRow {
  asOf: Date;
  expiresAt: Date;
  role: Role;
  access: AccountState['access'];
  channel: AccountState['channel'];
  country: string;
  subscription: AccountState['subscription'];
  addons: AccountState['addons'];
  grants: Grant[];
  epoch: string;
}

// Session and scoped calendar credentials both re-evaluate the same current account, role and grants.
export const memberPolicyColumns = `m.role_key AS role,
      t.access_state AS access,t.channel,t.country,t.policy_epoch AS epoch,
      (SELECT jsonb_build_object('plan',s.plan,'status',s.state,'startsAt',lower(s.valid_during),
        'endsAt',upper(s.valid_during),'customAgreement',
        CASE WHEN s.plan='Custom' THEN jsonb_build_object('signed',s.signed_contract_ref IS NOT NULL,
          'basePlan',s.custom_base_plan,'seats',s.included_seats) END)
       FROM subscriptions s WHERE s.tenant_id=t.id AND s.valid_during @> statement_timestamp()) AS subscription,
      COALESCE((SELECT jsonb_agg(jsonb_build_object('name',a.addon,'startsAt',lower(a.effective_during),
        'endsAt',upper(a.effective_during))) FROM addon_subscriptions a WHERE a.tenant_id=t.id
        AND a.effective_during @> statement_timestamp()),'[]') AS addons,
      COALESCE((SELECT jsonb_agg(to_jsonb(g)) FROM (
        SELECT capability AS resource,action,scope,'allow' AS effect,'preset' AS source FROM role_capabilities WHERE role_key=m.role_key
        UNION ALL SELECT capability,action,scope,effect,'override' FROM member_permissions
        WHERE tenant_id=t.id AND member_id=m.id
      ) g),'[]') AS grants`;

export function policyFromMemberRow(
  live: LiveRow,
  tenantId: string,
  memberId: string,
  transport: TrustedPolicyContext['transport'],
  write: boolean,
): TrustedPolicyContext {
  return {
    asOf: live.asOf.toISOString(),
    transport,
    account: {
      id: tenantId,
      access: live.access,
      country: live.country,
      channel: live.channel,
      subscription: live.subscription,
      addons: live.addons,
    },
    principal: {
      id: memberId,
      memberId: memberId,
      tenantId: tenantId,
      kind: 'member',
      active: true,
      role: live.role,
      expiresAt: live.expiresAt.toISOString(),
    },
    grants: live.grants,
    // The locked tenant epoch is the prerequisite for a configuration command. The domain
    // command validates the specific transition and commits its receipt within this transaction.
    evidence: write
      ? { transition: { expected: live.epoch, current: live.epoch, permitted: live.access === 'open' } }
      : {},
  };
}

