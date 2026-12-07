import { createCipheriv, createDecipheriv, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { TrustedPolicyContext } from '../../policy/src/index.ts';
import { developerEventRails, signEvent } from '../../connectors/src/developer-events.ts';
import { checkMember, inTenant, stop, uuid, DeveloperError } from './developer-oauth.ts';
import { searchRecords } from './assistant-tools.ts';
import { memberPolicyColumns, policyFromMemberRow, type LiveRow } from './member-policy.ts';

const scopes = {
  'request.submitted': 'search_requests',
  'quote.issued': 'search_quotes',
  'quote.change_requested': 'search_quotes',
  'quote.approved': 'search_quotes',
  'quote.archived': 'search_quotes',
  'job.created': 'search_jobs',
  'job.closed': 'search_jobs',
  'invoice.issued': 'search_invoices',
} as const;
const topicScope = (topic: string) =>
  Object.hasOwn(scopes, topic)
    ? scopes[topic as keyof typeof scopes]
    : stop('invalid_request', 'Choose a supported record event.');
async function key(db: PoolClient, t: string, issue: boolean) {
  const raw = process.env.FSM_DEVELOPER_HOOK_KEY;
  if (raw) {
    const k = Buffer.from(raw, 'base64');
    if (k.length !== 32) stop('unavailable', 'Webhook encryption requires a 32-byte key.');
    return k;
  }
  if (process.env.NODE_ENV === 'production') stop('unavailable', 'Configure webhook secret encryption.');
  if (issue)
    await db.query('INSERT INTO assistant_local_keys(tenant_id) VALUES($1) ON CONFLICT DO NOTHING', [t]);
  const r = (await db.query('SELECT key_bytes FROM assistant_local_keys WHERE tenant_id=$1', [t])).rows[0];
  if (!r) stop('unavailable', 'Webhook secret unavailable.');
  return r.key_bytes as Buffer;
}
function seal(k: Buffer, aad: string, clear: Buffer) {
  const iv = randomBytes(12),
    c = createCipheriv('aes-256-gcm', k, iv);
  c.setAAD(Buffer.from(aad));
  const bytes = Buffer.concat([c.update(clear), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), bytes]);
}
function open(k: Buffer, aad: string, v: Buffer) {
  const c = createDecipheriv('aes-256-gcm', k, v.subarray(0, 12));
  c.setAAD(Buffer.from(aad));
  c.setAuthTag(v.subarray(12, 28));
  return Buffer.concat([c.update(v.subarray(28)), c.final()]);
}
export type HookInput = {
  grantId: string;
  topic: string;
  mode: 'production' | 'simulator';
  endpoint?: string;
  failures?: number;
};
export async function subscribe(db: PoolClient, p: TrustedPolicyContext, i: HookInput) {
  checkMember(p, 'AP-138', true);
  const t = p.account.id,
    scope = topicScope(i.topic),
    gid = uuid(i.grantId);
  const grant = (
    await db.query(
      "SELECT a.redirect_uris FROM oauth_grants g JOIN oauth_apps a ON a.id=g.app_id JOIN members m ON(m.tenant_id,m.id)=(g.tenant_id,g.member_id) WHERE g.tenant_id=$1 AND g.id=$2 AND g.member_id=$3 AND g.revoked_at IS NULL AND m.state='active' AND 'hooks:manage'=ANY(g.scopes) AND $4=ANY(g.scopes) AND g.scopes<@a.allowed_scopes AND a.visibility<>'suspended'",
      [t, gid, p.principal.memberId, scope],
    )
  ).rows[0];
  if (!grant) stop('forbidden', 'Authorize this app for the event dataset and webhook management.');
  await searchRecords(db, p, scope, { limit: 1 });
  const id = randomUUID(),
    secret = randomBytes(32),
    failures = i.failures ?? 0;
  if (!Number.isInteger(failures) || failures < 0 || failures > 10)
    stop('invalid_request', 'Choose 0 through 10 simulated failures.');
  let uri = 'simulator://local';
  if (i.mode === 'production') {
    if (failures) stop('invalid_request', 'Failures apply only to a simulator.');
    let u: URL;
    try {
      u = new URL(i.endpoint ?? '');
    } catch {
      return stop('invalid_request', 'Specify the callback URL.');
    }
    if (
      u.protocol !== 'https:' ||
      u.username ||
      u.password ||
      u.hash ||
      !grant.redirect_uris.some((a: string) => new URL(a).origin === u.origin)
    )
      stop('invalid_request', 'Use HTTPS on a registered application origin.');
    uri = u.href;
  } else if (i.mode !== 'simulator' || process.env.NODE_ENV === 'production')
    stop('invalid_request', 'The local callback is unavailable.');
  const r = await db.query(
    "INSERT INTO webhook_subscriptions(tenant_id,id,grant_id,topic,schema_date,endpoint_uri,signing_secret_ref,secret_ciphertext,destination_mode,simulator_failures_remaining) VALUES($1,$2,$3,$4,'2026-11-01',$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING",
    [
      t,
      id,
      gid,
      i.topic,
      uri,
      'vault:' + id,
      seal(await key(db, t, true), t + '/' + id, secret),
      i.mode,
      failures,
    ],
  );
  if (!r.rowCount) stop('conflict', 'This subscription already exists.');
  return { id, secret: secret.toString('base64url'), topic: i.topic };
}
export async function hooks(db: PoolClient, p: TrustedPolicyContext) {
  checkMember(p, 'AP-140', true);
  return (
    await db.query(
      'SELECT s.id,s.topic,s.endpoint_uri AS endpoint,s.enabled,s.destination_mode AS mode,coalesce((SELECT jsonb_agg(x) FROM(SELECT d.id,d.status,d.attempt,d.event_id AS "eventId",d.last_http_status AS "lastStatus" FROM webhook_deliveries d WHERE(d.tenant_id,d.subscription_id)=(s.tenant_id,s.id) ORDER BY d.available_at DESC LIMIT 20)x),\'[]\') deliveries FROM webhook_subscriptions s JOIN oauth_grants g ON(g.tenant_id,g.id)=(s.tenant_id,s.grant_id) WHERE s.tenant_id=$1 AND g.member_id=$2 ORDER BY s.topic,s.id',
      [p.account.id, p.principal.memberId],
    )
  ).rows;
}
export async function manageHook(db: PoolClient, p: TrustedPolicyContext, id: string, retry: boolean) {
  checkMember(p, 'AP-138', true);
  const t = p.account.id;
  const sub = (
    await db.query(
      'SELECT s.id FROM webhook_subscriptions s JOIN oauth_grants g ON(g.tenant_id,g.id)=(s.tenant_id,s.grant_id) WHERE s.tenant_id=$1 AND g.member_id=$2 AND g.revoked_at IS NULL AND s.enabled AND (s.id=$3 OR($4 AND EXISTS(SELECT FROM webhook_deliveries d WHERE(d.tenant_id,d.subscription_id)=(s.tenant_id,s.id) AND d.id=$3))) FOR UPDATE OF s',
      [t, p.principal.memberId, uuid(id), retry],
    )
  ).rows[0];
  if (!sub) stop('not_found', 'Subscription unavailable.');
  if (!retry)
    return !!(
      await db.query('UPDATE webhook_subscriptions SET enabled=false WHERE tenant_id=$1 AND id=$2', [
        t,
        sub.id,
      ])
    ).rowCount;
  return !!(
    await db.query(
      "UPDATE webhook_deliveries SET status='retry',available_at=now(),attempt=0,last_error=NULL WHERE tenant_id=$1 AND subscription_id=$2 AND id=$3 AND status='dead' AND last_error<>'authorization_revoked'",
      [t, sub.id, uuid(id)],
    )
  ).rowCount;
}
export async function receiveSimHook(pool: Pool, t: string, id: string, raw: string, signature: string) {
  if (process.env.NODE_ENV === 'production') return 404;
  return inTenant(pool, t, async (db) => {
    const r = (
      await db.query(
        "SELECT secret_ciphertext,simulator_failures_remaining FROM webhook_subscriptions WHERE tenant_id=$1 AND id=$2 AND destination_mode='simulator' AND enabled FOR UPDATE",
        [t, uuid(id)],
      )
    ).rows[0];
    if (!r) return 404;
    const parts = /^t=(\d{1,13}),v1=([a-f0-9]{64})$/.exec(signature);
    if (!parts || Math.abs(Math.floor(Date.now() / 1000) - Number(parts[1])) > 300) return 401;
    const expected = signEvent(
      open(await key(db, t, false), t + '/' + id, r.secret_ciphertext),
      Number(parts[1]),
      raw,
    );
    if (!timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(parts[2], 'hex'))) return 401;
    const body = JSON.parse(raw);
    if (!body.id || !body.recordId) return 400;
    if (r.simulator_failures_remaining) {
      await db.query(
        'UPDATE webhook_subscriptions SET simulator_failures_remaining=simulator_failures_remaining-1 WHERE tenant_id=$1 AND id=$2',
        [t, id],
      );
      return 503;
    }
    await db.query(
      'INSERT INTO developer_sim_hook_receipts(tenant_id,subscription_id,event_id,body) VALUES($1,$2,$3,$4) ON CONFLICT(tenant_id,subscription_id,event_id) DO UPDATE SET attempts=developer_sim_hook_receipts.attempts+1',
      [t, id, uuid(body.id), body],
    );
    return 204;
  });
}
export async function drainDeveloperHook(pool: Pool, t: string, apiOrigin: string) {
  const claim = await inTenant(pool, t, async (db) => {
    await db.query('SELECT FROM tenants WHERE id=$1 FOR SHARE', [t]);
    const r = (
      await db.query<
        LiveRow & {
          id: string;
          sid: string;
          enabled: boolean;
          topic: string;
          payload: { id: string; recordId: string };
          endpoint_uri: string;
          destination_mode: 'production' | 'simulator';
          attempt: number;
          secret_ciphertext: Buffer;
          permitted: boolean;
          member: string;
          scopes: string[];
        }
      >(
        `SELECT now() AS "asOf",now()+interval '30 seconds' AS "expiresAt",${memberPolicyColumns},
 d.id,s.id sid,s.enabled,s.topic,d.payload,s.endpoint_uri,s.destination_mode,d.attempt,s.secret_ciphertext,m.id AS member,g.scopes,(g.revoked_at IS NULL AND m.state='active' AND app.visibility<>'suspended' AND g.scopes<@app.allowed_scopes AND 'hooks:manage'=ANY(g.scopes)) permitted
 FROM webhook_deliveries d JOIN webhook_subscriptions s ON(s.tenant_id,s.id)=(d.tenant_id,d.subscription_id) JOIN oauth_grants g ON(g.tenant_id,g.id)=(s.tenant_id,s.grant_id)
 JOIN oauth_apps app ON app.id=g.app_id JOIN members m ON(m.tenant_id,m.id)=(g.tenant_id,g.member_id) JOIN tenants t ON t.id=m.tenant_id
 WHERE d.tenant_id=$1 AND d.status IN('queued','retry') AND d.available_at<=now() ORDER BY d.available_at,d.id FOR UPDATE OF d SKIP LOCKED LIMIT 1`,
        [t]
      )
    ).rows[0];
    if (!r) return false;
    const scope = topicScope(r.topic);
    let valid = r.enabled && r.permitted && r.scopes.includes(scope) && ['owner', 'admin'].includes(r.role);
    if (valid) {
      try {
        await searchRecords(db, policyFromMemberRow(r, t, r.member, 'authenticated_service', false), scope, {
          id: r.payload.recordId
        });
      } catch (e) {
        if (!(e instanceof DeveloperError)) throw e;
        valid = false;
      }
    }
    if (!valid) {
      await db.query(
        "UPDATE webhook_deliveries SET status='dead',last_error='authorization_revoked' WHERE tenant_id=$1 AND id=$2",
        [t, r.id]
      );
      return true;
    }
    const secret = open(await key(db, t, false), t + '/' + r.sid, r.secret_ciphertext),
      endpoint =
        r.destination_mode === 'simulator'
          ? new URL('/v1/developer-simulator/hooks/' + t + '/' + r.sid, apiOrigin).href
          : r.endpoint_uri;
    const attempt = r.attempt + 1;
    // A crashed sender becomes eligible again after the lease. The attempt fences late completions.
    const lease = await db.query<{ until: string }>(
      "UPDATE webhook_deliveries SET attempt=$3,lease_until=now()+interval '30 seconds',available_at=now()+interval '30 seconds' WHERE tenant_id=$1 AND id=$2 RETURNING lease_until::text AS until",
      [t, r.id, attempt]
    );
    return { r, secret, endpoint, attempt, until: lease.rows[0].until };
  });
  if (typeof claim === 'boolean') return claim;
  const { r, secret, endpoint, attempt } = claim;
  let status = 0;
  try {
    status = await developerEventRails[r.destination_mode].send({
      endpoint,
      body: JSON.stringify(r.payload),
      eventId: r.payload.id,
      secret,
      timestamp: Math.floor(Date.now() / 1000)
    });
  } catch {}
  const ok = status >= 200 && status < 300;
  return inTenant(pool, t, async (db) => {
    await db.query(
      "UPDATE webhook_deliveries SET status=$3,lease_until=NULL,last_http_status=$5,last_error=$6,available_at=now()+make_interval(secs=>$7) WHERE tenant_id=$1 AND id=$2 AND attempt=$4 AND lease_until=$8::timestamptz AND status IN('queued','retry')",
      [
        t,
        r.id,
        ok ? 'delivered' : attempt >= 5 ? 'dead' : 'retry',
        attempt,
        status || null,
        ok ? null : status ? 'receiver_http_error' : 'transport_unavailable',
        Math.min(3600, 2 ** attempt),
        claim.until
      ]
    );
    return true;
  });
}
