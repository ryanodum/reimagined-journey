import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type { PoolClient } from 'pg';
import { grantedScope, type TrustedPolicyContext } from '../../policy/src/index.ts';
import { executeDispatch } from './dispatch-commands.ts';
import { digest } from './intake-validation.ts';
import {
  withCurrentCrews,
  dispatchColumns,
  dispatchSources,
  dispatchProjection,
  scopeSql,
  grant,
  namedDispatchGrant,
  target,
  uuid,
  ids,
  dispatchItem,
  invalid,
  conflict,
  deny,
  type Raw
} from './dispatch-read.ts';

type Sort = 'date' | 'client' | 'value' | 'manual';
export interface BacklogInput {
  sort?: Sort | null;
  limit?: number | null;
  after?: string | null;
  memberId?: string | null;
  crewId?: string | null;
  visibleMembers?: string[] | null;
  workKinds?: string[] | null;
}
const workKinds = ['visit', 'assessment', 'task', 'event', 'reminder'];
const rankSql = 'coalesce(s.backlog_rank,s.dispatch_sequence::numeric*1024)';
const backlogFilter = `s.state='open' AND (s.local_day IS NULL OR (s.kind IN ('visit','assessment','task') AND NOT EXISTS(
 SELECT FROM schedule_assignments a WHERE (a.tenant_id,a.schedule_item_id)=(s.tenant_id,s.id))))`;
