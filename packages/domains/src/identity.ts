import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import {authorize,type AccountState,type Grant} from '../../policy/src/index.ts';

export type RoleKey = 'owner' | 'admin' | 'manager' | 'crew_lead' | 'senior_field_crew' | 'field_crew';

export interface IdentityPrincipal {
  tenantId: string;
  memberId: string;
  identityId: string;
  sessionId: string;
  roleKey: RoleKey;
}

export class IdentityError extends Error {
  readonly code = 'unauthenticated';
  constructor() {
    super('Invalid or expired credentials');
    this.name = 'IdentityError';
  }
}

const scryptParams = { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 };
const algorithm = 'scrypt-v1';
const dummySalt = Buffer.from('00e0c147a8b21d159ac458dcc204efa7', 'hex');
const dummyHash = Buffer.alloc(32);
const tenantFormat = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
const tokenSecret = /^[A-Za-z0-9_-]{43}$/;

function derive(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, 32, scryptParams, (error, key) => {
      if (error) reject(error);
      else resolve(key);
    });
  });
}

function tokenDigest(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

function validPasswordLength(password: string): boolean {
  return typeof password === 'string' && password.length > 0 && Buffer.byteLength(password) <= 1024;
}

/** For credential provisioning and password reset. Login accepts existing passwords. */
export async function hashPassword(password: string): Promise<string> {
  if (!validPasswordLength(password) || Array.from(password).length < 15) {
    throw new RangeError('Use at least 15 characters and at most 1024 UTF-8 bytes');
  }
  const salt = randomBytes(16);
  const hash = await derive(password, salt);
  return [algorithm, salt.toString('hex'), hash.toString('hex')].join('$');
}

export async function verifyPassword(password: string, encoded: string | null): Promise<boolean> {
  const fields = encoded?.split('$') ?? [];
  const valid = fields.length === 3 && fields[0] === algorithm &&
    /^[0-9a-f]{32}$/.test(fields[1]!) && /^[0-9a-f]{64}$/.test(fields[2]!);
  const salt = valid ? Buffer.from(fields[1]!, 'hex') : dummySalt;
  const expected = valid ? Buffer.from(fields[2]!, 'hex') : dummyHash;
  const calculated = await derive(password, salt);
  return timingSafeEqual(calculated, expected) && valid;
}

function normalizedEmail(input: string): string {
  if (typeof input !== 'string') throw new IdentityError();
  const email = input.trim().toLowerCase();
  if (!email || Buffer.byteLength(email) > 320) throw new IdentityError();
  return email;
}

function bearerTenant(token: string): string {
  if (typeof token !== 'string' || token.length !== 84) throw new IdentityError();
  const [version, tenantId, secret] = token.split('.');
  if (version !== 'fs1' || !tenantId || !tenantFormat.test(tenantId) || !secret || !tokenSecret.test(secret)) {
    throw new IdentityError();
  }
  return tenantId;
}

async function transaction<T>(
  pool: Pool,
  tenantId: string | undefined,
  work: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let discard = false;
  try {
    await client.query('BEGIN');
    if (tenantId) await client.query("SELECT set_config('fsm.tenant_id',$1,true)", [tenantId]);
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      discard = true;
    }
    throw error;
  } finally {
    client.release(discard);
  }
}

export type WorkspaceChoice = { id: string; displayName: string };
export type LoginInput = { email: string; password: string; tenantId?: string; deviceRef?: string };
type IssuedSession = { accessToken: string; expiresAt: Date; refreshToken: string; refreshExpiresAt: Date };
type Selection = { requiresWorkspaceSelection: true; workspaces: WorkspaceChoice[] };

async function verifyCredentials(pool: Pool, input: LoginInput) {
  if (!validPasswordLength(input.password)) throw new IdentityError();
  const credentials = await pool.query<{ id: string; password_hash: string | null }>(
    'SELECT id,password_hash FROM identities WHERE email=$1', [normalizedEmail(input.email)],
  );
  const identity = credentials.rows[0];
  const verified = await verifyPassword(input.password, identity?.password_hash ?? null);
  if (!verified || !identity) throw new IdentityError();
  return identity;
}

async function workspaces(pool: Pool, identity: {id: string; password_hash: string | null}) {
  const result = await pool.query<WorkspaceChoice>('SELECT * FROM fsm.password_workspaces($1,$2)',
    [identity.id, identity.password_hash]);
  if (!result.rowCount) throw new IdentityError();
  return result.rows;
}

export async function loginWorkspaces(pool: Pool, input: LoginInput) {
  return workspaces(pool, await verifyCredentials(pool,input));
}

