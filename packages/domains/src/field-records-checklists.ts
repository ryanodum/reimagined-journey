import { commercialFacts } from '../../policy/src/facts.ts';
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import {
  fieldParent,
  permitsFieldAction,
  type Bound,
  fieldDecision,
  tenantDecision,
  fieldCommand,
  label,
  uuid,
  fail,
  type FieldRecordContext
} from './field-records-access.ts';
import { ownedAsset } from './field-records-media.ts';
import type {
  FieldAsset,
  FieldChecklist,
  FieldParent,
  ChecklistDefinition,
  ChecklistSave,
  QuestionKind
} from '../../contracts/src/field-records.ts';
export const questionKinds: QuestionKind[] = [
  'text',
  'number',
  'date',
  'single_select',
  'multi_select',
  'signature',
  'photo',
  'checkbox'
];
export async function checklistCatalog(db: PoolClient, ctx: FieldRecordContext) {
  tenantDecision(ctx, 'OPS072', 'read', 'checklistCatalog');
  return (
    await db.query<{
      id: string;
      name: string;
      revision: number;
      autoTargets: string[];
      questions: ChecklistDefinition['questions'];
    }>(
      `SELECT t.id,t.name,v.revision,t.applies_to AS "autoTargets",
  (SELECT coalesce(jsonb_agg(jsonb_build_object('section',q.section_title,'prompt',q.prompt,'kind',q.question_type,'required',q.required,'options',q.options) ORDER BY q.position),'[]') FROM checklist_questions q WHERE(q.tenant_id,q.version_id)=(v.tenant_id,v.id)) AS questions
  FROM checklist_templates t JOIN LATERAL(SELECT * FROM checklist_versions WHERE tenant_id=t.tenant_id AND template_id=t.id ORDER BY revision DESC LIMIT 1)v ON true
  WHERE t.tenant_id=$1 ORDER BY t.name,t.id`,
      [ctx.actor.tenantId]
    )
  ).rows;
}
export async function publishChecklistTemplate(
  db: PoolClient,
  ctx: FieldRecordContext,
  input: ChecklistDefinition
) {
  tenantDecision(ctx, 'OPS072', 'write');
  const t = ctx.actor.tenantId,
    name = label(input.name, 160),
    auto = [...new Set(input.autoTargets ?? [])];
  if (
    auto.some((x) => !['assessment', 'job'].includes(x)) ||
    !Array.isArray(input.questions) ||
    !input.questions.length
  )
    fail('INVALID_INPUT', 'Choose at least one question and valid automatic assignments.');
  const questions = input.questions.map((q) => {
    const options = q.options ?? [];
    if (!questionKinds.includes(q.kind) || typeof q.required !== 'boolean' || !Array.isArray(options))
      fail('INVALID_INPUT', 'Invalid checklist question.');
    const values = options.map((x) => label(x, 300));
    if (
      (['single_select', 'multi_select'].includes(q.kind) ? !values.length : values.length > 0) ||
      new Set(values).size !== values.length
    )
      fail('INVALID_INPUT', 'Choose distinct options for selection questions.');
    return {
      kind: q.kind,
      required: q.required,
      section: label(q.section, 160),
      prompt: label(q.prompt, 2000),
      options: values
    };
  });
  return fieldCommand(db, ctx, input.commandId, 'checklist.publish', input, async () => {
    await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [t + '/checklist-templates']);
    const id = input.templateId ? uuid(input.templateId) : randomUUID();
    const previous = (
      await db.query<{ revision: number }>(
        'SELECT revision FROM checklist_versions WHERE tenant_id=$1 AND template_id=$2 ORDER BY revision DESC LIMIT 1',
        [t, id]
      )
    ).rows[0];
    if ((previous?.revision ?? 0) !== input.expectedRevision || (input.templateId && !previous))
      fail('CONFLICT', 'Checklist template revision changed.');
    if (!previous) {
      const slot = (
        await db.query<{ n: number }>(
          'SELECT n FROM generate_series(1,100) n WHERE NOT EXISTS(SELECT FROM checklist_templates WHERE tenant_id=$1 AND template_slot=n) ORDER BY n LIMIT 1',
          [t]
        )
      ).rows[0];
      if (!slot) fail('CONFLICT', 'All 100 checklist slots are in use.');
      await db.query(
        'INSERT INTO checklist_templates(tenant_id,id,name,template_slot,applies_to) VALUES($1,$2,$3,$4,$5)',
        [t, id, name, slot.n, auto]
      );
    } else
      await db.query('UPDATE checklist_templates SET name=$3,applies_to=$4 WHERE tenant_id=$1 AND id=$2', [
        t,
        id,
        name,
        auto
      ]);
    const version = randomUUID(),
      revision = input.expectedRevision + 1;
    await db.query(
      'INSERT INTO checklist_versions(tenant_id,id,template_id,revision,published_at) VALUES($1,$2,$3,$4,now())',
      [t, version, id, revision]
    );
    for (const [pos, q] of questions.entries())
      await db.query(
        'INSERT INTO checklist_questions(tenant_id,version_id,section_title,position,question_type,prompt,required,options) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',
        [t, version, q.section, pos, q.kind, q.prompt, q.required, JSON.stringify(q.options)]
      );
    return { id, revision, versionId: version };
  });
}
export async function assignChecklist(
  db: PoolClient,
  ctx: FieldRecordContext,
  input: { commandId: string; templateId: string; parent: FieldParent }
) {
  if (!['visit', 'assessment', 'job'].includes(input.parent.kind))
    fail('INVALID_INPUT', 'Assign a checklist to a job, assessment or visit.');
  const b = await fieldParent(db, ctx, input.parent),
    t = ctx.actor.tenantId;
  fieldDecision(b, 'OPS074');
  return fieldCommand(db, ctx, input.commandId, 'checklist.assign', input, async () => {
    const version = (
      await db.query<{ id: string }>(
        'SELECT id FROM checklist_versions WHERE tenant_id=$1 AND template_id=$2 ORDER BY revision DESC LIMIT 1',
        [t, uuid(input.templateId)]
      )
    ).rows[0];
    if (!version) fail('NOT_FOUND', 'Checklist template unavailable.');
    if (input.parent.kind === 'job')
      await db.query(
        `INSERT INTO job_checklist_defaults(tenant_id,job_id,template_id,version_id) VALUES($1,$2,$3,$4)
 ON CONFLICT(tenant_id,job_id,template_id) DO UPDATE SET version_id=excluded.version_id`,
        [t, b.jobId, input.templateId, version.id]
      );
    const instances = await db.query<{ id: string }>(
      `INSERT INTO checklist_instances(tenant_id,version_id,job_id,schedule_item_id)
 SELECT s.tenant_id,$3,$4,s.id FROM schedule_items s WHERE s.tenant_id=$1 AND s.state='open' AND
 ((s.starts_at IS NOT NULL AND s.starts_at>=now()) OR (s.starts_at IS NULL AND (s.local_day IS NULL OR s.local_day>=(now() AT TIME ZONE s.tzid)::date)))
 AND (s.id=$5 OR ($6='job' AND EXISTS(SELECT FROM visits v WHERE(v.tenant_id,v.schedule_item_id)=(s.tenant_id,s.id) AND v.job_id=$4)))
 AND NOT EXISTS(SELECT FROM checklist_instances i WHERE(i.tenant_id,i.schedule_item_id,i.template_id)=(s.tenant_id,s.id,$2))
 ON CONFLICT(tenant_id,version_id,schedule_item_id) DO NOTHING RETURNING id`,
      [t, input.templateId, version.id, b.jobId, b.itemId, input.parent.kind]
    );
    return {
      templateId: input.templateId,
      added: instances.rowCount ?? 0,
      instanceIds: instances.rows.map((r) => r.id)
    };
  });
}
async function rows(db: PoolClient, t: string, item: string | null): Promise<FieldChecklist[]> {
  if (!item) return [];
  const grouped = await checklistsByItem(db, t, [item]);
  return grouped.get(item) ?? [];
}
export function listDayChecklists(db: PoolClient, ctx: FieldRecordContext, parents: Bound[]) {
  const items: string[] = [];
  for (const parent of parents) {
    if (parent.itemId && permitsFieldAction(parent, 'OPS073', 'read', 'readFieldChecklists'))
      items.push(parent.itemId);
  }
  return checklistsByItem(db, ctx.actor.tenantId, items);
}
async function checklistsByItem(db: PoolClient, tenant: string, items: string[]) {
  const grouped = new Map<string, FieldChecklist[]>();
  if (!items.length) return grouped;
  const result = await db.query<FieldChecklist & { itemId: string }>(
    `SELECT i.schedule_item_id AS "itemId",i.id,coalesce(v.name_snapshot,t.name) name,i.revision::int revision,to_char(i.saved_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "savedAt",
  (SELECT coalesce(jsonb_agg(jsonb_build_object('id',q.id,'section',q.section_title,'prompt',q.prompt,'kind',q.question_type,
  'required',q.required,'options',q.options,'value',a.value,'assets',coalesce((SELECT jsonb_agg(jsonb_build_object('id',m.id,'name',m.display_name,'byteCount',m.byte_length,'mimeType',m.mime_type) ORDER BY p.position)
  FROM checklist_photos p JOIN media_assets m ON(m.tenant_id,m.id)=(p.tenant_id,p.asset_id) WHERE(p.tenant_id,p.instance_id,p.question_id)=(i.tenant_id,i.id,q.id)),'[]')) ORDER BY q.position),'[]')
  FROM checklist_questions q LEFT JOIN checklist_answers a ON(a.tenant_id,a.question_id,a.instance_id)=(q.tenant_id,q.id,i.id) WHERE(q.tenant_id,q.version_id)=(i.tenant_id,i.version_id)) questions
  FROM checklist_instances i JOIN checklist_versions v ON(v.tenant_id,v.id)=(i.tenant_id,i.version_id) JOIN checklist_templates t ON(t.tenant_id,t.id)=(i.tenant_id,i.template_id)
  WHERE i.tenant_id=$1 AND i.schedule_item_id=ANY($2::uuid[]) ORDER BY i.schedule_item_id,i.assigned_at,i.id`,
    [tenant, items]
  );
  for (const { itemId, ...checklist } of result.rows) {
    checklist.missing = checklist.questions
      .filter(
        (q) =>
          q.required &&
          (q.value == null || q.value === '' || (Array.isArray(q.value) && q.value.length === 0))
      )
      .map((q) => q.id);
    const records = grouped.get(itemId);
    if (records) records.push(checklist);
    else grouped.set(itemId, [checklist]);
  }
  return grouped;
}
export async function listParentChecklists(
  db: PoolClient,
  ctx: FieldRecordContext,
  parent: FieldParent,
  optional = true
): Promise<FieldChecklist[]> {
  const b = await fieldParent(db, ctx, parent);
  if (!b.itemId) return [];
  try {
    fieldDecision(b, 'OPS073', 'read', 'readFieldChecklists');
  } catch (e) {
    if (optional && (e as { code?: string }).code === 'FORBIDDEN') return [];
    throw e;
  }
  return rows(db, ctx.actor.tenantId, b.itemId);
}
export const listVisitChecklists = (db: PoolClient, ctx: FieldRecordContext, visitId: string) =>
  listParentChecklists(db, ctx, { kind: 'visit', id: visitId });