function jobFieldScope(scope: string | undefined) {
  if (!scope) return 'FALSE';
  if (scope === 'all') return 'TRUE';
  const assigned = scope === 'own' ? '' : ' OR $2=ANY(a.member_ids)';
  const crew = scope === 'crew' ? ' OR a.crew_ids && $3::uuid[]' : '';
  return `EXISTS(SELECT FROM fsm.job_access a WHERE a.tenant_id=$1 AND a.id=v.price_job AND(a.owner_id=$2${assigned}${crew}))`;
}
function clientNameScope(scope: string | undefined) {
  if (!scope) return 'FALSE';
  if (scope === 'all') return 'TRUE';
  if (scope === 'own') return 'v.client_owner=$2';
  const jobs =
    'FROM jobs j JOIN crm_client_families family ON(family.tenant_id,family.client_id)=(j.tenant_id,j.client_id) JOIN visits vi ON(vi.tenant_id,vi.job_id)=(j.tenant_id,j.id)';
  const crew =
    scope === 'crew'
      ? ` OR EXISTS(SELECT ${jobs} JOIN schedule_crews sc ON(sc.tenant_id,sc.schedule_item_id)=(vi.tenant_id,vi.schedule_item_id)
   WHERE j.tenant_id=$1 AND family.canonical_id=v.client_id AND sc.crew_id=ANY($3))`
      : '';
  return `(v.client_owner=$2 OR EXISTS(SELECT ${jobs} JOIN schedule_assignments sa ON(sa.tenant_id,sa.schedule_item_id)=(vi.tenant_id,vi.schedule_item_id)
   WHERE j.tenant_id=$1 AND family.canonical_id=v.client_id AND sa.member_id=$2)${crew})`;
}
// The boundary belongs to the page the caller saw. Keep earlier page anchors
// only while their live sort value has moved ahead of that boundary.
type Seek = { id: string; key: string | null; moved: string[] };
function legacyAnchor(after: string, bound: string) {
  if (after.length > 250) invalid('Invalid backlog cursor.');
  let v;
  try {
    v = JSON.parse(Buffer.from(after, 'base64url').toString('utf8'));
  } catch {
    invalid('Invalid backlog cursor.');
  }
  if (!v || v.filter !== bound) invalid('The backlog filters changed. Start on the first page.');
  return uuid(v.id);
}
function readSeek(token: string, secret: Buffer, bound: Buffer): Seek {
  if (token.length > 65_536) invalid('Invalid backlog cursor.');
  try {
    const bytes = Buffer.from(token.slice(3), 'base64url');
    if (bytes.length < 29 || bytes.toString('base64url') !== token.slice(3))
      invalid('Invalid backlog cursor.');
    const cipher = createDecipheriv('aes-256-gcm', secret, bytes.subarray(0, 12));
    cipher.setAAD(bound);
    cipher.setAuthTag(bytes.subarray(12, 28));
    return JSON.parse(Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString('utf8'));
  } catch {
    invalid('Invalid backlog cursor or changed filters. Start on the first page.');
  }
}
function writeSeek(seek: Seek, secret: Buffer, bound: Buffer) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', secret, nonce);
  cipher.setAAD(bound);
  const payload = Buffer.concat([cipher.update(JSON.stringify(seek), 'utf8'), cipher.final()]);
  return 'v2.' + Buffer.concat([nonce, cipher.getAuthTag(), payload]).toString('base64url');
}
export async function backlogPage(db: PoolClient, p: TrustedPolicyContext, i: BacklogInput) {
  const policy = await withCurrentCrews(db, p),
    tenant = p.account.id,
    scope = grant(policy, 'OPS039', false).scope;
  const visiblePrice = grantedScope(p.grants, 'pricing', 'read'),
    visibleClient = grantedScope(p.grants, 'clients', 'read'),
    jobRead = grantedScope(p.grants, 'jobs', 'read');
  const priceScope = '(' + jobFieldScope(visiblePrice) + ' AND ' + jobFieldScope(jobRead) + ')';
  const sort = i.sort ?? 'date',
    limit = i.limit ?? 24,
    member = i.memberId ? uuid(i.memberId) : null,
    crew = i.crewId ? uuid(i.crewId) : null;
  const workers = ids(i.visibleMembers ?? []).sort(),
    kinds = [...new Set(i.workKinds ?? workKinds)].sort();
  if (
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 100 ||
    !['date', 'client', 'value', 'manual'].includes(sort) ||
    !kinds.every((k) => workKinds.includes(k))
  )
    invalid('Choose a valid sort, filter and page size from 1 to 100.');
  if (sort === 'value' && (!visiblePrice || !jobRead)) deny();
  const legacyBound = digest([tenant, p.principal.id, sort, member, crew, workers, kinds]).toString('hex');
  const crewIds = [...(policy.principal.crewIds ?? [])].sort();
  const bound = digest([
    legacyBound,
    scope,
    visibleClient ?? null,
    visiblePrice ?? null,
    jobRead ?? null,
    crewIds
  ]);
  let secret: Buffer | undefined;
  async function cursorKey() {
    if (!secret) {
      secret = (await db.query<{ key: Buffer }>('SELECT fsm.dispatch_backlog_cursor_key() AS key')).rows[0]
        .key;
    }
    return secret;
  }
  const seek = i.after?.startsWith('v2.') ? readSeek(i.after, await cursorKey(), bound) : null;
  const anchor = seek?.id ?? (i.after ? legacyAnchor(i.after, legacyBound) : null);
  const excluded = anchor ? [anchor, ...(seek?.moved ?? [])] : [];
  const keys = { date: 'coalesce(day,created_day)', client: 'lower(name)', value: '-value', manual: 'rank' };
  const keyType = sort === 'date' || sort === 'client' ? 'text' : 'numeric';
  // Mirrors ORDER BY sort_key NULLS LAST,id, including multiple masked NULL values.
  const follows = `(o.sort_key>b.sort_key OR (o.sort_key IS NULL AND b.sort_key IS NOT NULL)
                   OR (o.sort_key IS NOT DISTINCT FROM b.sort_key AND o.id>b.id))`;
  type BacklogRaw = Raw & {
    created_day: string;
    created_at: Date;
    rank: string;
    display_rank: string;
    name: string | null;
    value: string | null;
    currency: string | null;
    count: number;
    seek_key: string | null;
    anchor_found: boolean;
    moved: string[];
  };
  // This request is interactive. Avoid compiling a fresh JIT plan for every cursor and sort.
  await db.query('SET LOCAL jit=off');
  const rows = (
    await db.query<BacklogRaw>(
      `WITH inventory AS MATERIALIZED (${dispatchColumns},s.created_at,s.created_at AT TIME ZONE s.tzid AS created_local,${rankSql} rank,
     c.id AS client_id,c.created_by AS client_owner,c.display_name AS client_name,j.currency AS job_currency,j.id AS price_job
     ${dispatchSources} LEFT JOIN crm_client_families family ON family.tenant_id=s.tenant_id AND family.client_id=coalesce(j.client_id,p.client_id)
     LEFT JOIN clients c ON c.tenant_id=s.tenant_id AND c.id=family.canonical_id
     WHERE s.tenant_id=$1 AND ${backlogFilter} AND s.kind=ANY($4)),
 visible AS(SELECT * FROM inventory WHERE $2::uuid IS NOT NULL AND $3::uuid[] IS NOT NULL AND ${scopeSql(scope)}
     AND ($5::uuid IS NULL OR $5=ANY("memberIds")) AND ($6::uuid IS NULL OR $6=ANY("crewIds"))
     AND (cardinality($7::uuid[])=0 OR "memberIds" && $7)
 ), display AS MATERIALIZED (SELECT v.*,to_char(created_local,'YYYY-MM-DD') created_day,CASE WHEN ${clientNameScope(visibleClient)} THEN client_name END AS name,
     CASE WHEN ${priceScope} AND price_job IS NOT NULL THEN(coalesce((SELECT sum(round(quantity*unit_price_minor))
       FROM job_lines jl WHERE jl.tenant_id=$1 AND jl.job_id=v.price_job),0)) END AS value,
     CASE WHEN ${priceScope} THEN job_currency END AS currency FROM visible v),
 ordered AS MATERIALIZED (SELECT display.*, ${keys[sort]} AS sort_key,
    row_number() OVER(ORDER BY rank,id)::text AS display_rank FROM display),
 boundary AS (
    SELECT $8::uuid AS id,$9::${keyType} AS sort_key WHERE $10::boolean
    UNION ALL SELECT id,sort_key FROM ordered WHERE NOT $10 AND id=$8
 ), page AS (
    SELECT o.* FROM ordered o WHERE NOT (o.id=ANY($11::uuid[]))
    AND ($8::uuid IS NULL OR EXISTS(SELECT FROM boundary b WHERE ${follows}))
    ORDER BY o.sort_key NULLS LAST,o.id LIMIT $12
 ), metadata AS (
    SELECT (SELECT count(*)::int FROM ordered) AS count,EXISTS(SELECT FROM boundary) AS anchor_found,
    ARRAY(SELECT o.id FROM ordered o,boundary b WHERE o.id=ANY($11) AND ${follows}) AS moved
 )
 SELECT page.*,page.sort_key::text AS seek_key,metadata.* FROM metadata LEFT JOIN page ON true
 ORDER BY page.sort_key NULLS LAST,page.id`,
      [
        tenant,
        p.principal.memberId,
        crewIds,
        kinds,
        member,
        crew,
        workers,
        anchor,
        seek?.key ?? null,
        !!seek,
        excluded,
        limit + 1
      ]
    )
  ).rows;
  const meta = rows[0];
  if (anchor && !seek && !meta.anchor_found) {
    conflict('The legacy backlog cursor no longer has an anchor. Start on the first page.');
  }
  // The outer join retains the scoped total even if the entire trailing page was removed.
  const records = rows.filter((row) => row.id !== null);
  const items = records.slice(0, limit).map((row) => ({
    item: dispatchProjection(policy, row),
    clientName: row.name,
    valueMinor: row.value,
    currency: row.currency,
    backlogRank: row.display_rank,
    createdAt: row.created_at.toISOString()
  }));
  const last = records[limit - 1];
  const nextCursor =
    records.length > limit
      ? writeSeek({ id: last.id, key: last.seek_key, moved: meta.moved }, await cursorKey(), bound)
      : null;
  return { items, totalCount: meta.count, nextCursor, canSortByValue: !!visiblePrice && !!jobRead };
}

