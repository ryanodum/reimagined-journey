import { createHash } from 'node:crypto';
import type { PostalAddress } from './postal-address.ts';
import type { PoolClient } from 'pg';
import type { IdentityPrincipal } from './identity.ts';

type Actor = Pick<IdentityPrincipal, 'tenantId' | 'memberId' | 'sessionId'>;
type Scope = 'all' | 'own' | 'assigned' | 'crew';
type Db = PoolClient;
type Base = { requestId: string };
type ClientCommand = Base & { clientId: string };
type ClientKind = 'person' | 'company';
type Lifecycle = 'lead' | 'client';
export interface ClientSummary {
  id: string;
  displayName: string;
  kind: ClientKind;
  lifecycle: Lifecycle;
  archived: boolean;
  revision: number;
  leadSourceId: string | null;
}
function billingAddress(input: PostalAddress | null | undefined) {
  if (!input) return null;
  const countryCode = text(input.countryCode, 2).toUpperCase();
  if (!/^[A-Z]{2}$/.test(countryCode)) invalid('Use a two-letter billing country code.');
  return { addressLine: text(input.addressLine, 500), line2: opt(input.line2, 500), city: text(input.city),
    region: opt(input.region), postalCode: opt(input.postalCode, 32), countryCode };
}
export interface AttributionInput {
  source?: string | null;
  medium?: string | null;
  campaign?: string | null;
  term?: string | null;
  content?: string | null;
}
export interface MethodInput {
  kind: 'email' | 'phone';
  value: string;
  label?: string | null;
  primary?: boolean | null;
}
interface ContactMethod {
  id: string;
  kind: 'email' | 'phone';
  value: string;
  label: string | null;
  primary: boolean;
}
export interface ContactInput {
  displayName: string;
  roleLabel?: string | null;
  billingContact?: boolean | null;
  hubAccess?: boolean | null;
  emailAllowed?: boolean | null;
  smsAllowed?: boolean | null;
  methods?: MethodInput[] | null;
}
export interface Contact {
  id: string;
  revision: number;
  displayName: string;
  roleLabel: string | null;
  billingContact: boolean;
  hubAccess: boolean;
  emailAllowed: boolean;
  smsAllowed: boolean;
  methods: ContactMethod[];
}
export interface PropertyInput {
  label?: string | null;
  addressLine: string;
  city: string;
  region?: string | null;
  postalCode?: string | null;
  countryCode: string;
  latitude?: number | null;
  longitude?: number | null;
}
export interface Property {
  archivedAt: string | null;
  id: string;
  revision: number;
  clientId: string;
  label: string | null;
  addressLine: string;
  city: string;
  region: string | null;
  postalCode: string | null;
  countryCode: string;
  latitude: number | null;
  longitude: number | null;
  contactIds: string[];
}
export interface LeadSource {
  id: string;
  name: string;
  origin: 'custom' | 'default' | 'integration';
}
export interface ClientDetail extends ClientSummary {
  contacts: Contact[];
  properties: Property[];
  tags: string[];
  attributions: AttributionInput[];
}
export type CreateClientInput = Base & {
  displayName: string;
  kind: ClientKind;
  lifecycle?: Lifecycle | null;
  billingAddress?: PostalAddress | null;
  contact?: ContactInput | null;
  leadSourceId?: string | null;
  attribution?: AttributionInput | null;
};
export class CrmError extends Error {
  readonly code: 'FORBIDDEN' | 'NOT_FOUND' | 'INVALID_INPUT' | 'CONFLICT';
  constructor(code: CrmError['code'], message: string) {
    super(message);
    this.code = code;
  }
}
const denied = () => new CrmError('FORBIDDEN', 'Access to this operation is unavailable.');
const missing = () => new CrmError('NOT_FOUND', 'Customer record is unavailable.');
function invalid(message: string): never {
  throw new CrmError('INVALID_INPUT', message);
}
function uuid(value: string): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value))
    invalid('Expected a UUID.');
  return value.toLowerCase();
}
function text(value: string, limit = 255): string {
  if (typeof value !== 'string' || !value.trim() || value.length > limit || value.includes('\0'))
    invalid('Invalid text field.');
  return value.trim();
}
function opt(value: string | undefined | null, limit = 255) {
  return value == null ? null : text(value, limit);
}
function kind(value: ClientKind): ClientKind {
  if (!['company', 'person'].includes(value)) invalid('Client kind must be person or company.');
  return value;
}
function revision(value: number) {
  if (!Number.isSafeInteger(value) || value < 1) invalid('A positive revision is required.');
  return value;
}
export function normalizePhoneE164(value: string, defaultCountry = 'US'): string {
  const phone = text(value, 80).replace(/[\s().-]/g, '').replace(/^00/, '+');
  if (/^\+[1-9]\d{6,14}$/.test(phone)) return phone;
  const country = defaultCountry.toUpperCase();
  if (country === 'US' || country === 'CA') {
    if (/^1?[2-9]\d{9}$/.test(phone)) return '+' + (phone.length === 10 ? '1' : '') + phone;
  }
  if (country === 'GB' && /^(?:0[1-9]\d{8,9}|[1-9]\d{9})$/.test(phone)) return '+44' + phone.replace(/^0/, '');
  return invalid('Enter a valid phone number.');
}
export function normalizeContactMethod(kind: 'phone' | 'email', value: string, defaultCountry?: string): string {
  const s = text(value, 320);
  if (kind === 'email') {
    const email = s.toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) invalid('Enter a valid email address.');
    return email;
  }
  if (kind !== 'phone') invalid('Unknown contact method.');
  return normalizePhoneE164(s, defaultCountry);
}

