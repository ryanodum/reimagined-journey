import { createHash, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import {
  authorize,
  authorizeNamed,
  grantedScope,
  type PolicyDecision,
  type Target,
  type TrustedPolicyContext,
} from '../../policy/src/index.ts';
import * as crm from './crm.ts';
import { recordInquiry } from './intake.ts';
import { createQuote } from './quotes.ts';
import { uuid, stop, toolNames, featureFor, type ToolName, type Delegation } from './developer-oauth.ts';
import type { IdentityPrincipal } from './identity.ts';

const descriptors = {
  search_clients: {
    table: 'clients',
    label: 'r.display_name',
    state: 'r.lifecycle',
    client: 'r.id',
    owner: 'r.created_by',
    visible: 'r.merged_into IS NULL AND r.archived_at IS NULL',
    feature: 'OPS001',
  },
  search_properties: {
    table: 'properties',
    label: "concat_ws(', ',r.address_line,r.city)",
    state: "'property'",
    client: 'r.client_id',
    owner: 'c.created_by',
    visible: 'r.merged_into IS NULL',
    feature: 'OPS001',
  },
  search_requests: {
    table: 'requests',
    label: 'r.summary',
    state: 'r.status',
    client: 'r.client_id',
    owner: 'r.recorded_by',
    visible: 'true',
    feature: 'OPS001',
  },
  search_quotes: {
    table: 'quotes',
    label: 'r.quote_number',
    state: 'r.status',
    client: 'r.client_id',
    owner: 'r.salesperson_id',
    visible: 'r.reverted_at IS NULL',
    feature: 'OPS001',
  },
  search_jobs: {
    table: 'jobs',
    label: 'r.title',
    state: 'r.status',
    client: 'r.client_id',
    owner: 'r.created_by',
    visible: 'true',
    feature: 'OPS001',
  },
  search_invoices: {
    table: 'invoices',
    label: 'r.number',
    state: 'r.state',
    client: 'r.client_id',
    owner: 'r.created_by',
    visible: "r.state NOT IN('void','draft')",
    feature: 'OPS001',
  },
} as const;
export function isLookup(s: string): s is keyof typeof descriptors {
  return Object.hasOwn(descriptors, s);
}
const keys = {
  search_clients: ['query', 'id', 'limit'],
  search_properties: ['query', 'id', 'limit'],
  search_requests: ['query', 'id', 'limit'],
  search_quotes: ['query', 'id', 'limit'],
  search_jobs: ['query', 'id', 'limit'],
  search_invoices: ['query', 'id', 'limit'],
  upsert_client: ['requestId', 'clientId', 'expectedRevision', 'displayName', 'kind'],
  upsert_property: [
    'requestId',
    'clientId',
    'propertyId',
    'expectedRevision',
    'addressLine',
    'city',
    'region',
    'postalCode',
    'countryCode',
    'latitude',
    'longitude',
  ],
  create_request: ['requestId', 'clientId', 'propertyId', 'summary'],
  create_quote: [
    'requestId',
    'clientId',
    'propertyId',
    'lines',
    'terms',
    'depositMode',
    'depositAmountMinor',
    'depositBps',
    'globalDiscountBps',
  ],
} as const;
type Args = Record<string, unknown>;
function stable(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'null';
  if (Array.isArray(v)) return '[' + v.map(stable).join(',') + ']';
  const obj = v as Args;
  return (
    '{' +
    Object.keys(obj)
      .sort()
      .map((k) => JSON.stringify(k) + ':' + stable(obj[k]))
      .join(',') +
    '}'
  );
}
function string(a: Args, k: string, max = 200, required = true) {
  const v = a[k];
  if (v == null && !required) return '';
  if (typeof v !== 'string' || !v.trim() || v.trim().length > max)
    stop('invalid_params', 'Invalid ' + k + '.');
  return v.trim();
}
const mode = (name: ToolName, a: Args) =>
  isLookup(name)
    ? ('lookup' as const)
    : (name === 'upsert_client' && a.clientId) || (name === 'upsert_property' && a.propertyId)
      ? ('update' as const)
      : ('create' as const);
export function toolSourceDecision(
  p: TrustedPolicyContext,
  name: ToolName,
  a: Args,
  target: Target,
): PolicyDecision {
  const read = isLookup(name),
    op = read ? 'read' : 'write',
    s = requestFeature(name, a);
  const req = { featureId: s, operation: op as 'read' | 'write', surface: 'api' as const, target };
  const ctx = {
    ...p,
    evidence: { ...p.evidence, transition: { expected: target.id, current: target.id, permitted: true } },
  };
  const variant =
    read && name !== 'search_clients'
      ? 'assistantSearch' + name.slice(7, 8).toUpperCase() + name.slice(8)
      : name === 'upsert_client'
        ? a.clientId
          ? 'editClient'
          : 'createClient'
        : null;
  return variant ? authorizeNamed(ctx, variant, req) : authorize(ctx, req);
}
export const requestFeature = (n: ToolName, a: Args) =>
  isLookup(n)
    ? 'OPS001'
    : n === 'upsert_client'
      ? 'OPS001'
      : n === 'upsert_property'
        ? a.propertyId
          ? 'OPS008'
          : 'OPS006'
        : n === 'create_request'
          ? 'OPS022'
          : 'FIN-001';
function requireDecision(d: PolicyDecision) {
  if (!d.allowed) stop('forbidden', 'Operation denied (' + d.reason + ').');
  return d;
}
export async function resolveTarget(
  db: PoolClient,
  p: TrustedPolicyContext,
  n: ToolName,
  a: Args,
): Promise<Target> {
  const t = p.account.id,
    member = p.principal.memberId!,
    base = { tenantId: t, id: t };
  if (isLookup(n)) return { ...base, collection: true };
  const id =
    n === 'upsert_client' ? (a.clientId ? uuid(String(a.clientId)) : null) : uuid(String(a.clientId));
  if (!id) return { ...base, id: uuid(String(a.requestId)), ownerId: member };
  const r = (
    await db.query(
      `SELECT c.created_by,ARRAY(SELECT DISTINCT sa.member_id FROM jobs j JOIN visits v ON(v.tenant_id,v.job_id)=(j.tenant_id,j.id) JOIN schedule_assignments sa ON(sa.tenant_id,sa.schedule_item_id)=(v.tenant_id,v.schedule_item_id) WHERE j.tenant_id=c.tenant_id AND j.client_id=c.id AND sa.member_id IS NOT NULL) members FROM clients c WHERE c.tenant_id=$1 AND c.id=$2 AND c.merged_into IS NULL`,
      [t, id],
    )
  ).rows[0];
  if (!r) stop('not_found', 'Related customer unavailable.');
  if (a.propertyId) {
    const property = (
      await db.query(
        'SELECT FROM properties WHERE tenant_id=$1 AND id=$2 AND client_id=$3 AND merged_into IS NULL',
        [t, uuid(String(a.propertyId)), id],
      )
    ).rowCount;
    if (!property) stop('not_found', 'Related property unavailable.');
  }
  return {
    ...base,
    id: typeof a.propertyId === 'string' ? uuid(a.propertyId) : id,
    ownerId: r.created_by,
    customerId: id,
    memberIds: r.members,
  };
}
// financialInvoiceTarget applies ownership and assignments to all source jobs of a consolidated invoice.
const invoiceSourceAccess = `LEFT JOIN LATERAL (
  SELECT count(*) AS sources, (array_agg(j.owner_id))[1] AS first_owner,
         bool_and(coalesce(j.owner_id=$2,false)) AS owns_every_job,
         bool_and($2=ANY(j.member_ids)) AS assigned_every_job,
         bool_and(EXISTS(SELECT FROM fsm.current_crew_memberships cm
           WHERE cm.tenant_id=r.tenant_id AND cm.member_id=$2 AND cm.crew_id=ANY(j.crew_ids))) AS crew_every_job
    FROM invoice_sources src JOIN fsm.job_access j ON (j.tenant_id,j.id)=(src.tenant_id,src.job_id)
   WHERE (src.tenant_id,src.invoice_id)=(r.tenant_id,r.id)
) invoice_access ON true`;

function invoiceInScope(scope: string, value: string | undefined) {
  if (!value) return 'false';
  if (value === 'all')
    return `(c.merged_into IS NULL OR EXISTS(SELECT FROM invoice_sources src
      WHERE (src.tenant_id,src.invoice_id)=(r.tenant_id,r.id)))`;
  const customerAccess = crm.clientVisibilityPredicate('$2', scope, 'coalesce(r.created_by,c.created_by)');
  return `CASE
    WHEN ${scope} IS NULL THEN false
    WHEN invoice_access.sources=0 THEN c.merged_into IS NULL AND ${customerAccess}
    WHEN ${scope}='all' OR r.id=$2 THEN true
    WHEN invoice_access.sources=1 AND coalesce(r.created_by,invoice_access.first_owner)=$2 THEN true
    WHEN invoice_access.sources>1 AND invoice_access.owns_every_job THEN true
    WHEN ${scope} IN('assigned','crew') AND invoice_access.assigned_every_job THEN true
    WHEN ${scope}='crew' AND invoice_access.crew_every_job THEN true
    ELSE false END`;
}

// Search and export have separate record-read and price-read predicates, each evaluated against the row.
function recordProjection(p: TrustedPolicyContext, n: keyof typeof descriptors, a: Args) {
  const d = descriptors[n],
    t = p.account.id;
  const decision = requireDecision(toolSourceDecision(p, n, a, { tenantId: t, id: t, collection: true }));
  const isInvoice = n === 'search_invoices';
  const priceScope = isInvoice ? grantedScope(p.grants, 'pricing', 'read') : undefined;
  const grantRow = 'grants.row_scope',
    grantPrice = 'grants.price_scope';
  const needsInvoiceTarget =
    isInvoice && (decision.scope !== 'all' || (!!priceScope && priceScope !== 'all'));
  const access = isInvoice
    ? invoiceInScope(grantRow, decision.scope)
    : `(${grantRow}='all' OR ${d.owner}=$2 OR (${grantRow} IN ('assigned','crew') AND EXISTS(SELECT FROM jobs j JOIN visits v ON(v.tenant_id,v.job_id)=(j.tenant_id,j.id) JOIN schedule_assignments sa ON(sa.tenant_id,sa.schedule_item_id)=(v.tenant_id,v.schedule_item_id) LEFT JOIN fsm.current_crew_memberships cm ON(cm.tenant_id,cm.crew_id,cm.member_id)=(sa.tenant_id,sa.source_crew_id,$2) WHERE j.tenant_id=r.tenant_id AND j.client_id=${d.client} AND ${n === 'search_jobs' ? 'j.id=r.id' : 'true'} AND(sa.member_id=$2 OR (${grantRow}='crew' AND cm.member_id IS NOT NULL)))))`;
  const prices = isInvoice
    ? `CROSS JOIN LATERAL (SELECT ${invoiceInScope(grantPrice, priceScope)} AS allowed) price`
    : '';
  const extra = isInvoice
    ? ',CASE WHEN price.allowed THEN r.total_minor::text END AS "totalMinor", CASE WHEN price.allowed THEN r.currency END AS currency'
    : '';
  const source = `SELECT r.id,${d.label} AS label,${d.state} AS state${extra}
    FROM ${d.table} r JOIN clients c ON(c.tenant_id,c.id)=(r.tenant_id,${d.client})
    CROSS JOIN (SELECT $2::uuid AS member_id,($3::text[])[1] AS row_scope,($3::text[])[2] AS price_scope) grants
    ${needsInvoiceTarget ? invoiceSourceAccess : ''} ${prices}
    WHERE r.tenant_id=$1 AND ${d.visible} AND ${access}`;
  return { source, decision, parameters: [t, p.principal.memberId!, [decision.scope, priceScope ?? null]] };
}
export async function captureDeveloperSnapshot(
  db: PoolClient,
  p: TrustedPolicyContext,
  kind: keyof typeof descriptors,
  jobId: string,
) {
  const projection = recordProjection(p, kind, {});
  await db.query(
    `INSERT INTO developer_snapshot_records(tenant_id,job_id,position,record_id,projection)
    SELECT $1,$4,row_number() OVER(ORDER BY records.label,records.id),records.id,jsonb_strip_nulls(to_jsonb(records))
    FROM (${projection.source}) records`,
    [...projection.parameters, jobId],
  );
}
export async function readDeveloperSnapshot(
  db: PoolClient,
  p: TrustedPolicyContext,
  kind: keyof typeof descriptors,
  jobId: string,
  complete: boolean,
  pricingVerified: boolean,
  after?: string | null,
  limit?: number | null,
) {
  const projection = recordProjection(p, kind, {});
  const pageSize = limit ?? 50;
  if (
    !Number.isInteger(pageSize) ||
    pageSize < 1 ||
    pageSize > 50 ||
    (after != null && !/^[1-9][0-9]{0,15}$/.test(after))
  )
    stop('invalid_params', 'Use the returned cursor and a page size between 1 and 50.');
  if (!complete) return { records: null, nextCursor: null };
  const page = await db.query(
    `SELECT item.position::text, CASE WHEN $7::boolean AND to_jsonb(live)->>'currency' IS NOT NULL THEN item.projection ELSE item.projection - 'totalMinor' - 'currency' END AS record
     FROM developer_snapshot_records item JOIN (${projection.source}) live ON live.id=item.record_id
     WHERE item.tenant_id=$1 AND item.job_id=$4 AND item.position>$5::bigint
     ORDER BY item.position LIMIT $6`,
    [...projection.parameters, jobId, after ?? '0', pageSize + 1, pricingVerified],
  );
  const rows = page.rows.slice(0, pageSize);
  return {
    records: rows.map((row) => row.record),
    nextCursor: page.rows.length > pageSize ? (rows.at(-1)!.position as string) : null,
  };
}
export async function searchRecords(
  db: PoolClient,
  p: TrustedPolicyContext,
  n: keyof typeof descriptors,
  a: Args,
  visibleIds?: readonly string[],
) {
  const d = descriptors[n],
    projection = recordProjection(p, n, a);
  const text = a.query == null ? '' : String(a.query).trim(),
    limit = a.limit == null ? 20 : Number(a.limit),
    id = a.id ? uuid(String(a.id)) : null;
  if (text.length > 180 || !Number.isInteger(limit) || limit < 1 || limit > 50)
    stop('invalid_params', 'Use a short search term and limit 1–50.');
  const rows = (
    await db.query(
      `${projection.source} AND($4::uuid IS NULL OR r.id=$4) AND($5='' OR strpos(lower(${d.label}),lower($5))>0 OR strpos(lower(c.display_name),lower($5))>0) AND ($7::uuid[] IS NULL OR r.id=ANY($7)) ORDER BY label,r.id LIMIT $6`,
      [...projection.parameters, id, text, limit, visibleIds ?? null],
    )
  ).rows;
  if (id && !rows.length) stop('not_found', 'Record unavailable.');
  return { rows, decision: projection.decision };
}
export async function executeStaffTool(
  db: PoolClient,
  p: TrustedPolicyContext,
  actor: IdentityPrincipal,
  name: ToolName,
  a: Args,
) {
  if (
    !a ||
    typeof a !== 'object' ||
    Array.isArray(a) ||
    Object.keys(a).some((k) => !(keys[name] as readonly string[]).includes(k))
  )
    stop('invalid_params', 'The selected tool does not accept these fields.');
  const target = await resolveTarget(db, p, name, a),
    under = requireDecision(toolSourceDecision(p, name, a, target));
  if (isLookup(name)) return { result: (await searchRecords(db, p, name, a)).rows, under, target };
  const requestId = uuid(String(a.requestId)),
    clientId = a.clientId ? uuid(String(a.clientId)) : null;
  let result: { id: string };
  if (name === 'upsert_client') {
    const kind = string(a, 'kind');
    if (kind !== 'person' && kind !== 'company') stop('invalid_params', 'Choose person or company.');
    const common = { requestId, displayName: string(a, 'displayName'), kind } as const;
    result = clientId
      ? await crm.editClient(db, actor, { ...common, clientId, expectedRevision: Number(a.expectedRevision) })
      : await crm.createClient(db, actor, common);
  } else if (name === 'upsert_property') {
    const common = {
      requestId,
      clientId: clientId!,
      addressLine: string(a, 'addressLine'),
      city: string(a, 'city'),
      countryCode: string(a, 'countryCode', 2),
      region: string(a, 'region', 100, false) || null,
      postalCode: string(a, 'postalCode', 30, false) || null,
      latitude: a.latitude == null ? null : Number(a.latitude),
      longitude: a.longitude == null ? null : Number(a.longitude),
    };
    result = a.propertyId
      ? await crm.updateProperty(db, actor, {
          ...common,
          propertyId: uuid(String(a.propertyId)),
          label: (await db.query('SELECT label FROM properties WHERE tenant_id=$1 AND client_id=$2 AND id=$3',[actor.tenantId,clientId,uuid(String(a.propertyId))])).rows[0]?.label,
          expectedRevision: Number(a.expectedRevision),
        })
      : await crm.createProperty(db, actor, common);
  } else if (name === 'create_request')
    result = await recordInquiry(db, actor, {
      commandId: requestId,
      clientId: clientId!,
      ...(a.propertyId ? { propertyId: uuid(String(a.propertyId)) } : {}),
      summary: string(a, 'summary', 1600),
    });
  else {
    if (!Array.isArray(a.lines) || a.lines.length < 1 || a.lines.length > 100)
      stop('invalid_params', 'Provide one to 100 quote lines.');
    const lines = a.lines.map((l: Args) => {
      if (
        !l ||
        Object.keys(l).some((k) => !['name', 'quantity', 'unitPriceMinor', 'description'].includes(k))
      )
        stop('invalid_params', 'Unsupported quote line field.');
      if (!grantedScope(p.grants, 'pricing', 'read')) stop('forbidden', 'Quote pricing is restricted.');
      return {
        name: string(l, 'name'),
        quantity: string(l, 'quantity', 20),
        unitPriceMinor: string(l, 'unitPriceMinor', 24),
        description: string(l, 'description', 800, false),
      };
    });
    const depositMode = a.depositMode ?? 'none';
    if (depositMode !== 'none' && depositMode !== 'fixed' && depositMode !== 'percent')
      stop('invalid_params', 'Choose a fixed, percentage or no deposit.');
    if (
      (a.depositBps != null && depositMode !== 'percent') ||
      (a.depositAmountMinor != null && depositMode !== 'fixed')
    )
      stop('invalid_params', 'Deposit amount and method must match.');
    const response = await createQuote(
      db,
      { actor, policy: p },
      {
        requestId,
        clientId: clientId!,
        propertyId: a.propertyId ? uuid(String(a.propertyId)) : null,
        lines,
        terms: string(a, 'terms', 4000, false) || null,
        depositMode,
        ...(a.depositAmountMinor != null ? { depositAmountMinor: string(a, 'depositAmountMinor', 24) } : {}),
        ...(a.depositBps != null ? { depositBps: Number(a.depositBps) } : {}),
        ...(a.globalDiscountBps != null ? { globalDiscountBps: Number(a.globalDiscountBps) } : {}),
      },
    );
    return {
      result: { id: response.id, totalMinor: response.totalMinor, depositMinor: response.depositMinor },
      under,
      target,
    };
  }
  return { result: { id: result.id }, under, target };
}
export async function callMcpTool(db: PoolClient, d: Delegation, name: string, a: Args) {
  if (
    !toolNames.includes(name as ToolName) ||
    !d.assistant ||
    !d.tools.includes(name as ToolName) ||
    !d.scope.includes(name)
  )
    stop('forbidden', 'The tool is unavailable on this grant.');
  const tool = name as ToolName,
    target = await resolveTarget(db, d.policy, tool, a),
    under = requireDecision(toolSourceDecision(d.policy, tool, a, target)),
    feature = featureFor(tool),
    member = d.actor.memberId;
  const rails = (
    await db.query(
      "SELECT capability AS resource,action,'all' AS scope,'allow' AS effect,'preset' AS source FROM principal_capabilities WHERE principal='mcp_application' AND capability='mcp'",
    )
  ).rows;
  requireDecision(
    authorize(
      {
        ...d.policy,
        grants: rails,
        principal: {
          id: d.grant,
          tenantId: d.actor.tenantId,
          active: true,
          kind: 'mcp_application',
          expiresAt: d.policy.principal.expiresAt,
          featureScopes: [feature],
          authorizer: { memberId: member, role: d.actor.roleKey, active: true, grants: d.policy.grants },
        },
        evidence: {
          ...d.policy.evidence,
          transition: { current: target.id, expected: target.id, permitted: true },
          tool: { name: tool, mode: mode(tool, a), permittedOperations: d.tools },
          requiredChecks: [{ kind: 'ai_command', featureId: under.featureId, targetId: target.id }],
          nestedChecks: [{ kind: 'ai_command', decision: under }],
        },
      },
      { featureId: feature, surface: 'ai_tool', operation: isLookup(tool) ? 'read' : 'write', target },
    ),
  );
  const outcome = await executeStaffTool(db, d.policy, d.actor, tool, a),
    key = isLookup(tool) ? randomUUID() : uuid(String(a.requestId)),
    hash = createHash('sha256').update(stable(a)).digest();
  await db.query(
    "INSERT INTO ai_tool_calls(tenant_id,grant_id,tool,request_key,arguments_hash,decision,policy_version,resource_id,occurred_at) VALUES($1,$2,$3,$4,$5,'succeeded','2026-11-01',$6,now()) ON CONFLICT(tenant_id,request_key) DO NOTHING",
    [
      d.actor.tenantId,
      d.assistant,
      tool,
      'mcp/' + d.grant + '/' + key,
      hash,
      !Array.isArray(outcome.result) ? outcome.result.id : null,
    ],
  );
  return outcome.result;
}
export function discoverTools(d: Delegation) {
  if (!['owner', 'admin'].includes(d.actor.roleKey)) return [];
  return d.tools
    .filter((s) => d.scope.includes(s))
    .filter((s) => {
      const resource = isLookup(s)
        ? s.slice(7)
        : s === 'upsert_client'
          ? 'clients'
          : s === 'upsert_property'
            ? 'properties'
            : s === 'create_request'
              ? 'requests'
              : 'quotes';
      return (
        !!grantedScope(d.policy.grants, resource, isLookup(s) ? 'read' : 'create') ||
        (s.startsWith('upsert_') && !!grantedScope(d.policy.grants, resource, 'edit'))
      );
    })
    .map((name) => ({
      name,
      description: name.replaceAll('_', ' '),
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: Object.fromEntries(
          keys[name].map((k) => [
            k,
            k === 'lines'
              ? {
                  type: 'array',
                  items: {
                    type: 'object',
                    required: ['name', 'quantity', 'unitPriceMinor'],
                    additionalProperties: false,
                    properties: {
                      name: { type: 'string' },
                      description: { type: 'string' },
                      quantity: { type: 'string' },
                      unitPriceMinor: { type: 'string' },
                    },
                  },
                }
              : {
                  type: ['limit', 'expectedRevision', 'depositBps', 'globalDiscountBps'].includes(k)
                    ? 'integer'
                    : ['latitude', 'longitude'].includes(k)
                      ? 'number'
                      : 'string',
                },
          ]),
        ),
        required: isLookup(name)
          ? []
          : name === 'upsert_client'
            ? ['requestId', 'kind', 'displayName']
            : name === 'upsert_property'
              ? ['requestId', 'clientId', 'addressLine', 'city', 'countryCode']
              : name === 'create_request'
                ? ['requestId', 'clientId', 'summary']
                : ['requestId', 'clientId', 'lines'],
      },
    }));
}
