import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { authorize, authorizeNamed } from '../../policy/src/index.ts';
import type { FieldNote, FieldParent, FieldRecords } from '../../contracts/src/field-records.ts';
import {
  fieldParent,
  permitsFieldAction,
  type Bound,
  fieldDecision,
  fieldCommand,
  uuid,
  fail,
  memberCanRead,
  type FieldRecordContext
} from './field-records-access.ts';
import { ownedAsset } from './field-records-media.ts';
import { listVisitChecklists } from './field-records-checklists.ts';
export type { FieldRecordContext } from './field-records-access.ts';
export type * from '../../contracts/src/field-records.ts';
export { stageFieldAsset, stageFieldFile, getFieldAsset, getFieldChunk } from './field-records-media.ts';
export {
  checklistCatalog,
  publishChecklistTemplate,
  assignChecklist,
  listParentChecklists,
  listVisitChecklists,
  saveChecklistAnswers,
  checklistCompletionWarnings,
  checklistParent
} from './field-records-checklists.ts';

export async function listFieldNotes(
  db: PoolClient,
  ctx: FieldRecordContext,
  parent: FieldParent
): Promise<FieldNote[]> {
  const b = await fieldParent(db, ctx, parent);
  fieldDecision(b, 'OPS068', 'read', 'readFieldNotes');
  const grouped = await notesByParent(db, b.target.tenantId, b.parent.kind, [b.parent.id]);
  return grouped.get(b.parent.id) ?? [];
}

export function listDayNotes(db: PoolClient, ctx: FieldRecordContext, parents: Bound[]) {
  const allowed = parents.filter((b) => permitsFieldAction(b, 'OPS068', 'read', 'readFieldNotes'));
  return notesByParent(db, ctx.actor.tenantId, 'visit', allowed.map((b) => b.parent.id));
}

