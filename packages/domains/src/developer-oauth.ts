import {marketplaceDescriptions} from '../../contracts/src/marketplace-descriptions.ts';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { authorize, type TrustedPolicyContext } from '../../policy/src/index.ts';
import type { IdentityPrincipal } from './identity.ts';
import { memberPolicyColumns, policyFromMemberRow, type LiveRow } from './member-policy.ts';
export const toolNames = [
  'search_clients',
  'search_properties',
  'search_requests',
  'search_quotes',
  'search_jobs',
  'search_invoices',
  'upsert_client',
  'upsert_property',
  'create_request',
  'create_quote',
] as const;
export type ToolName = (typeof toolNames)[number];
export const catalogScopes: readonly string[] = [
  ...toolNames,
  'manage_clients','manage_jobs','manage_quotes','manage_invoices',
  'create_job',
  'issue_invoice',
  'read_inventory',
  'read_memberships',
  'api:read',
  'sync:export',
  'hooks:manage',
];
export class DeveloperError extends Error {
  readonly code: string;
  constructor(code: string, msg: string) {
    super(msg);
    this.code = code;
  }
}
export function stop(code: string, msg: string): never {
  throw new DeveloperError(code, msg);
}
export const uuid = (v: string) =>
  typeof v === 'string' && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(v)
    ? v.toLowerCase()
    : stop('invalid_request', 'Invalid record identifier.');
const hash = (s: string) => createHash('sha256').update(s).digest();
const equal = (s: string, b: Buffer | null) => !!b && timingSafeEqual(hash(s), b);
export const featureFor = (s: string) =>
  s.startsWith('search_') ? 'AP-088' : s === 'create_quote' ? 'AP-090' : 'AP-089';