const summary = `c.id,c.display_name AS "displayName",c.kind,c.lifecycle,(c.archived_at IS NOT NULL) AS archived,
  c.revision::integer AS revision,c.lead_source_id AS "leadSourceId",c.billing_address AS "billingAddress"`;
const assignmentJoins = `FROM jobs j JOIN crm_client_families family ON (family.tenant_id,family.client_id)=(j.tenant_id,j.client_id) JOIN visits v ON (v.tenant_id,v.job_id)=(j.tenant_id,j.id)`;
export const clientVisibilityPredicate = (member: string, scope: string, owner = 'c.created_by') => `(${scope}='all' OR ${owner}=${member} OR
  (${scope} IN ('assigned','crew') AND EXISTS (SELECT 1 ${assignmentJoins}
    JOIN schedule_assignments sa ON (sa.tenant_id,sa.schedule_item_id)=(v.tenant_id,v.schedule_item_id)
    WHERE j.tenant_id=c.tenant_id AND family.canonical_id=c.id AND sa.member_id=${member})) OR
  (${scope}='crew' AND EXISTS (SELECT 1 ${assignmentJoins}
    JOIN schedule_crews sc ON (sc.tenant_id,sc.schedule_item_id)=(v.tenant_id,v.schedule_item_id)
    JOIN fsm.current_crew_memberships cm ON cm.tenant_id=sc.tenant_id AND cm.crew_id=sc.crew_id
    WHERE j.tenant_id=c.tenant_id AND family.canonical_id=c.id AND cm.member_id=${member})))`;
const scopeTest = clientVisibilityPredicate('$2', '$3');

// The caller binds tenant and transaction before entering any staff operation.
// All mutations serialize with changes to membership and permissions on the tenant.
async function permission(
  db: Db,
  actor: Actor,
  resource: string,
  action: string,
  write = false,
): Promise<Scope> {
  if (write)
    await db.query('SELECT id FROM tenants WHERE id=$1 AND id=fsm.tenant_id() ' +
      (resource === 'clients' && action === 'create' ? 'FOR NO KEY UPDATE' : 'FOR UPDATE'), [actor.tenantId]);
  const row = (
    await db.query<{ scope: Scope | null; role_key: string }>(
      `
    SELECT CASE WHEN mp.effect='deny' THEN NULL WHEN mp.effect='allow' THEN mp.scope ELSE rc.scope END scope,m.role_key
    FROM members m
    JOIN tenants t ON m.tenant_id=t.id
    LEFT JOIN role_capabilities rc ON rc.role_key=m.role_key AND rc.capability=$4 AND rc.action=$5
    LEFT JOIN member_permissions mp ON mp.tenant_id=m.tenant_id AND mp.member_id=m.id AND mp.capability=$4 AND mp.action=$5
    WHERE m.tenant_id=fsm.tenant_id() AND m.tenant_id=$1 AND m.id=$2 AND m.state='active' AND fsm.domain_credential_permits(m.tenant_id,m.id,$3,$4,$5) AND t.access_state='open'
    AND EXISTS (SELECT FROM subscriptions sub WHERE sub.tenant_id=t.id AND sub.valid_during @> clock_timestamp()
        AND sub.state IN ('paid','trial'))`,
      [actor.tenantId, actor.memberId, actor.sessionId, resource, action],
    )
  ).rows[0];
  if (
    !row?.scope ||
    (resource === 'settings' && (row.scope !== 'all' || !['admin', 'owner'].includes(row.role_key)))
  )
    throw denied();
  return row.scope;
}
async function scopedClient(db: Db, actor: Actor, scope: Scope, clientId: string, includeMerged = false) {
  const result = await db.query<ClientSummary>(
    `SELECT ${summary} FROM clients c WHERE c.tenant_id=$1 AND c.id=$4
    AND ($5 OR c.merged_into IS NULL) AND ${scopeTest}`,
    [actor.tenantId, actor.memberId, scope, uuid(clientId), includeMerged],
  );
  if (!result.rowCount) throw missing();
  return result.rows[0]!;
}

