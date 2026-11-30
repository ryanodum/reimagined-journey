import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import PDFDocument from 'pdfkit';
import { formatMinor } from './quote-pdf.ts';
import { authorize, authorizeNamed, grantedScope } from '../../policy/src/index.ts';
import type { Scope, TrustedPolicyContext } from '../../policy/src/types.ts';
import type { IdentityPrincipal } from './identity.ts';
import { clientPolicyTarget } from './crm.ts';
import {
  schedule,
  dispatchResources,
  dayValue,
  uuid,
  target,
  withCurrentCrews,
  deny,
  invalid,
  conflict,
  missing,
  type DispatchItem,
} from './dispatch-read.ts';

export const calendarKinds = ['visit', 'assessment', 'task', 'event', 'reminder'] as const;
export type CalendarKind = (typeof calendarKinds)[number];
export type CalendarLayout = 'month' | 'week' | 'day' | 'map';
export interface Preferences {
  layout: CalendarLayout;
  workKinds: string[];
  visibleMembers: string[];
  colorRules: Record<string, string>;
  revision: number;
}
const layouts = ['month', 'week', 'day', 'map'];
const scopes: Scope[] = ['own', 'assigned', 'crew', 'all'];
function chooseKinds(values: string[], allowEmpty = false) {
  if (
    !Array.isArray(values) ||
    (!allowEmpty && !values.length) ||
    values.some((v) => !calendarKinds.includes(v as CalendarKind)) ||
    new Set(values).size !== values.length
  )
    invalid('Choose distinct supported appointment types.');
  return calendarKinds.filter((k) => values.includes(k));
}
function own(p: TrustedPolicyContext) {
  return { id: p.principal.memberId!, ownerId: p.principal.memberId!, tenantId: p.account.id };
}
function grant(p: TrustedPolicyContext, id: string, write = false, name?: string) {
  const request = {
    surface: 'api' as const,
    operation: write ? ('write' as const) : ('read' as const),
    featureId: id,
    target: id === 'OPS041' || name ? own(p) : target(p),
  };
  const d = name ? authorizeNamed(p, name, request) : authorize(p, request);
  if (!d.allowed) deny();
  return d;
}
const prefCols =
  'layout,work_kinds AS "workKinds",visible_members AS "visibleMembers",color_rules AS "colorRules",revision';