const safeScopes = (s: readonly string[]) => {
  if (
    !Array.isArray(s) ||
    !s.length ||
    s.length > catalogScopes.length ||
    new Set(s).size !== s.length ||
    s.some((x) => !catalogScopes.includes(x))
  )
    stop('invalid_scope', 'Select supported, distinct scopes.');
  return [...s].sort();
};
const redirect = (v: string) => {
  let url: URL;
  try {
    url = new URL(v);
  } catch {
    return stop('invalid_request', 'Invalid redirect URI.');
  }
  if (
    url.username ||
    url.password ||
    url.hash ||
    (url.protocol !== 'https:' &&
      !(url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)))
  )
    stop('invalid_request', 'Use an HTTPS or loopback redirect URI.');
  return v;
};
export function checkMember(
  p: TrustedPolicyContext,
  id: string,
  write = false,
  extra: Partial<TrustedPolicyContext['evidence']> = {},
) {
  const target = {
      id: ['AP-085', 'AP-086', 'AP-144', 'AP-151'].includes(id) ? p.principal.memberId! : p.account.id,
      tenantId: p.account.id,
    },
    decision = authorize(
      {
        ...p,
        evidence: {
          ...p.evidence,
          ...extra,
          ...(write ? { transition: { current: target.id, expected: target.id, permitted: true } } : {}),
        },
      },
      { featureId: id, operation: write ? 'write' : 'read', surface: 'api', target },
    );
  if (!decision.allowed) stop('forbidden', 'Your current grants do not permit this operation.');
  return decision;
}
export async function createDeveloperApp(
  db: PoolClient,
  p: TrustedPolicyContext,
  actor: IdentityPrincipal,
  i: { name: string; slug: string; redirectUris: string[]; scopes: string[]; confidential: boolean },
) {
  checkMember(p, 'AP-140', true);
  const name = i.name.trim();
  if (
    !name ||
    name.length > 100 ||
    !/^[-a-z0-9]{3,60}$/.test(i.slug) ||
    !i.redirectUris.length ||
    i.redirectUris.length > 8
  )
    stop('invalid_request', 'Supply an app name, slug and up to eight redirect URIs.');
  const scopes = safeScopes(i.scopes),
    uris = [...new Set(i.redirectUris.map(redirect))],
    secret = i.confidential ? randomBytes(32).toString('base64url') : null;
  const r = (
    await db.query(
      "INSERT INTO oauth_apps(developer_id,registered_tenant,slug,display_name,visibility,allowed_scopes,redirect_uris,client_secret_digest) VALUES($1,$2,$3,$4,'private',$5,$6,$7) ON CONFLICT(slug) DO NOTHING RETURNING id",
      [actor.identityId, actor.tenantId, i.slug, name, scopes, uris, secret ? hash(secret) : null],
    )
  ).rows[0];
  if (!r) stop('conflict', 'The app slug is already in use.');
  return { appId: r.id, clientSecret: secret, scopes, redirectUris: uris };
}
export async function marketplace(db: PoolClient, p: TrustedPolicyContext) {
  checkMember(p, 'AP-110');
  return (
    await db.query(
      "SELECT id,slug,display_name AS name,visibility,allowed_scopes AS scopes,redirect_uris AS redirects,NULL::text AS \"providerKey\",NULL::text AS \"connectRoute\",NULL::text AS \"featureId\",ARRAY[]::text[] AS regions FROM oauth_apps WHERE cardinality(redirect_uris)>0 AND (visibility='published' OR registered_tenant=$1 OR $1=ANY(invited_tenants)) UNION ALL SELECT id,provider_key,display_name,'published',ARRAY[]::text[],ARRAY[]::text[],provider_key,connect_route,feature_id,allowed_regions FROM marketplace_provider_listings WHERE published_at<=clock_timestamp() ORDER BY name LIMIT 200",
      [p.account.id],
    )
  ).rows;
}
export async function publishedMarketplace(db:PoolClient,p:TrustedPolicyContext,search:string,after:string|null,limit:number) {
  checkMember(p,'AP-110');
  if(search.length>150 || !Number.isInteger(limit) || limit<1 || limit>100) stop('invalid_request','Invalid marketplace search.');
  const cursor=after?uuid(after):null;
  const rows=(await db.query(`WITH listings AS (
    SELECT id,display_name name,NULL::text AS "providerKey",NULL::text AS "connectRoute",ARRAY[]::text[] regions,allowed_scopes scopes
      FROM oauth_apps WHERE visibility='published' AND cardinality(redirect_uris)>0
    UNION ALL SELECT id,display_name,provider_key,connect_route,allowed_regions,ARRAY[]::text[] FROM marketplace_provider_listings
      WHERE published_at<=statement_timestamp())
    SELECT * FROM listings WHERE (strpos(lower(name),lower($1))>0 OR "providerKey"=ANY($4::text[])) AND ($2::uuid IS NULL OR (lower(name),id)>
      (SELECT lower(name),id FROM listings WHERE id=$2)) ORDER BY lower(name),id LIMIT $3`,
    [search.trim(),cursor,limit+1,Object.keys(marketplaceDescriptions).filter(k=>marketplaceDescriptions[k].toLowerCase().includes(search.trim().toLowerCase()))])).rows;
  return {items:rows.slice(0,limit),next:rows.length>limit?rows[limit-1].id:null};
}
export interface ConsentInput {
  clientId: string;
  redirectUri: string;
  scopes: string[];
  state: string;
  codeChallenge: string;
}
export async function consentDetails(db: PoolClient, p: TrustedPolicyContext, i: ConsentInput) {
  const app = (
    await db.query(
      "SELECT id,display_name AS name,allowed_scopes,redirect_uris FROM oauth_apps WHERE id=$1 AND visibility IN('private','published','pending') AND (registered_tenant=$2 OR visibility='published' OR $2=ANY(invited_tenants))",
      [uuid(i.clientId), p.account.id],
    )
  ).rows[0];
  if (!app) stop('invalid_client', 'Application unavailable.');
  if (
    !app.redirect_uris.includes(redirect(i.redirectUri)) ||
    !i.state ||
    i.state.length > 512 ||
    !/^[\w-]{43}$/.test(i.codeChallenge)
  )
    stop('invalid_request', 'Verify the redirect URI, state and S256 challenge.');
  const scopes = safeScopes(i.scopes);
  if (scopes.some((s) => !app.allowed_scopes.includes(s)))
    stop('invalid_scope', 'The application did not register a requested scope.');
  return { appId: app.id, name: app.name, redirectUri: i.redirectUri, scopes };
}
const issue = (t: string, kind: 'a' | 'r' | 'c') =>
  'fw_' + kind + '.' + t + '.' + randomBytes(32).toString('base64url');