/** Batch the same client-family assignment facts used by clientPolicyTarget. */
export async function clientPolicyTargets(db: Db, tenantId: string, clientIds: string[]) {
  type Facts = { id: string; ownerId: string | null; memberIds: string[]; crewIds: string[] };
  const ids = [...new Set(clientIds)];
  const facts = new Map<string, Facts>();
  if (ids.length) {
    const { rows } = await db.query<Facts>(
      `
      WITH work AS MATERIALIZED (
        SELECT family.canonical_id, v.schedule_item_id ${assignmentJoins}
        WHERE j.tenant_id=$1 AND family.canonical_id=ANY($2::uuid[])
      ), assigned AS (
        SELECT w.canonical_id, array_agg(DISTINCT a.member_id) members FROM work w
        JOIN schedule_assignments a ON a.tenant_id=$1 AND a.schedule_item_id=w.schedule_item_id GROUP BY w.canonical_id
      ), crews AS (
        SELECT w.canonical_id, array_agg(DISTINCT c.crew_id) crews FROM work w
        JOIN schedule_crews c ON c.tenant_id=$1 AND c.schedule_item_id=w.schedule_item_id GROUP BY w.canonical_id
      )
      SELECT c.id,c.created_by AS "ownerId", coalesce(a.members,'{}'::uuid[]) AS "memberIds",
        coalesce(sc.crews,'{}'::uuid[]) AS "crewIds" FROM clients c
      LEFT JOIN assigned a ON a.canonical_id=c.id LEFT JOIN crews sc ON sc.canonical_id=c.id
      WHERE c.tenant_id=$1 AND c.tenant_id=fsm.tenant_id() AND c.id=ANY($2::uuid[]) AND c.merged_into IS NULL`,
      [tenantId, ids],
    );
    for (const row of rows) facts.set(row.id, row);
    if (facts.size !== ids.length) throw missing();
  }
  return facts;
}
/** Server-only facts for a policy decision. Never return this metadata directly to a public client. */
export async function clientPolicyTarget(
  db: Db,
  actor: Pick<Actor,'tenantId'>,
  clientId: string,
  includeMerged = false,
): Promise<{ ownerId?: string; memberIds: string[]; crewIds: string[] }> {
  const row = (
    await db.query<{ owner: string | null; memberIds: string[]; crewIds: string[] }>(
      `
    SELECT c.created_by owner,
    ARRAY(SELECT DISTINCT sa.member_id ${assignmentJoins} JOIN schedule_assignments sa
      ON (sa.tenant_id,sa.schedule_item_id)=(v.tenant_id,v.schedule_item_id) WHERE j.tenant_id=c.tenant_id AND family.canonical_id=c.id) AS "memberIds",
    ARRAY(SELECT DISTINCT sc.crew_id ${assignmentJoins} JOIN schedule_crews sc
      ON (sc.tenant_id,sc.schedule_item_id)=(v.tenant_id,v.schedule_item_id) WHERE j.tenant_id=c.tenant_id AND family.canonical_id=c.id) AS "crewIds"
    FROM clients c WHERE c.tenant_id=$1 AND c.tenant_id=fsm.tenant_id() AND c.id=$2 AND ($3 OR c.merged_into IS NULL)`,
      [actor.tenantId, uuid(clientId), includeMerged],
    )
  ).rows[0];
  if (!row) throw missing();
  return { ownerId: row.owner ?? undefined, memberIds: row.memberIds, crewIds: row.crewIds };
}
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => [k, canonical(v)]),
    );
  return value;
}
async function mutation<T>(
  db: Db,
  actor: Actor,
  op: string,
  input: Base,
  entityType: string,
  id: string | null,
  apply: () => Promise<T>,
): Promise<T> {
  const key = uuid(input.requestId);
  const digest = createHash('sha256')
    .update(JSON.stringify([op, canonical(input)]))
    .digest();
  const previous = (
    await db.query<{ member_id: string; input_hash: Buffer; result: T }>(
      'SELECT member_id,input_hash,result FROM crm_command_receipts WHERE tenant_id=$1 AND id=$2',
      [actor.tenantId, key],
    )
  ).rows[0];
  if (previous) {
    if (previous.member_id !== actor.memberId || !previous.input_hash.equals(digest))
      throw new CrmError('CONFLICT', 'Request ID is already used.');
    return previous.result;
  }
  const result = await apply();
  const objectId = id ?? (result !== null && typeof result === 'object' && 'id' in result ? result.id : null);
  await db.query(
    `INSERT INTO audit_events(tenant_id,actor_id,actor_type,event_type,object_type,object_id,safe_diff,request_id)
    VALUES($1,$2,'member',$3,$4,$5,'{}',$6)`,
    [actor.tenantId, actor.memberId, op, entityType, objectId, key],
  );
  await db.query(
    'INSERT INTO crm_command_receipts(tenant_id,id,member_id,input_hash,result) VALUES($1,$2,$3,$4,$5)',
    [actor.tenantId, key, actor.memberId, digest, JSON.stringify(result)],
  );
  return result;
}
export async function clientDirectory(
  db: Db,
  actor: Actor,
  input: {
    search?: string | null;
    archived?: boolean | null;
    limit?: number | null;
    afterId?: string | null;
    tag?: string | null;
  } = {},
): Promise<ClientSummary[]> {
  const scope = await permission(db, actor, 'clients', 'read');
  const limit = input.limit ?? 50;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) invalid('Directory page size is 1–100.');
  const search = input.search?.trim() ?? '';
  if (search.length > 320) invalid('Search is too long.');
  const digits = /^[+\d\s().-]+$/.test(search) ? search.replace(/\D/g,'').replace(/^00/,'') : '';
  const needle = '%' + search.toLowerCase().replace(/[\\%_]/g, '\\$&') + '%';
  return (
    await db.query<ClientSummary>(
      `SELECT ${summary} FROM clients c WHERE c.tenant_id=$1 AND ${scopeTest}
    AND c.merged_into IS NULL AND (c.archived_at IS NOT NULL)=$4 AND ($5::uuid IS NULL OR c.id>$5)
    AND ($6='' OR lower(c.display_name) LIKE $7 OR EXISTS (SELECT FROM contacts ct JOIN contact_methods m
      ON (m.tenant_id,m.contact_id)=(ct.tenant_id,ct.id) WHERE ct.tenant_id=c.tenant_id AND ct.client_id=c.id AND ((m.kind<>'phone' AND m.normalized_value LIKE $7) OR
        (m.kind='phone' AND $10::text IS NOT NULL AND (regexp_replace(m.normalized_value,'[^0-9]','','g') LIKE '%' || $10 || '%' OR
         fsm.contact_phone(m.normalized_value,(SELECT country FROM tenants WHERE id=$1))=fsm.contact_phone($6,(SELECT country FROM tenants WHERE id=$1)))))))
    AND ($8::text IS NULL OR EXISTS (SELECT FROM client_tag_assignments a JOIN client_tags t ON (t.tenant_id,t.id)=(a.tenant_id,a.tag_id)
      WHERE a.tenant_id=c.tenant_id AND a.client_id=c.id AND t.label=$8)) ORDER BY c.id LIMIT $9`,
      [
        actor.tenantId,
        actor.memberId,
        scope,
        input.archived ?? false,
        input.afterId ? uuid(input.afterId) : null,
        search,
        needle,
        opt(input.tag),
        limit,
        digits.length >= 3 ? digits.replace(/^1(?=\d{10}$)/,'') : null,
      ],
    )
  ).rows;
}