export async function checklistParent(db: PoolClient, t: string, id: string): Promise<FieldParent> {
  const row = (
    await db.query<FieldParent>(
      `SELECT CASE WHEN v.id IS NOT NULL THEN 'visit' ELSE 'assessment' END kind,coalesce(v.id,a.id) id
 FROM checklist_instances i LEFT JOIN visits v ON(v.tenant_id,v.schedule_item_id)=(i.tenant_id,i.schedule_item_id)
 LEFT JOIN assessments a ON(a.tenant_id,a.schedule_item_id)=(i.tenant_id,i.schedule_item_id) WHERE i.tenant_id=$1 AND i.id=$2`,
      [t, uuid(id)]
    )
  ).rows[0];
  if (!row?.id) fail('NOT_FOUND', 'Checklist instance unavailable.');
  return row;
}
function validateValue(q: FieldChecklist['questions'][number], value: unknown) {
  if (value == null || value === '') return null;
  switch (q.kind) {
    case 'text':
      return label(value, 20000);
    case 'checkbox':
      if (typeof value === 'boolean') return value;
      break;
    case 'number':
      if (
        (typeof value === 'number' || typeof value === 'string') &&
        /^-?\d+(?:\.\d+)?$/.test(String(value)) &&
        Number.isFinite(Number(value))
      )
        return value;
      break;
    case 'date':
      if (
        typeof value === 'string' &&
        /^\d{4}-\d\d-\d\d$/.test(value) &&
        Number.isFinite(Date.parse(value)) &&
        new Date(value).toISOString().startsWith(value + 'T')
      )
        return value;
      break;
    case 'single_select':
      if (typeof value === 'string' && q.options.includes(value)) return value;
      break;
    case 'multi_select':
      if (
        Array.isArray(value) &&
        new Set(value).size === value.length &&
        value.every((x) => typeof x === 'string' && q.options.includes(x))
      )
        return value.length ? value : null;
      break;
    case 'photo':
      if (Array.isArray(value) && new Set(value).size === value.length)
        return value.length ? value.map(uuid) : null;
      break;
    case 'signature': {
      const s = value as { name?: string; strokes?: { x: number; y: number }[][] };
      if (
        typeof s?.name === 'string' &&
        s.name.trim().length &&
        s.name.length <= 180 &&
        Array.isArray(s.strokes) &&
        s.strokes.length &&
        s.strokes.length <= 100 &&
        s.strokes.every(
          (st) =>
            Array.isArray(st) &&
            st.length >= 2 &&
            st.length <= 2000 &&
            st.every(
              (p) =>
                p &&
                Number.isFinite(p.x) &&
                Number.isFinite(p.y) &&
                p.x >= 0 &&
                p.x <= 1 &&
                p.y >= 0 &&
                p.y <= 1
            )
        )
      )
        return { name: s.name.trim(), strokes: s.strokes };
    }
  }
  fail('INVALID_INPUT', 'Invalid answer for ' + q.prompt + '.');
}
export async function saveChecklistAnswers(
  db: PoolClient,
  ctx: FieldRecordContext,
  input: ChecklistSave
): Promise<FieldChecklist> {
  const t = ctx.actor.tenantId,
    parent = await checklistParent(db, t, input.instanceId),
    b = await fieldParent(db, ctx, parent);
  const answer = fieldDecision(b, 'OPS073');
  if (input.offline)
    fieldDecision(b, 'OPS076', 'write', undefined, {
      requiredChecks: [{ kind: 'field_change', featureId: 'OPS073', targetId: b.target.id }],
      nestedChecks: [{ kind: 'field_change', decision: answer }]
    });
  if (
    !Array.isArray(input.answers) ||
    !input.answers.length ||
    new Set(input.answers.map((a) => a.questionId)).size !== input.answers.length
  )
    fail('INVALID_INPUT', 'Enter distinct checklist responses.');
  return fieldCommand(db, ctx, input.commandId, 'checklist.answer', input, async () => {
    const rev = (
      await db.query<{ revision: number }>(
        'SELECT revision::int FROM checklist_instances WHERE tenant_id=$1 AND id=$2 FOR UPDATE',
        [t, input.instanceId]
      )
    ).rows[0];
    if (rev.revision !== input.expectedRevision) fail('CONFLICT', 'Checklist answers have changed.');
    const checklist = (await rows(db, t, b.itemId)).find((x) => x.id === input.instanceId)!;
    const changed = new Map<string, unknown>();
    for (const a of input.answers) {
      const q = checklist.questions.find((q) => q.id === uuid(a.questionId));
      if (!q) fail('INVALID_INPUT', 'Question does not belong to this checklist version.');
      changed.set(q.id, validateValue(q, a.value));
    }
    const photos = checklist.questions
      .filter((q) => q.kind === 'photo')
      .flatMap((q) =>
        (((changed.has(q.id) ? changed.get(q.id) : q.value) as string[] | null) ?? []).map((id) => ({
          id,
          q
        }))
      );
    if (photos.length > 10 || new Set(photos.map((p) => p.id)).size !== photos.length)
      fail('INVALID_INPUT', 'Choose up to ten distinct photos for this checklist.');
    for (const { id, q } of photos) {
      if (q.assets.some((x) => x.id === id)) continue;
      const asset = await ownedAsset(db, ctx, parent, id);
      if (
        !['image/jpeg', 'image/png', 'image/heif', 'image/heic'].includes(asset.mimeType) ||
        asset.byteCount >= 50000000
      )
        fail('INVALID_INPUT', 'Checklist photos must be JPEG, PNG or HEIC and smaller than 50 MB.');
    }
    if (checklist.questions.some((q) => q.kind === 'photo' && changed.has(q.id))) {
      await db.query('DELETE FROM checklist_photos WHERE tenant_id=$1 AND instance_id=$2', [
        t,
        input.instanceId
      ]);
      for (const [i, p] of photos.entries())
        await db.query(
          'INSERT INTO checklist_photos(tenant_id,instance_id,question_id,asset_id,position) VALUES($1,$2,$3,$4,$5)',
          [t, input.instanceId, p.q.id, p.id, i + 1]
        );
    }
    for (const [id, value] of changed) {
      if (value == null)
        await db.query(
          'DELETE FROM checklist_answers WHERE tenant_id=$1 AND instance_id=$2 AND question_id=$3',
          [t, input.instanceId, id]
        );
      else
        await db.query(
          `INSERT INTO checklist_answers(tenant_id,instance_id,question_id,value,answered_by,updated_at) VALUES($1,$2,$3,$4,$5,now())
   ON CONFLICT(tenant_id,instance_id,question_id) DO UPDATE SET value=excluded.value,answered_by=excluded.answered_by,updated_at=excluded.updated_at`,
          [t, input.instanceId, id, JSON.stringify(value), ctx.actor.memberId]
        );
    }
    await db.query(
      'UPDATE checklist_instances SET revision=revision+1,saved_at=now(),acknowledged_missing_at=NULL WHERE tenant_id=$1 AND id=$2',
      [t, input.instanceId]
    );
    return (await rows(db, t, b.itemId)).find((x) => x.id === input.instanceId)!;
  });
}
export async function checklistCompletionWarnings(
  db: PoolClient,
  ctx: FieldRecordContext,
  visitId: string,
  acknowledge: boolean
) {
  const parent: FieldParent = { kind: 'visit', id: visitId },
    b = await fieldParent(db, ctx, parent);
  if (
    !commercialFacts(b.policy, {
      featureId: 'OPS075',
      operation: 'write',
      surface: 'api',
      target: b.target
    }).has('plan.connect_or_above')
  )
    return [];
  const list = await rows(db, ctx.actor.tenantId, b.itemId);
  const warnings = list
    .filter((c) => c.missing.length)
    .map((c) => ({ instanceId: c.id, missing: c.missing }));
  if (!warnings.length) return [];
  fieldDecision(b, 'OPS075');
  if (acknowledge) {
    for (const w of warnings) {
      const changed = await db.query(
        'UPDATE checklist_instances SET acknowledged_missing_at=now() WHERE tenant_id=$1 AND id=$2 AND acknowledged_missing_at IS NULL',
        [ctx.actor.tenantId, w.instanceId]
      );
      if (changed.rowCount)
        await db.query(
          `INSERT INTO audit_events(tenant_id,actor_type,actor_id,event_type,object_type,object_id,safe_diff,request_id) VALUES($1,'member',$2,'checklist.incomplete_acknowledged','checklist',$3,$4,gen_random_uuid())`,
          [ctx.actor.tenantId, ctx.actor.memberId, w.instanceId, { visitId, missing: w.missing }]
        );
    }
  }
  return warnings;
}