const tenantFor = (value: string, kind: 'a' | 'r' | 'c') => {
  const m = /^fw_([arc])\.([a-f\d-]{36})\.([\w-]{43})$/.exec(value);
  if (!m || m[1] !== kind) return stop('invalid_grant', 'The credential is invalid or expired.');
  return uuid(m[2]);
};
export async function grantConsent(
  db: PoolClient,
  p: TrustedPolicyContext,
  actor: IdentityPrincipal,
  i: ConsentInput,
) {
  const selection = await consentDetails(db, p, i),
    t = actor.tenantId,
    tools = selection.scopes.filter((s) => toolNames.includes(s as ToolName));
  checkMember(p, 'AP-111', true);
  if (tools.length) {
    const target = p.account.id;
    checkMember(p, 'AP-087', true, {
      pendingConnection: {
        provider: 'mcp',
        tenantId: t,
        memberId: actor.memberId,
        targetId: target,
        expiresAt: new Date(Date.parse(p.asOf) + 300000).toISOString(),
        scopes: tools,
      },
    });
  }
  const g = (
    await db.query(
      'INSERT INTO oauth_grants(tenant_id,app_id,member_id,scopes) VALUES($1,$2,$3,$4) RETURNING id',
      [t, i.clientId, actor.memberId, selection.scopes],
    )
  ).rows[0].id;
  if (tools.length)
    await db.query(
      'INSERT INTO assistant_grants(tenant_id,member_id,oauth_grant_id,external_app,selected_tools) VALUES($1,$2,$3,$4,$5)',
      [t, actor.memberId, g, i.clientId, tools],
    );
  await db.query(
    "INSERT INTO connector_connections(tenant_id,provider_key,member_id,grant_id,external_account,credential_vault_ref,mode,authorization_scopes,status) VALUES($1,'developer_oauth',$2,$3::uuid,($3::uuid)::text,NULL,'production',$4,'connected')",
    [t, actor.memberId, g, selection.scopes],
  );
  const code = issue(t, 'c');
  await db.query(
    "INSERT INTO oauth_codes(tenant_id,grant_id,code_digest,redirect_uri,pkce_s256,expires_at) VALUES($1,$2,$3,$4,$5,now()+interval '5 minutes')",
    [t, g, hash(code), i.redirectUri, i.codeChallenge],
  );
  const url = new URL(i.redirectUri);
  url.searchParams.set('state', i.state);
  url.searchParams.set('code', code);
  return { grantId: g, location: url.toString() };
}
export async function inTenant<R>(pool: Pool, t: string, work: (db: PoolClient) => Promise<R>) {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await db.query("SELECT set_config('fsm.tenant_id',$1,true)", [uuid(t)]);
    const r = await work(db);
    await db.query('COMMIT');
    return r;
  } catch (e) {
    await db.query('ROLLBACK');
    throw e;
  } finally {
    db.release();
  }
}
export interface TokenInput {
  grant_type: string;
  client_id: string;
  client_secret?: string;
  code?: string;
  code_verifier?: string;
  redirect_uri?: string;
  refresh_token?: string;
}
export async function exchange(pool: Pool, i: TokenInput) {
  const refresh = i.grant_type === 'refresh_token';
  if (!refresh && i.grant_type !== 'authorization_code')
    stop('unsupported_grant_type', 'Unsupported grant type.');
  const raw = (refresh ? i.refresh_token : i.code) ?? '',
    t = tenantFor(raw, refresh ? 'r' : 'c'),
    result = await inTenant(pool, t, async (db) => {
      await db.query('SELECT FROM tenants WHERE id=$1 FOR UPDATE', [t]);
      const table = refresh ? 'oauth_tokens' : 'oauth_codes',
        column = refresh ? 'token_digest' : 'code_digest',
        record = (
          await db.query(
            `SELECT k.*,g.scopes,g.revoked_at AS grant_revoked,g.id AS gid,g.app_id,a.client_secret_digest,a.visibility,m.state AS member_state
 FROM ${table} k JOIN oauth_grants g ON(g.tenant_id,g.id)=(k.tenant_id,k.grant_id) JOIN oauth_apps a ON a.id=g.app_id JOIN members m ON(m.tenant_id,m.id)=(g.tenant_id,g.member_id)
 WHERE k.tenant_id=$1 AND k.${column}=$2 AND g.app_id=$3 FOR UPDATE OF k`,
            [t, hash(raw), uuid(i.client_id)],
          )
        ).rows[0];
      if (
        !record ||
        record.grant_revoked ||
        record.revoked_at ||
        record.member_state !== 'active' ||
        record.visibility === 'suspended' ||
        (!record.consumed_at && record.expires_at <= new Date()) ||
        (refresh && record.kind !== 'refresh')
      )
        stop('invalid_grant', 'The credential is invalid or expired.');
      if (record.client_secret_digest && !equal(i.client_secret ?? '', record.client_secret_digest))
        stop('invalid_client', 'Client authentication failed.');
      if (
        !refresh &&
        (!i.code_verifier ||
          !/^[-A-Za-z0-9._~]{43,128}$/.test(i.code_verifier) ||
          hash(i.code_verifier).toString('base64url') !== record.pkce_s256 ||
          i.redirect_uri !== record.redirect_uri)
      )
        stop('invalid_grant', 'Authorization verifier or redirect differs.');
      if (record.consumed_at) {
        // Consent creates a separate grant for each authorization code. This also covers pre-upgrade families.
        const scope = refresh ? 'family_id' : 'grant_id';
        await db.query(
          `UPDATE oauth_tokens SET revoked_at=now() WHERE tenant_id=$1 AND ${scope}=$2 AND revoked_at IS NULL`,
          [t, refresh ? record.family_id : record.gid]
        );
        return null;
      }
      await db.query(`UPDATE ${table} SET consumed_at=now() WHERE tenant_id=$1 AND id=$2`, [t, record.id]);
      const family = refresh ? record.family_id : randomUUID(),
        access = issue(t, 'a'),
        newRefresh = issue(t, 'r');
      await db.query(
        "INSERT INTO oauth_tokens(tenant_id,grant_id,family_id,token_digest,kind,expires_at) VALUES($1,$2,$3,$4,'access',now()+interval '15 minutes'),($1,$2,$3,$5,'refresh',now()+interval '30 days')",
        [t, record.gid, family, hash(access), hash(newRefresh)],
      );
      return {
        access_token: access,
        refresh_token: newRefresh,
        token_type: 'Bearer',
        expires_in: 900,
        scope: (record.scopes as string[]).join(' '),
      };
    });
  if (!result) stop('invalid_grant', 'The authorization credential has already been used.');
  return result;
}
export interface Delegation {
  app: string;
  grant: string;
  assistant: string | null;
  scope: readonly string[];
  tools: readonly ToolName[];
  actor: IdentityPrincipal;
  policy: TrustedPolicyContext;
}
export async function withDelegation<R>(
  pool: Pool,
  access: string,
  write: boolean,
  run: (db: PoolClient, d: Delegation) => Promise<R>,
) {
  const t = tenantFor(access, 'a');
  return inTenant(pool, t, async (db) => {
    await db.query(
      write ? 'SELECT FROM tenants WHERE id=$1 FOR UPDATE' : 'SELECT FROM tenants WHERE id=$1 FOR SHARE',
      [t],
    );
    const r = (
      await db.query<
        LiveRow & {
          gid: string;
          kid: string;
          app: string;
          scopes: string[];
          tools: ToolName[] | null;
          assistant: string | null;
          member: string;
          identity: string;
        }
      >(
        `SELECT statement_timestamp() AS "asOf",k.expires_at AS "expiresAt",${memberPolicyColumns},g.id AS gid,k.id AS kid,a.id AS app,g.scopes,s.id AS assistant,s.selected_tools AS tools,m.id AS member,m.identity_id AS identity
 FROM oauth_tokens k JOIN oauth_grants g ON(g.tenant_id,g.id)=(k.tenant_id,k.grant_id) JOIN oauth_apps a ON a.id=g.app_id JOIN members m ON(m.tenant_id,m.id)=(g.tenant_id,g.member_id) JOIN tenants t ON t.id=m.tenant_id LEFT JOIN assistant_grants s ON(s.tenant_id,s.oauth_grant_id)=(g.tenant_id,g.id) AND s.revoked_at IS NULL
 WHERE k.tenant_id=$1 AND k.token_digest=$2 AND fsm.console_owner_current(k.tenant_id) AND k.kind='access' AND k.revoked_at IS NULL AND k.expires_at>clock_timestamp() AND g.revoked_at IS NULL AND m.state='active' AND a.visibility<>'suspended' AND g.scopes<@a.allowed_scopes`,
        [t, hash(access)],
      )
    ).rows[0];
    if (!r) stop('invalid_token', 'The access token is invalid or expired.');
    return run(db, {
      app: r.app,
      grant: r.gid,
      assistant: r.assistant,
      scope: r.scopes,
      tools: r.tools ?? [],
      actor: { tenantId: t, identityId: r.identity, memberId: r.member, roleKey: r.role, sessionId: r.kid },
      policy: { ...policyFromMemberRow(r, t, r.member, 'authenticated_service', write), transaction: db },
    });
  });
}

