import { randomUUID, randomBytes, createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { verifyPassword } from './identity.ts';
import { authorize, type TrustedPolicyContext, type AccountState, type Tier } from '../../policy/src/index.ts';
import { WorkError, deny, id, note, bad, conflict, lost } from './workforce-access.ts';
import { fingerprint, financeTenant } from './financial-ledger.ts';
export interface BookContext {
  tenant: string;
  engagement: string;
  identity: string;
  member: string | null;
  operator: string | null;
  policy: TrustedPolicyContext;
}
export const hashBookToken = (s: string) => createHash('sha256').update(s).digest();
export const casesSql =
  'SELECT id,tenant_id AS tenant,business,operator_identity AS identity,operator_name AS name,expires_at FROM fsm.assigned_book_cases($1)';
export async function operatorLogin(pool: Pool, email: string, password: string) {
  if (typeof email !== 'string' || email.length > 256 || typeof password !== 'string' || password.length > 1024)
    return deny();
  const row = (
    await pool.query(
      'SELECT i.id,i.password_hash FROM identities i JOIN fsm.book_operators o ON o.identity_id=i.id AND o.active WHERE i.email=$1',
      [email.trim().toLowerCase()]
    )
  ).rows[0];
  if (!(await verifyPassword(password, row?.password_hash ?? null)) || !row) return deny();
  const token = randomBytes(32).toString('base64url');
  const record = (
    await pool.query(
      "INSERT INTO fsm.book_sessions(identity_id,token_hash,expires_at) VALUES($1,$2,statement_timestamp()+interval '8 hours') RETURNING expires_at",
      [row.id, hashBookToken(token)]
    )
  ).rows[0];
  return { accessToken: token, expiresAt: record.expires_at.toISOString() };
}
export async function operatorCases(pool: Pool, token: string) {
  return (await pool.query(casesSql, [hashBookToken(token)])).rows.map((x) => ({
    id: x.id,
    business: x.business,
    name: x.name,
  }));
}
export async function operatorCase<T>(
  pool: Pool,
  token: string,
  caseId: string,
  fn: (db: PoolClient, c: BookContext) => Promise<T>
) {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    const key = id(caseId),
      row = (await db.query(casesSql + ' WHERE id=$2', [hashBookToken(token), key])).rows[0];
    if (!row) return lost('Assigned bookkeeping case unavailable.');
    await db.query("SELECT set_config('fsm.tenant_id',$1,true)", [row.tenant]);
    const b = (
      await db.query(
        `SELECT t.access_state,t.country,t.channel,t.currency,s.plan,s.state,lower(s.valid_during) starts,upper(s.valid_during) ends,
 s.custom_base_plan,s.signed_contract_ref,s.included_seats,lower(a.effective_during) addon_starts,upper(a.effective_during) addon_ends,statement_timestamp() as now,
 EXISTS(SELECT FROM catchup_assignments h WHERE h.tenant_id=t.id AND h.engagement_id=$2 AND h.state IN('approved','working','review','complete')) catchup
 FROM tenants t JOIN bookkeeping_engagements e ON e.tenant_id=t.id AND e.id=$2 AND e.operator_identity=$3 AND e.setup_state<>'ended'
 JOIN subscriptions s ON s.tenant_id=t.id AND s.valid_during @> statement_timestamp() AND s.state='paid'
 JOIN addon_subscriptions a ON a.tenant_id=t.id AND a.addon='bookkeeping' AND a.effective_during @> statement_timestamp()
 WHERE t.id=$1 AND t.access_state='open' AND t.channel='direct' AND t.country='US' FOR SHARE OF e`,
        [row.tenant, key, row.identity]
      )
    ).rows[0];
    if (!b) return lost('Active managed bookkeeping subscription unavailable.');
    const expiresAt = row.expires_at.toISOString(),
      account: AccountState = {
        id: row.tenant,
        access: b.access_state,
        country: b.country,
        channel: b.channel,
        subscription: {
          plan: b.plan,
          status: b.state,
          startsAt: b.starts.toISOString(),
          endsAt: b.ends?.toISOString() ?? null,
          customAgreement:
            b.plan === 'Custom'
              ? {
                  signed: Boolean(b.signed_contract_ref),
                  basePlan: b.custom_base_plan as Tier,
                  seats: b.included_seats,
                }
              : undefined,
        },
        addons: [
          {
            name: 'bookkeeping',
            startsAt: b.addon_starts.toISOString(),
            endsAt: b.addon_ends?.toISOString() ?? null,
          },
        ],
        contracts: b.catchup ? ['catchup'] : [],
      };
    const policy: TrustedPolicyContext = {
      account,
      transport: 'authenticated_service',
      transaction: db,
      asOf: b.now.toISOString(),
      principal: {
        id: row.identity,
        tenantId: row.tenant,
        kind: 'bookkeeper',
        active: true,
        expiresAt,
        targetIds: [key],
        featureScopes: Array.from({ length: 12 }, (_, n) => 'BK-' + String(n + 1).padStart(2, '0')),
      },
      evidence: {
        delegated: { active: true, purpose: 'bookkeeping', tenantId: row.tenant, targetId: key, expiresAt },
        transition: { expected: 'available', current: 'available', permitted: true },
      },
      grants: ['assign', 'categorize', 'close', 'read', 'export', 'message', 'contract'].map((action) => ({
        resource: 'books',
        action,
        scope: 'assigned',
        effect: 'allow',
      })),
    };
    const result = await fn(db, {
      tenant: row.tenant,
      engagement: key,
      identity: row.identity,
      member: null,
      operator: row.identity,
      policy,
    });
    await db.query('COMMIT');
    return result;
  } catch (e) {
    await db.query('ROLLBACK');
    throw e;
  } finally {
    db.release();
  }
}
export async function subscriberCase(
  db: PoolClient,
  actor: { tenantId: string; identityId: string; memberId: string },
  policy: TrustedPolicyContext
): Promise<BookContext> {
  const r = (
    await db.query(
      "SELECT id,EXISTS(SELECT FROM catchup_assignments a WHERE a.tenant_id=e.tenant_id AND a.engagement_id=e.id AND a.state IN('approved','working','review','complete')) catchup FROM bookkeeping_engagements e WHERE tenant_id=$1 AND setup_state<>'ended' AND starts_on<=current_date AND (ends_on IS NULL OR ends_on>=current_date) ORDER BY starts_on DESC LIMIT 1",
      [actor.tenantId]
    )
  ).rows[0];
  if (!r) return lost('An assigned managed bookkeeping engagement is required.');
  return {
    tenant: actor.tenantId,
    engagement: r.id,
    identity: actor.identityId,
    member: actor.memberId,
    operator: null,
    policy: {
      ...policy,
      transaction: db,
      account: {
        ...policy.account,
        contracts: r.catchup ? [...(policy.account.contracts ?? []), 'catchup'] : policy.account.contracts,
      },
    },
  };
}
export function bookCheck(c: BookContext, feature: string, write = false, withExport = false) {
  const target = {
    tenantId: c.tenant,
    id: c.engagement,
    ownerId: c.identity,
    memberIds: [c.identity, ...(c.member ? [c.member] : [])],
  };
  const scope = {
    featureId: feature,
    surface: 'api' as const,
    operation: write ? ('write' as const) : ('read' as const),
    target,
  };
  let policy = c.policy;
  if (withExport) {
    const source = authorize(policy, { ...scope, featureId: 'BK-07', operation: 'read' });
    if (!source.allowed) return deny();
    policy = {
      ...policy,
      evidence: {
        ...policy.evidence,
        exportTicket: {
          targetId: c.engagement,
          requesterId: c.policy.principal.id,
          expiresAt: c.policy.principal.expiresAt,
        },
        requiredChecks: [{ kind: 'export', featureId: 'BK-07', targetId: c.engagement }],
        nestedChecks: [{ kind: 'export', decision: source }],
      },
    };
  }
  const d = authorize(policy, scope);
  if (!d.allowed) return deny();
  return d;
}
export async function bookCommand<T>(
  db: PoolClient,
  c: BookContext,
  action: string,
  i: { commandId: string },
  fn: () => Promise<T>
) {
  const key = id(i.commandId),
    hash = fingerprint({ action, input: i });
  await financeTenant(db, c.tenant);
  const old = (
    await db.query(
      'SELECT actor_identity,engagement_id,hash,result FROM book_commands WHERE tenant_id=$1 AND id=$2',
      [c.tenant, key]
    )
  ).rows[0];
  if (old) {
    if (old.actor_identity !== c.identity || old.engagement_id !== c.engagement || !hash.equals(old.hash))
      return conflict('Bookkeeping command was already used.');
    return old.result as T;
  }
  const r = await fn();
  await db.query(
    'INSERT INTO book_commands(tenant_id,id,engagement_id,actor_identity,hash,result) VALUES($1,$2,$3,$4,$5,$6)',
    [c.tenant, key, c.engagement, c.identity, hash, JSON.stringify(r)]
  );
  return r;
}
/** Provisioning CLI and signed commercial contract import run with administrative credentials. */
export async function assignBookkeeper(db: PoolClient, t: string, operator: string, quote: string) {
  const q = note(quote, 200);
  if (!q) return bad('A signed subscription quote is required.');
  const r = (
    await db.query(
      `INSERT INTO bookkeeping_engagements(tenant_id,operator_identity,starts_on,rate_quote_ref,setup_state)
 SELECT t.id,o.identity_id,current_date,$3,'invited' FROM tenants t JOIN fsm.book_operators o ON o.identity_id=$2 AND o.active
 WHERE t.id=$1 AND t.country='US' AND t.channel='direct' AND t.access_state='open' AND EXISTS(SELECT FROM subscriptions s WHERE s.tenant_id=t.id AND s.state='paid' AND s.valid_during @> now())
 AND EXISTS(SELECT FROM addon_subscriptions ad WHERE ad.tenant_id=t.id AND ad.addon='bookkeeping' AND ad.quote_ref=$3 AND ad.effective_during @> now())
 ON CONFLICT(tenant_id) WHERE operator_identity IS NOT NULL AND ends_on IS NULL DO UPDATE SET operator_identity=EXCLUDED.operator_identity,rate_quote_ref=EXCLUDED.rate_quote_ref RETURNING id`,
      [id(t), id(operator), q]
    )
  ).rows[0];
  return r ?? lost('Eligible paid bookkeeping subscription or assigned operator unavailable.');
}