export async function preferences(db: PoolClient, p: TrustedPolicyContext): Promise<Preferences> {
  grant(p, 'OPS041', false, 'readCalendarPreferences');
  return (
    (
      await db.query<Preferences>(
        'SELECT ' + prefCols + ' FROM calendar_preferences WHERE tenant_id=$1 AND member_id=$2',
        [p.account.id, p.principal.memberId],
      )
    ).rows[0] ?? {
      layout: 'week',
      workKinds: [...calendarKinds],
      visibleMembers: [],
      colorRules: {},
      revision: 0,
    }
  );
}
export type PreferenceInput = {
  layout: CalendarLayout;
  workKinds: string[];
  visibleMembers: string[];
  colors: { key: string; color: string }[];
  expectedRevision: number;
};
export async function savePreferences(db: PoolClient, p: TrustedPolicyContext, input: PreferenceInput) {
  grant(p, 'OPS041', true);
  if (
    !layouts.includes(input.layout) ||
    !Number.isSafeInteger(input.expectedRevision) ||
    input.expectedRevision < 0
  )
    invalid('Choose a supported layout and current revision.');
  const kinds = chooseKinds(input.workKinds, true),
    resources = await dispatchResources(db, p);
  if (!Array.isArray(input.visibleMembers) || !Array.isArray(input.colors))
    invalid('Supply team filters and colors.');
  const visible = input.visibleMembers.map(uuid).sort(),
    allowed = new Set(resources.members.map((m) => m.id));
  if (new Set(visible).size !== visible.length || visible.some((m) => !allowed.has(m)))
    invalid('Choose people from your visible schedule.');
  const colors: Record<string, string> = {};
  for (const { key, color } of input.colors) {
    if (
      !(
        calendarKinds.includes(key as CalendarKind) ||
        (key.startsWith('member:') && allowed.has(key.slice(7)))
      ) ||
      !/^#[a-f\d]{6}$/i.test(color) ||
      Object.hasOwn(colors, key)
    )
      invalid('Choose a valid work type or team color.');
    colors[key] = color.toLowerCase();
  }
  const t = p.account.id,
    m = p.principal.memberId;
  const previous = await db.query<Preferences>(
    `SELECT ${prefCols} FROM calendar_preferences WHERE tenant_id=$1 AND member_id=$2 FOR UPDATE`,
    [t, m],
  );
  const old = previous.rows[0];
  const revision = old?.revision ?? 0;
  if (revision !== input.expectedRevision) {
    if (
      old &&
      revision === input.expectedRevision + 1 &&
      old.layout === input.layout &&
      JSON.stringify(old.visibleMembers) === JSON.stringify(visible) &&
      JSON.stringify(old.workKinds) === JSON.stringify(kinds) &&
      Object.keys(old.colorRules).length === Object.keys(colors).length &&
      Object.entries(colors).every(([key, v]) => old.colorRules[key] === v)
    )
      return old;
    conflict('The calendar preferences changed. Reload before saving.');
  }
  return (
    await db.query<Preferences>(
      `INSERT INTO calendar_preferences(tenant_id,member_id,layout,work_kinds,visible_members,color_rules)
 VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(tenant_id,member_id) DO UPDATE SET layout=excluded.layout,work_kinds=excluded.work_kinds,
 visible_members=excluded.visible_members,color_rules=excluded.color_rules,revision=calendar_preferences.revision+1 RETURNING ${prefCols}`,
      [t, m, input.layout, kinds, visible, colors],
    )
  ).rows[0];
}

export interface Feed {
  id: string;
  memberId: string;
  kinds: string[];
  provider: 'google' | 'apple' | 'outlook' | 'generic';
  audience: 'mine' | 'permitted';
  scopeCeiling: Scope;
  createdAt: Date;
  revokedAt: Date | null;
}
const feedCols =
  'id,member_id AS "memberId",kinds,provider,audience,scope_ceiling AS "scopeCeiling",created_at AS "createdAt",revoked_at AS "revokedAt"';