const contactProjection = `ct.id,ct.revision,ct.display_name AS "displayName",ct.role_label AS "roleLabel",ct.billing_contact AS "billingContact",
  ct.hub_access AS "hubAccess",COALESCE((ct.communication_preferences->>'emailAllowed')::boolean,true) AS "emailAllowed",
  COALESCE((ct.communication_preferences->>'smsAllowed')::boolean,false) AS "smsAllowed",
  COALESCE((SELECT jsonb_agg(jsonb_build_object('id',m.id,'kind',m.kind,'value',m.normalized_value,'label',m.label,'primary',m.is_primary)
    ORDER BY m.kind,m.is_primary DESC,m.id) FROM contact_methods m WHERE m.tenant_id=ct.tenant_id AND m.contact_id=ct.id),'[]') AS methods`;
const propertyProjection = `p.id,p.revision,p.archived_at::text AS "archivedAt",p.client_id AS "clientId",p.label,p.address_line AS "addressLine",p.city,p.region,p.postal_code AS "postalCode",
  p.country_code AS "countryCode",ST_Y(p.location::geometry) AS latitude,ST_X(p.location::geometry) AS longitude,
  ARRAY(SELECT pc.contact_id FROM property_contacts pc WHERE pc.tenant_id=p.tenant_id AND pc.property_id=p.id ORDER BY pc.contact_id) AS "contactIds"`;