/** Re-read the current grants, token, membership and connection under the tenant lock before projecting a queued export. */
export async function drainDeveloperExport(pool: Pool, t: string): Promise<boolean> {
  return inTenant(pool, t, async (db) => {
    await db.query('SELECT FROM tenants WHERE id=$1 FOR SHARE', [t]);
    const j = (
      await db.query(
        `SELECT j.id,c.status AS connection_state,c.grant_id,g.scopes,g.revoked_at,(app.visibility<>'suspended' AND g.scopes<@app.allowed_scopes) AS app_permits,ds.selection,m.id AS member,m.identity_id AS identity,m.state,ag.selected_tools
 FROM connector_jobs j JOIN connector_connections c ON(c.tenant_id,c.id)=(j.tenant_id,j.connection_id)
 JOIN developer_snapshots ds ON(ds.tenant_id,ds.job_id)=(j.tenant_id,j.id) JOIN oauth_grants g ON(g.tenant_id,g.id)=(c.tenant_id,c.grant_id)
 JOIN oauth_apps app ON app.id=g.app_id JOIN members m ON(m.tenant_id,m.id)=(g.tenant_id,g.member_id) LEFT JOIN assistant_grants ag ON(ag.tenant_id,ag.oauth_grant_id)=(g.tenant_id,g.id) AND ag.revoked_at IS NULL
 WHERE j.tenant_id=$1 AND j.operation='developer.export' AND j.status='ready' AND j.run_at<=now() ORDER BY j.run_at,j.id FOR UPDATE OF j SKIP LOCKED LIMIT 1`,
        [t],
      )
    ).rows[0];
    if (!j) return false;
    const { isLookup, captureDeveloperSnapshot } = await import('./assistant-tools.ts');
    if (
      !j.app_permits ||
      j.state !== 'active' ||
      j.connection_state !== 'connected' ||
      j.revoked_at ||
      !isLookup(j.selection) ||
      !j.selected_tools?.includes(j.selection) ||
      !j.scopes.includes('sync:export')
    ) {
      await db.query(
        "UPDATE connector_jobs SET status='dead',last_error_class='authorization_revoked' WHERE tenant_id=$1 AND id=$2",
        [t, j.id],
      );
      return true;
    }
    const live = (
      await db.query<LiveRow>(
        `SELECT now() AS "asOf",now()+interval '1 minute' AS "expiresAt",${memberPolicyColumns} FROM tenants t JOIN members m ON m.tenant_id=t.id WHERE t.id=$1 AND m.id=$2 AND m.role_key IN('owner','admin')`,
        [t, j.member],
      )
    ).rows[0];
    if (!live) {
      await db.query(
        "UPDATE connector_jobs SET status='dead',last_error_class='authorization_revoked' WHERE tenant_id=$1 AND id=$2",
        [t, j.id],
      );
      return true;
    }
    try {
      const p = policyFromMemberRow(live, t, j.member, 'authenticated_service', false);
      await captureDeveloperSnapshot(db,p,j.selection,j.id);
      await db.query(
        'UPDATE developer_snapshots SET completed_at=now(),pricing_projection_verified=true WHERE tenant_id=$1 AND job_id=$2',
        [t, j.id],
      );
      await db.query(
        "UPDATE connector_jobs SET status='done',attempts=attempts+1 WHERE tenant_id=$1 AND id=$2",
        [t, j.id],
      );
    } catch (e) {
      if (!(e instanceof DeveloperError)) throw e;
      await db.query(
        "UPDATE connector_jobs SET status='dead',last_error_class='authorization_revoked' WHERE tenant_id=$1 AND id=$2",
        [t, j.id],
      );
    }
    return true;
  });
}

