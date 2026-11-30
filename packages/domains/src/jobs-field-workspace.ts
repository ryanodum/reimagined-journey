import type { PoolClient } from 'pg';
import { clientDirectory, CrmError } from './crm.ts';
import { listJobs } from './jobs.ts';
import { date, invalid, missing, permit, uuid, type JobContext } from './jobs-access.ts';

async function permittedRows<T>(read: () => Promise<T[]>) {
  try {
    return await read();
  } catch (error) {
    if (error instanceof CrmError && error.code === 'FORBIDDEN') return [];
    throw error;
  }
}
export async function fieldWorkspace(db: PoolClient, c: JobContext, search: string, limit = 30) {
  const t = c.actor.tenantId;
  permit(c, { id: t, tenantId: t, collection: true }, 'OPS063', 'read');
  if (
    typeof search !== 'string' ||
    !search.trim() ||
    search.length > 150 ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 100
  )
    invalid('Enter a search term and a page size from 1 to 100.');
  const clients = await permittedRows(() =>
    clientDirectory(db, c.actor, { search: search.trim(), limit }),
  );
  const jobs = await permittedRows(() => listJobs(db, c, { search: search.trim(), limit }));
  return { clients, jobs };
}
const navigationRows = `SELECT v.id,v.job_id AS "jobId",j.client_id AS "clientId",s.created_by AS owner_id,
   c.display_name AS "clientName",s.title,coalesce(v.instruction_override,j.instructions,'') instructions,
   s.local_day::text AS "localDay",s.starts_at AS "startsAt",s.ends_at AS "endsAt",s.tzid timezone,
   concat_ws(', ',p.address_line,p.city,p.region,p.postal_code,p.country_code) address,
   ST_Y(p.location::geometry) latitude,ST_X(p.location::geometry) longitude,stop.position AS "routePosition",
   array(SELECT member_id FROM schedule_assignments sa WHERE(sa.tenant_id,sa.schedule_item_id)=(s.tenant_id,s.id)) member_ids,
   array(SELECT crew_id FROM schedule_crews sc WHERE(sc.tenant_id,sc.schedule_item_id)=(s.tenant_id,s.id)) crew_ids
   FROM visits v JOIN schedule_items s ON(s.tenant_id,s.id)=(v.tenant_id,v.schedule_item_id) JOIN jobs j ON(j.tenant_id,j.id)=(v.tenant_id,v.job_id)
   JOIN clients c ON(c.tenant_id,c.id)=(j.tenant_id,j.client_id) JOIN properties p ON(p.tenant_id,p.id)=(j.tenant_id,j.property_id)
   LEFT JOIN dispatch_routes route ON route.tenant_id=v.tenant_id AND route.member_id=$3 AND route.route_day=s.local_day
   LEFT JOIN dispatch_stops stop ON(stop.tenant_id,stop.route_id,stop.visit_id)=(route.tenant_id,route.id,v.id)
   `;
type NavigationRow = {
  id: string;
  owner_id: string | null;
  member_ids: string[];
  crew_ids: string[];
  [k: string]: unknown;
};
function visibleNavigation(c: JobContext, row: NavigationRow) {
  const owner = row.member_ids.includes(c.actor.memberId)
    ? c.actor.memberId
    : (row.owner_id ?? undefined);
  permit(
    c,
    {
      id: row.id,
      tenantId: c.actor.tenantId,
      ownerId: owner,
      memberIds: row.member_ids,
      crewIds: row.crew_ids,
    },
    'OPS064',
    'read',
  );
  const { owner_id, member_ids, crew_ids, ...dto } = row;
  return dto;
}
export async function visitNavigation(db: PoolClient, c: JobContext, key: string) {
  const row = (
    await db.query<NavigationRow>(
      navigationRows + " WHERE v.tenant_id=$1 AND v.id=$2 AND s.state<>'cancelled'",
      [c.actor.tenantId, uuid(key), c.actor.memberId],
    )
  ).rows[0];
  if (!row) return missing();
  return visibleNavigation(c, row);
}
export async function fieldItinerary(db: PoolClient, c: JobContext, day: string) {
  permit(c, { tenantId: c.actor.tenantId, id: c.actor.tenantId, collection: true }, 'OPS064', 'read');
  const rows = (
    await db.query<NavigationRow>(
      navigationRows +
        `
   WHERE v.tenant_id=$1 AND s.local_day=$2 AND s.state<>'cancelled' AND EXISTS(SELECT FROM schedule_assignments sa WHERE(sa.tenant_id,sa.schedule_item_id,sa.member_id)=(s.tenant_id,s.id,$3))
   ORDER BY stop.position NULLS LAST,s.starts_at NULLS LAST,s.title,v.id`,
      [c.actor.tenantId, date(day), c.actor.memberId],
    )
  ).rows;
  return rows.map((row) => visibleNavigation(c, row));
}