async function notesByParent(db: PoolClient, tenant: string, kind: FieldParent['kind'], ids: string[]) {
  const grouped = new Map<string, FieldNote[]>();
  if (!ids.length) return grouped;
  const { rows } = await db.query<FieldNote & { parentId: string }>(
    `SELECT request.id AS "parentId",note.*
     FROM unnest($3::uuid[]) request(id)
     CROSS JOIN LATERAL (SELECT * FROM(SELECT n.id,n.body,n.version::int revision,n.author_id AS "authorId",(l.pinned_at IS NOT NULL) pinned,
  to_char(n.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "createdAt",
  coalesce((SELECT jsonb_agg(jsonb_build_object('id',m.id,'name',m.display_name,'mimeType',m.mime_type,'byteCount',m.byte_length) ORDER BY a.linked_at,m.id)
  FROM field_attachments a JOIN media_assets m ON(m.tenant_id,m.id)=(a.tenant_id,a.asset_id) WHERE a.record_kind='note' AND a.tenant_id=n.tenant_id AND a.record_id=n.id AND m.scan_state='ready'),'[]') assets
  FROM note_links l JOIN field_notes n ON(n.tenant_id,n.id)=(l.tenant_id,l.note_id) WHERE l.tenant_id=$1 AND l.record_kind=$2 AND l.record_id=request.id
  UNION ALL SELECT rc.id,rc.note body,1 revision,rc.conversation_id AS "authorId",false pinned,
    to_char(rc.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "createdAt",'[]'::jsonb assets
    FROM receptionist_visit_changes rc WHERE rc.tenant_id=$1 AND (($2='job' AND rc.job_id=request.id) OR ($2='visit' AND rc.visit_id=request.id))
  ORDER BY "createdAt" DESC,id LIMIT 100) recent) note
     ORDER BY request.id,note.pinned DESC,note."createdAt" DESC,note.id`,
    [tenant, kind, ids]
  );
  for (const { parentId, ...note } of rows) {
    const records = grouped.get(parentId);
    if (records) records.push(note);
    else grouped.set(parentId, [note]);
  }
  return grouped;
}
export async function listVisitRecords(
  db: PoolClient,
  ctx: FieldRecordContext,
  visitId: string
): Promise<FieldRecords> {
  return {
    notes: await listFieldNotes(db, ctx, { kind: 'visit', id: visitId }),
    checklists: await listVisitChecklists(db, ctx, visitId)
  };
}
type NoteInput = {
  commandId: string;
  noteId?: string;
  parent: FieldParent;
  body: string;
  assetIds?: string[];
  carryForward?: boolean;
};
export async function appendFieldNote(db: PoolClient, ctx: FieldRecordContext, input: NoteInput) {
  const b = await fieldParent(db, ctx, input.parent);
  fieldDecision(b, 'OPS068');
  if (
    typeof input.body !== 'string' ||
    input.body.length > 100000 ||
    (!input.body.trim() && !input.assetIds?.length)
  )
    fail('INVALID_INPUT', 'Add note text or an attachment.');
  const files = (input.assetIds ?? []).map(uuid);
  if (new Set(files).size !== files.length) fail('INVALID_INPUT', 'Select distinct attachments.');
  return fieldCommand(db, ctx, input.commandId, 'note.create', input, async () => {
    const id = input.noteId ? uuid(input.noteId) : randomUUID(),
      t = ctx.actor.tenantId;
    for (const asset of files) await ownedAsset(db, ctx, input.parent, asset);
    const result = await db.query(
      'INSERT INTO field_notes(tenant_id,id,author_id,body,carry_forward) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING RETURNING id',
      [t, id, ctx.actor.memberId, input.body.trim(), input.carryForward ?? false]
    );
    if (!result.rowCount) fail('CONFLICT', 'This note identifier is already in use.');
    await db.query('INSERT INTO note_links(tenant_id,note_id,record_kind,record_id) VALUES($1,$2,$3,$4)', [
      t,
      id,
      input.parent.kind,
      input.parent.id
    ]);
    for (const asset of files)
      await db.query(
        "INSERT INTO field_attachments(tenant_id,asset_id,client_id,property_id,record_kind,record_id,linked_by) VALUES($1,$2,$3,$4,'note',$5,$6)",
        [t, asset, b.clientId, b.propertyId, id, ctx.actor.memberId]
      );
    return { id, revision: 1 };
  });
}
async function assertNote(db: PoolClient, t: string, note: string, parent: FieldParent) {
  const r = (
    await db.query<{ author_id: string; version: number }>(
      `SELECT n.author_id,n.version::int version FROM note_links l JOIN field_notes n ON(n.tenant_id,n.id)=(l.tenant_id,l.note_id)
 WHERE l.tenant_id=$1 AND l.note_id=$2 AND l.record_kind=$3 AND l.record_id=$4`,
      [t, uuid(note), parent.kind, parent.id]
    )
  ).rows[0];
  if (!r) fail('NOT_FOUND', 'This note is not visible on the selected record.');
  return r;
}
export async function linkOrPinNote(
  db: PoolClient,
  ctx: FieldRecordContext,
  input: { commandId: string; noteId: string; parent: FieldParent; target?: FieldParent; pin?: boolean }
) {
  const b = await fieldParent(db, ctx, input.parent),
    destination = input.target ? await fieldParent(db, ctx, input.target) : b;
  fieldDecision(b, 'OPS069');
  fieldDecision(destination, 'OPS069');
  if (b.clientId !== destination.clientId)
    fail('FORBIDDEN', 'A note can only link related records for this customer.');
  const t = ctx.actor.tenantId;
  await assertNote(db, t, input.noteId, input.parent);
  return fieldCommand(db, ctx, input.commandId, 'note.link', input, async () => {
    const result = await db.query<{ id: string; pinned: boolean }>(
      `INSERT INTO note_links(tenant_id,note_id,record_kind,record_id,pinned_at)
   VALUES($1,$2,$3,$4,CASE WHEN $5 THEN now() END) ON CONFLICT(tenant_id,note_id,record_kind,record_id)
   DO UPDATE SET pinned_at=CASE WHEN $5::boolean IS NULL THEN note_links.pinned_at WHEN $5 THEN coalesce(note_links.pinned_at,now()) ELSE NULL END
   RETURNING id,pinned_at IS NOT NULL pinned`,
      [t, input.noteId, destination.parent.kind, destination.parent.id, input.pin ?? null]
    );
    return result.rows[0];
  });
}
export async function mentionTeamMembers(
  db: PoolClient,
  ctx: FieldRecordContext,
  input: {
    commandId: string;
    parent: FieldParent;
    noteId: string;
    group?: 'admins' | 'assignees';
    memberIds?: string[];
  }
) {
  const b = await fieldParent(db, ctx, input.parent),
    t = ctx.actor.tenantId;
  fieldDecision(b, 'OPS070');
  await assertNote(db, t, input.noteId, input.parent);
  if (
    (!input.group && !input.memberIds?.length) ||
    (input.group && !['admins', 'assignees'].includes(input.group))
  )
    fail('INVALID_INPUT', 'Choose recipients.');
  return fieldCommand(db, ctx, input.commandId, 'note.mention', input, async () => {
    const ids = new Set((input.memberIds ?? []).map(uuid));
    if (input.group === 'assignees') {
      for (const m of b.target.memberIds ?? []) ids.add(m);
      for (const row of (
        await db.query<{ member_id: string }>(
          'SELECT DISTINCT member_id FROM fsm.current_crew_memberships WHERE tenant_id=$1 AND crew_id=ANY($2::uuid[])',
          [t, b.target.crewIds ?? []]
        )
      ).rows)
        ids.add(row.member_id);
    }
    if (input.group === 'admins')
      for (const m of (
        await db.query<{ id: string }>(
          "SELECT id FROM members WHERE tenant_id=$1 AND role_key IN('owner','admin') AND state='active'",
          [t]
        )
      ).rows)
        ids.add(m.id);
    const delivered: string[] = [];
    for (const m of ids) {
      if (!(await memberCanRead(db, b, m))) continue;
      const notice = (
        await db.query<{ id: string }>(
          `INSERT INTO note_mentions(tenant_id,note_id,member_id,delivered_at,parent_kind,parent_id)
    VALUES($1,$2,$3,now(),$4,$5) ON CONFLICT(tenant_id,note_id,member_id) DO NOTHING RETURNING id`,
          [t, input.noteId, m, input.parent.kind, input.parent.id]
        )
      ).rows[0];
      if (notice) {
        delivered.push(m);
        await db.query(`INSERT INTO field_mention_pushes(tenant_id,mention_id,device_id,subscription_revision)
          SELECT s.tenant_id,$2,s.device_id,s.revision FROM field_push_subscriptions s
          WHERE s.tenant_id=$1 AND s.member_id=$3 AND s.enabled ON CONFLICT DO NOTHING`,[t,notice.id,m]);
        await db.query(
          `INSERT INTO outbox_events(tenant_id,topic,aggregate_type,aggregate_id,aggregate_version,payload,correlation_id)
     VALUES($1,'note.mentioned','mention',$2,1,$3,$4)`,
          [t, notice.id, { mentionId: notice.id, noteId: input.noteId, memberId: m }, input.commandId]
        );
      }
    }
    return { delivered };
  });
}
export async function myFieldMentions(db: PoolClient, ctx: FieldRecordContext) {
  const t = ctx.actor.tenantId,
    result = [];
  const rows = (
    await db.query<{
      id: string;
      noteId: string;
      body: string;
      kind: FieldParent['kind'];
      parentId: string;
      readAt: Date | null;
    }>(
      `SELECT m.id,n.id AS "noteId",n.body,m.parent_kind kind,m.parent_id AS "parentId",m.read_at AS "readAt" FROM note_mentions m JOIN field_notes n ON(n.tenant_id,n.id)=(m.tenant_id,m.note_id)
 WHERE m.tenant_id=$1 AND m.member_id=$2 AND m.parent_id IS NOT NULL ORDER BY m.delivered_at DESC,m.id LIMIT 100`,
      [t, ctx.actor.memberId]
    )
  ).rows;
  for (const row of rows) {
    try {
      const b = await fieldParent(db, ctx, { kind: row.kind, id: row.parentId });
      fieldDecision(b, 'OPS068', 'read', 'readFieldNotes');
      const proof = authorizeNamed(b.policy, 'myFieldMentions', {
        featureId: 'OPS071',
        operation: 'read',
        surface: 'api',
        target: { id: ctx.actor.memberId, tenantId: t, ownerId: ctx.actor.memberId }
      });
      if (proof.allowed) result.push({ ...row, readAt: row.readAt?.toISOString() ?? null });
    } catch (e) {
      if (!['FORBIDDEN', 'NOT_FOUND'].includes((e as { code: string }).code)) throw e;
    }
  }
  return result;
}
export async function markMentionRead(db: PoolClient, ctx: FieldRecordContext, id: string) {
  const r = (
    await db.query<{ kind: FieldParent['kind']; parent_id: string }>(
      'SELECT parent_kind kind,parent_id FROM note_mentions WHERE tenant_id=$1 AND id=$2 AND member_id=$3',
      [ctx.actor.tenantId, uuid(id), ctx.actor.memberId]
    )
  ).rows[0];
  if (!r) fail('NOT_FOUND', 'Mention unavailable.');
  const b = await fieldParent(db, ctx, { kind: r.kind, id: r.parent_id });
  if (
    !authorize(b.policy, {
      featureId: 'OPS071',
      operation: 'write',
      surface: 'api',
      target: { id: ctx.actor.memberId, tenantId: ctx.actor.tenantId, ownerId: ctx.actor.memberId }
    }).allowed
  )
    fail('FORBIDDEN', 'Mention receipts unavailable.');
  return (
    await db.query(
      'UPDATE note_mentions SET read_at=coalesce(read_at,now()) WHERE tenant_id=$1 AND id=$2 AND member_id=$3 RETURNING id,to_char(read_at AT TIME ZONE \'UTC\',\'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"\') AS "readAt"',
      [ctx.actor.tenantId, id, ctx.actor.memberId]
    )
  ).rows[0];
}
export async function noteReaders(db: PoolClient, ctx: FieldRecordContext, parent: FieldParent, id: string) {
  const b = await fieldParent(db, ctx, parent);
  fieldDecision(b, 'OPS070', 'read', 'noteReaders');
  await assertNote(db, ctx.actor.tenantId, id, parent);
  return (
    await db.query(
      `SELECT n.member_id AS "memberId",m.display_name name,to_char(n.read_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "readAt"
  FROM note_mentions n JOIN members m ON(m.tenant_id,m.id)=(n.tenant_id,n.member_id) WHERE n.tenant_id=$1 AND n.note_id=$2 ORDER BY name,n.member_id`,
      [ctx.actor.tenantId, id]
    )
  ).rows;
}
export async function fieldRecordChoices(
  db: PoolClient,
  ctx: FieldRecordContext,
  kind: FieldParent['kind'],
  search = '',
  offset = 0
) {
  const choices = {
    client: 'SELECT id,display_name name FROM clients WHERE tenant_id=$1 AND merged_into IS NULL',
    request: 'SELECT id,summary name FROM requests WHERE tenant_id=$1',
    quote: "SELECT id,'Quote '||quote_number name FROM quotes WHERE tenant_id=$1 AND reverted_at IS NULL",
    invoice: "SELECT id,'Invoice '||number name FROM invoices WHERE tenant_id=$1",
    job: "SELECT id,job_number||' · '||title name FROM jobs WHERE tenant_id=$1",
    visit:
      "SELECT v.id,concat_ws(' · ',j.title,coalesce(s.local_day::text,to_char(s.starts_at AT TIME ZONE s.tzid,'YYYY-MM-DD HH24:MI'),'Unscheduled')) name FROM visits v JOIN jobs j ON(j.tenant_id,j.id)=(v.tenant_id,v.job_id) JOIN schedule_items s ON(s.tenant_id,s.id)=(v.tenant_id,v.schedule_item_id) WHERE v.tenant_id=$1",
    assessment:
      "SELECT a.id,r.summary||' · '||a.status name FROM assessments a JOIN requests r ON(r.tenant_id,r.id)=(a.tenant_id,a.request_id) WHERE a.tenant_id=$1"
  };
  if (!Object.hasOwn(choices, kind) || !Number.isSafeInteger(offset) || offset < 0 || search.length > 200)
    fail('INVALID_INPUT', 'Invalid record search.');
  const r = (
    await db.query<{ id: string; name: string }>(
      `SELECT * FROM (${choices[kind]}) r WHERE strpos(lower(name),lower($2))>0 ORDER BY name,id LIMIT 50 OFFSET $3`,
      [ctx.actor.tenantId, search, offset]
    )
  ).rows;
  const items = [];
  for (const row of r) {
    try {
      const b = await fieldParent(db, ctx, { kind, id: row.id });
      items.push({ ...row, kind, propertyId: b.propertyId });
    } catch (e) {
      if ((e as { code: string }).code !== 'FORBIDDEN') throw e;
    }
  }
  return { items, hasMore: r.length === 50 };
}
export async function fieldMentionTargets(db: PoolClient, ctx: FieldRecordContext, parent: FieldParent) {
  const b = await fieldParent(db, ctx, parent);
  fieldDecision(b, 'OPS070', 'read', 'noteReaders');
  const visible = [];
  for (const row of (
    await db.query<{ id: string; name: string }>(
      "SELECT id,display_name name FROM members WHERE tenant_id=$1 AND state='active' ORDER BY name,id",
      [ctx.actor.tenantId]
    )
  ).rows)
    if (await memberCanRead(db, b, row.id)) visible.push(row);
  return visible;
}
export async function assignableFieldChecklists(
  db: PoolClient,
  ctx: FieldRecordContext,
  parent: FieldParent
) {
  const b = await fieldParent(db, ctx, parent);
  if (!['visit', 'job', 'assessment'].includes(parent.kind)) return [];
  fieldDecision(b, 'OPS074', 'read', 'chooseChecklistToAssign');
  return (
    await db.query<{ id: string; name: string }>(
      'SELECT id,name FROM checklist_templates WHERE tenant_id=$1 ORDER BY name,id',
      [ctx.actor.tenantId]
    )
  ).rows;
}

export async function fieldWorkspaceAccess(_db: PoolClient, ctx: FieldRecordContext) {
  const tenant = ctx.actor.tenantId,
    member = ctx.actor.memberId,
    base = { id: tenant, tenantId: tenant };
  const settings = (featureId: string, operation: string) =>
    authorizeNamed(ctx.policy, operation, { featureId, surface: 'api', operation: 'read', target: base })
      .allowed;
  const mentions = authorizeNamed(ctx.policy, 'myFieldMentions', {
    featureId: 'OPS071',
    operation: 'read',
    surface: 'api',
    target: { id: member, tenantId: tenant, ownerId: member }
  }).allowed;
  const reports = authorize(ctx.policy, {
    featureId: 'OPS080',
    operation: 'read',
    surface: 'api',
    target: { ...base, collection: true }
  }).allowed;
  return {
    mentions,
    reports,
    templates: settings('OPS072', 'checklistCatalog'),
    chemicals: settings('OPS078', 'chemicalCatalog')
  };
}
