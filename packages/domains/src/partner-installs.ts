import { withCredentialTransaction } from './partner-credential-context.ts';
import type { PoolClient } from 'pg';
import { randomBytes, randomUUID } from 'node:crypto';
import { authorize, type PolicyDecision } from '../../policy/src/index.ts';
import { commercialFacts, grantedScope } from '../../policy/src/facts.ts';
import {
  partners,
  hash,
  seal,
  unseal,
  exchange,
  consentUrl,
  refresh,
  str,
  equal,
  type Partner,
  type Wire,
  type Credential,
  type Mode,
} from '../../connectors/src/partner-rails.ts';
import { id, bad, lost, conflict, WorkError, type WorkContext } from './workforce-access.ts';
import { policyFromMemberRow, memberPolicyColumns, type LiveRow } from './member-policy.ts';
export type Installed = {
  id: string;
  member_id: string;
  grant_id: string;
  provider_key: Partner;
  mode: Mode;
  external_account: string;
  credential: Buffer | null;
  sim_hook_key: Buffer | null;
  configuration: Wire;
  authorization_scopes: string[];
};
export const forbidden = (msg: string): never => {
  throw new WorkError('FORBIDDEN', msg);
};
export const keyOf = (v: string): Partner =>
  Object.hasOwn(partners, v) ? (v as Partner) : lost('Provider is unavailable.');
