import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { IdentityPrincipal } from './identity.ts';
import { verifyPassword } from './identity.ts';
import { authorize, authorizeNamed, type Grant, type TrustedPolicyContext } from '../../policy/src/index.ts';
import { memberPolicyColumns, policyFromMemberRow, type LiveRow } from './member-policy.ts';
import { checkMember, stop, uuid } from './developer-oauth.ts';
import { createSandbox } from './developer-oauth.ts';
import { decodeSource, parseImport } from './crm-file-formats.ts';
import { importClients, exportClients, type ClientImport } from './crm-files.ts';
import { listSupportGuides } from './support-guides.ts';
const digest = (s: string) => createHash('sha256').update(s).digest();
function words(v: unknown, n: number) {
  if (typeof v !== 'string' || !v.trim() || v.trim().length > n)
    stop('invalid_request', 'Enter text within the allowed length.');
  return v.trim();
}
const actions = ['preview.account', 'preview.clients', 'preview.schedule'] as const;
const queues = ['standard', 'priority', 'onboarding', 'migration', 'api_specialist'] as const;
export type SupportQueue = (typeof queues)[number];
type Case = {
  id: string;
  tenant_id: string;
  business: string;
  operator_id: string;
  operator_session: string;
  expires_at: Date;
  queue: SupportQueue;
  summary: string;
  status: string;
};
export function availability(now: Date, locale?: string | null) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/New_York',
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(now)
      .map((x) => [x.type, x.value]),
  );
  const minute = Number(parts.hour) * 60 + Number(parts.minute);
  return {
    timezone: 'America/New_York',
    hours: 'Monday–Friday, 7:00 AM–9:30 PM Eastern',
    live: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'].includes(parts.weekday) && minute >= 420 && minute < 1290,
    email:
      process.env.FSM_SUPPORT_EMAIL ??
      (process.env.NODE_ENV === 'production' ? null : 'support@fieldwork.test'),
    phone: process.env.FSM_SUPPORT_PHONE ?? null,
    channels: ['chat', 'email', 'phone', 'self_service'],
    guides: listSupportGuides(locale),
  };
}
function memberSupport(p: TrustedPolicyContext) {
  checkMember(p, 'AP-151');
}
export async function supportHome(db: PoolClient, p: TrustedPolicyContext, locale?: string | null) {
  memberSupport(p);
  const admin = ['owner', 'admin'].includes(p.principal.role ?? '');
  const c = (
    await db.query(
      `SELECT c.id,c.queue,c.channel,c.summary,c.status,c.created_at AS "createdAt",o.display_name AS specialist,c.assigned_specialist AS "specialistId"
 FROM support_cases c LEFT JOIN fsm.support_operators o ON o.identity_id=c.assigned_specialist WHERE c.tenant_id=$1 AND($2 OR c.requester_id=$3) ORDER BY c.created_at DESC LIMIT 150`,
      [p.account.id, admin, p.principal.memberId],
    )
  ).rows;
  const plan =
    p.account.subscription?.plan === 'Custom'
      ? p.account.subscription.customAgreement?.basePlan
      : p.account.subscription?.plan;
  const asyncTickets = plan === 'Solo' || plan === 'Crew';
  return {
    cases: c,
    ...availability(new Date(p.asOf), locale),
    asyncTickets,
    ...(asyncTickets && { channels: ['self_service', 'email'], live: false, phone: null, hours: null }),
    plan,
    priorityPhone: plan === 'Plus' ? (process.env.FSM_PRIORITY_PHONE ?? null) : null,
    canGrant: admin,
    canExport: p.principal.role === 'owner',
  };
}
export async function openCase(
  db: PoolClient,
  p: TrustedPolicyContext,
  i: { summary: string; queue: SupportQueue; channel: string },
) {
  if (['Solo', 'Crew'].includes(p.account.subscription?.plan ?? '') &&
      (i.queue !== 'standard' || !['email', 'self_service'].includes(i.channel)))
    stop('invalid_request', 'Open a support ticket or send an email for this plan.');
  if (!queues.includes(i.queue) || !['chat', 'email', 'phone', 'self_service'].includes(i.channel))
    stop('invalid_request', 'Choose a supported queue and channel.');
  if (i.queue === 'standard') memberSupport(p);
  else
    checkMember(
      p,
      ({ priority: 'AP-144', onboarding: 'EXT-011', migration: 'AP-143', api_specialist: 'AP-145' } as const)[
        i.queue
      ],
      true,
    );
  return (
    await db.query(
      "INSERT INTO support_cases(tenant_id,requester_id,summary,queue,channel,status) VALUES($1,$2,$3,$4,$5,'open') RETURNING id,status",
      [p.account.id, p.principal.memberId, words(i.summary, 1000), i.queue, i.channel],
    )
  ).rows[0];
}
async function memberCase(db: PoolClient, p: TrustedPolicyContext, id: string) {
  memberSupport(p);
  const r = (
    await db.query(
      'SELECT * FROM support_cases WHERE tenant_id=$1 AND id=$2 AND(requester_id=$3 OR $4) FOR UPDATE',
      [p.account.id, uuid(id), p.principal.memberId, ['owner', 'admin'].includes(p.principal.role ?? '')],
    )
  ).rows[0];
  if (!r) stop('not_found', 'Case unavailable.');
  return r;
}
export async function caseDetail(db: PoolClient, t: string, id: string) {
  const caseRow = (
    await db.query(
      'SELECT c.id,c.queue,c.channel,c.summary,c.status,c.assigned_specialist AS "specialistId",o.display_name AS specialist FROM support_cases c LEFT JOIN fsm.support_operators o ON o.identity_id=c.assigned_specialist WHERE c.tenant_id=$1 AND c.id=$2',
      [t, id],
    )
  ).rows[0];
  const messages = (
    await db.query(
      "SELECT id,body,created_at AS at,CASE WHEN member_id IS NULL THEN 'specialist' ELSE 'customer' END AS author FROM support_messages WHERE tenant_id=$1 AND case_id=$2 ORDER BY created_at,id LIMIT 500",
      [t, id],
    )
  ).rows;
  const access = (
    await db.query(
      'SELECT id,allowed_actions AS actions,expires_at AS "expiresAt",revoked_at AS "revokedAt" FROM support_grants WHERE tenant_id=$1 AND case_id=$2 ORDER BY issued_at DESC LIMIT 30',
      [t, id],
    )
  ).rows;
  const audit = (
    await db.query(
      `SELECT * FROM (SELECT e.action,e.event_time AS at,e.outcome,operator.display_name AS specialist FROM support_access_events e JOIN support_grants g ON(g.tenant_id,g.id)=(e.tenant_id,e.grant_id) JOIN fsm.support_operators operator ON operator.identity_id=e.actor_id WHERE e.tenant_id=$1 AND g.case_id=$2 UNION ALL SELECT d.action,d.happened_at,'denied',o.display_name FROM support_denials d JOIN fsm.support_operators o ON o.identity_id=d.operator_id WHERE d.tenant_id=$1 AND d.case_id=$2) events ORDER BY at DESC LIMIT 100`,
      [t, id],
    )
  ).rows;
  const training = (
    await db.query(
      'SELECT id,starts_at AS "startsAt",minutes,status,service,sandbox_id AS "sandboxId" FROM onboarding_sessions WHERE tenant_id=$1 AND case_id=$2 ORDER BY starts_at',
      [t, id],
    )
  ).rows;
  const files = (
    await db.query(
      'SELECT i.id,i.field_mapping AS mapping,i.staged_count AS staged,i.rejected_count AS rejected,i.completed_at AS "completedAt",f.format,f.validation_error AS error FROM assisted_imports i JOIN support_import_files f ON(f.tenant_id,f.import_id)=(i.tenant_id,i.id) WHERE i.tenant_id=$1 AND i.case_id=$2 ORDER BY i.id',
      [t, id],
    )
  ).rows;
  return { ...caseRow, messages, access, audit, training, files };
}
export async function staffCase(db: PoolClient, p: TrustedPolicyContext, id: string) {
  await memberCase(db, p, id);
  return caseDetail(db, p.account.id, id);
}
export async function comment(
  db: PoolClient,
  t: string,
  id: string,
  body: string,
  actor: { member?: string; operator?: string },
) {
  const r = await db.query(
    "INSERT INTO support_messages(tenant_id,case_id,member_id,operator_id,body) SELECT $1,c.id,$3,$4,$5 FROM support_cases c WHERE c.tenant_id=$1 AND c.id=$2 AND c.status<>'closed' RETURNING id",
    [t, id, actor.member ?? null, actor.operator ?? null, words(body, 6000)],
  );
  if (!r.rowCount) stop('conflict', 'This case is closed.');
  return r.rows[0];
}
export async function staffComment(db: PoolClient, p: TrustedPolicyContext, id: string, body: string) {
  await memberCase(db, p, id);
  return comment(db, p.account.id, id, body, { member: p.principal.memberId });
}
export async function grantPreview(
  db: PoolClient,
  p: TrustedPolicyContext,
  i: { caseId: string; actions: string[]; minutes: number },
) {
  const c = await memberCase(db, p, i.caseId);
  checkMember(p, 'AP-152', true);
  if (
    !c.assigned_specialist ||
    c.status === 'closed' ||
    !i.actions?.length ||
    i.actions.some((a) => !(actions as readonly string[]).includes(a)) ||
    new Set(i.actions).size !== i.actions.length ||
    !Number.isInteger(i.minutes) ||
    i.minutes < 1 ||
    i.minutes > 120
  )
    stop('invalid_request', 'Select a currently assigned case, read-only sections and 1–120 minutes.');
  await db.query(
    'UPDATE support_grants SET revoked_at=now() WHERE tenant_id=$1 AND case_id=$2 AND revoked_at IS NULL',
    [p.account.id, c.id],
  );
  return (
    await db.query(
      'INSERT INTO support_grants(tenant_id,case_id,authorized_by,specialist_id,allowed_actions,issued_at,expires_at) VALUES($1,$2,$3,$4,$5,clock_timestamp(),clock_timestamp()+make_interval(mins=>$6)) RETURNING id,expires_at AS "expiresAt"',
      [p.account.id, c.id, p.principal.memberId, c.assigned_specialist, i.actions, i.minutes],
    )
  ).rows[0];
}
export async function revokePreview(db: PoolClient, p: TrustedPolicyContext, caseId: string) {
  await memberCase(db, p, caseId);
  checkMember(p, 'AP-152', true);
  return !!(
    await db.query(
      'UPDATE support_grants SET revoked_at=clock_timestamp() WHERE tenant_id=$1 AND case_id=$2 AND revoked_at IS NULL',
      [p.account.id, caseId],
    )
  ).rowCount;
}
export async function scheduleTraining(
  db: PoolClient,
  p: TrustedPolicyContext,
  i: { caseId: string; startsAt: string; minutes: number },
) {
  const c = await memberCase(db, p, i.caseId),
    plan =
      p.account.subscription?.plan === 'Custom'
        ? p.account.subscription.customAgreement?.basePlan
        : p.account.subscription?.plan;
  const tour = c.queue === 'api_specialist';
  checkMember(p, tour ? 'AP-145' : plan === 'Plus' ? 'AP-142' : 'EXT-011', true);
  if (
    (!tour && c.queue !== 'onboarding') ||
    c.status === 'closed' ||
    !c.assigned_specialist ||
    !Number.isInteger(i.minutes) ||
    i.minutes < 15 ||
    i.minutes > 180 ||
    !Number.isFinite(Date.parse(i.startsAt)) ||
    Date.parse(i.startsAt) <= Date.parse(p.asOf)
  )
    stop(
      'invalid_request',
      'Choose a future 15–180 minute appointment on an assigned onboarding or specialist case.',
    );
  const spent = (
    await db.query(
      "SELECT count(*)::int AS used,coalesce(sum(minutes),0)::int AS elapsed FROM onboarding_sessions WHERE tenant_id=$1 AND service='training' AND status<>'canceled'",
      [p.account.id],
    )
  ).rows[0];
  const allowance = plan === 'Plus' ? Infinity : plan === 'Grow' ? 3 : plan === 'Connect' ? 2 : 0;
  if (!tour && (spent.used >= allowance || spent.elapsed + i.minutes > allowance * 60))
    stop('forbidden', 'This subscription’s onboarding allowance is fully allocated.');
  const r = (
    await db.query(
      "INSERT INTO onboarding_sessions(tenant_id,case_id,specialist_id,starts_at,minutes,service,status,booked_by) VALUES($1,$2,$3,$4,$5,$6,'scheduled',$7) RETURNING id",
      [
        p.account.id,
        c.id,
        c.assigned_specialist,
        i.startsAt,
        i.minutes,
        tour ? 'api_tour' : 'training',
        p.principal.memberId,
      ],
    )
  ).rows[0];
  return r;
}
export async function tourSandbox(
  db: PoolClient,
  p: TrustedPolicyContext,
  actor: IdentityPrincipal,
  caseId: string,
  sessionId: string,
) {
  const c = await memberCase(db, p, caseId);
  checkMember(p, 'AP-145', true);
  const s = (
    await db.query(
      "SELECT id FROM onboarding_sessions WHERE tenant_id=$1 AND id=$2 AND case_id=$3 AND service='api_tour' AND status='completed' AND booked_by=$4",
      [p.account.id, uuid(sessionId), c.id, actor.memberId],
    )
  ).rows[0];
  if (!s) stop('not_found', 'Completed tour unavailable.');
  const sandbox = await createSandbox(db, p, actor);
  await db.query('UPDATE onboarding_sessions SET sandbox_id=$3 WHERE tenant_id=$1 AND id=$2', [
    p.account.id,
    s.id,
    sandbox.id,
  ]);
  return sandbox;
}
type Assisted = {
  caseId: string;
  format: ClientImport['format'];
  contentBase64: string;
  mapping?: ClientImport['mapping'];
};
function inspectImport(bytes: Buffer, format: Assisted['format'], mapping: ClientImport['mapping']) {
  try {
    const rows = parseImport(bytes, format, mapping);
    let rejected = 0;
    for (const r of rows) if (!r.displayName?.trim()) rejected++;
    return {
      staged: rows.length - rejected,
      rejected,
      error: rejected ? 'A customer name is missing.' : rows.length ? null : 'The file has no records.',
    };
  } catch (e) {
    return {
      staged: 0,
      rejected: 1,
      error: (e instanceof Error ? e.message : 'Unusable mapping or source file.').slice(0, 400),
    };
  }
}
export async function stageAssisted(db: PoolClient, p: TrustedPolicyContext, i: Assisted) {
  const c = await memberCase(db, p, i.caseId);
  checkMember(p, 'AP-143', true);
  if (c.queue !== 'migration' || c.status === 'closed') stop('conflict', 'Open a migration case.');
  const source = decodeSource(i.contentBase64),
    mapping = i.mapping ?? [],
    v = inspectImport(source, i.format, mapping),
    id = randomUUID();
  await db.query(
    'INSERT INTO assisted_imports(tenant_id,id,case_id,source_artifact_ref,field_mapping,staged_count,rejected_count) VALUES($1,$2,$3,$4,$5,$6,$7)',
    [p.account.id, id, c.id, 'case:' + id, JSON.stringify(mapping), v.staged, v.rejected],
  );
  await db.query(
    'INSERT INTO support_import_files(tenant_id,import_id,format,content,validation_error) VALUES($1,$2,$3,$4,$5)',
    [p.account.id, id, i.format, source, v.error],
  );
  return { id, ...v };
}
export async function mapAssisted(
  db: PoolClient,
  t: string,
  c: string,
  id: string,
  mapping: NonNullable<ClientImport['mapping']>,
) {
  const f = (
    await db.query(
      'SELECT f.content,f.format FROM support_import_files f JOIN assisted_imports i ON(i.tenant_id,i.id)=(f.tenant_id,f.import_id) WHERE i.tenant_id=$1 AND i.case_id=$2 AND i.id=$3 AND i.completed_at IS NULL FOR UPDATE OF i',
      [t, c, uuid(id)],
    )
  ).rows[0];
  if (!f) stop('not_found', 'Staged import unavailable.');
  const v = inspectImport(f.content, f.format, mapping);
  await db.query(
    'UPDATE assisted_imports SET field_mapping=$3,staged_count=$4,rejected_count=$5 WHERE tenant_id=$1 AND id=$2',
    [t, id, JSON.stringify(mapping), v.staged, v.rejected],
  );
  await db.query('UPDATE support_import_files SET validation_error=$3 WHERE tenant_id=$1 AND import_id=$2', [
    t,
    id,
    v.error,
  ]);
  return v;
}
export async function applyAssisted(
  db: PoolClient,
  p: TrustedPolicyContext,
  actor: IdentityPrincipal,
  c: string,
  id: string,
) {
  const row = await memberCase(db, p, c);
  checkMember(p, 'AP-143', true);
  if (row.status === 'closed') stop('conflict', 'This case is closed.');
  const i = (
    await db.query(
      'SELECT i.field_mapping,f.content,f.format,f.validation_error FROM assisted_imports i JOIN support_import_files f ON(f.tenant_id,f.import_id)=(i.tenant_id,i.id) WHERE i.tenant_id=$1 AND i.case_id=$2 AND i.id=$3 FOR UPDATE OF i',
      [p.account.id, c, uuid(id)],
    )
  ).rows[0];
  if (!i || i.validation_error)
    stop('invalid_request', 'Resolve the rejected source or mapping before approval.');
  const result = await importClients(db, actor, {
    requestId: id,
    format: i.format,
    contentBase64: i.content.toString('base64'),
    mapping: i.field_mapping,
  });
  await db.query(
    'UPDATE assisted_imports SET approved_by=coalesce(approved_by,$3),completed_at=coalesce(completed_at,now()) WHERE tenant_id=$1 AND id=$2',
    [p.account.id, id, actor.memberId],
  );
  return result;
}
export async function ownerExport(
  db: PoolClient,
  p: TrustedPolicyContext,
  actor: IdentityPrincipal,
  i: { caseId: string; requestId: string; format: 'vcard' | 'csv' },
) {
  await memberCase(db, p, i.caseId);
  if (actor.roleKey !== 'owner') stop('forbidden', 'An account owner must authorize this data export.');
  const result = await exportClients(db, actor, { requestId: uuid(i.requestId), format: i.format });
  await db.query(
    'INSERT INTO support_export_receipts(tenant_id,id,case_id,member_id,transfer_id) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING',
    [p.account.id, i.requestId, i.caseId, actor.memberId, result.transferId],
  );
  return result;
}

