import {
  createHash,
  createHmac,
  createCipheriv,
  createDecipheriv,
  randomBytes,
  randomInt,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { authorize, type TrustedPolicyContext } from '../../policy/src/index.ts';
import { inTenant, uuid, stop } from './developer-oauth.ts';
import { authenticate, verifyPassword, type IdentityPrincipal } from './identity.ts';
import { enqueueEncryptedMail } from './client-hub-mail.ts';
import { TeamError } from './team.ts';
import { ownerSmsRail } from '../../connectors/src/owner-verification.ts';
import { connectedStripe } from '../../connectors/src/stripe-connect.ts';
import type { Merchant } from '../../connectors/src/wallet.ts';
type Session = { accessToken: string; expiresAt: string | Date; tenantId?: string };
type Purpose = 'enroll' | 'login' | 'payout' | 'phone_old' | 'phone_new' | 'recovery_new' | 'backup';
const hash = (s: string) => createHash('sha256').update(s).digest(),
  secret = () => randomBytes(32).toString('base64url');
async function vault(db: PoolClient, t: string) {
  const env = process.env.FSM_SECURITY_KEY;
  if (env) {
    const key = Buffer.from(env, 'base64');
    if (key.length !== 32) stop('unavailable', 'Configure a 32-byte security encryption key.');
    return key;
  }
  if (process.env.NODE_ENV === 'production') stop('unavailable', 'Account security encryption key required.');
  await db.query('INSERT INTO assistant_local_keys(tenant_id) VALUES($1) ON CONFLICT DO NOTHING', [t]);
  return (await db.query('SELECT key_bytes FROM assistant_local_keys WHERE tenant_id=$1', [t])).rows[0]
    .key_bytes as Buffer;
}
function encrypt(k: Buffer, aad: string, s: string) {
  const iv = randomBytes(12),
    cipher = createCipheriv('aes-256-gcm', k, iv);
  cipher.setAAD(Buffer.from(aad));
  const v = Buffer.concat([cipher.update(s, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), v]);
}
function decrypt(k: Buffer, aad: string, b: Buffer) {
  const c = createDecipheriv('aes-256-gcm', k, b.subarray(0, 12));
  c.setAAD(Buffer.from(aad));
  c.setAuthTag(b.subarray(12, 28));
  return Buffer.concat([c.update(b.subarray(28)), c.final()]).toString('utf8');
}
function base32(bytes: Buffer) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0,
    value = 0,
    out = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += alphabet[(value >>> bits) & 31];
    }
  }
  if (bits) out += alphabet[(value << (5 - bits)) & 31];
  return out;
}
export function totpCode(key: Buffer, step: number) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = createHmac('sha1', key).update(counter).digest();
  return String((mac.readUInt32BE(mac[mac.length - 1] & 15) & 0x7fffffff) % 1000000).padStart(6, '0');
}
export async function beginTotp(db: PoolClient, identity: Pool, a: IdentityPrincipal, password: string) {
  const row = (await identity.query('SELECT password_hash FROM identities WHERE id=$1', [a.identityId]))
    .rows[0];
  if (typeof password !== 'string' || !(await verifyPassword(password, row?.password_hash ?? null)))
    return stop('forbidden', 'Current password required.');
  const key = randomBytes(20),
    secret = base32(key),
    aad = 'totp/' + a.tenantId + '/' + a.memberId;
  const r = await db.query(
    `INSERT INTO member_totp_factors(tenant_id,member_id,totp_secret_encrypted) VALUES($1,$2,$3)
    ON CONFLICT(tenant_id,member_id) DO UPDATE SET totp_secret_encrypted=excluded.totp_secret_encrypted,last_step=NULL
    WHERE member_totp_factors.totp_enabled_at IS NULL RETURNING member_id`,
    [a.tenantId, a.memberId, encrypt(await vault(db, a.tenantId), aad, key.toString('base64'))],
  );
  if (!r.rowCount) return stop('conflict', 'Authenticator already enabled.');
  return {
    secret,
    uri:
      'otpauth://totp/Fieldwork:' +
      encodeURIComponent(a.tenantId + '/' + a.memberId) +
      '?issuer=Fieldwork&secret=' +
      secret,
  };
}
async function matchTotp(db: PoolClient, t: string, m: string, code: string, enroll = false) {
  if (!/^\d{6}$/.test(code)) return false;
  const row = (
    await db.query(
      'SELECT * FROM member_totp_factors WHERE tenant_id=$1 AND member_id=$2 AND (totp_enabled_at IS NULL)=$3 FOR UPDATE',
      [t, m, enroll],
    )
  ).rows[0];
  if (!row) return false;
  const key = Buffer.from(
    decrypt(await vault(db, t), 'totp/' + t + '/' + m, row.totp_secret_encrypted),
    'base64',
  );
  const now = Math.floor(Date.now() / 30000);
  for (const step of [now, now - 1, now + 1]) {
    if (
      step <= Number(row.last_step ?? -1) ||
      !timingSafeEqual(Buffer.from(totpCode(key, step)), Buffer.from(code))
    )
      continue;
    await db.query(
      'UPDATE member_totp_factors SET last_step=$3,totp_enabled_at=coalesce(totp_enabled_at,now()) WHERE tenant_id=$1 AND member_id=$2',
      [t, m, step],
    );
    return true;
  }
  return false;
}
export async function confirmTotp(db: PoolClient, a: IdentityPrincipal, code: string, disable: boolean) {
  if (!(await matchTotp(db, a.tenantId, a.memberId, code, !disable)))
    return stop('forbidden', 'Invalid or previously used code.');
  if (disable)
    await db.query('DELETE FROM member_totp_factors WHERE tenant_id=$1 AND member_id=$2', [
      a.tenantId,
      a.memberId,
    ]);
  return { enabled: !disable };
}
async function merchant(db: PoolClient, t: string) {
  return (
    await db.query<Merchant>(
      'SELECT tenant_id AS "tenantId",id,provider,merchant_ref AS "merchantRef",credential_ref AS "credentialRef",country FROM payment_gateways WHERE tenant_id=$1 AND enabled AND provider IN(\'stripe_connect\',\'stripe\')',
      [t],
    )
  ).rows[0];
}
async function factor(db: PoolClient, a: IdentityPrincipal) {
  const r = (
    await db.query('SELECT phone_ciphertext FROM security_factors WHERE tenant_id=$1 AND member_id=$2', [
      a.tenantId,
      a.memberId,
    ])
  ).rows[0];
  return r ? decrypt(await vault(db, a.tenantId), a.tenantId + '/' + a.memberId, r.phone_ciphertext) : null;
}
async function issue(
  db: PoolClient,
  a: IdentityPrincipal,
  purpose: Purpose,
  number: string,
  arg: string,
  session?: Session,
) {
  const authenticator=purpose==='login' && arg==='totp';
  if (!authenticator && !/^\+[1-9][0-9]{7,14}$/.test(number))
    stop('invalid_request', 'Enter the phone number with country code.');
  const recent = (
    await db.query(
      'SELECT count(*)::int n FROM auth_challenges h JOIN security_challenge_contexts x ON(x.tenant_id,x.id)=(h.tenant_id,h.id) WHERE h.tenant_id=$1 AND x.member_id=$2 AND h.expires_at>now() AND h.purpose=$3',
      [a.tenantId, a.memberId, purpose],
    )
  ).rows[0];
  if (recent.n >= 5) stop('rate_limited', 'Wait before requesting another code.');
  const t = a.tenantId,
    id = randomUUID(),
    code = String(randomInt(100000, 1000000)),
    handle = t + '.' + id + '.' + secret(),
    k = await vault(db, t);
  await db.query(
    "INSERT INTO auth_challenges(tenant_id,id,session_id,purpose,challenge_digest,expires_at) VALUES($1,$2,$3,$4,$5,now()+interval '5 minutes')",
    [
      t,
      id,
      a.sessionId,
      purpose,
      createHmac('sha256', k)
        .update(id + '/' + code)
        .digest(),
    ],
  );
  await db.query(
    'INSERT INTO security_challenge_contexts(tenant_id,id,member_id,handle_digest,phone_ciphertext,arguments_hash,session_ciphertext) VALUES($1,$2,$3,$4,$5,$6,$7)',
    [
      t,
      id,
      a.memberId,
      hash(handle),
      encrypt(k, id, number),
      hash(arg),
      session ? encrypt(k, id, JSON.stringify(session)) : null,
    ],
  );
  try {
    if(!authenticator) await ownerSmsRail().deliver(db, { tenantId: t, challengeId: id, number, code });
  } catch {
    stop('unavailable', 'Verification code delivery failed.');
  }
  return {
    verificationRequired: true,
    handle,
    purpose,
    factor:authenticator?'totp':'sms',
    maskedPhone: authenticator ? '' : '•••' + number.slice(-4),
    expiresIn: 300,
  };
}
export async function protectOwnerLogin(app: Pool, identity: Pool, session: Session, trust: string) {
  const actor = await authenticate(identity, session.accessToken);

  return inTenant(app, actor.tenantId, async (db) => {
    await db.query('SELECT FROM tenants WHERE id=$1 FOR UPDATE', [actor.tenantId]);
    if (
      (
        await db.query(
          'SELECT FROM member_totp_factors WHERE tenant_id=$1 AND member_id=$2 AND totp_enabled_at IS NOT NULL',
          [actor.tenantId, actor.memberId],
        )
      ).rowCount
    )
      return issue(db, actor, 'login', '', 'totp', session);
    if (actor.roleKey !== 'owner') return session;
    const phone = await factor(db, actor);
    if (!phone || !(await merchant(db, actor.tenantId))) return session;
    if (
      trust &&
      /^[\w-]{43}$/.test(trust) &&
      (
        await db.query(
          'SELECT FROM security_remembered_devices WHERE tenant_id=$1 AND member_id=$2 AND device_digest=$3 AND expires_at>clock_timestamp()',
          [actor.tenantId, actor.memberId, hash(trust)],
        )
      ).rowCount
    )
      return session;
    return issue(db, actor, 'login', phone, 'login', session);
  });
}
async function eligible(db: PoolClient, p: TrustedPolicyContext, actor: IdentityPrincipal) {
  const gateway = await merchant(db, actor.tenantId);
  if (actor.roleKey !== 'owner' || p.principal.role !== 'owner' || !gateway || p.account.access !== 'open')
    stop('forbidden', 'A current payments account owner is required.');
  return gateway;
}
export async function enroll(
  db: PoolClient,
  p: TrustedPolicyContext,
  a: IdentityPrincipal,
  identity: Pool,
  i: { phone: string; password: string },
) {
  await eligible(db, p, a);
  const identityRow = (
    await identity.query('SELECT password_hash FROM identities WHERE id=$1', [a.identityId])
  ).rows[0];
  if (!(await verifyPassword(i.password, identityRow?.password_hash ?? null)))
    stop('forbidden', 'Current account password required.');
  if (await factor(db, a)) stop('conflict', 'An SMS factor is already enrolled.');
  return issue(db, a, 'enroll', i.phone, 'enroll');
}
export async function beginPhoneChange(db:PoolClient,p:TrustedPolicyContext,a:IdentityPrincipal,identity:Pool,i:{phone?:string;password:string;backup?:boolean;recoveryCode?:string}) {
  await eligible(db,p,a);
  const creds=(await identity.query('SELECT password_hash FROM identities WHERE id=$1',[a.identityId])).rows[0];
  if(!await verifyPassword(i.password,creds?.password_hash??null)) stop('forbidden','Unable to verify owner credentials.');
  const old=await factor(db,a);
  if(!old) stop('forbidden','Unable to verify owner credentials.');
  if(i.backup) return issue(db,a,'backup',old,'backup');
  const next=String(i.phone??'');
  if(!/^\+[1-9][0-9]{7,14}$/.test(next)||next===old) stop('invalid_request','Enter a different phone number including country code.');
  if(i.recoveryCode!==undefined) {
    const row=(await db.query('SELECT recovery_digest FROM security_factors WHERE tenant_id=$1 AND member_id=$2 FOR UPDATE',[a.tenantId,a.memberId])).rows[0];
    if(!row?.recovery_digest||!timingSafeEqual(row.recovery_digest,hash(i.recoveryCode))) stop('forbidden','Unable to verify owner credentials.');
    return issue(db,a,'recovery_new',next,'recovery_new');
  }
  const challenge=await issue(db,a,'phone_old',old,'phone_old'),id=challenge.handle.split('.')[1]!;
  await db.query('UPDATE security_challenge_contexts SET replacement_ciphertext=$3 WHERE tenant_id=$1 AND id=$2',[a.tenantId,id,encrypt(await vault(db,a.tenantId),id,next)]);
  return challenge;
}
type Schedule = 'daily' | 'weekly' | 'monthly';
export async function issuePayoutCode(
  db: PoolClient,
  p: TrustedPolicyContext,
  a: IdentityPrincipal,
  schedule: Schedule,
) {
  const account = await eligible(db, p, a);
  if (!['daily', 'weekly', 'monthly'].includes(schedule)) stop('invalid_request', 'Choose a payout cadence.');
  const phone = await factor(db, a);
  if (!phone) stop('forbidden', 'Enroll and verify an SMS factor first.');
  return issue(db, a, 'payout', phone, account.id + '/' + schedule);
}
type Confirm = { purpose?:'phone_old'|'phone_new'|'backup'; handle: string; code: string; remember?: boolean; schedule?: Schedule };
const denied = { denied: true as const };
async function verify(
  db: PoolClient,
  t: string,
  i: Confirm,
  purpose: Purpose,
  actor: IdentityPrincipal | null,
  p?: TrustedPolicyContext,
) {
  if (typeof i?.handle!=='string' || !/^\d{6}$/.test(String(i.code)) || !i.handle.startsWith(t + '.')) return denied;
  await db.query('SELECT FROM tenants WHERE id=$1 FOR UPDATE',[t]);
  const r = (
    await db.query(
      `SELECT h.id,h.session_id,h.challenge_digest,h.failures,h.expires_at,x.phone_ciphertext,x.replacement_ciphertext,x.session_ciphertext,x.arguments_hash,x.member_id
 FROM auth_challenges h JOIN security_challenge_contexts x ON(x.tenant_id,x.id)=(h.tenant_id,h.id) JOIN access_sessions s ON(s.tenant_id,s.id,s.member_id)=(h.tenant_id,h.session_id,x.member_id) JOIN members m ON(m.tenant_id,m.id)=(x.tenant_id,x.member_id)
 WHERE h.tenant_id=$1 AND x.handle_digest=$2 AND h.purpose=$3 AND h.consumed_at IS NULL AND h.failures<5 AND h.expires_at>clock_timestamp() AND m.state='active' AND ($3='login' OR m.role_key='owner') AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp() FOR UPDATE OF h`,
      [t, hash(i.handle), purpose],
    )
  ).rows[0];
  if (!r || (actor && (r.session_id !== actor.sessionId || r.member_id !== actor.memberId))) return denied;
  // Issuance and verification serialize on the tenant lock. Count across all SMS purposes and sessions.
  const budget = await db.query(
    `SELECT coalesce(sum(h.failures),0)::int AS failures FROM auth_challenges h
     JOIN security_challenge_contexts x USING(tenant_id,id)
     WHERE h.tenant_id=$1 AND x.member_id=$2 AND h.expires_at>clock_timestamp()-interval '24 hours'`,
    [t, r.member_id]
  );
  if (budget.rows[0].failures >= 15) return denied;
  const k = await vault(db, t);
  const authenticator=purpose==='login' && timingSafeEqual(hash('totp'),r.arguments_hash);
  if (authenticator ? !await matchTotp(db,t,r.member_id,i.code) :
    !timingSafeEqual(
      r.challenge_digest,
      createHmac('sha256', k)
        .update(r.id + '/' + i.code)
        .digest(),
    )
  ) {
    await db.query('UPDATE auth_challenges SET failures=failures+1 WHERE tenant_id=$1 AND id=$2', [t, r.id]);
    return denied;
  }
  const account = await merchant(db, t);
  if (!account && !authenticator) return denied;
  const arg = authenticator?'totp':purpose === 'payout' ? account!.id + '/' + i.schedule : purpose;
  if (!timingSafeEqual(hash(arg), r.arguments_hash)) return denied;
  if (purpose === 'payout') {
    if (!p || !actor || !account) return denied;
    const decision = authorize(
      {
        ...p,
        evidence: {
          ...p.evidence,
          processor: { active: true, capabilities: ['online'] },
          transition: { expected: account.id, current: account.id, permitted: true },
          challenge: {
            purpose: 'payment_owner',
            targetId: account.id,
            principalId: p.principal.id,
            expiresAt: r.expires_at.toISOString(),
            attemptsRemaining: 5 - r.failures,
            consumed: false,
          },
        },
      },
      { featureId: 'AP-148', surface: 'api', operation: 'write', target: { id: account.id, tenantId: t } },
    );
    if (!decision.allowed) return denied;
    if (account.credentialRef.startsWith('env:')) {
      const form = new URLSearchParams({ 'settings[payouts][schedule][interval]': i.schedule! });
      if (i.schedule === 'weekly') form.set('settings[payouts][schedule][weekly_anchor]', 'friday');
      if (i.schedule === 'monthly') form.set('settings[payouts][schedule][monthly_anchor]', '1');
      const response = await connectedStripe()(
        account,
        'POST',
        'accounts/' + encodeURIComponent(account.merchantRef),
        form,
        r.id,
      );
      if (!response.ok) stop('unavailable', 'The processor could not update the payout schedule.');
      const out = await response.json();
      if (out.id !== account.merchantRef || out.settings?.payouts?.schedule?.interval !== i.schedule)
        stop('unavailable', 'Provider did not confirm the requested schedule.');
    } else if (process.env.NODE_ENV === 'production' || !account.credentialRef.startsWith('simulator:'))
      stop('unavailable', 'A configured payment connection is required.');
    await db.query(
      'INSERT INTO owner_payout_settings(tenant_id,gateway_id,schedule,verified_by) VALUES($1,$2,$3,$4) ON CONFLICT(tenant_id,gateway_id) DO UPDATE SET schedule=excluded.schedule,verified_by=excluded.verified_by,changed_at=clock_timestamp()',
      [t, account.id, i.schedule, actor.memberId],
    );
  }
  let recoveryCode:string|undefined;
  if(purpose==='enroll') {
    recoveryCode=secret();
    const n=await db.query('INSERT INTO security_factors(tenant_id,member_id,phone_ciphertext,verified_at,recovery_digest) VALUES($1,$2,$3,clock_timestamp(),$4) ON CONFLICT(tenant_id,member_id) DO NOTHING',[t,r.member_id,encrypt(k,t+'/'+r.member_id,decrypt(k,r.id,r.phone_ciphertext)),hash(recoveryCode)]);
    if(!n.rowCount)return denied;
  } else if(purpose==='backup' || purpose==='phone_new' || purpose==='recovery_new') {
    recoveryCode=secret();
    if(purpose==='backup') {
      await db.query('UPDATE security_factors SET recovery_digest=$3 WHERE tenant_id=$1 AND member_id=$2',[t,r.member_id,hash(recoveryCode)]);
      // Supersede any in-flight use of the previous backup code.
      await db.query("UPDATE auth_challenges h SET consumed_at=clock_timestamp() FROM security_challenge_contexts x WHERE(h.tenant_id,h.id)=(x.tenant_id,x.id) AND x.tenant_id=$1 AND x.member_id=$2 AND h.purpose='recovery_new' AND h.consumed_at IS NULL",[t,r.member_id]);
    } else {
      await db.query('UPDATE security_factors SET phone_ciphertext=$3,verified_at=clock_timestamp(),recovery_digest=$4 WHERE tenant_id=$1 AND member_id=$2',[t,r.member_id,encrypt(k,t+'/'+r.member_id,decrypt(k,r.id,r.phone_ciphertext)),hash(recoveryCode)]);
      await db.query('UPDATE security_remembered_devices SET expires_at=clock_timestamp() WHERE tenant_id=$1 AND member_id=$2 AND expires_at>clock_timestamp()',[t,r.member_id]);
      await db.query('UPDATE auth_challenges h SET consumed_at=clock_timestamp() FROM security_challenge_contexts x WHERE(h.tenant_id,h.id)=(x.tenant_id,x.id) AND x.tenant_id=$1 AND x.member_id=$2 AND h.consumed_at IS NULL',[t,r.member_id]);
      await db.query('UPDATE access_sessions SET revoked_at=clock_timestamp() WHERE tenant_id=$1 AND member_id=$2 AND revoked_at IS NULL',[t,r.member_id]);
    }
  }
  await db.query('UPDATE auth_challenges SET consumed_at=clock_timestamp() WHERE tenant_id=$1 AND id=$2', [
    t,
    r.id,
  ]);
  await db.query(
    "INSERT INTO audit_events(tenant_id,actor_id,actor_type,event_type,object_type,object_id,safe_diff,request_id) VALUES($1,$2,'member',$3,'payment_gateway',$4,'{}',$5)",
    [t, r.member_id, 'security.' + purpose, account?.id??r.member_id, r.id],
  );
  if(purpose==='phone_old' && actor) return issue(db,actor,'phone_new',decrypt(k,r.id,r.replacement_ciphertext),'phone_new');
  if (purpose !== 'login') return { verified: true,...(recoveryCode?{recoveryCode}:{}), schedule: purpose === 'payout' ? i.schedule : null };
  const proof = i.remember ? secret() : null;
  if (proof)
    await db.query(
      "INSERT INTO security_remembered_devices(tenant_id,member_id,device_digest,expires_at) VALUES($1,$2,$3,now()+interval '30 days')",
      [t, r.member_id, hash(proof)],
    );
  return { ...(JSON.parse(decrypt(k, r.id, r.session_ciphertext)) as Session), deviceProof: proof };
}
export async function confirmOwner(
  db: PoolClient,
  p: TrustedPolicyContext,
  a: IdentityPrincipal,
  i: Confirm,
) {
  if(i.purpose && !['phone_old','phone_new','backup'].includes(i.purpose))return denied;
  return verify(db,a.tenantId,i,i.purpose??(i.schedule?'payout':'enroll'),a,p);
}
export async function confirmLogin(pool: Pool, i: Confirm) {
  if (typeof i?.handle !== 'string' || i.handle.length > 158) return denied;
  const split = i.handle.split('.');
  if (split.length !== 3 || !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(split[0]!)) return denied;
  return inTenant(pool, uuid(split[0]), (db) => verify(db, split[0], i, 'login', null));
}
export function canReadSecurityStatus(p: TrustedPolicyContext) {
  return authorize(p, {
    featureId: 'AP-146', operation: 'read', surface: 'api', target: { id: p.account.id, tenantId: p.account.id },
  }).allowed;
}
export async function status(db: PoolClient, p: TrustedPolicyContext, a: IdentityPrincipal) {
  if (!canReadSecurityStatus(p)) throw new TeamError('FORBIDDEN', 'Account security requires administrator access.');
  const m = await merchant(db, a.tenantId),
    phone = await factor(db, a);
  return {
    totpEnabled: !!(
      await db.query(
        'SELECT FROM member_totp_factors WHERE tenant_id=$1 AND member_id=$2 AND totp_enabled_at IS NOT NULL',
        [a.tenantId, a.memberId],
      )
    ).rowCount,
    owner: a.roleKey === 'owner',
    paymentsActive: !!m,
    phone: phone ? '•••' + phone.slice(-4) : null,
    payoutSchedule: m
      ? ((
          await db.query('SELECT schedule FROM owner_payout_settings WHERE tenant_id=$1 AND gateway_id=$2', [
            a.tenantId,
            m.id,
          ])
        ).rows[0]?.schedule ?? null)
      : null,
    historyEncryption: process.env.NODE_ENV === 'production' ? 'managed-key' : 'local-key',
    transport: process.env.NODE_ENV === 'production' ? 'tls-required' : 'local-development',
  };
}
export async function drainSecurityRecovery(pool: Pool, t: string) {
  return inTenant(pool, t, async (db) => {
    const request = (
      await db.query(
        'SELECT id FROM security_recovery_requests WHERE tenant_id=$1 AND completed_at IS NULL ORDER BY requested_at,id FOR UPDATE SKIP LOCKED LIMIT 1',
        [t],
      )
    ).rows[0];
    if (!request) return false;
    const token = 'fr1.' + secret(),
      address = (
        await db.query('SELECT fsm.mint_queued_recovery($1,$2,$3) AS email', [t, request.id, hash(token)])
      ).rows[0].email;
    if (address) {
      const origin = new URL(
        process.env.FSM_PUBLIC_WEB_ORIGIN ?? process.env.FSM_WEB_ORIGIN ?? 'http://127.0.0.1:3000',
      );
      if (process.env.NODE_ENV === 'production' && origin.protocol !== 'https:')
        stop('unavailable', 'Configure secure password recovery origin.');
      const link = new URL('/account/recover', origin);
      link.hash = 'reset=' + token;
      if (process.env.FSM_HUB_MAIL_MODE === 'production')
        await enqueueEncryptedMail(
          db,
          t,
          { recipient: address, subject: 'Reset your Fieldwork password', body: link.href },
          request.id,
        );
      else {
        if (process.env.NODE_ENV === 'production')
          stop('unavailable', 'Configure production recovery delivery.');
        await db.query(
          'INSERT INTO security_recovery_mailbox(tenant_id,request_id,recipient,body) VALUES($1,$2,$3,$4)',
          [t, request.id, address, link.href],
        );
      }
    }
    await db.query('UPDATE security_recovery_requests SET completed_at=now() WHERE tenant_id=$1 AND id=$2', [
      t,
      request.id,
    ]);
    return true;
  });
}

export async function confirmRecoveredPhone(pool:Pool,i:Confirm) {
  const t=String(i?.handle??'').split('.')[0]!;
  if(!/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(t))return denied;
  return inTenant(pool,t,db=>verify(db,t,i,'recovery_new',null));
}
