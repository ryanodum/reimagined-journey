import type { Pool, PoolClient } from 'pg';
import { requireEquipmentAccess } from './equipment.ts';
import { crmMutation, crmPermission, requireClientScope } from './crm.ts';
import {
  conflict,
  crewContext,
  date,
  invalid,
  jobEvent,
  jobTarget,
  missing,
  permit,
  str,
  uuid,
  type JobContext,
} from './jobs-access.ts';
export interface EquipmentServiceInput {
  requestId: string;
  jobId?: string;
  propertyId?: string;
  visitId?: string | null;
  equipmentId?: string | null;
  serialNumber?: string | null;
  model?: string | null;
  eventKind: string;
  description: string;
  performedOn?: string | null;
}
export async function recordEquipmentService(
  db: PoolClient,
  context: JobContext,
  input: EquipmentServiceInput,
) {
  const ctx = await crewContext(db, context),
    tenant = ctx.actor.tenantId,
    jobId = input.jobId ? uuid(input.jobId) : null;
  if(jobId) permit(ctx, await jobTarget(db, tenant, jobId), 'OPS060');
  if (!['installed', 'inspection', 'maintenance', 'repair', 'retired'].includes(input.eventKind))
    invalid('Choose an equipment service event.');
  if (input.equipmentId ? !!(input.serialNumber || input.model) : !(input.serialNumber && input.model))
    invalid('Select existing equipment or identify it by serial number and model.');
  const description = str(input.description, 2000),
    visitId = input.visitId ? uuid(input.visitId) : null;
  if(!jobId && (!input.propertyId || !input.equipmentId || visitId)) invalid('Select installed equipment on a property.');
  if(input.propertyId) await requireEquipmentAccess(db,ctx,input.propertyId,true);
  return crmMutation(db, ctx.actor, 'equipment.service.recorded', input, jobId?'job':'property', jobId??input.propertyId!, async () => {
    const row = jobId ? (
      await db.query<{
        client_id: string;
        property_id: string | null;
        status: string;
        completed_by: string | null;
        completion_day: string | null;
        onsite: boolean;
        today: string;
      }>(
        `
      SELECT j.client_id,j.property_id,j.status,
        (s.state='open' AND s.local_day=(statement_timestamp() AT TIME ZONE s.tzid)::date
         AND EXISTS(SELECT FROM schedule_assignments a WHERE (a.tenant_id,a.schedule_item_id)=(s.tenant_id,s.id)
           AND a.member_id=$4)) AS onsite,v.completed_by,(v.completed_at AT TIME ZONE t.timezone)::date::text AS completion_day,
        (statement_timestamp() AT TIME ZONE t.timezone)::date::text AS today FROM jobs j JOIN tenants t ON t.id=j.tenant_id
      LEFT JOIN visits v ON(v.tenant_id,v.job_id,v.id)=(j.tenant_id,j.id,$3::uuid)
      LEFT JOIN schedule_items s ON(s.tenant_id,s.id)=(v.tenant_id,v.schedule_item_id)
      WHERE j.tenant_id=$1 AND j.id=$2 FOR UPDATE OF j`,
        [tenant, jobId, visitId,ctx.actor.memberId],
      )
    ).rows[0] : (await db.query(`SELECT p.id property_id,p.client_id,(now() AT TIME ZONE t.timezone)::date::text today
      FROM properties p JOIN tenants t ON p.tenant_id=t.id WHERE p.tenant_id=$1 AND p.id=$2`,[tenant,input.propertyId])).rows[0];
    if (!row?.property_id || (input.propertyId && row.property_id!==input.propertyId)) return missing();
    await requireEquipmentAccess(db,ctx,row.property_id,true);
    const onSite = Boolean(row.onsite) && Boolean(input.equipmentId) && ['inspection','maintenance','repair'].includes(input.eventKind);
    if (visitId && !row.completion_day && !onSite) conflict('Select a completed visit or assigned on-site service.');
    if (jobId && !input.propertyId && !visitId && !['closed', 'archived'].includes(row.status))
      conflict('Close the job or select a completed visit.');
    const performed = input.performedOn ? date(input.performedOn) : row.completion_day ?? (onSite ? row.today : null);
    if (!performed || (onSite && performed!==row.today) || performed > row.today || (row.completion_day && performed !== row.completion_day))
      invalid('Enter the service date, matching the completed visit when selected.');
    let equipmentId = input.equipmentId ? uuid(input.equipmentId) : null;
    if (!equipmentId) {
      await requireClientScope(
        db,
        ctx.actor,
        await crmPermission(db, ctx.actor, 'properties', 'edit'),
        row.client_id,
      );
      const serial = str(input.serialNumber, 200),
        model = str(input.model, 200);
      await db.query(
        'INSERT INTO property_equipment(tenant_id,property_id,model,serial_number) VALUES($1,$2,$3,$4) ON CONFLICT(tenant_id,property_id,serial_number) WHERE serial_number IS NOT NULL DO NOTHING',
        [tenant, row.property_id, model, serial],
      );
      const known = (
        await db.query<{ id: string; model: string }>(
          'SELECT id,model FROM property_equipment WHERE tenant_id=$1 AND property_id=$2 AND serial_number=$3',
          [tenant, row.property_id, serial],
        )
      ).rows[0];
      if (!known || known.model !== model)
        conflict('This serial number belongs to a different equipment model.');
      equipmentId = known.id;
    } else if (
      !(
        await db.query('SELECT id FROM property_equipment WHERE tenant_id=$1 AND id=$2 AND property_id=$3', [
          tenant,
          equipmentId,
          row.property_id,
        ])
      ).rowCount
    )
      return missing();
    if (input.eventKind === 'retired') {
      const retired = await db.query(`UPDATE property_equipment SET retired_on=$3,updated_at=now()
        WHERE tenant_id=$1 AND id=$2 AND (installed_on IS NULL OR installed_on <= $3)
          AND (retired_on IS NULL OR retired_on=$3)`, [tenant,equipmentId,performed]);
      if (!retired.rowCount) conflict('Retirement must match the equipment installation and retirement dates.');
    }
    const result = (
      await db.query<{ id: string; equipmentId: string; performedOn: string }>(
        `
      INSERT INTO equipment_history(tenant_id,equipment_id,job_id,visit_id,performed_on,technician_id,event_kind,description)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id,equipment_id AS "equipmentId",performed_on::text AS "performedOn"`,
        [
          tenant,
          equipmentId,
          jobId,
          visitId,
          performed,
          row.completed_by ?? ctx.actor.memberId,
          input.eventKind,
          description,
        ],
      )
    ).rows[0];
    await jobEvent(db, tenant, 'equipment.serviced', 'equipment_service', result.id, 1, input.requestId, {
      equipmentId,
      jobId,
      visitId,
      serviceEventId: result.id,
      performedOn: performed,
    });
    return result;
  });
}
export async function drainMembershipRenewals(pool: Pool, tenantId: string) {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await db.query("SELECT set_config('fsm.tenant_id',$1,true)", [uuid(tenantId)]);
    const [{ processed }] = (
      await db.query<{ processed: number }>('SELECT fsm.process_membership_renewals() AS processed')
    ).rows;
    await db.query('COMMIT');
    return processed;
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  } finally {
    db.release();
  }
}
