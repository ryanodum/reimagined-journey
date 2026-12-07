import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { authorize, type TrustedPolicyContext } from '../../policy/src/index.ts';
import { TeamError } from './team.ts';
export const triggers = {
  job: ['active', 'action_required', 'requires_invoicing', 'closed', 'archived'],
  visit: ['scheduled', 'completed'],
  payment: ['received'],
  membership: ['active', 'past_due', 'paused', 'expired', 'canceled'],
  quote: ['draft', 'awaiting_response', 'changes_requested', 'approved', 'converted', 'archived'],
  invoice: ['draft', 'issued', 'paid', 'written_off', 'void', 'reverted'],
} as const;
export type AutoFeature = 'AP-095' | 'AP-096' | 'AP-097' | 'AP-098';
export interface Condition {
  field: 'status' | 'client_tag' | 'line_item' | 'value_minor';
  comparison: 'equals' | 'includes' | 'excludes' | 'gte' | 'lte' | 'gt' | 'lt';
  operand: string;
}
export interface Action {
  action:
    | 'send_notice'
    | 'add_tag'
    | 'archive_quote'
    | 'archive_stale'
    | 'send_sms'
    | 'remove_tag'
    | 'create_task'
    | 'update_stage';
  payload?: { body?: string; title?: string; dueOffsetDays?: number; stageId?: string; systemKey?: string };
  tag?: string;
  subject?: string;
  body?: string;
}
export interface Rule {
  stableKey: string;
  expectedVersion: number;
  name: string;
  objectKind: keyof typeof triggers;
  trigger: string;
  days: number;
  delayDirection?:'before'|'after';
  localHour?: number | null;
  enabled: boolean;
  conditions: Condition[];
  actions: Action[];
}
export function automationAccess(policy: TrustedPolicyContext, featureId: AutoFeature) {
  if (
    !authorize(policy, {
      featureId,
      operation: 'write',
      surface: 'api',
      target: { tenantId: policy.account.id, id: policy.account.id },
    }).allowed
  )
    throw new TeamError(
      'FORBIDDEN',
      'Automation configuration requires an authorized administrator on Grow or Plus.',
    );
}
function bad(message: string): never {
  throw new TeamError('INVALID_INPUT', message);
}
function plain(s: unknown, max: number) {
  return typeof s === 'string' && s.trim().length > 0 && s.length <= max;
}
function validate(rule: Rule) {
  if (
    !/^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i.test(rule.stableKey) ||
    !Number.isSafeInteger(rule.expectedVersion) ||
    rule.expectedVersion < 0
  )
    bad('Invalid rule key or version.');
  if (
    !plain(rule.name, 160) ||
    !Object.hasOwn(triggers, rule.objectKind) ||
    !(triggers[rule.objectKind] as readonly string[]).includes(rule.trigger)
  )
    bad('Choose a supported transition.');
  if (
    !Number.isInteger(rule.days) ||
    rule.days < 0 ||
    rule.days > 90 ||
    !(rule.localHour == null || [8, 19].includes(rule.localHour))
  )
    bad('Choose up to 90 days and a supported delivery time.');
  if (rule.conditions.length > 6) bad('Use at most six conditions.');
  for (const c of rule.conditions)
    if (
      !['status', 'client_tag', 'line_item', 'value_minor'].includes(c.field) ||
      (c.field === 'value_minor'
        ? !['equals', 'gte', 'lte', 'gt', 'lt'].includes(c.comparison) || !/^-?\d{1,20}$/.test(c.operand)
        : !['equals', 'includes', 'excludes'].includes(c.comparison)) ||
      !plain(c.operand, 160)
    )
      bad('Invalid automation condition.');
  if (
    !['after', 'before'].includes(rule.delayDirection ?? 'after') ||
    (rule.delayDirection === 'before' &&
      !(
        (rule.objectKind === 'visit' && rule.trigger === 'scheduled') ||
        (rule.objectKind === 'membership' && rule.trigger === 'active')
      ))
  )
    bad('Before timing requires a scheduled visit or an active membership renewal.');
  if (!rule.actions.length || rule.actions.length > 100) bad('Choose between one and 100 actions.');
  for (const a of rule.actions) {
    if (a.action === 'archive_quote' && rule.objectKind === 'quote') continue;
    if (a.action === 'archive_stale') continue;
    if (a.action === 'send_sms' && plain(a.payload?.body ?? a.body, 1600)) continue;
    if (
      a.action === 'create_task' &&
      plain(a.payload?.title, 200) &&
      Number.isInteger(a.payload?.dueOffsetDays ?? 0) &&
      (a.payload?.dueOffsetDays ?? 0) >= 0 &&
      (a.payload?.dueOffsetDays ?? 0) <= 365
    )
      continue;
    if (
      a.action === 'update_stage' &&
      (plain(a.payload?.systemKey, 80) ||
        /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(a.payload?.stageId ?? ''))
    )
      continue;
    if ((a.action === 'add_tag' || a.action === 'remove_tag') && plain(a.tag, 100)) continue;
    if (a.action === 'send_notice' && plain(a.subject, 160) && plain(a.body, 1600)) {
      for (const m of (a.subject! + ' ' + a.body!).matchAll(/\{\{([^}]+)\}\}/g))
        if (!['client', 'document', 'business', 'amount', 'date', 'link'].includes(m[1]))
          bad('Unknown notice variable.');
      continue;
    }
    bad('Archive is limited to quotes. Notices require a subject and body, and tags require a name.');
  }
}
export async function rules(db: PoolClient, t: string, key?: string) {
  return (
    await db.query<Rule & { id: string; version: number }>(
      `SELECT DISTINCT ON (r.stable_key) r.id,r.stable_key AS "stableKey",r.version,r.name,r.trigger_object AS "objectKind",r.trigger_event AS trigger,r.delay_direction AS "delayDirection",r.delay_days AS days,r.local_hour AS "localHour",r.enabled,
 coalesce((SELECT jsonb_agg(jsonb_build_object('field',field,'comparison',comparison,'operand',operand) ORDER BY position) FROM automation_conditions WHERE tenant_id=r.tenant_id AND definition_id=r.id),'[]') AS conditions,
 coalesce((SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object('action',a.action,'tag',a.tag_value,'subject',m.subject,'body',m.body,'payload',a.action_payload)) ORDER BY position) FROM automation_actions a LEFT JOIN message_templates m ON (m.tenant_id,m.id)=(a.tenant_id,a.template_id) WHERE a.tenant_id=r.tenant_id AND a.definition_id=r.id),'[]') AS actions
 FROM automation_definitions r WHERE r.tenant_id=$1 AND ($2::uuid IS NULL OR stable_key=$2) ORDER BY stable_key,version DESC`,
      [t, key ?? null],
    )
  ).rows;
}
export async function publish(db: PoolClient, t: string, member: string, rule: Rule) {
  validate(rule);
  const current = (await rules(db, t, rule.stableKey))[0];
  if ((current?.version ?? 0) !== rule.expectedVersion)
    throw new TeamError('CONFLICT', 'A newer revision exists. Reload before saving.');
  if (current?.enabled)
    await db.query('UPDATE automation_definitions SET enabled=false WHERE tenant_id=$1 AND id=$2', [
      t,
      current.id,
    ]);
  const version = rule.expectedVersion + 1,
    id = randomUUID();
  await db.query(
    'INSERT INTO automation_definitions(tenant_id,id,stable_key,version,name,trigger_object,trigger_event,delay_days,local_hour,enabled,configured_by,delay_direction) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)',
    [
      t,
      id,
      rule.stableKey,
      version,
      rule.name.trim(),
      rule.objectKind,
      rule.trigger,
      rule.days,
      rule.localHour,
      rule.enabled,
      member,
      rule.delayDirection ?? 'after',
    ],
  );
  for (const [i, c] of rule.conditions.entries())
    await db.query(
      'INSERT INTO automation_conditions(tenant_id,definition_id,position,field,comparison,operand) VALUES($1,$2,$3,$4,$5,$6)',
      [t, id, i + 1, c.field, c.comparison, c.operand.trim()],
    );
  for (const [i, a] of rule.actions.entries()) {
    const tpl = a.action === 'send_notice' ? randomUUID() : null;
    if (tpl)
      await db.query(
        "INSERT INTO message_templates(tenant_id,id,kind,channel,locale,revision,subject,body,variable_keys,updated_by) VALUES($1,$2,$3,'email','en',1,$4,$5,ARRAY['client','document','business','amount','date','link'],$6)",
        [t, tpl, 'automation/' + tpl, a.subject, a.body, member],
      );
    await db.query(
      'INSERT INTO automation_actions(tenant_id,definition_id,position,action,template_id,tag_value,action_payload) VALUES($1,$2,$3,$4,$5,$6,$7)',
      [
        t,
        id,
        i + 1,
        a.action,
        tpl,
        ['add_tag', 'remove_tag'].includes(a.action) ? a.tag!.trim() : null,
        a.action === 'send_sms' ? { body: a.payload?.body ?? a.body } : (a.payload ?? null),
      ],
    );
  }
  return { stableKey: rule.stableKey, id, version };
}
export function matches(conditions: Condition[], values: Partial<Record<Condition['field'], string[]>>) {
  return conditions.every((c) => {
    const operand = c.operand.trim().toLowerCase(),
      items = (values[c.field] ?? []).map((s) => s.toLowerCase());
    if (c.field === 'value_minor') {
      if (!items.length || !/^-?\d+$/.test(items[0]) || !/^-?\d+$/.test(operand)) return false;
      const n = BigInt(items[0]),
        threshold = BigInt(operand);
      switch (c.comparison) {
        case 'gte':
          return n >= threshold;
        case 'lte':
          return n <= threshold;
        case 'gt':
          return n > threshold;
        case 'lt':
          return n < threshold;
        default:
          return n === threshold;
      }
    }
    if (c.comparison === 'equals') return items.includes(operand);
    const found = items.some((s) => s.includes(operand));
    return c.comparison === 'includes' ? found : !found;
  });
}