export async function feedList(db: PoolClient, p: TrustedPolicyContext) {
  grant(p, 'OPS052');
  return (
    await db.query<Feed>(
      'SELECT ' +
        feedCols +
        ' FROM calendar_feeds WHERE tenant_id=$1 AND member_id=$2 ORDER BY created_at DESC,id',
      [p.account.id, p.principal.memberId],
    )
  ).rows;
}
export function feedDigest(secret: string) {
  return createHash('sha256').update(secret).digest();
}
export async function issueFeed(
  db: PoolClient,
  p: TrustedPolicyContext,
  actor: IdentityPrincipal,
  input: { commandId: string; kinds: string[]; provider: Feed['provider']; audience: Feed['audience'] },
) {
  const d = grant(p, 'OPS052', true, 'issueCalendarFeed'),
    kinds = chooseKinds(input.kinds);
  if (
    !['generic', 'apple', 'google', 'outlook'].includes(input.provider) ||
    !['mine', 'permitted'].includes(input.audience)
  )
    invalid('Choose a calendar provider and audience.');
  const t = p.account.id,
    m = p.principal.memberId,
    cmd = uuid(input.commandId);
  const prev = (
    await db.query<Feed>(
      'SELECT ' +
        feedCols +
        ' FROM calendar_feeds WHERE tenant_id=$1 AND member_id=$2 AND creation_command=$3 FOR UPDATE',
      [t, m, cmd],
    )
  ).rows[0];
  if (
    prev &&
    (prev.revokedAt ||
      prev.provider !== input.provider ||
      prev.audience !== input.audience ||
      JSON.stringify(prev.kinds) !== JSON.stringify(kinds))
  )
    conflict('Use a new command ID for a different subscription.');
  const secret = (
    await db.query<{ token: string }>('SELECT fsm.calendar_signing_token($1,$2,$3,$4) AS token', [
      t,
      m,
      actor.sessionId,
      cmd,
    ])
  ).rows[0].token;
  const feed =
    prev ??
    (
      await db.query<Feed>(
        'INSERT INTO calendar_feeds(tenant_id,member_id,token_hash,kinds,provider,audience,scope_ceiling,creation_command) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING ' +
          feedCols,
        [t, m, feedDigest(secret), kinds, input.provider, input.audience, d.scope, cmd],
      )
    ).rows[0];
  return { feed, path: '/calendar/feed/' + t + '/' + feed.id + '/' + secret + '.ics' };
}
export async function revokeFeed(db: PoolClient, p: TrustedPolicyContext, id: string) {
  grant(p, 'OPS052', true, 'revokeCalendarFeed');
  const row = (
    await db.query<Feed>(
      'UPDATE calendar_feeds SET revoked_at=COALESCE(revoked_at,statement_timestamp()) WHERE tenant_id=$1 AND member_id=$2 AND id=$3 RETURNING ' +
        feedCols,
      [p.account.id, p.principal.memberId, uuid(id)],
    )
  ).rows[0];
  if (!row) missing();
  return row;
}
function addDays(day: string, n: number) {
  return new Date(Date.parse(day + 'T00:00:00Z') + 86400000 * n).toISOString().slice(0, 10);
}
function textIcal(value: string) {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/\r\n|\r|\n/g, '\\n')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
}
function fold(line: string) {
  const parts: string[] = [];
  let current = '',
    bytes = 0;
  for (const ch of line) {
    const n = Buffer.byteLength(ch);
    if (bytes + n > 75) {
      parts.push(current);
      current = ' ';
      bytes = 1;
    }
    current += ch;
    bytes += n;
  }
  return [...parts, current].join('\r\n');
}
const stamp = (utc: string) =>
  new Date(utc)
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}Z$/, 'Z');
export async function feedContent(db: PoolClient, p: TrustedPolicyContext, feed: Feed, day: string) {
  const scope = grant(p, 'OPS052').scope;
  const ceiling = scopes[Math.min(scopes.indexOf(scope), scopes.indexOf(feed.scopeCeiling))];
  if (!ceiling) deny();
  // Feed access cannot cross the persisted publication ceiling, even if its owner is later promoted.
  const reader = {
    ...p,
    grants: [
      {
        resource: 'schedule',
        action: 'read',
        scope: ceiling,
        effect: 'allow' as const,
        source: 'override' as const,
      },
    ],
  };
  const selected = await schedule(
    db,
    reader,
    {
      fromDay: addDays(day, -14),
      toDay: addDays(day, 140),
      memberId: feed.audience === 'mine' ? feed.memberId : null,
    },
    { kinds: feed.kinds, google: feed.provider === 'google' },
  );
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Fieldwork//Schedule//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
  ];
  for (const item of selected) {
    lines.push(
      'BEGIN:VEVENT',
      'UID:' + item.id + '@fieldwork.schedule',
      'DTSTAMP:' + stamp(feed.createdAt.toISOString()),
      'SEQUENCE:' + item.version,
      'CLASS:PRIVATE',
      'SUMMARY:' + textIcal(item.title),
    );
    if (item.startsAt && item.endsAt)
      lines.push('DTSTART:' + stamp(item.startsAt), 'DTEND:' + stamp(item.endsAt));
    else
      lines.push(
        'DTSTART;VALUE=DATE:' + item.day!.replaceAll('-', ''),
        'DTEND;VALUE=DATE:' + addDays(item.day!, 1).replaceAll('-', ''),
      );
    lines.push(
      'CATEGORIES:' + textIcal(item.kind.toUpperCase()),
      'STATUS:' + (item.state === 'cancelled' ? 'CANCELLED' : 'CONFIRMED'),
      'END:VEVENT',
    );
  }
  lines.push('END:VCALENDAR');
  return lines.map(fold).join('\r\n') + '\r\n';
}

