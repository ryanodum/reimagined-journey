import { createHash, randomUUID } from 'node:crypto';
import { date as calendarDate } from './jobs-access.ts';
import type { PoolClient } from 'pg';
import { CrmError, normalizeContactMethod } from './crm.ts';
import type { IdentityPrincipal } from './identity.ts';
import { csvFile, decodeSource, invalid, parseImport, vcardFile } from './crm-file-formats.ts';
import type { ColumnMap, Format, Row } from './crm-file-formats.ts';

type Actor = Pick<IdentityPrincipal, 'tenantId' | 'memberId' | 'sessionId'>;
type Json = Record<string, unknown>;
export interface ClientImport {
  requestId: string;
  format: Format;
  contentBase64: string;
  mapping?: ColumnMap[];
}
export interface ClientExport {
  requestId: string;
  format: 'csv' | 'vcard';
  tag?: string;
}
type FileResult = { name: string; contentBase64: string };
type ImportResult = { transferId: string; clientCount: number; createdCount: number; updatedCount: number };
type ExportResult = { transferId: string; clientCount: number; files: FileResult[] };
function id(v: unknown) {
  if (typeof v !== 'string' || !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(v))
    invalid('Expected a UUID.');
  return v.toLowerCase();
}
function str(v: unknown, max = 255): string {
  if (typeof v !== 'string' || !v.trim() || v.length > max || v.includes('\0'))
    invalid('A required text value is invalid.');
  return v.trim();
}
function optional(v: unknown, max = 255) {
  return v == null || v === '' ? null : str(v, max);
}
function obj(v: unknown): Json {
  if (!v || typeof v !== 'object' || Array.isArray(v)) invalid('Expected a record.');
  return v as Json;
}
function array(v: unknown): unknown[] {
  if (!Array.isArray(v)) invalid('Expected an array.');
  return v;
}
function cells(raw: string | undefined): unknown[] {
  if (!raw) return [];
  try {
    return array(JSON.parse(raw));
  } catch {
    invalid('Malformed JSON list.');
  }
}
function bool(v: unknown, fallback = false) {
  if (v == null) return fallback;
  if (typeof v !== 'boolean') invalid('Expected a true or false value.');
  return v;
}
function hash(s: Buffer | string) {
  return createHash('sha256').update(s).digest();
}
function conflict(s: string): never {
  throw new CrmError('CONFLICT', s);
}
async function atomic<T>(db: PoolClient, fn: () => Promise<T>) {
  await db.query('SAVEPOINT crm_file_operation');
  try {
    const result = await fn();
    await db.query('RELEASE SAVEPOINT crm_file_operation');
    return result;
  } catch (err) {
    await db.query('ROLLBACK TO SAVEPOINT crm_file_operation');
    await db.query('RELEASE SAVEPOINT crm_file_operation');
    throw err;
  }
}
type FieldImportPolicy = { fieldsEnabled:boolean; fieldGrants:string[] };
export async function requireCrmTransferAdmin(db: PoolClient, actor: Actor, action: 'import' | 'export') {
  const t = id(actor.tenantId);
  // Hold the same tenant lock as subscription, record mutation, and access changes until commit.
  await db.query('SELECT id FROM tenants WHERE id=$1 AND id=fsm.tenant_id() FOR UPDATE', [t]);
  const r = await db.query<{currency:string} & FieldImportPolicy>(
    `SELECT t.currency,fsm.custom_fields_enabled(t.id) AS "fieldsEnabled",
    ARRAY(SELECT cap.capability FROM role_capabilities cap
      LEFT JOIN member_permissions override ON(override.tenant_id,override.member_id,override.capability,override.action)=(t.id,m.id,cap.capability,cap.action)
      WHERE cap.role_key=m.role_key AND ((cap.capability IN ('clients','properties') AND cap.action='edit')
        OR (cap.capability='settings' AND cap.action='configure')) AND
        CASE WHEN override.effect='deny' THEN false ELSE coalesce(override.scope,cap.scope)='all' END) AS "fieldGrants"
    FROM tenants t JOIN members m ON m.tenant_id=t.id JOIN access_sessions a ON(a.tenant_id,a.member_id)=(m.tenant_id,m.id)
    JOIN subscriptions s ON s.tenant_id=t.id AND s.valid_during @> statement_timestamp() AND s.state IN ('trial','paid')
    LEFT JOIN role_capabilities g ON g.role_key=m.role_key AND g.capability='clients' AND g.action=$4
    LEFT JOIN member_permissions p ON p.tenant_id=t.id AND p.member_id=m.id AND p.capability='clients' AND p.action=$4
    WHERE t.id=$1 AND t.id=fsm.tenant_id() AND t.access_state='open' AND m.id=$2 AND m.state='active'
      AND m.role_key IN ('owner','admin') AND a.id=$3 AND a.revoked_at IS NULL AND a.expires_at>clock_timestamp()
      AND CASE WHEN p.effect='deny' THEN false WHEN p.effect='allow' THEN p.scope='all' ELSE g.scope='all' END FOR SHARE OF m,a`,
    [t, actor.memberId, actor.sessionId, action]
  );
  if (!r.rowCount) throw new CrmError('FORBIDDEN', 'This transfer requires active administrator access.');
  return r.rows[0];
}
async function openTransfer(
  db: PoolClient,
  a: Actor,
  key: string,
  format: Format,
  direction: 'import' | 'export',
  digest: Buffer
) {
  const t = a.tenantId;
  const prior = (
    await db.query<{
      id: string;
      actor_id: string;
      direction: string;
      file_format: string;
      mapping: { commandSha256: string; result: ImportResult | { clientCount: number } };
    }>(
      `
    SELECT id,actor_id,direction,file_format,content_sha256,mapping FROM data_transfers WHERE tenant_id=$1 AND idempotency_key=$2`,
      [t, id(key)]
    )
  ).rows[0];
  if (prior) {
    if (
      prior.actor_id !== a.memberId ||
      prior.direction !== direction ||
      prior.file_format !== format ||
      prior.mapping.commandSha256 !== digest.toString('hex')
    )
      conflict('Transfer key was already used for different content.');
    return { transfer: prior.id, prior: prior.mapping.result };
  }
  const transfer = randomUUID();
  await db.query(
    `INSERT INTO data_transfers(tenant_id,id,actor_id,kind,direction,file_format,status,object_key,mapping,idempotency_key)
    VALUES($1,$2,$3,'clients',$4,$5,'staging',$6,$7,$8)`,
    [
      t,
      transfer,
      a.memberId,
      direction,
      format,
      'crm-transfer/' + transfer,
      JSON.stringify({ commandSha256: digest.toString('hex') }),
      key
    ]
  );
  return { transfer, prior: null };
}
async function finish(db: PoolClient, t: string, transfer: string, metadata: unknown, contentDigest: Buffer) {
  await db.query(
    "UPDATE data_transfers SET status='committed',committed_at=now(),mapping=mapping || $3::jsonb,content_sha256=$4 WHERE tenant_id=$1 AND id=$2",
    [t, transfer, JSON.stringify(metadata), contentDigest]
  );
}
function methods(contact: Json) {
  const result = array(contact.methods ?? []).map((raw) => {
    const m = obj(raw);
    if (m.kind !== 'phone' && m.kind !== 'email') invalid('Unsupported contact method.');
    return {
      kind: m.kind as 'phone' | 'email',
      value: normalizeContactMethod(m.kind, m.value as string),
      label: optional(m.label),
      primary: bool(m.primary)
    };
  });
  if (new Set(result.map((m) => m.kind + '|' + m.value)).size !== result.length)
    invalid('Duplicate contact methods.');
  for (const kind of ['phone', 'email'])
    if (result.filter((m) => m.kind === kind && m.primary).length > 1)
      invalid('Only one primary method per kind.');
  return result;
}
function contacts(row: Row) {
  const explicit = cells(row.contacts).map(obj);
  if (explicit.length) return explicit;
  const flat: Json[] = [];
  if (row.email || row.phone)
    flat.push({
      displayName: str(row.displayName),
      methods: [
        ...(row.email ? [{ kind: 'email', value: row.email }] : []),
        ...(row.phone ? [{ kind: 'phone', value: row.phone }] : [])
      ]
    });
  return flat;
}
async function importContact(db: PoolClient, t: string, client: string, c: Json) {
  const vals = methods(c);
  let key = c.id ? id(c.id) : null;
  const matches = await db.query<{ id: string }>(
    `SELECT DISTINCT ct.id FROM contacts ct JOIN contact_methods m ON(m.tenant_id,m.contact_id)=(ct.tenant_id,ct.id)
    WHERE ct.tenant_id=$1 AND ct.client_id=$2 AND m.normalized_value=ANY($3::text[])`,
    [t, client, vals.map((m) => m.value)]
  );
  if (matches.rows.length > 1 || (key && matches.rows.some((m) => m.id !== key)))
    conflict('Contact methods identify different contacts.');
  key = key ?? matches.rows[0]?.id ?? randomUUID();
  const exists = await db.query<{ client_id: string }>(
    'SELECT client_id FROM contacts WHERE tenant_id=$1 AND id=$2',
    [t, key]
  );
  if (exists.rowCount && exists.rows[0].client_id !== client) conflict('Contact belongs to another client.');
  const preferences: Json = {};
  if (c.emailAllowed != null) preferences.emailAllowed = bool(c.emailAllowed);
  if (c.smsAllowed != null) preferences.smsAllowed = bool(c.smsAllowed);
  const result = await db.query(
    `INSERT INTO contacts(tenant_id,id,client_id,display_name,role_label,billing_contact,hub_access,communication_preferences)
    VALUES($1,$2,$3,$4,$5,coalesce($6,false),coalesce($7,false),$8)
    ON CONFLICT(tenant_id,id) DO UPDATE SET display_name=EXCLUDED.display_name,role_label=coalesce(EXCLUDED.role_label,contacts.role_label),
      billing_contact=coalesce($6,contacts.billing_contact),hub_access=coalesce($7,contacts.hub_access),
      communication_preferences=contacts.communication_preferences||EXCLUDED.communication_preferences,revision=contacts.revision+1
    WHERE contacts.client_id=$3`,
    [
      t,
      key,
      client,
      str(c.displayName),
      optional(c.roleLabel),
      c.billingContact == null ? null : bool(c.billingContact),
      c.hubAccess == null ? null : bool(c.hubAccess),
      JSON.stringify(preferences)
    ]
  );
  if (!result.rowCount) conflict('Unable to apply contact to this client.');
  for (const m of vals) {
    if (m.primary)
      await db.query(
        'UPDATE contact_methods SET is_primary=false WHERE tenant_id=$1 AND contact_id=$2 AND kind=$3 AND is_primary',
        [t, key, m.kind]
      );
    await db.query(
      `INSERT INTO contact_methods(tenant_id,contact_id,kind,normalized_value,label,is_primary) VALUES($1,$2,$3,$4,$5,$6)
      ON CONFLICT(tenant_id,contact_id,kind,normalized_value) DO UPDATE SET label=coalesce(EXCLUDED.label,contact_methods.label),
      is_primary=EXCLUDED.is_primary OR contact_methods.is_primary`,
      [t, key, m.kind, m.value, m.label, m.primary]
    );
  }
  return key;
}
async function customFields(
  db: PoolClient,
  t: string,
  entity: string,
  kind: 'client' | 'property',
  records: unknown[],
  policy: FieldImportPolicy
) {
  if (records.length && !policy.fieldsEnabled)
    throw new CrmError('FORBIDDEN', 'Custom field import requires Connect or above.');
  if(records.length && !policy.fieldGrants.includes(kind==='client'?'clients':'properties'))
    throw new CrmError('FORBIDDEN','Importing field values requires access to edit these records.');
  for (const raw of records) {
    const f = obj(raw),
      name = str(f.name),
      type = str(f.type);
    if (!['text', 'numeric', 'area', 'date', 'dropdown', 'boolean'].includes(type)) invalid('Unknown custom field type.');
    const opts = type === 'dropdown' ? array(f.options ?? []).map((v) => str(v)) : null;
    if (type === 'dropdown' && (!opts?.length || new Set(opts).size!==opts.length || !opts.includes(str(f.value))))
      invalid('Dropdown value must be one of its declared options.');
    const definition = await db.query<{ id: string; field_type: string; options: unknown }>(
      `SELECT id,field_type,options FROM custom_field_definitions
      WHERE tenant_id=$1 AND entity_kind=$2 AND name=$3`,
      [t, kind, name]
    );
    let key = definition.rows[0]?.id;
    if (key) {
      if (definition.rows[0].field_type !== type) conflict('Custom field type mismatch: ' + name);
      if (type === 'dropdown' && !array(definition.rows[0].options).includes(f.value))
        invalid('Unknown dropdown value.');
    } else {
      if(!policy.fieldGrants.includes('settings')) throw new CrmError('FORBIDDEN','Creating field definitions requires settings access.');
      key = randomUUID();
      await db.query(
        `INSERT INTO custom_field_definitions(tenant_id,id,name,entity_kind,field_type,options,transferable,client_visible,report_visible)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [
          t,
          key,
          name,
          kind,
          type,
          opts && JSON.stringify(opts),
          bool(f.transferable),
          bool(f.clientVisible),
          bool(f.reportVisible, true)
        ]
      );
    }
    const numeric = type === 'numeric' || type === 'area' ? String(f.value) : null;
    if (numeric !== null && !/^[+-]?\d+(?:\.\d+)?$/.test(numeric)) invalid('Invalid numeric custom field.');
    await db.query(
      `INSERT INTO custom_field_values(tenant_id,definition_id,entity_kind,entity_id,field_type,text_value,numeric_value,boolean_value,area_unit,date_value)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT(tenant_id,definition_id,entity_id) DO UPDATE SET text_value=EXCLUDED.text_value,
      numeric_value=EXCLUDED.numeric_value,boolean_value=EXCLUDED.boolean_value,area_unit=EXCLUDED.area_unit,date_value=EXCLUDED.date_value`,
      [
        t,
        key,
        kind,
        entity,
        type,
        type === 'text' || type === 'dropdown' ? str(f.value, 10000) : null,
        numeric,
        type === 'boolean' ? boolRequired(f.value) : null,
        type === 'area' ? str(f.areaUnit) : null,
        type === 'date' ? calendarDate(typeof f.value === 'string' ? f.value : '') : null
      ]
    );
  }
}
function boolRequired(v: unknown) {
  if (typeof v !== 'boolean') invalid('Boolean custom field requires true or false.');
  return v;
}
async function importProperty(db: PoolClient, t: string, client: string, p: Json, policy:FieldImportPolicy) {
  const address = str(p.addressLine, 500),
    city = str(p.city),
    country = str(p.countryCode).toUpperCase();
  if (!/^[A-Z]{2}$/.test(country)) invalid('Use a two-letter property country code.');
  const coords = [p.longitude, p.latitude];
  if (
    coords.some((c) => c != null) &&
    !(
      coords.every((c) => typeof c === 'number' && Number.isFinite(c)) &&
      Math.abs(Number(p.longitude)) <= 180 &&
      Math.abs(Number(p.latitude)) <= 90
    )
  )
    invalid('Invalid property coordinates.');
  let key = p.id ? id(p.id) : null;
  if (!key) {
    const r = await db.query<{ id: string }>(
      `SELECT id FROM properties WHERE tenant_id=$1 AND client_id=$2 AND lower(address_line)=lower($3)
    AND lower(city)=lower($4) AND country_code=$5 AND coalesce(postal_code,'')=$6 AND merged_into IS NULL`,
      [t, client, address, city, country, p.postalCode ?? '']
    );
    if (r.rows.length > 1) conflict('Multiple properties match this address. Supply a property ID.');
    key = r.rows[0]?.id ?? randomUUID();
  }
  const result = await db.query(
    `INSERT INTO properties(tenant_id,id,client_id,label,address_line,city,region,postal_code,country_code,location) VALUES
    ($1,$2,$3,$4,$5,$6,$7,$8,$9,CASE WHEN $10::float IS NOT NULL THEN ST_SetSRID(ST_MakePoint($10,$11),4326)::geography END)
    ON CONFLICT(tenant_id,id) DO UPDATE SET label=coalesce(EXCLUDED.label,properties.label),address_line=EXCLUDED.address_line,
    city=EXCLUDED.city,region=coalesce(EXCLUDED.region,properties.region),postal_code=coalesce(EXCLUDED.postal_code,properties.postal_code),
    country_code=EXCLUDED.country_code,location=coalesce(EXCLUDED.location,properties.location),revision=properties.revision+1
    WHERE properties.client_id=$3 AND properties.merged_into IS NULL`,
    [
      t,
      key,
      client,
      optional(p.label),
      address,
      city,
      optional(p.region),
      optional(p.postalCode),
      country,
      p.longitude ?? null,
      p.latitude ?? null
    ]
  );
  if (!result.rowCount) conflict('Property is not active on this client.');
  for (const raw of array(p.contacts ?? [])) {
    const link = obj(raw);
    await db.query(
      `INSERT INTO property_contacts(tenant_id,client_id,property_id,contact_id,billing_contact) VALUES($1,$2,$3,$4,$5)
      ON CONFLICT(tenant_id,property_id,contact_id) DO UPDATE SET billing_contact=EXCLUDED.billing_contact`,
      [t, client, key, id(link.id), bool(link.billingContact)]
    );
  }
  await customFields(db, t, key, 'property', array(p.customFields ?? []), policy);
}
async function setOpening(
  db: PoolClient,
  a: Actor,
  client: string,
  currency: string,
  amount: string,
  request: string,
  row: number
) {
  if (!/^-?\d{1,16}$/.test(amount)) invalid('Opening balance must be signed integer minor units.');
  const t = a.tenantId;
  const current = (
    await db.query<{ amount: string }>(
      `SELECT coalesce(sum(l.debit_minor-l.credit_minor),0)::text AS amount FROM journal_entries e
    JOIN journal_lines l ON(l.tenant_id,l.entry_id)=(e.tenant_id,e.id) JOIN chart_accounts a ON(a.tenant_id,a.id)=(l.tenant_id,l.account_id)
    WHERE e.tenant_id=$1 AND l.client_id=$2 AND a.control_role='accounts_receivable' AND e.event_type='client.opening_balance' AND e.currency=$3 AND e.posted`,
      [t, client, currency]
    )
  ).rows[0].amount;
  const delta = BigInt(amount) - BigInt(current);
  if (delta === 0n) return;
  for (const [code, name, kind, role] of [
    ['FSM-AR', 'Accounts receivable', 'asset', 'accounts_receivable'],
    ['FSM-OBE', 'Opening balance equity', 'equity', 'opening_balance_equity']
  ])
    await db.query(
      `INSERT INTO chart_accounts(tenant_id,code,name,kind,control_role) VALUES($1,$2,$3,$4,$5)
      ON CONFLICT(tenant_id,control_role) DO NOTHING`,
      [t, code, name, kind, role]
    );
  const entry = randomUUID(),
    abs = (delta > 0n ? delta : -delta).toString();
  await db.query(
    `INSERT INTO journal_entries(tenant_id,id,document_key,event_type,idempotency_key,effective_on,currency,memo,created_by)
    VALUES($1,$2,$3,'client.opening_balance',$4,CURRENT_DATE,$5,'Imported opening balance adjustment',$6)`,
    [t, entry, 'client:' + client, 'crm-opening:' + request + ':' + row, currency, a.memberId]
  );
  const posted = await db.query(
    `INSERT INTO journal_lines(tenant_id,entry_id,sequence,account_id,client_id,debit_minor,credit_minor)
    SELECT $1,$2,CASE WHEN control_role='accounts_receivable' THEN 1 ELSE 2 END,id,$3,
      CASE WHEN (control_role='accounts_receivable')=$5 THEN $4::bigint ELSE 0 END,
      CASE WHEN (control_role='accounts_receivable')=$5 THEN 0 ELSE $4::bigint END
    FROM chart_accounts WHERE tenant_id=$1 AND active AND control_role IN ('accounts_receivable','opening_balance_equity')`,
    [t, entry, client, abs, delta > 0n]
  );
  if (posted.rowCount !== 2) conflict('Both active opening balance control accounts are required.');
  await db.query('UPDATE journal_entries SET posted=true WHERE tenant_id=$1 AND id=$2', [t, entry]);
}

export async function importClients(db: PoolClient, actor: Actor, input: ClientImport): Promise<ImportResult> {
  return atomic(db, async () => {
    const config = await requireCrmTransferAdmin(db, actor, 'import'),
      t = actor.tenantId;
    const bytes = decodeSource(input.contentBase64),
      mapping = input.mapping ?? [];
    const digest = hash(
      JSON.stringify([input.format, hash(bytes).toString('hex'), mapping.map((m) => [m.header, m.field])])
    );
    const { transfer, prior } = await openTransfer(db, actor, input.requestId, input.format, 'import', digest);
    if (prior) {
      if (!('createdCount' in prior)) conflict('Invalid existing import receipt.');
      return prior;
    }
    const rows = parseImport(bytes, input.format, mapping);
    if (!rows.length) invalid('Import has no client records.');
    await db.query(
      'INSERT INTO crm_transfer_files(tenant_id,transfer_id,part,name,content) VALUES($1,$2,1,$3,$4)',
      [t, transfer, 'import.' + (input.format === 'vcard' ? 'vcf' : input.format), bytes]
    );
    const created = new Set<string>(),
      processed = new Set<string>(),
      groups = new Map<string, string>();
    for (const [i, row] of rows.entries()) {
      const name = str(row.displayName),
        cs = contacts(row),
        normalized = cs.flatMap((c) => methods(c).map((m) => m.value));
      const matches = await db.query<{ id: string }>(
        `SELECT DISTINCT c.id FROM contact_methods m JOIN contacts ct ON(ct.tenant_id,ct.id)=(m.tenant_id,m.contact_id)
        JOIN clients c ON(c.tenant_id,c.id)=(ct.tenant_id,ct.client_id) WHERE m.tenant_id=$1 AND m.normalized_value=ANY($2::text[])
        AND c.merged_into IS NULL`,
        [t, normalized]
      );
      const candidate = new Set(matches.rows.map((m) => m.id));
      if (row.clientId) candidate.add(id(row.clientId));
      if (row.groupKey && groups.has(row.groupKey)) candidate.add(groups.get(row.groupKey)!);
      if (candidate.size > 1)
        conflict(
          'Data row ' + (i + 1) + ' matches multiple clients. Resolve ambiguous identifiers before import.'
        );
      const client = [...candidate][0] ?? randomUUID();
      if (row.groupKey) groups.set(row.groupKey, client);
      const existing = await db.query<{ merged_into: string | null }>(
        'SELECT merged_into FROM clients WHERE tenant_id=$1 AND id=$2',
        [t, client]
      );
      if (existing.rows[0]?.merged_into) conflict('A client ID references a merged record.');
      if (row.kind && !['person', 'company'].includes(row.kind))
        invalid('Client kind must be person or company.');
      if (row.lifecycle && !['lead', 'client'].includes(row.lifecycle)) invalid('Unknown client lifecycle.');
      if (!existing.rowCount) {
        await db.query(
          `INSERT INTO clients(tenant_id,id,created_by,display_name,kind,lifecycle,converted_at)
          VALUES($1,$2,$3,$4,$5,$6,CASE WHEN $6='client' THEN now() END)`,
          [t, client, actor.memberId, name, row.kind || 'person', row.lifecycle || 'lead']
        );
        created.add(client);
      } else {
        await db.query(
          `UPDATE clients SET display_name=$3,kind=coalesce($4,kind),
          lifecycle=CASE WHEN $5='client' THEN 'client' ELSE lifecycle END,
          converted_at=CASE WHEN $5='client' THEN coalesce(converted_at,now()) ELSE converted_at END,
          revision=revision+1 WHERE tenant_id=$1 AND id=$2`,
          [t, client, name, row.kind || null, row.lifecycle || null]
        );
      }
      if (row.archived) {
        if (row.archived !== 'true' && row.archived !== 'false') invalid('Archived must be true or false.');
        await db.query(
          'UPDATE clients SET archived_at=CASE WHEN $3 THEN coalesce(archived_at,now()) ELSE NULL END WHERE tenant_id=$1 AND id=$2',
          [t, client, row.archived === 'true']
        );
      }
      processed.add(client);
      for (const c of cs) await importContact(db, t, client, c);
      const properties = cells(row.properties).map(obj);
      if (!properties.length && row.addressLine) properties.push(row);
      for (const property of properties) await importProperty(db, t, client, property, config);
      const tags = row.tags?.startsWith('[') ? cells(row.tags) : (row.tags?.split('|') ?? []);
      for (const tag of new Set(tags.map((v) => str(v, 100)))) {
        await db.query(
          'INSERT INTO client_tags(tenant_id,label) VALUES($1,$2) ON CONFLICT(tenant_id,label) DO NOTHING',
          [t, tag]
        );
        await db.query(
          `INSERT INTO client_tag_assignments(tenant_id,client_id,tag_id) SELECT $1,$2,id FROM client_tags WHERE tenant_id=$1 AND label=$3
          ON CONFLICT(tenant_id,client_id,tag_id) DO NOTHING`,
          [t, client, tag]
        );
      }
      await customFields(db, t, client, 'client', cells(row.customFields), config);
      if (row.openingBalanceMinor)
        await setOpening(db, actor, client, config.currency, row.openingBalanceMinor, input.requestId, i + 1);
      await db.query(
        `INSERT INTO data_transfer_rows(tenant_id,transfer_id,row_number,raw_values,entity_kind,entity_id,committed_revision)
        SELECT $1,$2,$3,$4,'client',id,revision FROM clients WHERE tenant_id=$1 AND id=$5`,
        [t, transfer, i + 1, JSON.stringify(row), client]
      );
    }
    const result = {
      transferId: transfer,
      clientCount: processed.size,
      createdCount: created.size,
      updatedCount: processed.size - created.size
    };
    await finish(db, t, transfer, { mapping, result }, hash(bytes));
    return result;
  });
}

const customProjection = (
  kind: 'client' | 'property',
  alias: 'c' | 'p'
) => `COALESCE((SELECT jsonb_agg(jsonb_build_object(
  'name',d.name,'type',v.field_type,'options',d.options,'transferable',d.transferable,'clientVisible',d.client_visible,'reportVisible',d.report_visible,
  'value',CASE WHEN v.field_type='boolean' THEN to_jsonb(v.boolean_value) WHEN v.field_type='date' THEN to_jsonb(to_char(v.date_value,'YYYY-MM-DD')) WHEN v.numeric_value IS NOT NULL THEN to_jsonb(v.numeric_value::text) ELSE to_jsonb(v.text_value) END,
  'areaUnit',v.area_unit) ORDER BY d.name) FROM custom_field_values v JOIN custom_field_definitions d ON(d.tenant_id,d.id)=(v.tenant_id,v.definition_id)
  WHERE v.tenant_id=${alias}.tenant_id AND v.entity_kind='${kind}' AND v.entity_id=${alias}.id),'[]'::jsonb)`;
const exportQuery = `SELECT c.id::text AS "clientId",c.display_name AS "displayName",c.kind,c.lifecycle,(c.archived_at IS NOT NULL)::text AS archived,
  coalesce((SELECT jsonb_agg(t.label ORDER BY t.label) FROM client_tag_assignments a JOIN client_tags t ON(t.tenant_id,t.id)=(a.tenant_id,a.tag_id)
    WHERE a.tenant_id=c.tenant_id AND a.client_id=c.id),'[]'::jsonb)::text AS tags,
  coalesce((SELECT jsonb_agg(jsonb_build_object('id',ct.id,'displayName',ct.display_name,'roleLabel',ct.role_label,
    'billingContact',ct.billing_contact,'hubAccess',ct.hub_access,'emailAllowed',coalesce((ct.communication_preferences->>'emailAllowed')::boolean,true),
    'smsAllowed',coalesce((ct.communication_preferences->>'smsAllowed')::boolean,false),'methods',
    coalesce((SELECT jsonb_agg(jsonb_build_object('kind',m.kind,'value',m.normalized_value,'label',m.label,'primary',m.is_primary)
      ORDER BY m.kind,m.is_primary DESC,m.normalized_value) FROM contact_methods m WHERE m.tenant_id=ct.tenant_id AND m.contact_id=ct.id),'[]'::jsonb))
    ORDER BY ct.billing_contact DESC,ct.id) FROM contacts ct WHERE ct.tenant_id=c.tenant_id AND ct.client_id=c.id),'[]'::jsonb)::text AS contacts,
  coalesce((SELECT jsonb_agg(jsonb_build_object('id',p.id,'label',p.label,'addressLine',p.address_line,'city',p.city,'region',p.region,
    'postalCode',p.postal_code,'countryCode',p.country_code,'longitude',ST_X(p.location::geometry),'latitude',ST_Y(p.location::geometry),
    'contacts',coalesce((SELECT jsonb_agg(jsonb_build_object('id',pc.contact_id,'billingContact',pc.billing_contact) ORDER BY pc.contact_id)
      FROM property_contacts pc WHERE pc.tenant_id=p.tenant_id AND pc.property_id=p.id),'[]'::jsonb),
    'customFields',${customProjection('property', 'p')}) ORDER BY p.id) FROM properties p WHERE p.tenant_id=c.tenant_id AND p.client_id=c.id
    AND p.merged_into IS NULL),'[]'::jsonb)::text AS properties,
  ${customProjection('client', 'c')}::text AS "customFields",
  (SELECT coalesce(sum(l.debit_minor-l.credit_minor),0)::text FROM journal_lines l JOIN journal_entries e ON(e.tenant_id,e.id)=(l.tenant_id,l.entry_id)
    JOIN chart_accounts a ON(a.tenant_id,a.id)=(l.tenant_id,l.account_id) WHERE l.tenant_id=c.tenant_id AND l.client_id=c.id AND e.currency=$3
    AND e.posted AND e.event_type='client.opening_balance' AND a.control_role='accounts_receivable') AS "openingBalanceMinor"
  FROM clients c WHERE c.tenant_id=$1 AND c.merged_into IS NULL AND ($2::text IS NULL OR EXISTS(SELECT 1 FROM client_tag_assignments a
    JOIN client_tags t ON(t.tenant_id,t.id)=(a.tenant_id,a.tag_id) WHERE a.tenant_id=c.tenant_id AND a.client_id=c.id AND t.label=$2))
    AND ($4::uuid IS NULL OR c.id>$4) ORDER BY c.id LIMIT 1499`;

function enrichFlat(row: Row) {
  const all = (JSON.parse(row.contacts) as Json[]).flatMap((c) => methods(c));
  row.email = all.find((m) => m.kind === 'email')?.value ?? '';
  row.phone = all.find((m) => m.kind === 'phone')?.value ?? '';
  const property = (JSON.parse(row.properties) as Json[])[0];
  for (const k of ['addressLine', 'city', 'region', 'postalCode', 'countryCode'])
    row[k] = String(property?.[k] ?? '');
  return row;
}
export async function* clientExportParts(db: PoolClient,t: string, format:'csv'|'vcard',currency:string,tag?:string|null) {
  let cursor:string|null=null, part=0;
  for (;;) {
    const result = await db.query<Row>(exportQuery,[t,tag ?? null,currency,cursor]);
    const rows:Row[]=result.rows.map(enrichFlat);
    if (!rows.length && part) break;
    for (const chunk of splitClientRows(rows,format)) {
      const name='clients-'+String(++part).padStart(3,'0')+(format==='csv'?'.csv':'.vcf');
      yield {name,...chunk};
    }
    if (rows.length<1499) break;
    cursor=rows[rows.length-1].clientId;
  }
}

export function* splitClientRows(rows: Row[], format:'csv'|'vcard') {
  const header = format==='csv' ? csvFile([]) : Buffer.alloc(0);
  let parts=[header], size=header.length, ids:string[]=[];
  for (const row of rows) {
    const bytes=format==='csv' ? csvFile([row]).subarray(header.length) : vcardFile([row]);
    if (header.length+bytes.length>=2_500_000) invalid('A single client exceeds the import file size limit.');
    if (size+bytes.length>=2_500_000 || ids.length===1499) {
      yield {content:Buffer.concat(parts),ids};
      parts=[header]; size=header.length; ids=[];
    }
    parts.push(bytes); size+=bytes.length; ids.push(row.clientId);
  }
  yield {content:Buffer.concat(parts),ids};
}
export async function exportClients(db: PoolClient, actor: Actor, input: ClientExport): Promise<ExportResult> {
  return atomic(db, async () => {
    const config = await requireCrmTransferAdmin(db, actor, 'export'),
      t = actor.tenantId;
    if (input.format !== 'csv' && input.format !== 'vcard') invalid('Choose CSV or vCard.');
    const tag = optional(input.tag, 100),
      digest = hash(JSON.stringify([input.format, tag]));
    const { transfer, prior } = await openTransfer(db, actor, input.requestId, input.format, 'export', digest);
    if (prior) {
      const parts = await db.query<{ name: string; content: Buffer }>(
        'SELECT name,content FROM crm_transfer_files WHERE tenant_id=$1 AND transfer_id=$2 ORDER BY part',
        [t, transfer]
      );
      return {
        transferId: transfer,
        clientCount: prior.clientCount,
        files: parts.rows.map((p) => ({ name: p.name, contentBase64: p.content.toString('base64') }))
      };
    }
    let clientCount=0;
    const files:FileResult[]=[];
    const contentHash=createHash('sha256');
    for await (const {name,content,ids} of clientExportParts(db,t,input.format,config.currency,tag)) {
      await db.query(
        'INSERT INTO crm_transfer_files(tenant_id,transfer_id,part,name,content) VALUES($1,$2,$3,$4,$5)',
        [t, transfer, files.length + 1, name, content]
      );
      if (ids.length)
        await db.query(
          `INSERT INTO data_transfer_rows(tenant_id,transfer_id,row_number,raw_values,entity_kind,entity_id,committed_revision)
        SELECT $1,$2,($3::integer+x.n)::integer,'{}','client',c.id,c.revision FROM unnest($4::uuid[]) WITH ORDINALITY x(id,n)
        JOIN clients c ON c.tenant_id=$1 AND c.id=x.id`,
          [t, transfer, clientCount, ids]
        );
      contentHash.update(content);
      files.push({ name, contentBase64: content.toString('base64') });
      clientCount += ids.length;
    }
    await finish(db, t, transfer, { tag, result: { clientCount } }, contentHash.digest());
    return { transferId: transfer, clientCount, files };
  });
}