/** A client may invalidate its own token family without learning whether arbitrary tokens exist. */
export async function revokeToken(
  pool: Pool,
  i: { token: string; client_id: string; client_secret?: string },
) {
  const kind = i.token?.startsWith('fw_a.') ? 'a' : i.token?.startsWith('fw_r.') ? 'r' : null;
  if (!kind) return;
  let t: string;
  try {
    t = tenantFor(i.token, kind);
  } catch {
    return;
  }
  await inTenant(pool, t, async (db) => {
    await db.query('SELECT FROM tenants WHERE id=$1 FOR UPDATE', [t]);
    const r = (
      await db.query(
        'SELECT k.family_id,a.client_secret_digest FROM oauth_tokens k JOIN oauth_grants g ON(g.tenant_id,g.id)=(k.tenant_id,k.grant_id) JOIN oauth_apps a ON a.id=g.app_id WHERE k.tenant_id=$1 AND k.token_digest=$2 AND a.id=$3',
        [t, hash(i.token), uuid(i.client_id)],
      )
    ).rows[0];
    if (!r) return;
    if (r.client_secret_digest && !equal(i.client_secret ?? '', r.client_secret_digest))
      stop('invalid_client', 'Client authentication failed.');
    await db.query(
      'UPDATE oauth_tokens SET revoked_at=now() WHERE tenant_id=$1 AND family_id=$2 AND revoked_at IS NULL',
      [t, r.family_id],
    );
  });
}