export async function clientDetail(
  db: Db,
  actor: Actor,
  input: { clientId: string; includeArchivedProperties?: boolean },
): Promise<ClientDetail> {
  const client = await scopedClient(
    db,
    actor,
    await permission(db, actor, 'clients', 'read'),
    input.clientId,
  );
  const params = [actor.tenantId, client.id];
  const contacts = (
    await db.query<Contact>(
      `SELECT ${contactProjection} FROM contacts ct WHERE ct.tenant_id=$1 AND ct.client_id=$2 ORDER BY ct.id`,
      params,
    )
  ).rows;
  const properties = (
    await db.query<Property>(
      `SELECT ${propertyProjection} FROM properties p WHERE p.tenant_id=$1 AND p.client_id=$2 AND p.merged_into IS NULL AND ($3 OR p.archived_at IS NULL) ORDER BY p.id`,
      [...params, input.includeArchivedProperties === true],
    )
  ).rows;
  const tags = (
    await db.query<{ label: string }>(
      `SELECT t.label FROM client_tag_assignments a JOIN client_tags t
    ON (t.tenant_id,t.id)=(a.tenant_id,a.tag_id) WHERE a.tenant_id=$1 AND a.client_id=$2 ORDER BY t.label`,
      params,
    )
  ).rows.map((r) => r.label);
  const attributions = (
    await db.query<AttributionInput>(
      `SELECT utm_source source,utm_medium medium,utm_campaign campaign,utm_term term,utm_content content
    FROM client_attributions a JOIN crm_client_families f ON (f.tenant_id,f.client_id)=(a.tenant_id,a.client_id) WHERE a.tenant_id=$1 AND f.canonical_id=$2 ORDER BY captured_at,id`,
      params,
    )
  ).rows;
  return { ...client, contacts, properties, tags, attributions };
}
function methods(
  input: readonly MethodInput[], country: string,
): { kind: 'phone' | 'email'; value: string; primary: boolean; label: string | null }[] {
  if (!Array.isArray(input)) invalid('Expected an array of contact methods.');
  const seen = new Set<string>(),
    primaries = new Set<string>();
  return input.map((m) => {
    if (!m) invalid('Missing contact method.');
    const value = normalizeContactMethod(m.kind, m.value, country);
    const key = m.kind + '|' + value;
    if (seen.has(key)) invalid('Contact method appears more than once.');
    seen.add(key);
    if (m.primary && primaries.has(m.kind)) invalid('Select only one primary per contact method kind.');
    if (m.primary) primaries.add(m.kind);
    return { kind: m.kind, value, primary: m.primary ?? false, label: opt(m.label) };
  });
}
async function tenantCountry(db: Db, tenantId: string): Promise<string> {
  return (await db.query('SELECT country FROM tenants WHERE id=$1', [tenantId])).rows[0]?.country ?? 'US';
}
export async function replaceMethods(db: Db, tenantId: string, contactId: string, input: readonly MethodInput[]) {
  const rows = methods(input, await tenantCountry(db, tenantId));
  // Keep verified_at for unchanged normalized addresses. Removing then re-adding a method requires fresh verification.
  await db.query(
    `DELETE FROM contact_methods m WHERE m.tenant_id=$1 AND m.contact_id=$2 AND NOT EXISTS
    (SELECT FROM jsonb_to_recordset($3) n(kind text,value text) WHERE (m.kind,m.normalized_value)=(n.kind,n.value))`,
    [tenantId, contactId, JSON.stringify(rows)],
  );
  await db.query(
    'UPDATE contact_methods SET is_primary=false WHERE tenant_id=$1 AND contact_id=$2 AND is_primary',
    [tenantId, contactId],
  );
  await db.query(
    `INSERT INTO contact_methods(tenant_id,contact_id,kind,normalized_value,label,is_primary)
    SELECT $1,$2,n.kind,n.value,n.label,n.prime FROM jsonb_to_recordset($3) n(kind text,value text,label text,prime boolean)
    ON CONFLICT(tenant_id,contact_id,kind,normalized_value) DO UPDATE SET label=excluded.label,is_primary=excluded.is_primary`,
    [tenantId, contactId, JSON.stringify(rows.map(({ primary, ...r }) => ({ ...r, prime: primary })))],
  );
}
async function insertContact(
  db: Db,
  tenantId: string,
  clientId: string,
  input: ContactInput,
): Promise<Contact> {
  const id = (
    await db.query<{ id: string }>(
      `INSERT INTO contacts(tenant_id,client_id,display_name,role_label,billing_contact,hub_access,communication_preferences)
    VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
      [
        tenantId,
        clientId,
        text(input.displayName),
        opt(input.roleLabel),
        input.billingContact ?? false,
        input.hubAccess ?? false,
        JSON.stringify({ emailAllowed: input.emailAllowed ?? true, smsAllowed: input.smsAllowed ?? false }),
      ],
    )
  ).rows[0]!.id;
  await replaceMethods(db, tenantId, id, input.methods ?? []);
  return (
    await db.query<Contact>(
      `SELECT ${contactProjection} FROM contacts ct WHERE ct.tenant_id=$1 AND ct.id=$2`,
      [tenantId, id],
    )
  ).rows[0]!;
}
async function validSource(db: Db, tenantId: string, id: string | undefined | null) {
  if (!id) return null;
  if (
    !(await db.query('SELECT id FROM lead_sources WHERE tenant_id=$1 AND id=$2', [tenantId, uuid(id)]))
      .rowCount
  )
    invalid('Unknown lead source.');
  return id;
}
export async function createClient(db: Db, actor: Actor, input: CreateClientInput): Promise<ClientSummary> {
  await permission(db, actor, 'clients', 'create', true);
  if (input.contact) await permission(db, actor, 'clients', 'edit'); // embedded contact cannot bypass separate record-edit permission
  return mutation(db, actor, 'client.created', input, 'client', null, async () => {
    const lifecycle = input.lifecycle ?? 'lead';
    if (!['lead', 'client'].includes(lifecycle)) invalid('Invalid client lifecycle.');
    const leadSource = await validSource(db, actor.tenantId, input.leadSourceId);
    const client = (
      await db.query<ClientSummary>(
        `INSERT INTO clients AS c(tenant_id,created_by,display_name,kind,lifecycle,converted_at,lead_source_id,billing_address)
      VALUES($1,$2,$3,$4,$5,CASE WHEN $5='client' THEN now() END,$6,$7) RETURNING ${summary}`,
        [actor.tenantId, actor.memberId, text(input.displayName), kind(input.kind), lifecycle, leadSource, billingAddress(input.billingAddress)],
      )
    ).rows[0]!;
    if (input.contact) await insertContact(db, actor.tenantId, client.id, input.contact);
    if (input.attribution) {
      const a = input.attribution;
      await db.query(
        `INSERT INTO client_attributions(tenant_id,client_id,lead_source_id,utm_source,utm_medium,utm_campaign,utm_term,utm_content)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
        [
          actor.tenantId,
          client.id,
          leadSource,
          ...[a.source, a.medium, a.campaign, a.term, a.content].map((v) => opt(v, 2048)),
        ],
      );
    }
    return client;
  });
}
export async function editClient(
  db: Db,
  actor: Actor,
  input: ClientCommand & {
    expectedRevision: number;
    displayName: string;
    kind: ClientKind;
    leadSourceId?: string | null;
    billingAddress?: PostalAddress | null;
  },
) {
  const scope = await permission(db, actor, 'clients', 'edit', true);
  const client = await scopedClient(db, actor, scope, input.clientId);
  return mutation(db, actor, 'client.edited', input, 'client', client.id, async () => {
    if (client.revision !== revision(input.expectedRevision))
      throw new CrmError('CONFLICT', 'Customer was changed. Reload and try again.');
    const source =
      input.leadSourceId === undefined
        ? client.leadSourceId
        : await validSource(db, actor.tenantId, input.leadSourceId);
    if (
      source !== client.leadSourceId &&
      (
        await db.query(
          'SELECT 1 FROM client_attributions WHERE tenant_id=$1 AND client_id=$2 AND source_locked',
          [actor.tenantId, client.id],
        )
      ).rowCount
    )
      throw new CrmError('CONFLICT', 'Source is controlled by an integration.');
    const result = await db.query<ClientSummary>(
      `UPDATE clients c SET display_name=$3,kind=$4,lead_source_id=$5,billing_address=CASE WHEN $7 THEN $8::jsonb ELSE billing_address END,revision=revision+1
      WHERE tenant_id=$1 AND id=$2 AND revision=$6 RETURNING ${summary}`,
      [actor.tenantId, client.id, text(input.displayName), kind(input.kind), source, client.revision,input.billingAddress !== undefined,billingAddress(input.billingAddress)],
    );
    if (!result.rowCount) throw new CrmError('CONFLICT', 'Customer was changed. Reload and try again.');
    return result.rows[0]!;
  });
}
export async function setClientArchived(
  db: Db,
  actor: Actor,
  input: ClientCommand & { expectedRevision: number; archived: boolean },
) {
  const scope = await permission(db, actor, 'clients', 'edit', true);
  const client = await scopedClient(db, actor, scope, input.clientId);
  return mutation(db, actor, 'client.visibility_changed', input, 'client', client.id, async () => {
    if (typeof input.archived !== 'boolean') invalid('Expected archive state.');
    if (client.revision !== revision(input.expectedRevision))
      throw new CrmError('CONFLICT', 'Customer was changed. Reload and try again.');
    if (client.archived === input.archived) return client;
    const result = await db.query<ClientSummary>(
      `UPDATE clients c SET archived_at=CASE WHEN $3 THEN now() END,revision=revision+1
      WHERE tenant_id=$1 AND id=$2 AND revision=$4 RETURNING ${summary}`,
      [actor.tenantId, client.id, input.archived, client.revision],
    );
    if (!result.rowCount) throw new CrmError('CONFLICT', 'Customer was changed. Reload and try again.');
    return result.rows[0]!;
  });
}
export async function createClientContact(db: Db, actor: Actor, input: ClientCommand & ContactInput) {
  const scope = await permission(db, actor, 'clients', 'edit', true);
  const client = await scopedClient(db, actor, scope, input.clientId);
  return mutation(db, actor, 'contact.created', input, 'client', client.id, () =>
    insertContact(db, actor.tenantId, client.id, input),
  );
}
export async function setContactMethods(
  db: Db,
  actor: Actor,
  input: ClientCommand & { contactId: string; methods: MethodInput[] },
): Promise<Contact> {
  const scope = await permission(db, actor, 'clients', 'edit', true);
  const client = await scopedClient(db, actor, scope, input.clientId);
  const id = uuid(input.contactId);
  return mutation(db, actor, 'contact.methods_changed', input, 'client', client.id, async () => {
    if (
      !(
        await db.query('SELECT id FROM contacts WHERE tenant_id=$1 AND client_id=$2 AND id=$3', [
          actor.tenantId,
          client.id,
          id,
        ])
      ).rowCount
    )
      throw missing();
    await replaceMethods(db, actor.tenantId, id, input.methods);
    await db.query('UPDATE contacts SET revision=revision+1 WHERE tenant_id=$1 AND id=$2', [
      actor.tenantId,
      id,
    ]);
    return (
      await db.query<Contact>(
        `SELECT ${contactProjection} FROM contacts ct WHERE ct.tenant_id=$1 AND ct.id=$2`,
        [actor.tenantId, id],
      )
    ).rows[0]!;
  });
}
export async function createProperty(
  db: Db,
  actor: Actor,
  input: ClientCommand & PropertyInput,
): Promise<Property> {
  const scope = await permission(db, actor, 'properties', 'create', true);
  const client = await scopedClient(db, actor, scope, input.clientId);
  return mutation(db, actor, 'property.created', input, 'client', client.id, async () => {
    const { latitude: lat, longitude: lon } = input;
    if (
      (lat == null) !== (lon == null) ||
      (lat != null && (!Number.isFinite(lat) || lat < -90 || lat > 90)) ||
      (lon != null && (!Number.isFinite(lon) || lon < -180 || lon > 180))
    )
      invalid('Supply a valid coordinate pair.');
    const country = text(input.countryCode).toUpperCase();
    if (!/^[A-Z]{2}$/.test(country)) invalid('Use a two-letter country code.');
    const row = await db.query<{ id: string }>(
      `INSERT INTO properties(tenant_id,client_id,label,address_line,city,region,postal_code,country_code,location,pin_adjusted)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,CASE WHEN $9::double precision IS NOT NULL THEN ST_SetSRID(ST_MakePoint($9,$10),4326)::geography END,$9 IS NOT NULL)
      RETURNING id`,
      [
        actor.tenantId,
        client.id,
        opt(input.label),
        text(input.addressLine, 500),
        text(input.city),
        opt(input.region),
        opt(input.postalCode, 64),
        country,
        lon ?? null,
        lat ?? null,
      ],
    );
    return (
      await db.query<Property>(
        `SELECT ${propertyProjection} FROM properties p WHERE p.tenant_id=$1 AND p.id=$2`,
        [actor.tenantId, row.rows[0]!.id],
      )
    ).rows[0]!;
  });
}
export async function assignPropertyContact(
  db: Db,
  actor: Actor,
  input: ClientCommand & { propertyId: string; contactId: string; billingContact?: boolean | null },
) {
  const scope = await permission(db, actor, 'clients', 'edit', true);
  const client = await scopedClient(db, actor, scope, input.clientId);
  return mutation(db, actor, 'property.contact_assigned', input, 'client', client.id, async () => {
    const result = await db.query(
      `INSERT INTO property_contacts(tenant_id,client_id,property_id,contact_id,billing_contact)
      SELECT p.tenant_id,p.client_id,p.id,ct.id,$5 FROM properties p JOIN contacts ct ON (ct.tenant_id,ct.client_id)=(p.tenant_id,p.client_id)
      WHERE p.tenant_id=$1 AND p.client_id=$2 AND p.id=$3 AND ct.id=$4 AND p.merged_into IS NULL
      ON CONFLICT(tenant_id,property_id,contact_id) DO UPDATE SET billing_contact=excluded.billing_contact`,
      [
        actor.tenantId,
        client.id,
        uuid(input.propertyId),
        uuid(input.contactId),
        input.billingContact ?? false,
      ],
    );
    if (!result.rowCount) throw missing();
    return true;
  });
}
export async function leadSources(db: Db, actor: Actor, _input: {} = {}): Promise<LeadSource[]> {
  await permission(db, actor, 'clients', 'read');
  return (
    await db.query<LeadSource>('SELECT id,name,origin FROM lead_sources WHERE tenant_id=$1 ORDER BY slot', [
      actor.tenantId,
    ])
  ).rows;
}
export async function saveLeadSource(
  db: Db,
  actor: Actor,
  input: Base & { name: string },
): Promise<LeadSource> {
  await permission(db, actor, 'settings', 'configure', true);
  return mutation(db, actor, 'lead_source.created', input, 'lead_source', null, async () => {
    const name = text(input.name);
    if (
      (
        await db.query('SELECT id FROM lead_sources WHERE tenant_id=$1 AND lower(name)=lower($2)', [
          actor.tenantId,
          name,
        ])
      ).rowCount
    )
      throw new CrmError('CONFLICT', 'Lead source already exists.');
    const result = await db.query<LeadSource>(
      `INSERT INTO lead_sources(tenant_id,name,slot,origin)
      SELECT $1,$2,n,'custom' FROM generate_series(1,100)n WHERE NOT EXISTS
        (SELECT FROM lead_sources WHERE tenant_id=$1 AND slot=n) ORDER BY n LIMIT 1 RETURNING id,name,origin`,
      [actor.tenantId, name],
    );
    if (!result.rowCount) throw new CrmError('CONFLICT', 'All 100 lead source slots are occupied.');
    return result.rows[0]!;
  });
}

