import { recurringTransaction } from './recurring-transaction.ts';
import { createCipheriv, createDecipheriv, randomBytes, createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import {
  authorize,
  authorizeNamed,
  commercialFacts,
  type TrustedPolicyContext,
  type PolicyDecision,
} from '../../policy/src/index.ts';
import {
  type Provider,
  type RemoteAccounts,
  type BookConnection,
  BookError,
  consentUrl,
  exchangeBookToken,
  type Tokens,
} from '../../connectors/src/accounting.ts';
import { memberPolicyColumns, policyFromMemberRow, type LiveRow } from './member-policy.ts';
export class AccountingError extends Error {
  readonly code: 'INVALID_INPUT' | 'NOT_FOUND' | 'CONFLICT' | 'FORBIDDEN' | 'UNAVAILABLE';
  constructor(code: AccountingError['code'], message: string) {
    super(message);
    this.code = code;
  }
}
export const fail = (code: AccountingError['code'], msg: string): never => {
  throw new AccountingError(code, msg);
};
export const uuid = (v: string) =>
  /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(v)
    ? v.toLowerCase()
    : fail('INVALID_INPUT', 'Invalid record ID.');
export const digest = (value: string) => createHash('sha256').update(value).digest();
export interface Conn {
  id: string;
  tenant: string;
  provider: Provider;
  account: string;
  credential: string;
  profile: 'current' | 'legacy';
  config: RemoteAccounts;
  active: boolean;
  authorizer: string;
  syncOn: 'creation' | 'sent';
  syncDirection:'two_way'|'one_way_push';
  since: Date;
  imported: Date | null;
  country: string;
}
export const connFields =
  'c.id,c.tenant_id AS tenant,c.provider,c.account_ref AS account,c.credential_ref AS credential,c.profile,c.remote_settings AS config,c.active,c.sync_direction AS "syncDirection",c.authorized_by AS authorizer,c.sync_on AS "syncOn",c.authorized_at AS since,c.initial_import_at AS imported,c.country';
export const simAccounts: RemoteAccounts = {
  revenue: '400',
  serviceItem: '1',
  receivable: '120',
  clearing: '100',
  bank: '090',
  fees: '560',
  tips: '240',
  deposit: '235',
  taxCode: 'TAX',
  loan: '260',
};
export function allow(d: PolicyDecision) {
  if (!d.allowed)
    throw new AccountingError(
      'FORBIDDEN',
      'Your role or subscription does not permit this accounting operation.',
    );
  return d;
}
export const workspaceTarget = (p: TrustedPolicyContext) => ({ id: p.account.id, tenantId: p.account.id });
export function workspace(p: TrustedPolicyContext, write = false) {
  if (
    !commercialFacts(p, {
      featureId: 'OPS124',
      operation: write ? 'write' : 'read',
      surface: 'api',
      target: workspaceTarget(p),
    }).has('plan.connect_or_above')
  )
    fail('FORBIDDEN', 'A Connect or higher subscription is required for accounting synchronization.');
  return allow(
    authorizeNamed(p, write ? 'configureAccounting' : 'accountingWorkspace', {
      featureId: 'OPS124',
      operation: write ? 'write' : 'read',
      surface: 'api',
      target: workspaceTarget(p),
    }),
  );
}
export async function getConn(db: PoolClient, t: string, id: string, active = true) {
  const row = (
    await db.query<Conn>(
      `SELECT ${connFields} FROM accounting_connections c JOIN members m ON(m.tenant_id,m.id)=(c.tenant_id,c.authorized_by)
  WHERE c.tenant_id=$1 AND c.id=$2 AND (NOT $3 OR (c.active AND m.state='active'))`,
      [t, uuid(id), active],
    )
  ).rows[0];
  if (!row) fail('NOT_FOUND', 'Connected accounting organization unavailable.');
  return row;
}
export async function authorizerPolicy(db: PoolClient, c: Conn) {
  const row = (
    await db.query<LiveRow>(
      `SELECT statement_timestamp() AS "asOf",statement_timestamp()+interval '1 minute' AS "expiresAt",${memberPolicyColumns} FROM tenants t JOIN members m ON m.tenant_id=t.id WHERE t.id=$1 AND m.id=$2 AND m.state='active'`,
      [c.tenant, c.authorizer],
    )
  ).rows[0];
  if (!row) fail('FORBIDDEN', 'The connection authorizer is inactive.');
  return {
    ...policyFromMemberRow(row, c.tenant, c.authorizer, 'authenticated_service', true),
    transaction: db,
  };
}
export function connected(p: TrustedPolicyContext, c: Conn, processor = false): TrustedPolicyContext {
  return {
    ...p,
    account: {
      ...p.account,
      connections: [
        {
          provider: c.profile === 'legacy' ? 'qbo_legacy' : c.provider,
          state: 'authorized',
          authorizerActive: true,
        },
      ],
    },
    evidence: { ...p.evidence, processor: { active: processor, capabilities: processor ? ['online'] : [] } },
  };
}
export function connectorDecision(
  p: TrustedPolicyContext,
  feature: string,
  op: 'read' | 'write',
  source: PolicyDecision,
  workerId?: string,
) {
  if (!source.allowed) fail('FORBIDDEN', 'Accounting source access is required.');
  const resolved = source as Extract<PolicyDecision, { allowed: true }>,
    target = workspaceTarget(p),
    m = p.principal.memberId!,
    worker = !!workerId;
  const context: TrustedPolicyContext = {
    ...p,
    principal: worker
      ? {
          id: workerId!,
          tenantId: p.account.id,
          kind: 'worker',
          active: true,
          expiresAt: p.principal.expiresAt,
          featureScopes: [feature],
          authorizer: { memberId: m, role: p.principal.role!, active: true, grants: p.grants },
        }
      : p.principal,
    evidence: {
      ...p.evidence,
      transition: { current: target.id, expected: target.id, permitted: true },
      requiredChecks: [{ kind: 'connector', featureId: resolved.featureId, targetId: resolved.targetId }],
      nestedChecks: [{ kind: 'connector', decision: source }],
      ...(worker
        ? {
            worker: {
              tenantId: p.account.id,
              featureId: feature,
              targetId: target.id,
              eventId: workerId!,
              initiatorActive: true,
              duplicate: false,
            },
          }
        : {}),
    },
  };
  const req = {
    featureId: feature,
    surface: worker ? ('worker' as const) : ('api' as const),
    operation: op,
    target,
  };
  return allow(
    worker && feature === 'FIN-087'
      ? authorizeNamed(context, 'legacyQuickBooksSync', req)
      : worker && feature === 'FIN-089'
      ? authorizeNamed(context, 'xeroSyncRecord', req)
      : authorize(context, req),
  );
}
function pending(p: TrustedPolicyContext, provider: Provider, id: string, expiresAt: string) {
  allow(
    authorize(
      {
        ...p,
        evidence: {
          ...p.evidence,
          pendingConnection: {
            provider,
            tenantId: p.account.id,
            memberId: p.principal.memberId!,
            targetId: id,
            expiresAt,
            scopes: ['accounting'],
          },
          transition: { current: id, expected: id, permitted: true },
        },
      },
      {
        featureId: provider === 'qbo' ? 'FIN-081' : 'FIN-088',
        operation: 'write',
        surface: 'api',
        target: { id, tenantId: p.account.id },
      },
    ),
  );
}
const vault = () => {
  const k = Buffer.from(process.env.FSM_ACCOUNTING_VAULT_KEY ?? '', 'base64');
  if (k.length !== 32)
    throw new BookError('authentication', 'Configure a 32-byte accounting token encryption key.');
  return k;
};
function protect(t: string, id: string, tokens: Tokens) {
  const iv = randomBytes(12),
    cipher = createCipheriv('aes-256-gcm', vault(), iv);
  cipher.setAAD(Buffer.from(t + '/' + id));
  const content = Buffer.concat([cipher.update(JSON.stringify(tokens)), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), content]).toString('base64');
}
function open(t: string, id: string, v: string): Tokens {
  const b = Buffer.from(v, 'base64'),
    cipher = createDecipheriv('aes-256-gcm', vault(), b.subarray(0, 12));
  cipher.setAAD(Buffer.from(t + '/' + id));
  cipher.setAuthTag(b.subarray(12, 28));
  return JSON.parse(Buffer.concat([cipher.update(b.subarray(28)), cipher.final()]).toString());
}
export function checkAuthorization(current: Conn, prepared: Conn) {
  if (
    current.id !== prepared.id ||
    current.tenant !== prepared.tenant ||
    current.account !== prepared.account ||
    current.credential !== prepared.credential ||
    current.authorizer !== prepared.authorizer ||
    current.since.valueOf() !== prepared.since.valueOf()
  )
    throw new BookError('temporary', 'Accounting authorization changed. Retry synchronization.');
}
export async function readyRail(pool: Pool, c: Conn): Promise<BookConnection> {
  const connection = {
    id: c.id,
    tenant: c.tenant,
    provider: c.provider,
    account: c.account,
    syncDirection: c.syncDirection,
  };
  if (c.credential === 'simulator:books') return { ...connection, access: '' };
  const state = await recurringTransaction(pool, c.tenant, async (db) => {
    checkAuthorization(await getConn(db, c.tenant, c.id), c);
    const row = (
      await db.query(
        `SELECT encrypted_token, expires_at > now() + interval '1 minute' fresh,
      refresh_lease_until > now() busy FROM accounting_tokens WHERE tenant_id=$1 AND id=$2 FOR UPDATE`,
        [c.tenant, c.id],
      )
    ).rows[0];
    if (!row) throw new BookError('authentication', 'Reconnect the accounting organization.');
    const tokens = open(c.tenant, c.id, row.encrypted_token);
    if (row.fresh) return { tokens, lease: null };
    if (row.busy) throw new BookError('temporary', 'Accounting credential renewal is in progress.');
    const { lease } = (
      await db.query<{ lease: string }>(
        `UPDATE accounting_tokens
      SET refresh_lease_until=clock_timestamp()+interval '1 minute' WHERE tenant_id=$1 AND id=$2
      RETURNING refresh_lease_until::text AS lease`,
        [c.tenant, c.id],
      )
    ).rows[0];
    return { tokens, lease };
  });
  if (!state.lease) return { ...connection, access: state.tokens.access };
  const claim = [c.tenant, c.id, state.lease];
  let tokens: Tokens;
  try {
    tokens = await exchangeBookToken(c.provider, 'refresh', state.tokens.refresh, c.account);
  } catch (error) {
    await recurringTransaction(pool, c.tenant, (db) =>
      db.query(
        `UPDATE accounting_tokens SET refresh_lease_until=NULL
      WHERE tenant_id=$1 AND id=$2 AND refresh_lease_until=$3`,
        claim,
      ),
    );
    throw error;
  }
  await recurringTransaction(pool, c.tenant, async (db) => {
    const saved = await db.query(
      `UPDATE accounting_tokens SET encrypted_token=$4,
      expires_at=now()+$5::int*interval '1 second',refresh_lease_until=NULL
      WHERE tenant_id=$1 AND id=$2 AND refresh_lease_until=$3`,
      [...claim, protect(c.tenant, c.id, tokens), tokens.expiresIn],
    );
    if (!saved.rowCount) throw new BookError('temporary', 'Accounting credentials changed during renewal.');
  });
  return { ...connection, access: tokens.access };
}
export async function beginConnect(
  db: PoolClient,
  p: TrustedPolicyContext,
  provider: Provider,
  mode: 'simulator' | 'production',
) {
  if (
    !['qbo', 'xero'].includes(provider) ||
    !['production', 'simulator'].includes(mode) ||
    (mode === 'simulator' && process.env.NODE_ENV === 'production')
  )
    fail('INVALID_INPUT', 'Choose an available accounting provider and mode.');
  const id = randomUUID(),
    state = randomBytes(32).toString('hex'),
    expires = new Date(Date.parse(p.asOf) + 600000).toISOString();
  pending(p, provider, id, expires);
  const url =
    mode === 'simulator' ? '/settings/accounting/consent?state=' + state : consentUrl(provider, state);
  if (mode === 'production') vault();
  await db.query(
    'INSERT INTO accounting_authorizations(tenant_id,id,member_id,provider,mode,state_hash,expires_at) VALUES($1,$2,$3,$4,$5,$6,$7)',
    [p.account.id, id, p.principal.memberId, provider, mode, digest(state), expires],
  );
  return { state, url };
}
async function challenge(db: PoolClient, p: TrustedPolicyContext, state: string) {
  if (!/^[a-f\d]{64}$/.test(state)) fail('INVALID_INPUT', 'Invalid authorization state.');
  const row = (
    await db.query<{
      id: string;
      provider: Provider;
      mode: string;
      expires_at: Date;
      code_hash: Buffer | null;
    }>(
      `SELECT id,provider,mode,expires_at,code_hash FROM accounting_authorizations WHERE tenant_id=$1 AND member_id=$2 AND state_hash=$3 AND consumed_at IS NULL AND expires_at>statement_timestamp() FOR UPDATE`,
      [p.account.id, p.principal.memberId, digest(state)],
    )
  ).rows[0];
  if (!row) fail('NOT_FOUND', 'The authorization expired or was already used.');
  pending(p, row.provider, row.id, row.expires_at.toISOString());
  return row;
}
export async function simConsent(db: PoolClient, p: TrustedPolicyContext, state: string) {
  const r = await challenge(db, p, state);
  if (r.mode !== 'simulator' || process.env.NODE_ENV === 'production')
    fail('FORBIDDEN', 'Local consent unavailable.');
  const code = randomBytes(24).toString('hex');
  await db.query('UPDATE accounting_authorizations SET code_hash=$3 WHERE tenant_id=$1 AND id=$2', [
    p.account.id,
    r.id,
    digest(code),
  ]);
  return { state, code };
}
export type AccountingTransaction = <T>(
  work: (db: PoolClient, p: TrustedPolicyContext) => Promise<T>,
) => Promise<T>;
export async function finishConnect(
  run: AccountingTransaction,
  i: {
    state: string;
    code: string;
    accountRef?: string | null;
    syncOn?: 'creation' | 'sent';
    syncDirection?: Conn['syncDirection'];
  },
) {
  if (!i.code || i.code.length > 2048) fail('INVALID_INPUT', 'Invalid authorization code.');
  const sync = i.syncOn ?? 'creation',
    direction = i.syncDirection ?? 'one_way_push';
  if (!['creation', 'sent'].includes(sync) || !['one_way_push', 'two_way'].includes(direction))
    fail('INVALID_INPUT', 'Select a supported sync trigger.');
  const ch = await run(async (db, p) => {
    const ch = await challenge(db, p, i.state);
    if (ch.provider === 'xero' && sync === 'sent') fail('INVALID_INPUT', 'Select a supported sync trigger.');
    if (
      ch.mode === 'simulator' &&
      (!ch.code_hash?.equals(digest(i.code)) || process.env.NODE_ENV === 'production')
    )
      fail('FORBIDDEN', 'Local consent proof unavailable.');
    await db.query('UPDATE accounting_authorizations SET consumed_at=now() WHERE tenant_id=$1 AND id=$2', [
      p.account.id,
      ch.id,
    ]);
    return ch;
  });
  const sim = ch.mode === 'simulator';
  const tokens = sim ? null : await exchangeBookToken(ch.provider, 'code', i.code, i.accountRef ?? '');
  return run(async (db, p) => {
    pending(p, ch.provider, ch.id, ch.expires_at.toISOString());
    const t = p.account.id,
      account = tokens?.account ?? 'local-' + ch.provider + '-' + t;
    await db.query(
      'UPDATE accounting_connections SET active=false WHERE tenant_id=$1 AND provider=$2 AND authorized_by IS NOT NULL',
      [t, ch.provider],
    );
    const g = (
      await db.query(
        `INSERT INTO accounting_connections(tenant_id,provider,account_ref,credential_ref,country,profile,sync_on,authorized_by,remote_settings,sync_direction) VALUES($1,$2,$3,$4,$5,'current',$6,$7,$8,$9)
 ON CONFLICT(tenant_id,provider,account_ref) DO UPDATE SET active=true,authorized_by=EXCLUDED.authorized_by,authorized_at=now(),credential_ref=EXCLUDED.credential_ref,sync_on=EXCLUDED.sync_on,sync_direction=coalesce($10,accounting_connections.sync_direction) RETURNING id,sync_direction`,
        [
          t,
          ch.provider,
          account,
          sim ? 'simulator:books' : 'vault:oauth',
          p.account.country,
          sync,
          p.principal.memberId,
          sim
            ? {
                ...simAccounts,
                ...(p.account.country === 'CA' && { taxCode: 'GST', exemptTaxCode: 'Exempt' }),
              }
            : {},
          direction,
          i.syncDirection,
        ],
      )
    ).rows[0];
    if (tokens)
      await db.query(
        "INSERT INTO accounting_tokens(tenant_id,id,encrypted_token,expires_at) VALUES($1,$2,$3,now()+$4::int*interval '1 second') ON CONFLICT(tenant_id,id) DO UPDATE SET encrypted_token=EXCLUDED.encrypted_token,expires_at=EXCLUDED.expires_at,refresh_lease_until=NULL",
        [t, g.id, protect(t, g.id, tokens), tokens.expiresIn],
      );
    return {
      id: g.id,
      provider: ch.provider,
      syncOn: sync,
      syncDirection: g.sync_direction,
      simulation: sim,
    };
  });
}