export async function createSandbox(db: PoolClient, p: TrustedPolicyContext, actor: IdentityPrincipal) {
  checkMember(p, 'AP-139', true);
  const r = await db.query('SELECT fsm.create_app_sandbox($1,$2,$3) AS id', [
    actor.tenantId,
    actor.memberId,
    actor.sessionId,
  ]);
  return r.rows[0];
}
export async function openSandbox(
  db: PoolClient,
  p: TrustedPolicyContext,
  actor: IdentityPrincipal,
  id: string,
) {
  checkMember(p, 'AP-139', true);
  const r = (
    await db.query(
      'SELECT sandbox_tenant_id AS workspace FROM developer_sandboxes WHERE tenant_id=$1 AND id=$2 AND created_by=$3 AND expires_at>clock_timestamp()',
      [actor.tenantId, uuid(id), actor.memberId],
    )
  ).rows[0];
  if (!r) stop('not_found', 'Sandbox unavailable.');
  const token = issue(r.workspace, 'a');
  const result = await db.query('SELECT fsm.issue_sandbox_access($1,$2,$3,$4,$5) AS expires', [
    actor.tenantId,
    actor.memberId,
    actor.sessionId,
    uuid(id),
    hash(token),
  ]);
  return {
    workspaceId: r.workspace,
    token,
    expiresAt: result.rows[0].expires.toISOString(),
    schemaDate: '2026-11-01',
  };
}