export async function bulkTagClients(
  db: Db,
  actor: Actor,
  input: Base & { clientIds: string[]; add: string[]; remove: string[] },
) {
  const scope = await permission(db, actor, 'clients', 'edit', true);
  const ids = [...new Set(input.clientIds.map(uuid))].sort();
  const add = [...new Set(input.add.map((t) => text(t)))].sort();
  const remove = [...new Set(input.remove.map((t) => text(t)))].sort();
  if (!ids.length || !(add.length + remove.length) || ids.length * (add.length + remove.length) > 10500)
    invalid('Select 1–10,500 client-tag operations.');
  if (add.some((t) => remove.includes(t))) invalid('A tag cannot be added and removed together.');
  const allowed = await db.query(
    `SELECT c.id FROM clients c WHERE c.tenant_id=$1 AND ${scopeTest} AND c.merged_into IS NULL AND c.id=ANY($4::uuid[])`,
    [actor.tenantId, actor.memberId, scope, ids],
  );
  if (allowed.rowCount !== ids.length) throw missing();
  return mutation(db, actor, 'client.tags_changed', input, 'tenant', actor.tenantId, async () => {
    await db.query(
      'INSERT INTO client_tags(tenant_id,label) SELECT $1,label FROM unnest($2::text[]) label ON CONFLICT(tenant_id,label) DO NOTHING',
      [actor.tenantId, add],
    );
    const inserted = await db.query(
      `INSERT INTO client_tag_assignments(tenant_id,client_id,tag_id)
      SELECT $1,c,t.id FROM unnest($2::uuid[]) c CROSS JOIN client_tags t WHERE t.tenant_id=$1 AND t.label=ANY($3::text[])
      ON CONFLICT(tenant_id,client_id,tag_id) DO NOTHING`,
      [actor.tenantId, ids, add],
    );
    const removed = await db.query(
      `DELETE FROM client_tag_assignments a USING client_tags t WHERE a.tenant_id=$1 AND a.client_id=ANY($2::uuid[])
      AND (a.tenant_id,a.tag_id)=(t.tenant_id,t.id) AND t.label=ANY($3::text[])`,
      [actor.tenantId, ids, remove],
    );
    return (inserted.rowCount ?? 0) + (removed.rowCount ?? 0);
  });
}
export async function promoteLeadForWork(db: Db, tenantId: string, clientId: string): Promise<ClientSummary> {
  await db.query(
    `UPDATE clients SET converted_at=now(),lifecycle='client',revision=revision+1
    WHERE tenant_id=$1 AND id=$2 AND tenant_id=fsm.tenant_id() AND lifecycle='lead' AND merged_into IS NULL`,
    [tenantId, clientId],
  );
  const row = (
    await db.query<ClientSummary>(
      `SELECT ${summary} FROM clients c WHERE tenant_id=$1 AND id=$2 AND tenant_id=fsm.tenant_id() AND merged_into IS NULL`,
      [tenantId, clientId],
    )
  ).rows[0];
  if (!row) throw missing();
  return row;
}
export async function convertLead(db: Db, actor: Actor, input: ClientCommand) {
  const scope = await permission(db, actor, 'clients', 'edit', true);
  const client = await scopedClient(db, actor, scope, input.clientId);
  return mutation(db, actor, 'lead.converted', input, 'client', client.id, () =>
    promoteLeadForWork(db, actor.tenantId, client.id),
  );
}
type Match = { email?: string | null; phone?: string | null };
function contactKeys(input: Match, country: string): string[] {
  const keys = [];
  if (input.email) keys.push(normalizeContactMethod('email', input.email));
  if (input.phone) keys.push(normalizeContactMethod('phone', input.phone, country));
  if (!keys.length) invalid('Email or phone is required.');
  return keys;
}
const matching = (param: string) => `EXISTS (SELECT FROM contacts ct JOIN contact_methods m ON (m.tenant_id,m.contact_id)=(ct.tenant_id,ct.id)
  WHERE ct.tenant_id=c.tenant_id AND ct.client_id=c.id AND (m.normalized_value=ANY(${param}::text[]) OR
    (m.kind='phone' AND fsm.contact_phone(m.normalized_value,(SELECT country FROM tenants WHERE id=c.tenant_id))=ANY(${param}::text[]))))`;
