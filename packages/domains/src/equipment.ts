import type { PoolClient } from 'pg';
import { authorizeNamed } from '../../policy/src/index.ts';
import { CrmError, crmMutation } from './crm.ts';
import {
  conflict,
  crewContext,
  date,
  invalid,
  optionalText,
  str,
  uuid,
  type JobContext,
} from './jobs-access.ts';
import { clientFileDetails } from './media-library.ts';

type PropertyKey = { propertyId: string };
interface EquipmentKey extends PropertyKey {
  requestId: string;
  equipmentId: string;
}
interface EquipmentFields {
  model?: string;
  serialNumber?: string | null;
  manufacturer?: string | null;
  equipmentType?: string | null;
  notes?: string | null;
  installedOn?: string | null;
  warrantyExpiresOn?: string | null;
  catalogItemId?: string | null;
}
type CreateEquipment = PropertyKey & EquipmentFields & { requestId: string; model: string };
const unavailable = () => new CrmError('NOT_FOUND', 'Property or equipment unavailable.');

export async function requireEquipmentAccess(db: PoolClient, context: JobContext, propertyId: string, write: boolean) {
  const ctx = await crewContext(db, context);
  const tenant = ctx.actor.tenantId;
  const row = (
    await db.query<{ clientId: string; memberIds: string[]; crewIds: string[] }>(
      `WITH work AS (SELECT a.member_ids,a.crew_ids FROM jobs j JOIN fsm.job_access a
      ON (a.tenant_id,a.id)=(j.tenant_id,j.id) WHERE j.tenant_id=$1 AND j.property_id=$2)
     SELECT p.client_id AS "clientId", ARRAY(SELECT unnest(member_ids) FROM work
       UNION SELECT cm.member_id FROM work CROSS JOIN LATERAL unnest(crew_ids) crew(id)
       JOIN fsm.current_crew_memberships cm ON cm.tenant_id=$1 AND cm.crew_id=crew.id) AS "memberIds",
       ARRAY(SELECT unnest(crew_ids) FROM work) AS "crewIds"
     FROM properties p JOIN clients c ON(c.tenant_id,c.id)=(p.tenant_id,p.client_id)
     WHERE p.tenant_id=$1 AND p.id=$2 AND p.merged_into IS NULL AND c.merged_into IS NULL`,
      [tenant, uuid(propertyId)],
    )
  ).rows[0];
  if (!row) throw unavailable();
  const target = { tenantId: tenant, id: propertyId, memberIds: row.memberIds, crewIds: row.crewIds };
  if (
    !authorizeNamed(ctx.policy, write ? 'editPropertyEquipment' : 'listPropertyEquipment', {
      featureId: 'OPS001',
      surface: 'api',
      operation: write ? 'write' : 'read',
      target,
    }).allowed
  )
    throw new CrmError('FORBIDDEN', 'Equipment access is unavailable for this property.');
  return row.clientId;
}

const equipmentFields = `id,property_id AS "propertyId",catalog_item_id AS "catalogItemId",model,manufacturer,
  serial_number AS "serialNumber",equipment_type AS "equipmentType",notes,installed_on::text AS "installedOn",
  warranty_expires_on::text AS "warrantyExpiresOn",retired_on::text AS "retiredOn",updated_at::text AS "updatedAt"`;