export function admin(db: PoolClient, c: WorkContext, write = false) {
  const p = { ...c.policy, transaction: db },
    feature = write ? 'AP-111' : 'AP-110',
    q = {
      featureId: feature,
      operation: write ? ('write' as const) : ('read' as const),
      surface: 'api' as const,
      target: { id: c.actor.tenantId, tenantId: c.actor.tenantId },
    };
  const d = authorize(p, q);
  if (!d.allowed) return forbidden('Marketplace administration is unavailable.');
  return d;
}
export function checkOffer(db: PoolClient, c: WorkContext, key: Partner) {
  const entry = partners[key],
    q = {
      featureId: entry.feature,
      surface: 'api' as const,
      operation: 'write' as const,
      target: { id: c.actor.tenantId, tenantId: c.actor.tenantId },
    };
  const facts = commercialFacts({ ...c.policy, transaction: db }, q);
  if (
    (key==='mailchimp'&&!facts.has('plan.grow_or_above')) || (key==='force'&&!facts.has('subscription.paid')) || !facts.has(entry.connect ? 'plan.connect_or_above' : 'plan.active') ||
    (entry.countries.length && !(entry.countries as readonly string[]).includes(c.policy.account.country))
  )
    return forbidden('This provider is unavailable for the account plan or country.');
}
export function capability(
  db: PoolClient,
  c: WorkContext,
  install: Installed,
  scope: string,
  source?: { resource: string; action: string; id: string },
  options?:{feature?:string;sourceDecision?:PolicyDecision},
) {
  const key = install.provider_key,
    entry = partners[key];
  if (!install.authorization_scopes.includes(scope))
    return forbidden('The installation lacks the requested scope.');
  const evidence: PolicyDecision = options?.sourceDecision ?? admin(db, c);
  if(!evidence.allowed)return forbidden('The supplier source record is unavailable.');
  if (source && grantedScope(c.policy.grants, source.resource, source.action) !== 'all')
    return forbidden('The source record is outside the allowed export scope.');
  const p = {
    ...c.policy,
    transaction: db,
    account: {
      ...c.policy.account,
      connections: [
        {
          provider: key === 'google_local_services' ? 'google_lsa' : key==='nicejob_sites'?'nicejob':key,
          state: 'authorized' as const,
          authorizerActive: true,
        },
      ],
    },
    evidence: {
      ...c.policy.evidence,
      transition: { expected: install.grant_id, current: install.grant_id, permitted: true },
      nestedChecks: [{ kind: 'connector' as const, decision: evidence }],
      requiredChecks: [
        { kind: 'connector' as const, featureId: evidence.featureId, targetId: evidence.targetId! },
      ],
    },
  };
  const d = authorize(p, {
    featureId: options?.feature ?? entry.feature,
    surface: 'api',
    operation: ['azuga','fleetsharp','home_depot'].includes(key) && options?.feature!=='AP-135' ? 'read' : 'write',
    target: { id: install.id, tenantId: c.actor.tenantId },
  });
  if (!d.allowed) return forbidden('The provider or authorizing role is unavailable.');
  return d;
}
export async function delegated(db: PoolClient, t: string, m: string, grant: string): Promise<WorkContext> {
  const r = (
    await db.query<LiveRow>(
      `SELECT statement_timestamp() "asOf",statement_timestamp()+interval '5 minutes' "expiresAt",${memberPolicyColumns}
 FROM tenants t JOIN members m ON m.tenant_id=t.id WHERE t.id=$1 AND m.id=$2 AND m.state='active' AND t.access_state='open'`,
      [t, m],
    )
  ).rows[0];
  if (!r) return forbidden('Provider authorization has expired.');
  return {
    actor: { tenantId: t, memberId: m, sessionId: grant },
    policy: { ...policyFromMemberRow(r, t, m, 'authenticated_service', true), transaction: db },
  };
}
export async function installation(
  db: PoolClient,
  t: string,
  key: Partner,
  connectionId?: string,
): Promise<Installed> {
  const x = (
    await db.query<Installed>(
      `SELECT c.id,c.member_id,c.grant_id,c.provider_key,c.mode,c.external_account,c.authorization_scopes,s.credential,s.sim_hook_key,s.configuration
 FROM connector_connections c JOIN provider_settings s ON(s.tenant_id,s.connection_id)=(c.tenant_id,c.id) JOIN oauth_grants g ON(g.tenant_id,g.id,g.member_id)=(c.tenant_id,c.grant_id,c.member_id)
 JOIN members m ON(m.tenant_id,m.id)=(c.tenant_id,c.member_id) AND m.state='active'
 WHERE c.tenant_id=$1 AND c.provider_key=$2 AND ($3::uuid IS NULL OR c.id=$3) AND c.status='connected' AND g.revoked_at IS NULL AND g.scopes @> c.authorization_scopes FOR SHARE OF c`,
      [t, key, connectionId ?? null],
    )
  ).rows[0];
  return x ?? lost('Provider connection is inactive.');
}
export async function beginInstall(db: PoolClient, c: WorkContext, key: Partner, mode: Mode) {
  admin(db, c, true);
  checkOffer(db, c, key);
  if (!['production', 'simulator'].includes(mode)) return bad('Unknown integration mode.');
  if (mode === 'simulator' && (process.env.FSM_PARTNER_MODE === 'production' || process.env.NODE_ENV === 'production'))
    return forbidden('Local simulators are disabled on this deployment.');
  const attempt = randomUUID(),
    verifier = key === 'yelp' ? randomBytes(48).toString('base64url') : undefined,
    state = attempt + '.' + randomBytes(40).toString('base64url');
  await db.query(
    "INSERT INTO provider_install_attempts(tenant_id,id,member_id,provider_key,mode,state_hash,expires_at,pkce_verifier) VALUES($1,$2,$3,$4,$5,$6,now()+interval '10 minutes',$7)",
    [c.actor.tenantId, attempt, c.actor.memberId, key, mode, hash(state), verifier ?? null],
  );
  return {
    state,
    url: mode === 'production' ? consentUrl(key, state, verifier) : null,
    mode,
    scopes: partners[key].scopes,
  };
}
export async function finishInstall(
  db: PoolClient,
  c: WorkContext,
  key: Partner,
  i: {
    state: string;
    code?: string;
    account?: string;
    secret?: string;
    userName?: string;
    password?: string;
    businessPro?: boolean;
  },
) {
  admin(db, c, true);
  checkOffer(db, c, key);
  const t = c.actor.tenantId,
    m = c.actor.memberId,
    state = str(i.state),
    attempt = id(state.split('.')[0]),
    row = (
      await db.query(
        'SELECT mode,state_hash,pkce_verifier FROM provider_install_attempts WHERE tenant_id=$1 AND id=$2 AND member_id=$3 AND provider_key=$4 AND expires_at>now() AND consumed_at IS NULL FOR UPDATE',
        [t, attempt, m, key],
      )
    ).rows[0];
  if (!row || !row.state_hash.equals(hash(state)))
    return forbidden('Provider consent expired or belongs to another administrator.');
  const mode = row.mode as Mode;
  if (mode === 'simulator' && (process.env.FSM_PARTNER_MODE === 'production' || process.env.NODE_ENV === 'production'))
    return forbidden('Local simulators are disabled on this deployment.');
  const credential: Credential | undefined =
      mode === 'production' ? await exchange(key, { ...i, verifier: row.pkce_verifier }) : undefined;
  const account = credential?.account ?? 'sandbox-' + key + '-' + t,
    registration = (
      await db.query("SELECT id FROM oauth_apps WHERE slug=$1 AND visibility='published'", ['rail-' + key])
    ).rows[0];
  if (!registration) return lost('Provider registration unavailable.');
  const active = (
    await db.query(
      "SELECT id FROM connector_connections WHERE tenant_id=$1 AND provider_key=$2 AND status<>'disconnected'",
      [t, key],
    )
  ).rows[0];
  if (active) return conflict('Disconnect the existing account first.');
  const previous = (
      await db.query(
        'SELECT id FROM connector_connections WHERE tenant_id=$1 AND provider_key=$2 AND mode=$3 AND external_account=$4',
        [t, key, mode, account],
      )
    ).rows[0],
    connection = previous?.id ?? randomUUID(),
    grant = randomUUID();
  await db.query('INSERT INTO oauth_grants(tenant_id,id,app_id,member_id,scopes) VALUES($1,$2,$3,$4,$5)', [
    t,
    grant,
    registration.id,
    m,
    partners[key].scopes,
  ]);
  await db.query(
    `INSERT INTO connector_connections(tenant_id,id,provider_key,member_id,grant_id,external_account,credential_vault_ref,mode,authorization_scopes,status)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'connected') ON CONFLICT(tenant_id,id) DO UPDATE SET member_id=EXCLUDED.member_id,grant_id=EXCLUDED.grant_id,credential_vault_ref=EXCLUDED.credential_vault_ref,authorization_scopes=EXCLUDED.authorization_scopes,status='connected'`,
    [
      t,
      connection,
      key,
      m,
      grant,
      account,
      mode === 'production' ? 'vault:partner' : 'simulator:partner',
      mode,
      partners[key].scopes,
    ],
  );
  const config =
    key === 'docusign'
      ? { businessPro: mode === 'simulator' ? i.businessPro === true : credential?.businessPro === true }
      : {};
  await db.query(
    'INSERT INTO provider_settings(tenant_id,connection_id,credential,sim_hook_key,configuration) VALUES($1,$2,$3,$4,$5) ON CONFLICT(tenant_id,connection_id) DO UPDATE SET credential=EXCLUDED.credential,sim_hook_key=EXCLUDED.sim_hook_key,configuration=EXCLUDED.configuration',
    [
      t,
      connection,
      credential ? seal(t, connection, credential) : null,
      mode === 'simulator' ? randomBytes(32) : null,
      config,
    ],
  );
  await db.query(
    'UPDATE provider_install_attempts SET consumed_at=now(),pkce_verifier=NULL WHERE tenant_id=$1 AND id=$2',
    [t, attempt],
  );
  return { id: connection, provider: key, mode, externalAccount: account };
}
export async function disconnect(db: PoolClient, c: WorkContext, key: Partner) {
  admin(db, c, true);
  const t = c.actor.tenantId,
    x = (
      await db.query(
        "SELECT id,grant_id FROM connector_connections WHERE tenant_id=$1 AND provider_key=$2 AND status<>'disconnected' FOR UPDATE",
        [t, key],
      )
    ).rows[0];
  if (!x) return { disconnected: true };
  await db.query(
    "UPDATE oauth_grants SET revoked_at=now(),revocation_reason='admin_disconnect' WHERE tenant_id=$1 AND id=$2 AND revoked_at IS NULL",
    [t, x.grant_id],
  );
  await db.query(
    "UPDATE connector_connections SET status='disconnected',credential_vault_ref=NULL WHERE tenant_id=$1 AND id=$2",
    [t, x.id],
  );
  return { disconnected: true };
}
export async function credentials(db: PoolClient, t: string, x: Installed, renew = true) {
  const { rows } = await db.query<{credential:Buffer | null; role:string}>(
    'SELECT credential,current_user AS role FROM provider_settings WHERE tenant_id=$1 AND connection_id=$2', [t, x.id],
  );
  if (!rows[0]?.credential) return forbidden('The provider credential is unavailable.');
  const current = unseal(t, x.id, rows[0].credential);
  if (!renew || !current.expiresAt || current.expiresAt > Date.now() + 60_000) return current;
  return withCredentialTransaction(t, rows[0].role, async (tokens) => {
    // The installation's business transaction holds its authorization stable.
    // Serialize rotations separately and re-read in case another request refreshed first.
    const locked = await tokens.query<{credential:Buffer | null}>(
      'SELECT credential FROM provider_settings WHERE tenant_id=$1 AND connection_id=$2 FOR UPDATE',
      [t, x.id],
    );
    if (!locked.rows[0]?.credential) return forbidden('The provider credential is unavailable.');
    const last = unseal(t, x.id, locked.rows[0].credential);
    const next = await refresh(x.provider_key, last);
    if (next !== last) {
      await tokens.query('UPDATE provider_settings SET credential=$3 WHERE tenant_id=$1 AND connection_id=$2',
        [t, x.id, seal(t, x.id, next)]);
    }
    return next;
  });
}
export async function viewProvider(db: PoolClient, c: WorkContext, key: Partner) {
  admin(db, c);
  const t = c.actor.tenantId;
  const current =
    (
      await db.query(
        `SELECT c.id,c.mode,c.status,c.external_account AS "account",c.authorization_scopes AS scopes,c.last_sync_at AS "lastSyncAt",m.display_name AS "authorizedBy",s.configuration FROM connector_connections c JOIN members m ON(m.tenant_id,m.id)=(c.tenant_id,c.member_id) LEFT JOIN provider_settings s ON(s.tenant_id,s.connection_id)=(c.tenant_id,c.id) WHERE c.tenant_id=$1 AND c.provider_key=$2 AND c.status<>'disconnected'`,
        [t, key],
      )
    ).rows[0] ?? null;
  const allow = (resource: string) => grantedScope(c.policy.grants, resource, 'read') === 'all';
  const jobs = current
    ? (
        await db.query(
          'SELECT id,operation,status,attempts,last_error_detail AS error FROM connector_jobs WHERE tenant_id=$1 AND connection_id=$2 ORDER BY run_at DESC,id LIMIT 40',
          [t, current.id],
        )
      ).rows
    : [];
  const get = async (rows: string) => (current ? (await db.query(rows, [t, current.id])).rows : []);
  return {
    provider: key,
    name: partners[key].name,
    scopes: partners[key].scopes,
    connection: current,
    jobs,
    callbackUrl: current
      ? (process.env.FSM_PUBLIC_API_ORIGIN ?? process.env.FSM_API_ORIGIN ?? 'http://127.0.0.1:4000').replace(
          /\/$/,
          '',
        ) +
        '/v1/partner-callbacks/' +
        t +
        '/' +
        key +
        '/' +
        current.id
      : null,
    measurements:
      key === 'deep_lawn' && allow('clients')
        ? await get(
            'SELECT m.id,m.property_id AS "propertyId",p.address_line AS address,m.measured_at AS "measuredAt",m.source_ref AS "sourceReference",m.lawn_sqft AS lawn,m.building_sqft AS building,m.driveway_sqft AS driveway,m.walkway_sqft AS walkway,p.revision=m.property_revision AS current FROM provider_measurement_sets m JOIN properties p ON(p.tenant_id,p.id)=(m.tenant_id,m.property_id) WHERE m.tenant_id=$1 AND m.connection_id=$2 ORDER BY m.measured_at DESC LIMIT 100',
          )
        : [],
    arrivalChoices:key==='force'&&allow('schedule')&&allow('clients')?await get("SELECT v.id AS visit,si.version::int revision,si.title,l.member_id AS member,ct.id AS contact,ct.display_name AS customer FROM provider_member_links l JOIN schedule_assignments a ON(a.tenant_id,a.member_id)=(l.tenant_id,l.member_id) JOIN schedule_items si ON(si.tenant_id,si.id)=(a.tenant_id,a.schedule_item_id) AND si.state='open' JOIN visits v ON(v.tenant_id,v.schedule_item_id)=(si.tenant_id,si.id) JOIN jobs j ON(j.tenant_id,j.id)=(v.tenant_id,v.job_id) JOIN contacts ct ON(ct.tenant_id,ct.client_id)=(j.tenant_id,j.client_id) WHERE l.tenant_id=$1 AND l.connection_id=$2 AND si.local_day BETWEEN current_date-1 AND current_date+1 AND EXISTS(SELECT FROM contact_methods cm WHERE(cm.tenant_id,cm.contact_id)=(ct.tenant_id,ct.id) AND cm.kind='phone') ORDER BY si.starts_at,ct.display_name LIMIT 120"):[],
    choices: {
      properties:
        current && (key === 'deep_lawn' || key==='eagleview'&&allow('properties')) && allow('clients')
          ? (
              await db.query(
                "SELECT id,address_line||' · '||city AS name,revision FROM properties WHERE tenant_id=$1 AND merged_into IS NULL AND country_code IN('US','CA') ORDER BY city,address_line LIMIT 250",
                [t],
              )
            ).rows
          : [],
      forms:
        current && key === 'google_local_services' && allow('requests')
          ? (
              await db.query(
                "SELECT f.id,f.name FROM booking_forms f JOIN intake_links l ON(l.tenant_id,l.form_id)=(f.tenant_id,f.id) WHERE f.tenant_id=$1 AND f.status='published' AND f.booking_type IN ('assessment','service') ORDER BY f.name",
                [t],
              )
            ).rows
          : [],
      work:
        current && ['docusign', 'deep_lawn'].includes(key)
          ? [
              ...(allow('jobs')
                ? (
                    await db.query(
                      "SELECT id,title AS name,'job' AS kind,version::int revision FROM jobs WHERE tenant_id=$1 ORDER BY created_at DESC,id LIMIT 150",
                      [t],
                    )
                  ).rows
                : []),
              ...(allow('quotes')
                ? (
                    await db.query(
                      "SELECT q.id,q.property_id AS \"propertyId\",q.quote_number||' · '||c.display_name AS name,'quote' AS kind,q.revision FROM quotes q JOIN clients c ON (c.tenant_id,c.id)=(q.tenant_id,q.client_id) WHERE q.tenant_id=$1 ORDER BY q.id DESC LIMIT 150",
                      [t],
                    )
                  ).rows
                : []),
            ]
          : [],
      members:
        current && ['gusto', 'azuga','fleetsharp','force'].includes(key)
          ? (
              await db.query(
                "SELECT id,display_name AS name FROM members WHERE tenant_id=$1 AND state='active' ORDER BY display_name,id",
                [t],
              )
            ).rows
          : [],
      periods:
        current && key === 'gusto' && allow('timesheets')
          ? (
              await db.query(
                "SELECT id,starts_on::text||' — '||ends_on::text AS name FROM pay_periods WHERE tenant_id=$1 AND status IN ('approved','paid') ORDER BY starts_on DESC LIMIT 150",
                [t],
              )
            ).rows
          : [],
    },
    envelopes:
      key === 'docusign' && allow('clients') && allow('quotes') && allow('jobs')
        ? await get(
            'SELECT id,document_kind AS kind,state,scope_revision AS revision,quote_id AS "quoteId",job_id AS "jobId",signed_artifact_ref IS NOT NULL AS "hasSignedFile" FROM partner_envelopes WHERE tenant_id=$1 AND connection_id=$2 ORDER BY completed_at DESC NULLS FIRST,id LIMIT 60',
          )
        : [],
    rules:
      key === 'docusign'
        ? await get(
            'SELECT id,trigger_topic AS topic,template_id AS "templateId",signer_role AS role,document_kind AS kind,include_work_details AS details FROM agreement_rules WHERE tenant_id=$1 AND connection_id=$2 AND active ORDER BY trigger_topic',
          )
        : [],
    positions:
      ['azuga','fleetsharp','force'].includes(key) && allow('schedule')
        ? await get(
            'SELECT DISTINCT ON(vehicle_key) vehicle_key AS vehicle,observed_at AS "observedAt",motion_state AS motion,ST_Y(point::geometry) AS latitude,ST_X(point::geometry) AS longitude,assigned_to AS "memberId" FROM fleet_positions WHERE tenant_id=$1 AND connection_id=$2 ORDER BY vehicle_key,observed_at DESC',
          )
        : [],
    links: ['gusto', 'azuga','fleetsharp','force'].includes(key)
      ? await get(
          'SELECT member_id AS "memberId",external_key AS "externalKey",external_job AS "externalJob" FROM provider_member_links WHERE tenant_id=$1 AND connection_id=$2 ORDER BY member_id',
        )
      : [],
    leads:
      ['thumbtack', 'angi', 'callrail', 'yelp'].includes(key) && allow('requests')
        ? await get(
            'SELECT id,remote_id AS "remoteId",request_id AS "requestId",candidate_ids AS candidates,lead->>\'name\' AS name FROM provider_lead_reviews WHERE tenant_id=$1 AND connection_id=$2 ORDER BY id DESC LIMIT 50',
          )
        : [],
  };
}