export async function reorderBacklog(
  db: PoolClient,
  p: TrustedPolicyContext,
  i: {
    commandId: string;
    itemId: string;
    expectedVersion: number;
    anchorId: string;
    anchorVersion: number;
    placement: 'before' | 'after';
  }
) {
  const policy = await withCurrentCrews(db, p),
    tenant = p.account.id,
    id = uuid(i.itemId),
    anchor = uuid(i.anchorId);
  if (id === anchor || !['before', 'after'].includes(i.placement))
    invalid('Choose another backlog item as the anchor.');
  const moved = await dispatchItem(db, policy, id),
    relative = await dispatchItem(db, policy, anchor);
  for (const item of [moved, relative])
    namedDispatchGrant(policy, 'reorderBacklog', 'OPS039', true, target(policy, item));
  return executeDispatch(db, p, 'dispatch.backlog.reorder', i, async () => {
    if (moved.version !== i.expectedVersion || relative.version !== i.anchorVersion)
      conflict('The backlog order changed. Refresh before moving this item.');
    if (
      (
        await db.query(
          `SELECT s.id FROM schedule_items s WHERE s.tenant_id=$1 AND s.id=ANY($2) AND ${backlogFilter}`,
          [tenant, [id, anchor]]
        )
      ).rowCount !== 2
    )
      conflict('Both items must remain in the backlog.');
    const before = i.placement === 'before';
    async function newRank() {
      // Midpoints preserve hidden records in place and avoid rewriting the tenant on every drag.
      return (
        await db.query<{ rank: string; valid: boolean }>(
          `WITH sorted AS(SELECT s.id,${rankSql} AS rank,
      ${before ? 'lag' : 'lead'}(${rankSql}) OVER (ORDER BY ${rankSql},s.id) AS neighbor FROM schedule_items s
      WHERE s.tenant_id=$1 AND s.id<>$2 AND ${backlogFilter}), next AS(SELECT rank,neighbor,CASE WHEN neighbor IS NULL THEN rank+${before ? -1024 : 1024}
      ELSE round((rank+neighbor)/2,8) END AS proposed FROM sorted WHERE id=$3)
      SELECT proposed::text rank,neighbor IS NULL OR (proposed<>rank AND proposed<>neighbor) AS valid FROM next`,
          [tenant, id, anchor]
        )
      ).rows[0];
    }
    let r = await newRank();
    if (!r.valid) {
      await db.query(
        `WITH ordered AS(SELECT s.id,row_number() OVER(ORDER BY ${rankSql},s.id)*1024 AS newrank FROM schedule_items s WHERE s.tenant_id=$1 AND ${backlogFilter})
     UPDATE schedule_items s SET backlog_rank=o.newrank FROM ordered o WHERE s.tenant_id=$1 AND s.id=o.id`,
        [tenant]
      );
      r = await newRank();
    }
    await db.query(
      'UPDATE schedule_items SET backlog_rank=$3,version=version+1 WHERE tenant_id=$1 AND id=$2',
      [tenant, id, r.rank]
    );
    return dispatchItem(db, policy, id);
  });
}