export async function listPropertyEquipment(
  db: PoolClient,
  ctx: JobContext,
  input: PropertyKey & { includeRetired?: boolean; warrantyExpiringBefore?: string | null },
) {
  await requireEquipmentAccess(db, ctx, input.propertyId, false);
  return (
    await db.query(
      `SELECT ${equipmentFields},
    coalesce((SELECT jsonb_agg(jsonb_build_object('id',p.id,'mediaAssetId',p.media_asset_id,'caption',p.caption,
       'name',m.display_name,'originKey',(SELECT o.origin_key FROM fsm.library_origins o
        JOIN properties pr ON pr.tenant_id=o.tenant_id AND pr.client_id=o.client_id AND pr.id=e.property_id
        WHERE o.tenant_id=e.tenant_id AND o.asset_id=m.id AND (o.property_id IS NULL OR o.property_id=pr.id)
        ORDER BY o.origin_key LIMIT 1)) ORDER BY p.created_at,p.id) FROM equipment_photos p JOIN media_assets m
      ON(m.tenant_id,m.id)=(p.tenant_id,p.media_asset_id) AND m.scan_state='ready'
      WHERE(p.tenant_id,p.equipment_id)=(e.tenant_id,e.id)),'[]') photos,
    coalesce((SELECT jsonb_agg(jsonb_build_object('id',h.id,'eventKind',h.event_kind,'description',h.description,
      'performedOn',h.performed_on,'nextServiceOn',h.next_service_on,'jobId',h.job_id,'visitId',h.visit_id)
      ORDER BY h.performed_on DESC,h.id) FROM equipment_history h
      WHERE(h.tenant_id,h.equipment_id)=(e.tenant_id,e.id)),'[]') AS history
    FROM property_equipment e WHERE tenant_id=$1 AND property_id=$2 AND ($3 OR retired_on IS NULL)
      AND ($4::date IS NULL OR warranty_expires_on < $4) ORDER BY model,serial_number,id`,
      [
        ctx.actor.tenantId,
        input.propertyId,
        input.includeRetired ?? false,
        input.warrantyExpiringBefore == null ? null : date(input.warrantyExpiringBefore),
      ],
    )
  ).rows;
}
async function activeEquipment(db: PoolClient, ctx: JobContext, input: EquipmentKey) {
  const row = (
    await db.query(
      `SELECT ${equipmentFields} FROM property_equipment
    WHERE tenant_id=$1 AND property_id=$2 AND id=$3 FOR UPDATE`,
      [ctx.actor.tenantId, input.propertyId, uuid(input.equipmentId)],
    )
  ).rows[0];
  if (!row) throw unavailable();
  if (row.retiredOn) conflict('This equipment is retired.');
  return row;
}
async function save(
  db: PoolClient,
  ctx: JobContext,
  input: CreateEquipment | (EquipmentKey & EquipmentFields),
) {
  await requireEquipmentAccess(db, ctx, input.propertyId, true);
  const tenant = ctx.actor.tenantId,
    editing = 'equipmentId' in input;
  return crmMutation(
    db,
    ctx.actor,
    editing ? 'equipment.updated' : 'equipment.created',
    input,
    'equipment',
    editing ? input.equipmentId : null,
    async () => {
      const old = editing ? await activeEquipment(db, ctx, input) : undefined;
      const model = str(input.model === undefined ? old?.model : input.model, 200);
      const serial = optionalText(
        input.serialNumber === undefined ? old?.serialNumber : input.serialNumber,
        200,
      );
      const catalog = input.catalogItemId === undefined ? old?.catalogItemId : input.catalogItemId;
      if (
        catalog != null &&
        !(await db.query('SELECT FROM catalog_items WHERE tenant_id=$1 AND id=$2', [tenant, uuid(catalog)]))
          .rowCount
      )
        invalid('Unknown catalog item.');
      if (
        (
          await db.query(
            'SELECT FROM property_equipment WHERE tenant_id=$1 AND property_id=$2 AND serial_number=$3 AND id IS DISTINCT FROM $4',
            [tenant, input.propertyId, serial, old?.id ?? null],
          )
        ).rowCount
      )
        conflict('This property already has equipment with this serial number.');
      const installed = input.installedOn === undefined ? old?.installedOn : input.installedOn;
      const warranty =
        input.warrantyExpiresOn === undefined ? old?.warrantyExpiresOn : input.warrantyExpiresOn;
      const values = [
        tenant,
        input.propertyId,
        model,
        serial,
        catalog ?? null,
        optionalText(input.manufacturer === undefined ? old?.manufacturer : input.manufacturer, 200),
        optionalText(input.equipmentType === undefined ? old?.equipmentType : input.equipmentType, 200),
        optionalText(input.notes === undefined ? old?.notes : input.notes, 10000),
        installed == null ? null : date(installed),
        warranty == null ? null : date(warranty),
      ];
      return (
        editing
          ? await db.query(
              `UPDATE property_equipment SET model=$3,serial_number=$4,catalog_item_id=$5,
        manufacturer=$6,equipment_type=$7,notes=$8,installed_on=$9,warranty_expires_on=$10,updated_at=now()
        WHERE tenant_id=$1 AND property_id=$2 AND id=$11 RETURNING ${equipmentFields}`,
              [...values, input.equipmentId],
            )
          : await db.query(
              `INSERT INTO property_equipment(tenant_id,property_id,model,serial_number,catalog_item_id,
        manufacturer,equipment_type,notes,installed_on,warranty_expires_on) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
        RETURNING ${equipmentFields}`,
              values,
            )
      ).rows[0];
    },
  );
}
export function createPropertyEquipment(db: PoolClient, ctx: JobContext, input: CreateEquipment) {
  return save(db, ctx, input);
}
export function updatePropertyEquipment(
  db: PoolClient,
  ctx: JobContext,
  input: EquipmentKey & EquipmentFields,
) {
  return save(db, ctx, input);
}
export async function retirePropertyEquipment(
  db: PoolClient,
  ctx: JobContext,
  input: EquipmentKey & { retiredOn: string },
) {
  await requireEquipmentAccess(db, ctx, input.propertyId, true);
  return crmMutation(db, ctx.actor, 'equipment.retired', input, 'equipment', input.equipmentId, async () => {
    const old = await activeEquipment(db, ctx, input),
      retired = date(input.retiredOn);
    if (old.installedOn && retired < old.installedOn) invalid('Retirement precedes installation.');
    await db.query(
      `INSERT INTO equipment_history(tenant_id,equipment_id,performed_on,technician_id,event_kind,description)
      VALUES($1,$2,$3,$4,'retired','Equipment retired')`,
      [ctx.actor.tenantId, input.equipmentId, retired, ctx.actor.memberId],
    );
    return (
      await db.query(
        `UPDATE property_equipment SET retired_on=$3,updated_at=now() WHERE tenant_id=$1 AND id=$2
      RETURNING ${equipmentFields}`,
        [ctx.actor.tenantId, input.equipmentId, retired],
      )
    ).rows[0];
  });
}
export async function attachEquipmentPhoto(
  db: PoolClient,
  ctx: JobContext,
  input: EquipmentKey & { mediaAssetId: string; originKey?: string | null; caption?: string | null },
) {
  const clientId = await requireEquipmentAccess(db, ctx, input.propertyId, true);
  return crmMutation(
    db,
    ctx.actor,
    'equipment.photo_attached',
    input,
    'equipment',
    input.equipmentId,
    async () => {
      await activeEquipment(db, ctx, input);
      const tenant = ctx.actor.tenantId,
        asset = uuid(input.mediaAssetId);
      if (input.originKey) {
        const source = await clientFileDetails(db, ctx, { assetId: asset, originKey: input.originKey });
        if (source.clientId !== clientId || (source.propertyId && source.propertyId !== input.propertyId))
          throw unavailable();
      }
      const row = (
        await db.query(
          `INSERT INTO equipment_photos(tenant_id,equipment_id,media_asset_id,caption,created_by)
      SELECT tenant_id,$2,id,$4,$5 FROM media_assets WHERE tenant_id=$1 AND id=$3 AND scan_state='ready'
      AND mime_type LIKE 'image/%' AND ($6 OR created_by=$5)
      ON CONFLICT(tenant_id,equipment_id,media_asset_id) DO NOTHING RETURNING id`,
          [
            tenant,
            input.equipmentId,
            asset,
            optionalText(input.caption, 1000),
            ctx.actor.memberId,
            !!input.originKey,
          ],
        )
      ).rows[0];
      if (!row) invalid('Choose a ready photo that has not already been attached.');
      return row;
    },
  );
}
export async function removeEquipmentPhoto(
  db: PoolClient,
  ctx: JobContext,
  input: EquipmentKey & { photoId: string },
) {
  await requireEquipmentAccess(db, ctx, input.propertyId, true);
  return crmMutation(
    db,
    ctx.actor,
    'equipment.photo_removed',
    input,
    'equipment',
    input.equipmentId,
    async () => {
      await activeEquipment(db, ctx, input);
      const removed = (
        await db.query(
          'DELETE FROM equipment_photos WHERE tenant_id=$1 AND equipment_id=$2 AND id=$3 RETURNING id',
          [ctx.actor.tenantId, input.equipmentId, uuid(input.photoId)],
        )
      ).rows[0];
      if (!removed) throw unavailable();
      return removed;
    },
  );
}