export function login(pool: Pool, input: LoginInput & {tenantId:string}): Promise<IssuedSession>;
export function login(pool: Pool, input: LoginInput): Promise<IssuedSession | Selection>;
export async function login(identityPool: Pool, input: LoginInput): Promise<IssuedSession | Selection> {
  if (input.tenantId !== undefined && (typeof input.tenantId !== 'string' || !tenantFormat.test(input.tenantId))) throw new IdentityError();
  const device = input.deviceRef ?? 'browser';
  if (typeof device !== 'string' || !device.length || device.length > 256) throw new IdentityError();
  const identity = await verifyCredentials(identityPool,input);
  let account = input.tenantId?.toLowerCase();
  if (!account) {
    const choices = await workspaces(identityPool,identity);
    if (choices.length > 1) return { requiresWorkspaceSelection: true, workspaces: choices };
    account = choices[0]!.id;
  }

  // The public tenant prefix selects the RLS partition. The hash covers the
  // entire bearer, so changing that prefix invalidates even multi-tenant users.
  const family = randomUUID();
  const tokens = newTokens(account, family);
  return transaction(identityPool, account, async client => {
    const result = await client.query<SessionDates>(
      'SELECT * FROM fsm.issue_refreshable_session($1,$2,$3,$4,$5,$6,$7)',
      [account, identity.id, identity.password_hash, tokenDigest(tokens.accessToken), tokenDigest(tokens.refreshToken), family, device],
    );
    return issued(tokens, result.rows[0]);
  });
}

type SessionDates = { expires_at: Date; refresh_expires_at: Date };
function newTokens(account: string, family: string) {
  return {
    accessToken: 'fs1.' + account + '.' + randomBytes(32).toString('base64url'),
    refreshToken: 'fsr1.' + account + '.' + family + '.' + randomBytes(32).toString('base64url'),
  };
}
function issued(tokens: ReturnType<typeof newTokens>, dates?: SessionDates): IssuedSession {
  if (!dates) throw new IdentityError();
  return { ...tokens, expiresAt: dates.expires_at, refreshExpiresAt: dates.refresh_expires_at };
}
export async function refreshSession(identityPool: Pool, refreshToken: string) {
  if (typeof refreshToken !== 'string' || refreshToken.length !== 122) throw new IdentityError();
  const [prefix, account, family, secret] = refreshToken.split('.');
  if (prefix !== 'fsr1' || !account || !tenantFormat.test(account) || !family || !tenantFormat.test(family) ||
      !secret || !tokenSecret.test(secret)) throw new IdentityError();
  const tokens = newTokens(account, family);
  const dates = await transaction(identityPool, account, async client => {
    const result = await client.query<SessionDates>(
      'SELECT * FROM fsm.rotate_session_tokens($1,$2,$3,$4,$5)',
      [account, family, tokenDigest(refreshToken), tokenDigest(tokens.accessToken), tokenDigest(tokens.refreshToken)],
    );
    return result.rows[0];
  });
  // A stale replay can revoke the session. Commit that update before reporting rejection.
  return issued(tokens, dates);
}

export async function authenticate(identityPool: Pool, accessToken: string): Promise<IdentityPrincipal & {preferredLocale:string}> {
  const account = bearerTenant(accessToken);
  return transaction(identityPool, account, async client => {
    const result = await client.query<IdentityPrincipal & {preferredLocale:string}>(
      `SELECT s.id AS "sessionId", s.tenant_id AS "tenantId", m.id AS "memberId",
              m.identity_id AS "identityId", m.role_key AS "roleKey", m.preferred_locale AS "preferredLocale"
       FROM access_sessions s
       JOIN tenants t ON t.id=s.tenant_id
       JOIN members m ON m.tenant_id=s.tenant_id AND m.id=s.member_id
       JOIN identities i ON i.id=m.identity_id
       WHERE s.tenant_id=$1 AND s.access_digest=$2 AND s.revoked_at IS NULL
         AND s.expires_at > statement_timestamp() AND m.state='active'
         AND t.access_state='open' AND s.generation=i.session_generation`,
      [account, tokenDigest(accessToken)],
    );
    const principal = result.rows[0];
    if (!principal) throw new IdentityError();
    return principal;
  });
}

export async function revokeSession(identityPool: Pool, accessToken: string): Promise<void> {
  const account = bearerTenant(accessToken);
  await transaction(identityPool, account, async client => {
    await client.query(
      'SELECT fsm.logout_session($1)', [tokenDigest(accessToken)],
    );
  });
}

export interface PasswordResetDelivery {
  recipient: string;
  resetToken: string;
  expiresAt: Date;
}

/**
 * Called by a trusted mail worker. The delivery envelope stays inside that
 * worker; the public recovery-request handler acknowledges enqueue uniformly.
 * A retry after a delivery failure may request a replacement in one minute.
 */
