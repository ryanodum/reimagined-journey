import { date as calendarDate } from './jobs-access.ts';
import type { PoolClient } from 'pg';
import {
  authorize,
  authorizeNamed,
  grantedScope,
  type Target,
  type TrustedPolicyContext,
} from '../../policy/src/index.ts';
import { clientPolicyTarget, CrmError, crmMutation } from './crm.ts';
import type { IdentityPrincipal } from './identity.ts';

export type EntityKind = 'client' | 'property' | 'quote' | 'job' | 'invoice' | 'member';
export type FieldType = 'text' | 'numeric' | 'area' | 'date' | 'dropdown' | 'boolean';
type Db = PoolClient;
type Context = { actor: IdentityPrincipal; policy: TrustedPolicyContext };
export type RecordKey = { entityKind: EntityKind; entityId: string };
const baseColumns =
  'id,name,entity_kind AS "entityKind",field_type AS "fieldType",options,transferable,client_visible AS "clientVisible",report_visible AS "reportVisible",revision';
const tables = {
  client: 'clients',
  property: 'properties',
  quote: 'quotes',
  job: 'jobs',
  invoice: 'invoices',
  member: 'members',
} as const;
function invalid(s: string): never {
  throw new CrmError('INVALID_INPUT', s);
}
function unavailable(): never {
  throw new CrmError('FORBIDDEN', 'Custom fields are unavailable for this account or record.');
}
function missing(): never {
  throw new CrmError('NOT_FOUND', 'Record unavailable.');
}
function conflict(s: string): never {
  throw new CrmError('CONFLICT', s);
}
function id(value: string) {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value))
    invalid('Expected a UUID.');
  return value;
}
function kind(value: EntityKind) {
  if (!Object.hasOwn(tables, value)) invalid('Unknown record type.');
  return value;
}
function validateRevision(n: number) {
  if (!Number.isSafeInteger(n) || n < 0) invalid('Invalid expected revision.');
}
function config(ctx: Context, write: boolean, input?: object) {
  const target = {
    id: ctx.actor.tenantId,
    tenantId: ctx.actor.tenantId,
    allowedInputs: [
      'requestId',
      'id',
      'expectedRevision',
      'entityKind',
      'name',
      'fieldType',
      'options',
      'transferable',
      'clientVisible',
      'reportVisible',
    ],
  };
  const req = {
    target,
    featureId: 'OPS018',
    operation: write ? ('write' as const) : ('read' as const),
    surface: 'api' as const,
    inputFields: Object.keys(input ?? {}),
  };
  if (
    !(write ? authorize(ctx.policy, req) : authorizeNamed(ctx.policy, 'customFieldDefinitions', req)).allowed
  )
    unavailable();
}
async function recordTarget(db: Db, ctx: Context, key: RecordKey): Promise<Target & { locked?: boolean }> {
  const k = kind(key.entityKind),
    t = ctx.actor.tenantId,
    rid = id(key.entityId);
  const base = { tenantId: t, id: rid };
  if (k === 'client') return { ...base, ...(await clientPolicyTarget(db, ctx.actor, rid)) };
  if (k === 'member') {
    if (!['owner', 'admin'].includes(String(ctx.policy.principal.role))) unavailable();
    if (!(await db.query('SELECT FROM members WHERE tenant_id=$1 AND id=$2', [t, rid])).rowCount) missing();
    return base;
  }
  if(k==='job'){
    const job=(await db.query<{owner_id:string|null;member_ids:string[];crew_ids:string[];status:string}>(`SELECT a.owner_id,a.member_ids,a.crew_ids,j.status FROM fsm.job_access a
      JOIN jobs j ON(j.tenant_id,j.id)=(a.tenant_id,a.id) WHERE a.tenant_id=$1 AND a.id=$2`,[t,rid])).rows[0]??missing();
    return {...base,ownerId:job.owner_id??undefined,memberIds:job.member_ids,crewIds:job.crew_ids,locked:['closed','archived'].includes(job.status)};
  }
  const owner = k === 'quote' ? 'src.salesperson_id' : k === 'property' ? 'c.created_by' : 'NULL::uuid';
  const state =
    k === 'quote' ? 'src.status' : k === 'invoice' ? 'src.state' : 'NULL::text';
  const jobRelation =
    k === 'property'
      ? 'j.property_id=src.id'
      : k === 'quote'
        ? 'j.quote_id=src.id'
        : 'EXISTS(SELECT FROM invoice_sources s WHERE s.tenant_id=src.tenant_id AND s.invoice_id=src.id AND s.job_id=j.id)';
  const work = 'FROM jobs j JOIN visits v ON (v.tenant_id,v.job_id)=(j.tenant_id,j.id)';
  const filter = ' WHERE j.tenant_id=src.tenant_id AND j.client_id=src.client_id AND ' + jobRelation;
  const result = await db.query<{
    owner: string | null;
    memberIds: string[];
    crewIds: string[];
    state: string;
  }>(
    `SELECT ${owner} owner,${state} state,
    ARRAY(SELECT DISTINCT a.member_id ${work} JOIN schedule_assignments a ON (a.tenant_id,a.schedule_item_id)=(v.tenant_id,v.schedule_item_id) ${filter}) AS "memberIds",
    ARRAY(SELECT DISTINCT a.crew_id ${work} JOIN schedule_crews a ON (a.tenant_id,a.schedule_item_id)=(v.tenant_id,v.schedule_item_id) ${filter}) AS "crewIds"
    FROM ${tables[k]} src JOIN clients c ON(c.tenant_id,c.id)=(src.tenant_id,src.client_id)
    WHERE src.tenant_id=$1 AND src.id=$2 AND c.merged_into IS NULL ${k === 'property' ? ' AND src.merged_into IS NULL' : ''}`,
    [t, rid],
  );
  const row = result.rows[0] ?? missing();
  const locked =
    (k === 'quote' && !['draft', 'changes_requested'].includes(row.state)) ||
    (k === 'invoice' && row.state !== 'draft');
  return { ...base, locked, ownerId: row.owner ?? undefined, memberIds: row.memberIds, crewIds: row.crewIds };
}
async function access(db: Db, ctx: Context, key: RecordKey, write: boolean, transfer = false) {
  const target = await recordTarget(db, ctx, key);
  const crews = await db.query<{ id: string }>(
    'SELECT crew_id id FROM fsm.current_crew_memberships WHERE tenant_id=$1 AND member_id=$2',
    [ctx.actor.tenantId, ctx.actor.memberId],
  );
  const policy = {
    ...ctx.policy,
    principal: { ...ctx.policy.principal, crewIds: crews.rows.map((r) => r.id) },
  };
  const req = {
    target,
    featureId: 'OPS019',
    operation: write ? ('write' as const) : ('read' as const),
    surface: 'api' as const,
  };
  if (
    !authorizeNamed(policy, `customFields.${key.entityKind}.${req.operation}`, req).allowed ||
    (transfer && !authorize(policy, req).allowed)
  )
    unavailable();
  if (write && target.locked) conflict('This document or job is locked.');
  // A UI hint uses the same grants and record state as the command. Every write
  // loads them again inside its own tenant-locked transaction.
  const projectedPolicy = {
    ...policy,
    evidence: {
      ...policy.evidence,
      transition: {
        expected: 'editable',
        current: target.locked ? 'locked' : 'editable',
        permitted: !target.locked,
      },
    },
  };
  const projectedRequest = { ...req, operation: 'write' as const };
  const editable =
    !target.locked &&
    authorizeNamed(projectedPolicy, `customFields.${key.entityKind}.write`, projectedRequest).allowed;
  return {
    editable,
    canTransfer:
      editable &&
      ['job', 'quote', 'invoice'].includes(key.entityKind) &&
      authorize(projectedPolicy, projectedRequest).allowed,
  };
}
export async function customFieldAccess(db: Db, ctx: Context, key: RecordKey) {
  return access(db, ctx, key, false);
}
export interface Definition {
  id: string;
  name: string;
  entityKind: EntityKind;
  fieldType: FieldType;
  options: string[] | null;
  transferable: boolean;
  clientVisible: boolean;
  reportVisible: boolean;
  revision: number;
}
export interface DefineInput extends Omit<Definition, 'id' | 'revision' | 'options'> {
  id?: string | null;
  requestId: string;
  expectedRevision: number;
  options?: string[] | null;
}
export async function definitions(db: Db, ctx: Context, entityKind: EntityKind) {
  config(ctx, false);
  return (
    await db.query<Definition>(
      `SELECT ${baseColumns} FROM custom_field_definitions WHERE tenant_id=$1 AND entity_kind=$2 ORDER BY name,id`,
      [ctx.actor.tenantId, kind(entityKind)],
    )
  ).rows;
}
export async function defineCustomField(db: Db, ctx: Context, input: DefineInput) {
  config(ctx, true, input);
  validateRevision(input.expectedRevision);
  kind(input.entityKind);
  if (!['text', 'numeric', 'area', 'date', 'dropdown', 'boolean'].includes(input.fieldType))
    invalid('Unknown field type.');
  const name = input.name?.trim();
  if (!name || name.length > 255 || name.includes('\0'))
    invalid('Enter a field name of up to 255 characters.');
  const choices = input.options ?? [];
  if (
    !Array.isArray(choices) ||
    choices.some((x) => typeof x !== 'string' || !x.trim() || x.length > 255 || x.includes('\0')) ||
    new Set(choices).size !== choices.length ||
    (input.fieldType === 'dropdown') !== choices.length > 0
  )
    invalid('Dropdowns require distinct non-empty choices.');
  if (input.entityKind === 'member' && (input.transferable || input.clientVisible))
    invalid('Team member fields are private to the business.');
  const tenant = ctx.actor.tenantId;
  return crmMutation(
    db,
    ctx.actor,
    'custom_field.defined',
    input,
    'custom_field_definition',
    input.id ?? null,
    async () => {
      const args = [
        tenant,
        input.entityKind,
        input.fieldType,
        name,
        input.fieldType === 'dropdown' ? JSON.stringify(choices) : null,
        input.transferable,
        input.clientVisible,
        input.reportVisible,
      ];
      const duplicate = await db.query(
        'SELECT FROM custom_field_definitions WHERE tenant_id=$1 AND entity_kind=$2 AND name=$3 AND id IS DISTINCT FROM $4',
        [tenant, input.entityKind, name, input.id ?? null],
      );
      if (duplicate.rowCount) conflict('A field with that name already exists for this record type.');
      if (input.id) {
        const current =
          (
            await db.query<Definition>(
              `SELECT ${baseColumns} FROM custom_field_definitions WHERE tenant_id=$1 AND id=$2 FOR UPDATE`,
              [tenant, id(input.id)],
            )
          ).rows[0] ?? missing();
        if (current.revision !== input.expectedRevision)
          conflict('Field definition changed. Reload before saving.');
        if (current.entityKind !== input.entityKind || current.fieldType !== input.fieldType)
          invalid('Record type and field type are permanent.');
        if (current.transferable && !input.transferable)
          conflict('An enabled transfer cannot be turned off.');
        if (
          input.fieldType === 'dropdown' &&
          (
            await db.query(
              'SELECT FROM custom_field_values WHERE tenant_id=$1 AND definition_id=$2 AND NOT(text_value=ANY($3::text[])) LIMIT 1',
              [tenant, input.id, choices],
            )
          ).rowCount
        )
          conflict('A removed choice is in use.');
        return (
          await db.query<Definition>(
            `UPDATE custom_field_definitions SET name=$4,options=$5,transferable=$6,client_visible=$7,report_visible=$8 WHERE tenant_id=$1 AND entity_kind=$2 AND field_type=$3 AND id=$9 RETURNING ${baseColumns}`,
            [...args, input.id],
          )
        ).rows[0]!;
      }
      if (input.expectedRevision !== 0) conflict('A new field starts at revision zero.');
      return (
        await db.query<Definition>(
          `INSERT INTO custom_field_definitions(tenant_id,entity_kind,field_type,name,options,transferable,client_visible,report_visible) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING ${baseColumns}`,
          args,
        )
      ).rows[0]!;
    },
  );
}
export async function recordCustomFields(db: Db, ctx: Context, key: RecordKey, report = false) {
  await access(db, ctx, key, false);
  if (report && grantedScope(ctx.policy.grants, 'reports', 'read') !== 'all') unavailable();
  return (
    await db.query(
      `SELECT d.id AS "definitionId",d.name,d.field_type AS "fieldType",d.options,c.value#>>'{}' AS value,c.area_unit AS unit,
    coalesce(c.inherited,false) AS inherited,coalesce(c.revision,0) AS revision,d.client_visible AS "clientVisible",d.report_visible AS "reportVisible"
    FROM custom_field_definitions d LEFT JOIN custom_field_cells c ON(c.tenant_id,c.definition_id)=(d.tenant_id,d.id) AND c.entity_kind=$2 AND c.entity_id=$3
    WHERE d.tenant_id=$1 AND (d.entity_kind=$2 OR c.inherited) AND (NOT $4 OR (d.report_visible AND c.value IS NOT NULL)) ORDER BY d.name,c.origin_value_id`,
      [ctx.actor.tenantId, key.entityKind, key.entityId, report],
    )
  ).rows;
}
export interface ValueInput extends RecordKey {
  requestId: string;
  definitionId: string;
  expectedRevision: number;
  text?: string | null;
  date?: string | null;
  decimal?: string | null;
  boolean?: boolean | null;
  unit?: string | null;
}
export async function setCustomFieldValue(db: Db, ctx: Context, input: ValueInput) {
  await access(db, ctx, input, true);
  validateRevision(input.expectedRevision);
  const t = ctx.actor.tenantId;
  return crmMutation(
    db,
    ctx.actor,
    'custom_field.value_updated',
    input,
    input.entityKind,
    input.entityId,
    async () => {
      const def =
        (
          await db.query<Definition>(
            `SELECT ${baseColumns} FROM custom_field_definitions WHERE tenant_id=$1 AND id=$2 AND entity_kind=$3`,
            [t, id(input.definitionId), input.entityKind],
          )
        ).rows[0] ?? missing();
      const type = def.fieldType;
      const validText =
        typeof input.text === 'string' &&
        input.text.length > 0 &&
        input.text.length <= 10000 &&
        !input.text.includes('\0');
      const validDecimal =
        typeof input.decimal === 'string' &&
        input.decimal.length <= 512 &&
        /^[+-]?\d+(?:\.\d+)?$/.test(input.decimal);
      if (
        [input.text, input.decimal, input.boolean, input.date].filter((x) => x != null).length !== 1 ||
        ((type === 'text' || type === 'dropdown') && !validText) ||
        ((type === 'numeric' || type === 'area') && !validDecimal) ||
        (type === 'date' && typeof input.date !== 'string') ||
        (type === 'boolean' && typeof input.boolean !== 'boolean') ||
        (type === 'dropdown' && !def.options?.includes(input.text!)) ||
        (type === 'area'
          ? typeof input.unit !== 'string' ||
            !input.unit.trim() ||
            input.unit.length > 255 ||
            input.unit.includes('\0')
          : input.unit != null)
      )
        invalid('Value does not match this field’s type, choices or unit.');
      const row = (
        await db.query<{ revision: number }>(
          'SELECT revision FROM custom_field_values WHERE tenant_id=$1 AND definition_id=$2 AND entity_id=$3',
          [t, def.id, input.entityId],
        )
      ).rows[0];
      if ((row?.revision ?? 0) !== input.expectedRevision)
        conflict('This value changed. Reload before saving.');
      return (
        await db.query<{ id: string; revision: number }>(
          `INSERT INTO custom_field_values(tenant_id,definition_id,entity_kind,entity_id,field_type,text_value,numeric_value,boolean_value,area_unit,date_value)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT(tenant_id,definition_id,entity_id) DO UPDATE SET text_value=EXCLUDED.text_value,numeric_value=EXCLUDED.numeric_value,boolean_value=EXCLUDED.boolean_value,area_unit=EXCLUDED.area_unit,date_value=EXCLUDED.date_value RETURNING id,revision`,
          [
            t,
            def.id,
            input.entityKind,
            input.entityId,
            type,
            input.text ?? null,
            input.decimal ?? null,
            input.boolean ?? null,
            input.unit?.trim() ?? null,
            type === 'date' ? calendarDate(input.date!) : null,
          ],
        )
      ).rows[0]!;
    },
  );
}
export async function transferCustomFields(db: Db, ctx: Context, input: RecordKey & { requestId: string }) {
  if (!['quote', 'job', 'invoice'].includes(input.entityKind))
    invalid('Select a quote, job or invoice as the destination.');
  await access(db, ctx, input, true, true);
  return crmMutation(
    db,
    ctx.actor,
    'custom_field.transferred',
    input,
    input.entityKind,
    input.entityId,
    async () => {
      const r = await db.query<{ copied: number }>('SELECT fsm.transfer_custom_fields($1,$2,$3) AS copied', [
        ctx.actor.tenantId,
        input.entityKind,
        input.entityId,
      ]);
      return r.rows[0]!;
    },
  );
}
/** Called after Client Hub verifies recipient, delivery and property scope. */
export async function customerDocumentCustomFields(
  db: Db,
  t: string,
  clientId: string,
  k: 'quote' | 'invoice',
  documentId: string,
  contactId: string,
  email: string,
) {
  const snapshot =
    k === 'quote'
      ? `SELECT r.customer_fields FROM quote_deliveries d JOIN quote_revisions r ON (r.tenant_id,r.quote_id,r.revision)=(d.tenant_id,d.quote_id,d.revision)
        JOIN quotes q ON (q.tenant_id,q.id,q.client_id)=(d.tenant_id,d.quote_id,d.client_id)
        WHERE d.tenant_id=$1 AND d.client_id=$2 AND d.quote_id=$3 AND d.contact_id=$4 AND d.sent_at IS NOT NULL AND q.status NOT IN('draft','archived') ORDER BY d.sent_at DESC,d.id DESC LIMIT 1`
      : `SELECT d.customer_fields FROM invoice_deliveries d JOIN invoices i ON(i.tenant_id,i.id)=(d.tenant_id,d.invoice_id)
        WHERE i.tenant_id=$1 AND i.client_id=$2 AND i.id=$3 AND i.state IN('issued','paid') AND d.state='sent'
        AND (d.recipient_ref=$4::text OR lower(d.recipient_ref)=$5) ORDER BY d.document_revision DESC,d.due_at DESC,d.id DESC LIMIT 1`;
  return (
    await db.query<{ name: string; value: string | boolean; unit: string | null }>(
      `SELECT item->>'name' name,item->'value' value,item->>'unit' unit FROM (${snapshot}) s
    CROSS JOIN LATERAL jsonb_array_elements(s.customer_fields) WITH ORDINALITY AS items(item,n)
    JOIN custom_field_definitions d ON d.tenant_id=$1 AND d.id=(item->>'definitionId')::uuid AND d.client_visible
    WHERE fsm.custom_fields_enabled($1) ORDER BY n`,
      [t, clientId, documentId, contactId, ...(k === 'invoice' ? [email] : [])],
    )
  ).rows;
}