export async function listExpiringEquipmentWarranties(db: PoolClient, ctx: JobContext, beforeDate: string) {
  const scope = authorizeNamed(ctx.policy, 'listPropertyEquipment', {
    featureId: 'OPS001',
    surface: 'api',
    operation: 'read',
    target: { id: ctx.actor.tenantId, tenantId: ctx.actor.tenantId, collection: true },
  });
  if (!scope.allowed) throw new CrmError('FORBIDDEN', 'Equipment access is required.');
  const rows = (
    await db.query(
      `SELECT e.id,e.model,e.property_id AS "propertyId",p.client_id AS "clientId",c.display_name AS "clientName",
    p.address_line AS address,e.warranty_expires_on::text AS "warrantyExpiresOn" FROM property_equipment e
    JOIN properties p ON(p.tenant_id,p.id)=(e.tenant_id,e.property_id) JOIN clients c ON(c.tenant_id,c.id)=(p.tenant_id,p.client_id)
    WHERE e.tenant_id=$1 AND e.retired_on IS NULL AND e.warranty_expires_on<$2 ORDER BY e.warranty_expires_on,e.id`,
      [ctx.actor.tenantId, date(beforeDate)],
    )
  ).rows;
  if (scope.scope === 'all') return rows;
  const visible = new Set<string>();
  for (const property of new Set<string>(rows.map((r) => r.propertyId))) {
    try {
      await requireEquipmentAccess(db, ctx, property, false);
      visible.add(property);
    } catch (e) {
      if (!(e instanceof CrmError && e.code === 'FORBIDDEN')) throw e;
    }
  }
  return rows.filter((r) => visible.has(r.propertyId));
}