export async function loginOperator(identity: Pool, i: { email: string; password: string }) {
  const email = words(i.email, 254).toLowerCase(),
    r = (
      await identity.query(
        'SELECT o.identity_id,i.password_hash FROM fsm.support_operators o JOIN identities i ON i.id=o.identity_id WHERE o.active AND i.email=$1',
        [email],
      )
    ).rows[0];
  if (!(await verifyPassword(i.password, r?.password_hash ?? null)) || !r)
    stop('invalid_token', 'Support sign-in failed.');
  const accessToken = randomBytes(32).toString('base64url'),
    s = (
      await identity.query(
        "INSERT INTO fsm.support_sessions(operator_id,token_digest,expires_at) SELECT identity_id,$2,now()+interval '4 hours' FROM fsm.support_operators WHERE identity_id=$1 AND active RETURNING expires_at",
        [r.identity_id, digest(accessToken)],
      )
    ).rows[0];
  if (!s) stop('invalid_token', 'Support sign-in failed.');
  return { accessToken, expiresAt: s.expires_at.toISOString() };
}
export const operatorDigest = (raw: string) =>
  /^[\w-]{43}$/.test(raw) ? digest(raw) : stop('invalid_token', 'Support sign-in required.');
export async function requireOperatorSession(identity: Pool, bearer: string) {
  const h = operatorDigest(bearer);
  if (
    !(
      await identity.query(
        'SELECT FROM fsm.support_sessions s JOIN fsm.support_operators o ON o.identity_id=s.operator_id WHERE s.token_digest=$1 AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp() AND o.active',
        [h],
      )
    ).rowCount
  )
    stop('invalid_token', 'Support sign-in required.');
  return h;
}
export async function operatorCases(identity: Pool, bearer: string, page: { limit?: string; before?: string; beforeId?: string } = {}) {
  const h = await requireOperatorSession(identity, bearer);
  const limit = page.limit === undefined ? 500 : Number(page.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 500 ||
      (page.before === undefined) !== (page.beforeId === undefined) ||
      (page.before !== undefined && (page.before.length > 64 || !Number.isFinite(Date.parse(page.before)))))
    stop('invalid_request', 'Invalid case list page.');
  return (await identity.query<Case & {sort_time:string}>(
    'SELECT * FROM fsm.support_case_page($1,NULL,$2,$3,$4)',
    [h, page.before ?? null, page.beforeId === undefined ? null : uuid(page.beforeId), limit],
  )).rows;
}
async function operatorPolicy(db: PoolClient, c: Case, feature: string, operation: 'read' | 'write') {
  const live = (
    await db.query<LiveRow>(
      `
    SELECT statement_timestamp() AS "asOf", $3::timestamptz AS "expiresAt", ${memberPolicyColumns}
      FROM support_cases sc JOIN tenants t ON t.id=sc.tenant_id
      JOIN members m ON (m.tenant_id,m.id)=(t.id,sc.requester_id)
      WHERE sc.tenant_id=$1 AND sc.id=$2
  `,
      [c.tenant_id, c.id, c.expires_at],
    )
  ).rows[0];
  if (!live) stop('not_found', 'Assigned case unavailable.');
  const ctx = policyFromMemberRow(
    live,
    c.tenant_id,
    c.operator_id,
    'authenticated_service',
    operation === 'write',
  );
  const grants = (
    await db.query<Grant>(
      "SELECT capability resource,action,'all' scope,'allow' effect FROM principal_capabilities WHERE principal='support_operator'",
    )
  ).rows;
  const expiresAt = c.expires_at.toISOString();
  const decision = authorize(
    {
      ...ctx,
      grants,
      principal: {
        kind: 'support_operator',
        id: c.operator_id,
        tenantId: c.tenant_id,
        active: true,
        expiresAt,
        targetIds: [c.id],
        featureScopes: [feature],
      },
      evidence: {
        ...ctx.evidence,
        delegated: {
          tenantId: c.tenant_id,
          targetId: c.id,
          purpose: 'support_case',
          expiresAt,
          active: true,
        },
      },
    },
    {
      featureId: feature,
      operation,
      surface: 'api',
      target: { id: c.id, tenantId: c.tenant_id, ownerId: c.operator_id },
    },
  );
  if (!decision.allowed)
    stop(
      'forbidden',
      'This support action is unavailable under the current subscription or specialist grant.',
    );
}
export async function withOperator<R>(
  app: Pool,
  bearer: string,
  caseId: string,
  work: (db: PoolClient, c: Case) => Promise<R>,
) {
  const h = operatorDigest(bearer),
    db = await app.connect();
  try {
    await db.query('BEGIN');
    const first = (
      await db.query<Case>('SELECT * FROM fsm.support_case_page($1,$2,NULL,NULL,1)', [h, uuid(caseId)])
    ).rows[0];
    if (!first) stop('not_found', 'Assigned case unavailable.');
    await db.query("SELECT set_config('fsm.tenant_id',$1,true)", [first.tenant_id]);
    await db.query('SELECT FROM tenants WHERE id=$1 FOR SHARE', [first.tenant_id]);
    await db.query('SELECT FROM support_cases WHERE tenant_id=$1 AND id=$2 FOR UPDATE', [
      first.tenant_id,
      first.id,
    ]);
    const c = (
      await db.query<Case>('SELECT * FROM fsm.support_case_page($1,$2,NULL,NULL,1)', [h, first.id])
    ).rows[0];
    if (!c) stop('not_found', 'Assigned case unavailable.');
    await operatorPolicy(db, c, 'AP-151', 'read');
    const r = await work(db, c);
    await db.query('COMMIT');
    return r;
  } catch (e) {
    await db.query('ROLLBACK');
    throw e;
  } finally {
    db.release();
  }
}
async function denial(db: PoolClient, c: Case, action: string, reason: string) {
  await db.query(
    'INSERT INTO support_denials(tenant_id,case_id,operator_id,action,reason) VALUES($1,$2,$3,$4,$5)',
    [c.tenant_id, c.id, c.operator_id, action, reason],
  );
  return { denied: true as const };
}
async function activeGrant(db: PoolClient, c: Case, grant: string) {
  return (
    await db.query(
      `SELECT g.id,g.allowed_actions,g.expires_at FROM support_grants g JOIN members m ON(m.tenant_id,m.id)=(g.tenant_id,g.authorized_by) WHERE g.tenant_id=$1 AND g.id=$2 AND g.case_id=$3 AND g.specialist_id=$4 AND m.state='active' AND m.role_key IN('owner','admin') AND g.revoked_at IS NULL AND g.issued_at<=clock_timestamp() AND g.expires_at>clock_timestamp() AND NOT EXISTS(SELECT FROM member_permissions p WHERE(p.tenant_id,p.member_id)=(m.tenant_id,m.id) AND ((p.capability='support' AND p.action='authorize') OR(p.capability='settings' AND p.action='configure')) AND p.effect='deny') FOR SHARE OF g,m`,
      [c.tenant_id, uuid(grant), c.id, c.operator_id],
    )
  ).rows[0];
}
export async function openPreview(db: PoolClient, c: Case, grantId: string) {
  const g = await activeGrant(db, c, grantId);
  if (!g || c.status === 'closed') return denial(db, c, 'preview.start', 'no_current_consent');
  const token = randomBytes(32).toString('base64url'),
    p = (
      await db.query(
        "INSERT INTO support_previews(tenant_id,grant_id,operator_session,token_digest,expires_at) VALUES($1,$2,$3,$4,least($5::timestamptz,$6::timestamptz,clock_timestamp()+interval '15 minutes')) RETURNING expires_at",
        [c.tenant_id, g.id, c.operator_session, digest(token), g.expires_at, c.expires_at],
      )
    ).rows[0];
  return { token, expiresAt: p.expires_at.toISOString(), sections: g.allowed_actions };
}
export async function previewSection(db: PoolClient, c: Case, token: string, action: string) {
  if (!(actions as readonly string[]).includes(action))
    return denial(db, c, 'preview.invalid', 'action_unavailable');
  const row = (
    await db.query(
      'SELECT grant_id FROM support_previews WHERE tenant_id=$1 AND operator_session=$2 AND token_digest=$3 AND expires_at>clock_timestamp()',
      [c.tenant_id, c.operator_session, digest(token)],
    )
  ).rows[0];
  const g = row ? await activeGrant(db, c, row.grant_id) : null;
  if (c.status === 'closed' || !g || !g.allowed_actions.includes(action))
    return denial(db, c, action, 'no_current_consent');
  const t = c.tenant_id;
  let records;
  if (action === 'preview.account')
    records = (
      await db.query('SELECT display_name AS name,timezone,country,currency FROM tenants WHERE id=$1', [t])
    ).rows;
  else if (action === 'preview.clients')
    records = (
      await db.query(
        'SELECT id,display_name AS name,lifecycle AS status FROM clients WHERE tenant_id=$1 AND archived_at IS NULL AND merged_into IS NULL ORDER BY display_name,id LIMIT 30',
        [t],
      )
    ).rows;
  else
    records = (
      await db.query(
        'SELECT id,title AS name,kind,state AS status,local_day::text AS day FROM schedule_items WHERE tenant_id=$1 AND local_day BETWEEN current_date AND current_date+7 ORDER BY local_day,id LIMIT 50',
        [t],
      )
    ).rows;
  await db.query(
    "INSERT INTO support_access_events(tenant_id,grant_id,actor_id,action,subject_type,subject_id,outcome) VALUES($1,$2,$3,$4,'support_case',$5,'allowed')",
    [t, g.id, c.operator_id, action, c.id],
  );
  return { section: action, readOnly: true, records };
}
export async function operatorAction(
  db: PoolClient,
  c: Case,
  operation: string,
  i: {
    body?: string;
    grantId?: string;
    section?: string;
    previewToken?: string;
    importId?: string;
    mapping?: ClientImport['mapping'];
    sessionId?: string;
    status?: string;
  },
) {
  if (operation === 'preview/start') return openPreview(db, c, uuid(i.grantId ?? ''));
  if (operation === 'preview/read') return previewSection(db, c, i.previewToken ?? '', i.section ?? '');
  if (operation === 'message')
    return comment(db, c.tenant_id, c.id, words(i.body, 6000), { operator: c.operator_id });
  if (operation === 'close' && c.status === 'closed') return { status: 'closed' };
  if (c.status === 'closed') stop('conflict', 'This case is closed.');
  if (operation === 'map-import' && c.queue === 'migration') {
    await operatorPolicy(db, c, 'AP-143', 'write');
    return mapAssisted(db, c.tenant_id, c.id, uuid(i.importId ?? ''), i.mapping ?? []);
  }
  if (
    operation === 'training' &&
    ['api_specialist', 'onboarding'].includes(c.queue) &&
    ['completed', 'canceled'].includes(i.status ?? '')
  ) {
    await operatorPolicy(db, c, c.queue === 'api_specialist' ? 'AP-145' : 'EXT-011', 'write');
    const r = await db.query(
      "UPDATE onboarding_sessions SET status=$3 WHERE tenant_id=$1 AND id=$2 AND case_id=$4 AND specialist_id=$5 AND status='scheduled' RETURNING id,status",
      [c.tenant_id, uuid(i.sessionId ?? ''), i.status, c.id, c.operator_id],
    );
    if (!r.rowCount) stop('not_found', 'Training session unavailable.');
    return r.rows[0];
  }
  if (operation === 'close') {
    await db.query("UPDATE support_cases SET status='closed' WHERE tenant_id=$1 AND id=$2", [
      c.tenant_id,
      c.id,
    ]);
    await db.query(
      "UPDATE onboarding_sessions SET status='canceled' WHERE tenant_id=$1 AND case_id=$2 AND status='scheduled'",
      [c.tenant_id, c.id],
    );
    await db.query(
      'UPDATE support_grants SET revoked_at=clock_timestamp() WHERE tenant_id=$1 AND case_id=$2 AND revoked_at IS NULL',
      [c.tenant_id, c.id],
    );
    return { status: 'closed' };
  }
  return denial(db, c, 'operator.invalid', 'action_unavailable');
}