export async function issuePasswordResetForDelivery(
  identityPool: Pool, inputEmail: string,
): Promise<PasswordResetDelivery | null> {
  const email = normalizedEmail(inputEmail);
  return transaction(identityPool, undefined, async client => {
    const match = await client.query<{ id: string }>(
      'SELECT id FROM identities WHERE email=$1 AND password_hash IS NOT NULL FOR UPDATE', [email],
    );
    const identity = match.rows[0];
    if (!identity) return null;
    const recent = await client.query(
      `SELECT 1 FROM credential_recovery WHERE identity_id=$1 AND used_at IS NULL
       AND created_at > now() - interval '1 minute'`, [identity.id],
    );
    if (recent.rowCount) return null;
    await client.query(
      'UPDATE credential_recovery SET used_at=now() WHERE identity_id=$1 AND used_at IS NULL', [identity.id],
    );
    const resetToken = 'fr1.' + randomBytes(32).toString('base64url');
    const result = await client.query<{ expires_at: Date }>(
      `INSERT INTO credential_recovery(token_digest,identity_id,expires_at)
       VALUES ($1,$2,now() + interval '15 minutes') RETURNING expires_at`,
      [tokenDigest(resetToken), identity.id],
    );
    return { recipient: email, resetToken, expiresAt: result.rows[0]!.expires_at };
  });
}

export async function resetPassword(identityPool: Pool, resetToken: string, newPassword: string): Promise<void> {
  if (typeof resetToken !== 'string' || resetToken.length !== 47 || !resetToken.startsWith('fr1.') ||
      !tokenSecret.test(resetToken.slice(4))) throw new IdentityError();
  const digest = tokenDigest(resetToken);
  const initial = await identityPool.query<{ identity_id:string; issuing_tenant_id:string|null }>(
    `SELECT identity_id,issuing_tenant_id FROM credential_recovery
     WHERE token_digest=$1 AND used_at IS NULL AND expires_at > statement_timestamp()`, [digest],
  );
  const identityId = initial.rows[0]?.identity_id;
  if (!identityId) throw new IdentityError();
  const encoded = await hashPassword(newPassword);
  await transaction(identityPool, undefined, async client => {
    // Issuance and redemption lock the identity first to serialize all reset
    // tokens for a subject. Check expiry again after waiting for that lock.
    await client.query('SELECT id FROM identities WHERE id=$1 FOR UPDATE', [identityId]);
    if(initial.rows[0]!.issuing_tenant_id) {
      const live=(await client.query<{identity_id:string;account_id:string;access:AccountState['access'];country:string;channel:AccountState['channel'];expires_at:Date;at:Date;grants:Grant[]}>('SELECT * FROM fsm.recovery_policy($1)',[digest])).rows[0];
      if(!live||live.identity_id!==identityId)throw new IdentityError();
      const featureId='AP-147',targetId=digest.toString('hex'),expiresAt=live.expires_at.toISOString();
      const decision=authorize({asOf:live.at.toISOString(),transport:'authenticated_service',transaction:client,
        account:{id:live.account_id,access:live.access,country:live.country,channel:live.channel,addons:[],subscription:null},
        principal:{kind:'password_recovery',id:identityId,tenantId:live.account_id,active:true,expiresAt,featureScopes:[featureId],targetIds:[targetId]},grants:live.grants,
        evidence:{challenge:{principalId:identityId,targetId,expiresAt,consumed:false,attemptsRemaining:1,purpose:'reset'},transition:{expected:'pending',current:'pending',permitted:true}}
      },{featureId,operation:'write',surface:'api',target:{id:targetId,tenantId:live.account_id,ownerId:identityId}});
      if(!decision.allowed)throw new IdentityError();
    }
    const consumed = await client.query(
      `UPDATE credential_recovery SET used_at=clock_timestamp()
       WHERE identity_id=$1 AND token_digest=$2 AND used_at IS NULL AND expires_at > clock_timestamp()`,
      [identityId, digest],
    );
    if (consumed.rowCount !== 1) throw new IdentityError();
    await client.query(
      `UPDATE identities SET password_hash=$2, session_generation=session_generation+1 WHERE id=$1`,
      [identityId, encoded],
    );
    await client.query(
      'UPDATE credential_recovery SET used_at=now() WHERE identity_id=$1 AND used_at IS NULL', [identityId],
    );
  });
}

/** The new bearer is capped at the source session's expiry and independently bound to the destination seat. */
export async function switchLocationSession(identityPool:Pool,source:IdentityPrincipal,destination:string){
  if(!tenantFormat.test(destination))throw new IdentityError();
  const target=destination.toLowerCase(),family=randomUUID(),tokens=newTokens(target,family);
  return transaction(identityPool,source.tenantId,async db=>{
    const row=(await db.query<SessionDates>('SELECT * FROM fsm.switch_location_session($1,$2,$3,$4,$5)',
      [source.sessionId,target,tokenDigest(tokens.accessToken),tokenDigest(tokens.refreshToken),family])).rows[0];
    if(!row)throw new IdentityError();
    return {...tokens,tenantId:target,expiresAt:row.expires_at.toISOString(),refreshExpiresAt:row.refresh_expires_at.toISOString()};
  });
}
