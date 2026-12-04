import type { PoolClient } from 'pg';
import { authorizeNamed, type TrustedPolicyContext } from '../../policy/src/index.ts';
import { grantedScope } from '../../policy/src/facts.ts';

type Kind = 'client' | 'property' | 'quote' | 'job' | 'invoice' | 'member';
type Definition = { id: string; kind: Kind; name: string; targets: Kind[] };
const grains: Record<string, Kind> = {
  clients: 'client', requests: 'client', 'client-balances': 'client', reengagement: 'client', 'one-off-jobs': 'job', 'recurring-jobs': 'job',
  visits: 'job', 'quote-conversion': 'quote', invoices: 'invoice', timesheets: 'member',
  waypoints: 'member', 'team-productivity': 'member',
};
export type ReportField = { key: string; heading: string; id: string; kind: Kind; grain: Kind };

function permitted(p: TrustedPolicyContext, kind: Kind) {
  const resource = kind === 'member' ? 'team' : kind === 'property' ? 'properties' : kind + 's';
  if (kind === 'member' && !['owner','admin'].includes(String(p.principal.role))) return false;
  if (grantedScope(p.grants, resource, kind === 'member' ? 'configure' : 'read') !== 'all') return false;
  return authorizeNamed(p, 'customFields.' + kind + '.read', {
    featureId: 'OPS019', operation: 'read', surface: 'api', target: {tenantId:p.account.id, id:p.account.id},
  }).allowed;
}

export async function reportFieldDefinitions(db: PoolClient, p: TrustedPolicyContext) {
  if (grantedScope(p.grants, 'reports','read') !== 'all') return [];
  // Copies can outlive a change to the source. Keep their target grains when the
  // definition is still marked for reporting, including multiple inherited values.
  return (await db.query<Definition>(`SELECT d.id,d.entity_kind AS kind,d.name,
    ARRAY(SELECT DISTINCT x.target_kind FROM custom_field_copies x WHERE x.tenant_id=d.tenant_id AND x.definition_id=d.id) targets
    FROM custom_field_definitions d WHERE d.tenant_id=$1 AND d.report_visible ORDER BY d.name,d.entity_kind,d.id`, [p.account.id])).rows;
}

export function fieldsForReport(key: string, p: TrustedPolicyContext, definitions: Definition[]): ReportField[] {
  const grain = grains[key];
  if (!grain || !permitted(p, grain)) return [];
  return definitions.filter(d => d.kind === grain || d.targets.includes(grain) ||
    (grain === 'client' && d.kind === 'property' && permitted(p, 'property')))
    .map(d => ({ key:'cf' + d.id.replaceAll('-',''), heading:d.name+' ('+d.kind+')', id:d.id, kind:d.kind, grain }));
}

export function projectReportFields(dataset: string, relation: string, fields: ReportField[], values: unknown[]) {
  if (!fields.length) return relation;
  const grain = fields[0].grain;
  const ref = dataset === 'timesheets' || dataset === 'waypoints' ? 'r."workerId"' :
    dataset === 'visits' ? 'r."jobId"' : dataset === 'requests' ? 'r."clientId"' : 'r.id::uuid';
  const columns = fields.map(field => {
    values.push(field.id);
    const id = '$' + values.length + '::uuid';
    const property = grain === 'client' && field.kind === 'property';
    const address = property ? "coalesce(nullif(pr.label,''),pr.address_line)||': '||" : '';
    const join = property ? 'JOIN properties pr ON(pr.tenant_id,pr.id)=(c.tenant_id,c.entity_id) AND pr.merged_into IS NULL' : '';
    const parent = !property ? 'c.entity_id=' + ref : dataset === 'requests'
      ? 'EXISTS(SELECT FROM requests req WHERE req.tenant_id=pr.tenant_id AND req.id=r.id AND req.property_id=pr.id)'
      : 'pr.client_id=' + ref;
    return `(SELECT string_agg(${address}(c.value#>>'{}')||coalesce(' '||c.area_unit,''),'; ' ORDER BY c.entity_id,c.origin_value_id)
      FROM custom_field_cells c ${join} WHERE c.tenant_id=$1 AND c.definition_id=${id} AND c.entity_kind='${property?'property':grain}' AND ${parent}) AS "${field.key}"`;
  });
  return `SELECT r.*, ${columns.join(',')} FROM (${relation}) r`;
}