interface JobDetails {
  itemId: string;
  jobId: string;
  clientId: string;
  name: string;
  number: string;
  instructions: string;
  currency: string;
  amount: string | null;
  position: number | null;
}
function within(scope: Scope | undefined, p: TrustedPolicyContext, item: DispatchItem) {
  if (scope === 'all') return true;
  if (!scope) return false;
  const own = item.memberIds.includes(p.principal.memberId!) || item.ownerId === p.principal.memberId;
  return own || (scope === 'crew' && item.crewIds.some((k) => p.principal.crewIds?.includes(k)));
}
export interface SheetInput {
  day: string;
  memberId?: string | null;
  crewId?: string | null;
}
export async function daySheet(
  db: PoolClient,
  policy: TrustedPolicyContext,
  input: SheetInput,
  actor: IdentityPrincipal,
) {
  const p = await withCurrentCrews(db, policy);
  grant(p, 'OPS053');
  const day = dayValue(input.day),
    t = p.account.id,
    resources = await dispatchResources(db, p);
  if (input.memberId && !resources.members.some((m) => m.id === uuid(input.memberId))) deny();
  if (input.crewId && !resources.crews.some((c) => c.id === uuid(input.crewId))) deny();
  const items = await schedule(db, p, {
    fromDay: day,
    toDay: day,
    memberId: input.memberId,
    crewId: input.crewId,
  });
  const ids = items.map((s) => s.id);
  const detail = (
    await db.query<JobDetails>(
      `SELECT v.schedule_item_id AS "itemId",j.id AS "jobId",j.client_id AS "clientId",
  c.display_name AS name,j.job_number::text AS number,COALESCE(v.instruction_override,j.instructions,'') AS instructions,j.currency,
  (SELECT sum(round(l.quantity*l.unit_price_minor))::text FROM job_lines l WHERE l.tenant_id=j.tenant_id AND l.job_id=j.id) AS amount,
  (SELECT min(ds.position) FROM dispatch_stops ds JOIN dispatch_routes r ON(r.tenant_id,r.id)=(ds.tenant_id,ds.route_id)
   WHERE ds.tenant_id=v.tenant_id AND ds.visit_id=v.id AND r.route_day=$3::date AND ($4::uuid IS NULL OR r.member_id=$4)
    AND ($5::uuid IS NULL OR EXISTS (
      SELECT 1 FROM schedule_assignments assigned LEFT JOIN fsm.current_crew_memberships cm
        ON (cm.tenant_id,cm.member_id)=(assigned.tenant_id,assigned.member_id)
      WHERE assigned.tenant_id=v.tenant_id AND assigned.schedule_item_id=v.schedule_item_id
        AND assigned.member_id=r.member_id AND (assigned.source_crew_id=$5 OR (assigned.source_crew_id IS NULL AND cm.crew_id=$5))
    ))) AS position
  FROM visits v JOIN jobs j ON(j.tenant_id,j.id)=(v.tenant_id,v.job_id) JOIN clients c ON(c.tenant_id,c.id)=(j.tenant_id,j.client_id)
  WHERE v.tenant_id=$1 AND v.schedule_item_id=ANY($2::uuid[])`,
      [t, ids, day, input.memberId ?? null, input.crewId ?? null],
    )
  ).rows;
  const details = new Map(detail.map((d) => [d.itemId, d]));
  const tenant = (
    await db.query<{ display_name: string; timezone: string }>(
      'SELECT display_name,timezone FROM tenants WHERE id=$1',
      [t],
    )
  ).rows[0];
  const clock = new Intl.DateTimeFormat('en-US', {
    timeZone: tenant.timezone,
    hour: 'numeric',
    minute: '2-digit',
  });
  const members = new Map(resources.members.map((m) => [m.id, m.name]));
  const clientVisibility = new Map<string, boolean>();
  for (const d of detail) {
    if (clientVisibility.has(d.clientId)) continue;
    const clientTarget = {
      id: d.clientId,
      tenantId: t,
      ...(await clientPolicyTarget(db, actor, d.clientId, true)),
    };
    clientVisibility.set(
      d.clientId,
      authorize(p, { featureId: 'OPS001', operation: 'read', surface: 'api', target: clientTarget }).allowed,
    );
  }
  const sorted = [...items].sort((a, b) => {
    if (a.startsAt && b.startsAt) return a.startsAt.localeCompare(b.startsAt) || a.id.localeCompare(b.id);
    if (a.startsAt || b.startsAt) return a.startsAt ? -1 : 1;
    return (
      (details.get(a.id)?.position ?? Number.MAX_SAFE_INTEGER) -
        (details.get(b.id)?.position ?? Number.MAX_SAFE_INTEGER) ||
      a.title.localeCompare(b.title) ||
      a.id.localeCompare(b.id)
    );
  });
  const pdf = new PDFDocument({
    size: 'LETTER',
    margin: 48,
    info: { Title: 'Day sheet ' + day, Author: tenant.display_name },
  });
  const chunks: Buffer[] = [];
  const result = new Promise<Buffer>((resolve, reject) => {
    pdf.on('data', (c) => chunks.push(c));
    pdf.on('error', reject);
    pdf.on('end', () => resolve(Buffer.concat(chunks)));
  });
  pdf
    .fillColor('#284435')
    .font('Helvetica-Bold')
    .fontSize(22)
    .text(tenant.display_name)
    .fontSize(16)
    .text('Day sheet • ' + day);
  const crew = resources.crews.find((c) => c.id === input.crewId),
    member = resources.members.find((m) => m.id === input.memberId);
  pdf
    .font('Helvetica')
    .fontSize(10)
    .fillColor('#38453c')
    .text([crew?.name, member?.name, tenant.timezone].filter(Boolean).join(' • '))
    .moveDown();
  if (!sorted.length) pdf.text('No scheduled work for this selection.');
  for (const item of sorted) {
    if (pdf.y > pdf.page.height - 105) pdf.addPage();
    const j = details.get(item.id),
      jobAllowed = !!j && within(grantedScope(p.grants, 'jobs', 'read'), p, item);
    const time =
      item.startsAt && item.endsAt
        ? clock.format(new Date(item.startsAt)) + ' – ' + clock.format(new Date(item.endsAt))
        : 'Anytime';
    pdf
      .font('Helvetica-Bold')
      .fontSize(12)
      .fillColor('#213b2c')
      .text(time + '  ' + item.title)
      .font('Helvetica')
      .fontSize(10)
      .fillColor('#28352c');
    pdf.text(
      [
        item.kind,
        item.state === 'cancelled' ? 'Cancelled' : item.state === 'completed' ? 'Completed' : null,
        item.memberIds
          .map((m) => members.get(m))
          .filter(Boolean)
          .join(', '),
      ]
        .filter(Boolean)
        .join(' • '),
    );
    if (jobAllowed && j) {
      pdf.text('Job #' + j.number + (clientVisibility.get(j.clientId) ? ' • ' + j.name : ''));
    }
    if (item.address && within(grantedScope(p.grants, 'properties', 'read'), p, item)) pdf.text(item.address);
    if (item.arrivalWindowMinutes) pdf.text('Arrival window: ' + item.arrivalWindowMinutes + ' min');
    if (jobAllowed && j) {
      if (j.instructions) pdf.text(j.instructions);
      if (j.amount && within(grantedScope(p.grants, 'pricing', 'read'), p, item))
        pdf.text('Service total: ' + formatMinor(j.amount, j.currency));
    }
    pdf.moveDown();
  }
  pdf.end();
  return result;
}
