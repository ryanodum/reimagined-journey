import type { PoolClient } from 'pg';
import { authorize, grantedScope, type TrustedPolicyContext } from '../../policy/src/index.ts';
import { clientVisibilityPredicate } from './crm.ts';
import { buildScopedReportSource, reportCatalog } from './reporting.ts';
import { TeamError } from './team.ts';

type ClientView = 'all' | 'booked' | 'owed' | 'leads' | 'archived';
type Selection = { tag?: string; search?: string; view?: ClientView; offset?: number };
export function clientDirectoryScope(p: TrustedPolicyContext) {
  const scope = grantedScope(p.grants, 'clients', 'read');
  const target = { id: p.account.id, tenantId: p.account.id, collection: true };
  return scope && authorize(p, { featureId: 'OPS001', surface: 'api', operation: 'read', target }).allowed ? scope : null;
}
export async function staffClientDirectory(db: PoolClient, p: TrustedPolicyContext, input: Selection) {
  const scope = clientDirectoryScope(p);
  if (!scope)
    throw new TeamError('FORBIDDEN', 'Client directory unavailable.');
  const search = input.search?.trim() ?? '',
    view = input.view ?? 'all',
    offset = input.offset ?? 0;
  if (
    search.length > 320 ||
    !['all', 'booked', 'owed', 'leads', 'archived'].includes(view) ||
    !Number.isInteger(offset) ||
    offset < 0
  )
    throw new TeamError('INVALID_INPUT', 'Invalid client selection.');

  const catalog = await reportCatalog(db, p);
  const canVisit = catalog.some((d) => d.key === 'visits' && d.columns.includes('date'));
  const canBill = catalog.some((d) => d.key === 'client-balances' && d.columns.includes('receivableMinor'));
  if ((!canVisit && view === 'booked') || (!canBill && view === 'owed'))
    throw new TeamError('FORBIDDEN', 'This filter is unavailable.');
  // Both report projections have the same seven bound parameters for an unfiltered selection.
  // Their member, source, pricing and record policies still apply independently of CRM visibility.
  const visits = canVisit
    ? (await buildScopedReportSource(db, p, { dataset: 'visits', columns: ['clientId', 'date', 'status'] }))
        .sql
    : 'SELECT NULL::uuid AS "clientId", NULL::text date, NULL::text status WHERE false';
  const balances = canBill
    ? (
        await buildScopedReportSource(db, p, {
          dataset: 'client-balances',
          columns: ['clientId', 'currency', 'receivableMinor'],
        })
      ).sql
    : 'SELECT NULL::uuid AS "clientId", NULL::text currency, NULL::text AS "receivableMinor" WHERE false';
  const {
    rows: [page],
  } = await db.query(
    `WITH
    params AS (SELECT $2::date from_day,$3::date to_day,$4::uuid client,$5::text state,$6::text reserved),
    next_visits AS (SELECT "clientId",min(date) AS day FROM (${visits}) v
      WHERE date >= (SELECT (now() AT TIME ZONE timezone)::date::text FROM tenants WHERE id=$1)
      AND status NOT IN ('completed','cancelled') GROUP BY "clientId"),
    amounts AS (SELECT "clientId",jsonb_agg(jsonb_build_object('currency',currency,'minor',"receivableMinor") ORDER BY currency) AS balances,
      bool_or("receivableMinor"::numeric>0) AS owed FROM (${balances}) b GROUP BY "clientId"),
    visible AS (SELECT c.id,c.display_name AS name,c.kind,c.lifecycle,p.address,p.city,v.day,
      coalesce(b.balances,'[]'::jsonb) AS balances,coalesce(b.owed,false) owes
      FROM clients c LEFT JOIN LATERAL (SELECT address_line AS address,city FROM properties
        WHERE tenant_id=c.tenant_id AND client_id=c.id AND merged_into IS NULL AND archived_at IS NULL ORDER BY id LIMIT 1) p ON true
      LEFT JOIN next_visits v ON v."clientId"=c.id LEFT JOIN amounts b ON b."clientId"=c.id
      WHERE c.tenant_id=$1 AND ${clientVisibilityPredicate('$7', '$8')} AND c.merged_into IS NULL
      AND (c.archived_at IS NOT NULL)=($9='archived') AND ($10='' OR lower(c.display_name) LIKE $11
       OR EXISTS(SELECT FROM properties pr WHERE pr.tenant_id=c.tenant_id AND pr.client_id=c.id AND pr.merged_into IS NULL
         AND lower(concat_ws(' ',pr.address_line,pr.city,pr.postal_code)) LIKE $11)
       OR EXISTS(SELECT FROM contacts ct JOIN contact_methods m ON (m.tenant_id,m.contact_id)=(ct.tenant_id,ct.id)
         WHERE ct.tenant_id=c.tenant_id AND ct.client_id=c.id AND m.normalized_value LIKE $11))),
    tagged AS (SELECT a.client_id,t.label FROM client_tag_assignments a JOIN client_tags t ON(t.tenant_id,t.id)=(a.tenant_id,a.tag_id)
      JOIN visible v ON v.id=a.client_id WHERE a.tenant_id=$1),
    filtered AS (SELECT * FROM visible WHERE ($13::text IS NULL OR id IN(SELECT client_id FROM tagged WHERE label=$13)) AND ($9!='booked' OR day IS NOT NULL) AND ($9!='owed' OR owes) AND ($9!='leads' OR lifecycle='lead')),
    page AS (SELECT * FROM filtered ORDER BY day NULLS LAST,lower(name),id LIMIT 25 OFFSET $12)
    SELECT ARRAY(SELECT DISTINCT label FROM tagged ORDER BY label) AS tags,(SELECT count(*)::int FROM filtered) total,
      (SELECT count(*)::int FROM visible) AS "allCount",
      (SELECT count(*)::int FROM visible WHERE day IS NOT NULL) AS "bookedCount",
      (SELECT count(*)::int FROM visible WHERE owes) AS "owedCount",
      (SELECT count(*)::int FROM visible WHERE lifecycle='lead') AS "leadCount",
      coalesce((SELECT jsonb_agg(to_jsonb(page) ORDER BY day NULLS LAST,lower(name),id) FROM page),'[]') AS rows,
      (SELECT currency FROM tenants WHERE id=$1) AS currency`,
    [
      p.account.id,
      null,
      null,
      null,
      null,
      null,
      p.principal.memberId,
      scope,
      view,
      search,
      '%' + search.toLowerCase().replace(/[\\%_]/g, '\\$&') + '%',
      offset,
      input.tag?.trim() || null,
    ],
  );
  return { ...page, canVisit, canBill };
}