/** For trusted intake processing only. Unverified form submissions never receive these IDs or modify matched profiles. */
export async function findIntakeDuplicateIds(db: Db, tenantId: string, input: Match): Promise<string[]> {
  return (
    await db.query<{ id: string }>(
      `SELECT c.id FROM clients c WHERE c.tenant_id=$1 AND c.tenant_id=fsm.tenant_id()
    AND c.merged_into IS NULL AND ${matching('$2')} ORDER BY c.id LIMIT 25`,
      [tenantId, contactKeys(input, await tenantCountry(db,tenantId))],
    )
  ).rows.map((r) => r.id);
}
export async function duplicateCandidates(db: Db, actor: Actor, input: Match): Promise<ClientSummary[]> {
  const scope = await permission(db, actor, 'clients', 'read');
  return (
    await db.query<ClientSummary>(
      `SELECT ${summary} FROM clients c WHERE c.tenant_id=$1 AND ${scopeTest} AND c.merged_into IS NULL
    AND ${matching('$4')} ORDER BY c.id LIMIT 25`,
      [actor.tenantId, actor.memberId, scope, contactKeys(input, await tenantCountry(db,actor.tenantId))],
    )
  ).rows;
}

export async function updateClientContact(
  db: Db,
  actor: Actor,
  input: ClientCommand & ContactInput & { contactId: string; expectedRevision: number },
): Promise<Contact> {
  const scope = await permission(db, actor, 'clients', 'edit', true);
  const client = await scopedClient(db, actor, scope, input.clientId);
  const id = uuid(input.contactId);
  return mutation(db, actor, 'contact.edited', input, 'client', client.id, async () => {
    const result = await db.query(
      `UPDATE contacts SET display_name=$4, role_label=$5, billing_contact=$6, hub_access=$7,
      communication_preferences=communication_preferences || $8::jsonb,revision=revision+1
      WHERE tenant_id=$1 AND client_id=$2 AND id=$3 AND revision=$9`,
      [
        actor.tenantId,
        client.id,
        id,
        text(input.displayName),
        opt(input.roleLabel),
        input.billingContact ?? false,
        input.hubAccess ?? false,
        JSON.stringify({ emailAllowed: input.emailAllowed ?? true, smsAllowed: input.smsAllowed ?? false }),
        revision(input.expectedRevision),
      ],
    );
    if (!result.rowCount) throw new CrmError('CONFLICT', 'Contact is unavailable or has changed.');
    if (input.methods != null) await replaceMethods(db, actor.tenantId, id, input.methods);
    return (
      await db.query<Contact>(
        `SELECT ${contactProjection} FROM contacts ct WHERE ct.tenant_id=$1 AND ct.id=$2`,
        [actor.tenantId, id],
      )
    ).rows[0]!;
  });
}
export async function updateProperty(
  db: Db,
  actor: Actor,
  input: ClientCommand & PropertyInput & { propertyId: string; expectedRevision: number },
): Promise<Property> {
  const scope = await permission(db, actor, 'properties', 'edit', true);
  const client = await scopedClient(db, actor, scope, input.clientId);
  const id = uuid(input.propertyId);
  return mutation(db, actor, 'property.edited', input, 'client', client.id, async () => {
    const { latitude: lat, longitude: lon } = input;
    if (
      (lat == null) !== (lon == null) ||
      (lat != null && (!Number.isFinite(lat) || lat < -90 || lat > 90)) ||
      (lon != null && (!Number.isFinite(lon) || lon < -180 || lon > 180))
    )
      invalid('Supply a valid coordinate pair.');
    const country = text(input.countryCode).toUpperCase();
    if (!/^[A-Z]{2}$/.test(country)) invalid('Use a two-letter country code.');
    const result = await db.query(
      `UPDATE properties SET label=$4,address_line=$5,city=$6,region=$7,postal_code=$8,country_code=$9,
      location=CASE WHEN $10::double precision IS NOT NULL THEN ST_SetSRID(ST_MakePoint($10,$11),4326)::geography END,
      pin_adjusted=($10 IS NOT NULL),revision=revision+1 WHERE tenant_id=$1 AND client_id=$2 AND id=$3 AND revision=$12 AND merged_into IS NULL`,
      [
        actor.tenantId,
        client.id,
        id,
        opt(input.label),
        text(input.addressLine, 500),
        text(input.city),
        opt(input.region),
        opt(input.postalCode, 64),
        country,
        lon ?? null,
        lat ?? null,
        revision(input.expectedRevision),
      ],
    );
    if (!result.rowCount) throw new CrmError('CONFLICT', 'Property is unavailable or has changed.');
    return (
      await db.query<Property>(
        `SELECT ${propertyProjection} FROM properties p WHERE p.tenant_id=$1 AND p.id=$2`,
        [actor.tenantId, id],
      )
    ).rows[0]!;
  });
}

// Other CRM commands share the same transaction, permission, audit and replay contract.
export { permission as crmPermission, mutation as crmMutation, scopedClient as requireClientScope };

type ArchivePropertyInput = ClientCommand & { propertyId: string; expectedRevision: number };
async function propertyArchiveState(db: Db, actor: Actor, input: ArchivePropertyInput, archived: boolean) {
  const scope = await permission(db, actor, 'properties', 'edit', true);
  const client = await scopedClient(db, actor, scope, input.clientId);
  return mutation(
    db,
    actor,
    archived ? 'property.archived' : 'property.restored',
    input,
    'client',
    client.id,
    async () => {
      const result = await db.query(
        `UPDATE properties SET archived_at=CASE WHEN $5 THEN now() END,revision=revision+1
      WHERE tenant_id=$1 AND client_id=$2 AND id=$3 AND revision=$4 AND merged_into IS NULL RETURNING id`,
        [actor.tenantId, client.id, uuid(input.propertyId), revision(input.expectedRevision), archived],
      );
      if (!result.rowCount) throw new CrmError('CONFLICT', 'Property is unavailable or has changed.');
      return (
        await db.query<Property>(
          `SELECT ${propertyProjection} FROM properties p WHERE p.tenant_id=$1 AND p.id=$2`,
          [actor.tenantId, input.propertyId],
        )
      ).rows[0];
    },
  );
}
export const archiveProperty = (db: Db, actor: Actor, i: ArchivePropertyInput) =>
  propertyArchiveState(db, actor, i, true);
export const restoreProperty = (db: Db, actor: Actor, i: ArchivePropertyInput) =>
  propertyArchiveState(db, actor, i, false);
